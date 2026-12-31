/**
 * privhub-update —— G11 系统更新（管理 HTTP 面 + 蓝绿六步编排）
 *
 * 定位：**代理与编排，不实现下载/解包/切槽本身**。真正的下载/校验/切槽始终在
 * 稳定层（runtime/update.mjs + runtime/control.mjs）里——业务代码更新中途被换掉，
 * 更新能力也不会跟着消失（保留原有分离设计，本轮不动 runtime/*）。
 *
 * 蓝图依据：
 *   · 运维部署篇三「蓝绿六步」：①部署备槽→②启动待命→③健康检查（不过不动活动槽）
 *     →④切 upstream→⑤观察窗口（异常自动回滚）→⑥旧槽待命；全程 I4 记原子。
 *   · 修订批次1 P1-3：F3 定为基础件——G11 的「蓝绿切换指令 / 切 upstream」通过
 *     控制层（其内由 F3 NGINX 执行 upstream+reload）下发；清单写明 F3 基础件。
 *   · P2-33：切换前调 G13 的 GET /privhub/api/status/drain，未完成数=0 才允许切换。
 *
 * 本插件在六步里的职责分工（关键：谁做什么要说清）：
 *   - ①② 部署/预热备槽：代理 /control/update/apply，由 update.mjs → /control/switch
 *     完成（控制层已有 standby 预热 + store-check，切流前旧槽仍在服务）。
 *   - ③ 健康检查：/control/status 读备槽 healthy（由控制层 /privhub/api/health 探测），
 *     不过只报错、绝不触发切换；活动槽全程不动。
 *   - 切换前排空：本地直接读 I4 ledger.listIncomplete()（与 G13 /status/drain 同源），
 *     同时提供 GET /privhub/api/update/drain 把 G13 的只读排空状态原样透出给前端。
 *     未完成数≠0 时拒绝启动 apply（409 PRIVHUB_UPDATE_NOT_DRAINED）。
 *   - ④ 切换：仅经控制层（F3 基础件执行 nginx upstream+reload），本插件不发裸指令。
 *   - ⑤ 观察窗口：apply 启动后开 watchdog，默认 10 分钟轮询 /control/status；
 *     备槽连续 unhealthy 或出现 error → 自动调 /control/update/rollback（经控制层
 *     F3 切回原槽）+ I4 记 update:observe-rollback 原子；窗口内恢复正常则记 ok。
 *   - ⑥ 旧槽待命/停机：控制层 performSwitch 内 stopSlot(oldSlot) 已完成，本插件不重复。
 *   - 全程 I4：jobOpen(redeploy-日期) → 每步 jobAtom → jobClose(done/failed/cancelled)。
 *
 * 相对 import 仅一处：../../privhub-core/src/control-token（令牌发现/托管判定的
 * 唯一权威，蓝图 5.1④ 要求本面板与 core 共用同一口径）。json/readJsonBody 仍就地实现。
 *
 * 路由（全管理员）：
 *   GET  /privhub/api/update/status    当前版本 / 更新源 / 最近结果 / 日志尾
 *   GET  /privhub/api/update/drain     切换前排空状态（G13 同源，未完成数=0 才可切换）
 *   GET  /privhub/api/update/health    备槽健康摘要（供前端观察窗口显示）
 *   POST /privhub/api/update/check     检查新版本
 *   POST /privhub/api/update/apply     蓝绿更新（排空校验+健康检查+观察窗口）
 *   POST /privhub/api/update/config    保存更新源
 *   POST /privhub/api/update/rollback  人工回滚
 *
 * @module privhub-update
 */

import { readFileSync, existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
/* 令牌发现/托管判定唯一权威（bp-ops 5.1④）：与 core 共用，杜绝口径分裂。 */
import { controlToken as discoverControlToken, managed as isManaged } from '../../privhub-core/src/control-token'

export const name = 'privhub-update'
export const inject = ['privhub', 'audit', 'cap']

const CONTROL_TIMEOUT_MS = 16 * 60 * 1000
const CONTROL_FAST_MS = 15_000
/** 6.3（issue#13）· 蓝图 §6.3：running 任务 openedAt 超此值视为僵尸，不计入排空阻塞。
 *  与 G13 /status/drain 同源同值；正常任务 drain 行为零变化。 */
const STALE_JOB_MS = 24 * 3600 * 1000
/* issue#17（蓝图 bp-3D §6.3）：与 G13 /status/drain 同源的 0 原子空壳口径。
 * backup:run 超 5 分钟仍 0 原子 ⇒ 视为进程中断留下的空壳，不计排空阻塞。 */
const EMPTY_SHELL_GRACE_MS = 5 * 60 * 1000
const isEmptyBackupShell = (p: { status: string; total: number; atoms?: unknown[]; openedAt?: number } | null, now: number): boolean =>
  !!p && p.status === 'running' && p.total === 0 && (!p.atoms || p.atoms.length === 0)
  && now - Number(p.openedAt ?? 0) > EMPTY_SHELL_GRACE_MS
type EmptyShell = { jobId: string; action: string; target: string; openedAt: number }
/** issue#17：把新鲜任务拆成「真阻塞」与「0 原子空壳」；progress 读不到时保守计入阻塞。 */
async function splitEmptyBackupShells(
  ledger: LedgerLike,
  fresh: Array<{ jobId: string; openedAt: number; actor: string; action: string; target?: string }>,
  now: number,
): Promise<{ blocking: typeof fresh; emptyShells: EmptyShell[] }> {
  const progressList = await Promise.all(fresh.map(async (x) => {
    try { return ledger.progress ? await ledger.progress(x.jobId) : null } catch { return null }
  }))
  const empty = fresh.filter((x, i) => x.action === 'backup:run' && isEmptyBackupShell(progressList[i], now))
  const emptyIds = new Set(empty.map((x) => x.jobId))
  return {
    blocking: fresh.filter((x) => !emptyIds.has(x.jobId)),
    emptyShells: empty.slice(0, 10).map((x) => ({
      jobId: String(x.jobId || ''), action: String(x.action || ''),
      target: typeof x.target === 'string' ? x.target : '', openedAt: Number(x.openedAt) || 0,
    })),
  }
}
/** issue#17 / issue#18 小白 REVISE：与 status-board /status/drain 同源的大白话提示，
 *  不甩裸接口路径、不出现「无未完成任务」与「1 未完成任务」卡片自相矛盾。 */
function drainHintText(pending: number, staleCount: number, emptyCount: number): string {
  if (pending === 0 && staleCount === 0) {
    return emptyCount
      ? `当前没有挡住切换的任务，可以继续蓝绿切换；账本里还有 ${emptyCount} 个 0 原子空跑任务（超过 5 分钟，没有任何可续跑步骤），管理员在状态看板点「人工收口空跑」即可收口。`
      : '无未完成任务，可继续蓝绿切换'
  }
  if (pending > 0) {
    return `仍有 ${pending} 个未完成任务挡住切换${staleCount ? `，另有 ${staleCount} 个超时僵尸任务` : ''}，请等待完成或逐任务重试后再切换`
  }
  return `没有挡住切换的任务，但有 ${staleCount} 个超时僵尸任务（超过 24 小时）占用账本；管理员在状态看板点「人工收口僵尸」即可收口`
}
/** 观察窗口默认 10 分钟（运维篇三 §三⑤）；watchdog 由稳定层 control.mjs 持有，
 *  这里只把时长下传给前端显示倒计时。 */
const OBSERVE_WINDOW_MS = 10 * 60 * 1000

/** 蓝绿两个槽的固定标识（与 runtime/control.mjs CONFIG.slots 同源口径）。 */
const SLOT_IDS = ['blue', 'green'] as const

/* ============ 就地 HTTP 工具（零相对 import，替代 privhub-core 的 json/readJsonBody） ============ */
function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

async function readJsonBody<T = unknown>(req: IncomingMessage, res: ServerResponse): Promise<T | null> {
  const chunks: Buffer[] = []
  let size = 0
  const limit = 16 * 1024 * 1024
  try {
    const text = await new Promise<string>((ok, reject) => {
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > limit) { reject(new Error('请求体过大')); return }
        chunks.push(c)
      })
      req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
    return JSON.parse(text) as T
  } catch {
    json(res, 400, { ok: false, error: 'invalid json' })
    return null
  }
}

/* ============ I4 账本最小面（结构探测；未装载不阻断更新主流程） ============ */
interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string; source?: string }): Promise<unknown>
  jobOpen(j: { actor?: string; action: string; target?: string; detail?: string }): Promise<string>
  jobAtom(jobId: string, atom: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<unknown>
  jobClose(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
  listIncomplete(): Promise<Array<{ jobId: string; openedAt: number; actor: string; action: string; target?: string }>>
  progress?(jobId: string): Promise<{ status: string; total: number; atoms?: unknown[]; openedAt?: number } | null>
}

/** 与 G13 status-board 同款口径：ctx.reflect.get('ledger', false) 探测，拿不到返回 null。 */
function ledgerOf(ctx: Context): LedgerLike | null {
  const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
  const v = r?.get?.('ledger', false) as LedgerLike | undefined
  if (!v || typeof v.jobOpen !== 'function' || typeof v.jobAtom !== 'function' || typeof v.listIncomplete !== 'function') return null
  return v
}

function codeRoot(): string {
  return process.env.PRIVHUB_ROOT?.trim() || process.cwd()
}

function appVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(codeRoot(), 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch { return 'unknown' }
}

function controlPort(): number {
  const n = Number(process.env.PRIVHUB_CONTROL_PORT)
  return Number.isFinite(n) && n > 0 ? n : 3300
}

/** 控制令牌：唯一来源 core/control-token（env 优先、仅控制槽读 control.token 文件）。 */
function controlToken(): string {
  return discoverControlToken()
}

function managed(): boolean {
  return isManaged()
}

/**
 * 部署就绪度三态（运维篇四章:88）：
 *   ready      控制层可达且激活记录指向正式发布目录；
 *   not-ready  有令牌/控制层，但发布目录为空或越界 —— 可解释状态，不放行更新门控，
 *              也绝不伪装成直连模式；
 *   unmanaged  无控制层令牌（直连/dev）—— 门控关闭。
 */
async function deploymentState(): Promise<{
  managed: boolean; deployment: 'ready' | 'not-ready' | 'unmanaged'; reason: string; nextStep: string;
}> {
  if (!managed()) return {
    managed: false, deployment: 'unmanaged',
    reason: '当前是单进程直连模式（没有蓝绿控制层），一键更新仅在 start-runtime.bat 蓝绿部署下可用。',
    nextStep: '如需一键更新，请用 start-runtime.bat 以蓝绿部署方式启动。',
  }
  try {
    const s = await controlCall('/control/status', { timeoutMs: CONTROL_FAST_MS })
    const dep = typeof s.deployment === 'string' ? s.deployment : ''
    if (dep === 'not-ready' || s.active === null || s.active === undefined) {
      return {
        managed: true, deployment: 'not-ready',
        reason: typeof s.reason === 'string' && s.reason ? s.reason
          : '控制层在运行，但发布目录为空或激活记录指向非正式发布目录。',
        nextStep: typeof s.nextStep === 'string' && s.nextStep ? s.nextStep
          : '请检查 releases/ 下是否有完整发布目录，并确认 active.json 的 releaseDir 位于正式发布根内。',
      }
    }
    return { managed: true, deployment: 'ready', reason: '', nextStep: '' }
  } catch (e) {
    /* 有令牌但控制层不可达：属部署未就绪（不是直连），门控不放行。 */
    return {
      managed: true, deployment: 'not-ready',
      reason: '已发现控制层令牌，但控制层不可达：' + (e instanceof Error ? e.message : String(e)),
      nextStep: '确认控制层进程（control.mjs serve）正在运行、本机端口可访问后重试。',
    }
  }
}

/** 兼容旧调用点：只判「是否直连」（not-ready 仍属托管）。 */
function managedState(): { managed: boolean; reason?: string } {
  return managed() ? { managed: true } : {
    managed: false,
    reason: '当前是单进程直连模式（没有蓝绿控制层），一键更新仅在 start-runtime.bat 蓝绿部署下可用。',
  }
}

function controlCall(
  path: string,
  opts: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  const method = opts.method || 'GET'
  const timeoutMs = opts.timeoutMs || CONTROL_FAST_MS
  const token = controlToken()
  if (!token) {
    const e = new Error('控制层未就绪（缺少控制令牌）') as Error & { code?: string }
    e.code = 'PRIVHUB_CONTROL_UNAVAILABLE'
    return Promise.reject(e)
  }
  const payload = opts.body === undefined ? '' : JSON.stringify(opts.body)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: controlPort(),
      path,
      method,
      timeout: timeoutMs,
      headers: {
        'x-privhub-control-token': token,
        ...(opts.body === undefined
          ? {}
          : {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(payload)),
          }),
      },
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => { data += c })
      res.on('end', () => {
        let parsed: Record<string, unknown> | null = null
        try { parsed = JSON.parse(data) as Record<string, unknown> } catch { /* fallthrough */ }
        if ((res.statusCode || 500) < 200 || (res.statusCode || 500) >= 300) {
          const e = new Error(String(parsed?.error || `控制层 HTTP ${res.statusCode}`)) as Error & { code?: string; status?: number }
          e.code = typeof parsed?.code === 'string' ? parsed.code : 'PRIVHUB_CONTROL_HTTP'
          e.status = res.statusCode
          reject(e)
        } else {
          resolve(parsed || {})
        }
      })
    })
    req.on('timeout', () => {
      req.destroy()
      const e = new Error('控制层响应超时') as Error & { code?: string }
      e.code = 'PRIVHUB_CONTROL_TIMEOUT'
      reject(e)
    })
    req.on('error', (err) => {
      const e = err as Error & { code?: string }
      if (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET') e.code = 'PRIVHUB_CONTROL_UNAVAILABLE'
      reject(e)
    })
    req.end(payload)
  })
}

export function apply(ctx: Context): void {
  const svc = ctx.privhub
  const ledger = ledgerOf(ctx)

  /** 管理入口：登录 401（requireUser 自己写）、无管理权限 403。 */
  const requireAdmin = (req: IncomingMessage, res: ServerResponse): { username: string } | null => {
    const u = svc.requireUser(req as never, res as never) as never
    if (!u) return null
    /* 权限判定用 cap 功能开关（不是只认 admin 角色）；u 已在上行转型为 never 以适配两个服务的参数形状。 */
    if (!ctx.cap.can(u, 'admin.update', 'write')) {
      json(res, 403, { ok: false, error: '仅管理员可管理系统更新' })
      return null
    }
    return u as { username: string }
  }

  const audit = (username: string, action: string, target: string, detail: string) =>
    void ctx.audit.log({ user: username, action, target, detail }).catch(() => null)

  const fail = (res: ServerResponse, e: unknown): void => {
    const err = e as Error & { code?: string; status?: number }
    const status = Number(err?.status) || (err?.code === 'PRIVHUB_CONTROL_UNAVAILABLE' ? 503 : 500)
    json(res, status, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: err?.code || 'PRIVHUB_UPDATE_ERROR',
    })
  }

  /* ---------- I4 原子记账助手 ----------
   * P0-2/P0-4 修复：openJob 必须用 jobOpen() 返回的【真 jobId】。
   * 旧实现返回合成 id `redeploy-YYYY-MM-DD`，与账本里真 job 对不上：
   *   · jobAtom/jobClose 对合成 id 抛「任务不存在」，被 .catch(()=>null) 静默吞 → 零原子零收口；
   *   · 真 job 永不终态 → listIncomplete() 恒 ≥1 → drained=false → apply 被排空门拒绝（自锁）。
   * 现在 openJob 为 async、等待真 id，并移到排空检查【之后】调用（本 job 不计入自己的排空）。 */
  const atom = (jobId: string | null, action: string, detail: string, status: 'ok' | 'fail' = 'ok', error?: string): void => {
    if (!ledger || !jobId) return
    void ledger.jobAtom(jobId, {
      action,
      target: 'runtime',
      detail,
      status,
      ...(error ? { error } : {}),
    }).catch((e) => console.warn('[update] jobAtom 记账失败（不影响更新主流程）:', e?.message || e))
  }
  const openJob = async (actor: string): Promise<string | null> => {
    if (!ledger) return null
    try {
      const id = await ledger.jobOpen({ actor, action: 'update:redeploy', target: 'runtime', detail: 'G11 蓝绿六步' })
      if (typeof id !== 'string' || id === '') return null
      atom(id, 'update:job-open', `jobId=${id}`)
      return id
    } catch (e) {
      console.warn('[update] jobOpen 失败（降级为无账本更新）:', e instanceof Error ? e.message : String(e))
      return null
    }
  }
  /** 账本告警（失败收口 / 收口自身失败都留痕，绝不静默吞掉）。 */
  const jobAlert = (action: string, jobId: string, detail: Record<string, unknown>): void => {
    if (!ledger) return
    void ledger.entry({ actor: 'system', action, target: jobId, detail: JSON.stringify(detail) })
      .catch((e) => console.warn('[update] 账本告警写入失败:', e?.message || e))
  }
  const closeJob = async (
    jobId: string | null,
    status: 'done' | 'failed' | 'cancelled',
    error?: string,
    errorCode?: string | null,
  ): Promise<void> => {
    if (!ledger || !jobId) return
    const text = error ? (errorCode ? `${error} (${errorCode})` : error) : undefined
    try {
      const closed = await ledger.jobClose(jobId, { status, ...(text ? { error: text } : {}) })
      if (closed && status === 'failed') {
        jobAlert('update:job-failed', jobId, { status, error: text, errorCode: errorCode || null })
      }
    } catch (e) {
      console.warn('[update] jobClose 记账失败:', e instanceof Error ? e.message : String(e))
      jobAlert('update:job-close-failed', jobId, {
        status, error: text, errorCode: errorCode || null, closeError: e instanceof Error ? e.message : String(e),
      })
    }
  }

  /** 稳定层回执 / update-state.json 折叠出后台更新任务的终态（无回执时按旧控制层 state 兜底）。 */
  const applyOutcome = async (): Promise<{
    jobId?: string; ok: boolean; error: string; errorCode: string | null; at: number; phase: string | null;
  } | null> => {
    let s: Record<string, unknown>
    try { s = await controlCall('/control/update/status', { timeoutMs: CONTROL_FAST_MS }) } catch { return null }
    const r = s.applyResult && typeof s.applyResult === 'object' ? s.applyResult as Record<string, unknown> : null
    if (r && r.jobId) {
      return {
        jobId: String(r.jobId),
        ok: r.ok === true,
        error: typeof r.error === 'string' && r.error ? r.error : (r.ok === true ? '' : '更新进程失败退出'),
        errorCode: typeof r.errorCode === 'string' ? r.errorCode : null,
        at: Date.parse(String(r.at || '')) || Date.now(),
        phase: typeof r.phase === 'string' ? r.phase : null,
      }
    }
    /* 旧控制层（无 applyResult）：只在子进程已退出时认状态，健康在途绝不误判。 */
    const st = s.state && typeof s.state === 'object' ? s.state as Record<string, unknown> : null
    if (st && s.applying !== true) {
      const phase = typeof st.phase === 'string' ? st.phase : ''
      if (phase === 'error' || phase === 'done') {
        return {
          jobId: typeof st.jobId === 'string' ? st.jobId : undefined,
          ok: phase === 'done',
          error: phase === 'done' ? '' : (typeof st.error === 'string' && st.error ? st.error : '更新失败'),
          errorCode: typeof st.errorCode === 'string' ? st.errorCode : null,
          at: Date.parse(String(st.at || '')) || 0,
          phase,
        }
      }
    }
    return null
  }

  const finalizedJobs = new Set<string>()
  const finalizeJob = async (jobId: string, ok: boolean, error: string, errorCode: string | null): Promise<void> => {
    if (finalizedJobs.has(jobId)) return
    finalizedJobs.add(jobId)
    atom(jobId, 'update:job-close', ok ? 'status=done' : `status=failed error=${error.slice(0, 300)}`, ok ? 'ok' : 'fail', ok ? undefined : error)
    await closeJob(jobId, ok ? 'done' : 'failed', ok ? undefined : error, errorCode)
  }

  /** 修复历史/在途的「error 态未收口」update:redeploy 僵尸：以稳定层已确认的失败结论即时收口。
   *  只动已被稳定层证明结束（applyResult 命中或 state=error/done 且时间不早于 job 开启）的任务，
   *  健康在途与 24h stale/人工 close 出口（子篇 3-D 6.3）一律不变。 */
  const reconcileProvenFailedJobs = async (): Promise<void> => {
    if (!ledger) return
    let list: Array<{ jobId: string; openedAt: number; action: string }>
    try { list = await ledger.listIncomplete() } catch { return }
    const redeploys = list.filter((x) => x.action === 'update:redeploy' && !finalizedJobs.has(x.jobId))
    if (!redeploys.length) return
    const outcome = await applyOutcome()
    if (!outcome) return
    const now = Date.now()
    for (const j of redeploys) {
      const matched = outcome.jobId ? outcome.jobId === j.jobId : outcome.at >= Number(j.openedAt || 0) && now - Number(j.openedAt || 0) >= 2000
      if (!matched) continue
      await finalizeJob(j.jobId, outcome.ok, outcome.error, outcome.errorCode)
    }
  }

  /** 后台 apply/rollback 启动后盯住稳定层终态回执，确保 job 必定收口为终态。 */
  const watchApplyJob = (jobId: string | null): void => {
    if (!ledger || !jobId || finalizedJobs.has(jobId)) return
    const deadline = Date.now() + 90 * 60 * 1000
    const timer = setInterval(() => {
      void (async () => {
        if (finalizedJobs.has(jobId) || Date.now() > deadline) {
          clearInterval(timer)
          return
        }
        const outcome = await applyOutcome()
        if (outcome && outcome.jobId === jobId) {
          clearInterval(timer)
          await finalizeJob(jobId, outcome.ok, outcome.error, outcome.errorCode)
        }
      })()
    }, 1000)
    timer.unref?.()
  }

  /** 切换前排空：与 G13 /status/drain 同源（I4.listIncomplete），新鲜未完成数=0 才放行。
   *  门禁判定不动；附加 tasks 摘要（什么事/哪个文件），供前端给出人话出路（蓝图 §4.1）。
   *  6.3（issue#13）：叠加超时维度——openedAt 超 24h 的 running 视为僵尸，不计入 pending，
   *  单列 stale/staleTasks 告警；健康任务的 drained 判定零变化。 */
  const drainState = async (): Promise<{
    drained: boolean; pending: number; source: string; hint: string;
    tasks: Array<{ jobId: string; action: string; target: string; openedAt: number }>;
    stale: number; staleTasks: Array<{ jobId: string; action: string; target: string; openedAt: number }>;
    emptyShells: EmptyShell[];
  }> => {
    if (!ledger) {
      // 账本未装载：保守不放行（宁可拒绝切换，也不在未知未完成数下切槽）
      return { drained: false, pending: -1, source: 'ledger-unavailable', hint: 'I4 账本未装载，无法确认排空状态，已阻止切换', tasks: [], stale: 0, staleTasks: [], emptyShells: [] }
    }
    await reconcileProvenFailedJobs()
    const list = await ledger.listIncomplete()
    const now = Date.now()
    const fresh = list.filter((x) => now - Number(x.openedAt) <= STALE_JOB_MS)
    const staleList = list.filter((x) => now - Number(x.openedAt) > STALE_JOB_MS)
    const { blocking, emptyShells } = await splitEmptyBackupShells(ledger, fresh, now) // issue#17
    const pending = blocking.length
    /* 明细截断到 10 条 + 前端展示 pending 总数：既说清卡在哪，又不让接口无限膨胀。 */
    const tasks = list.slice(0, 10).map((x) => ({
      jobId: String(x.jobId || ''),
      action: String(x.action || ''),
      target: typeof x.target === 'string' ? x.target : '',
      openedAt: Number(x.openedAt) || 0,
    }))
    const staleTasks = staleList.slice(0, 10).map((x) => ({
      jobId: String(x.jobId || ''),
      action: String(x.action || ''),
      target: typeof x.target === 'string' ? x.target : '',
      openedAt: Number(x.openedAt) || 0,
    }))
    return {
      drained: pending === 0,
      pending,
      tasks, // 保留在原窗口内（update-source.mjs §⑭ 源码断言读 1600 字符窗）
      stale: staleList.length,
      staleTasks,
      emptyShells,
      source: 'i4:listIncomplete',
      hint: drainHintText(pending, staleList.length, emptyShells.length),
    }
  }

  /** 健康快照：从控制层 statusSnapshot 折叠出「哪槽活着、目标槽是否健康」。 */
  const healthOf = async (targetSlot: string): Promise<{
    ok: boolean; targetSlot: string; targetHealthy: boolean;
    slots: Array<{ id: string; version: string | null; active: boolean; healthy: boolean; port: number | null }>;
    version: string | null; error?: string;
  }> => {
    const s = await controlCall('/control/status', { timeoutMs: CONTROL_FAST_MS })
    const raw = Array.isArray(s.slots) ? s.slots as Array<Record<string, unknown>> : []
    const slots = raw.map((x) => ({
      id: String(x.id ?? ''),
      version: typeof x.version === 'string' ? x.version : null,
      active: x.active === true,
      healthy: x.healthy === true,
      port: typeof x.port === 'number' ? x.port : null,
    }))
    const target = slots.find((x) => x.id === targetSlot)
    const targetHealthy = !!target && target.healthy
    return {
      ok: targetHealthy,
      targetSlot,
      targetHealthy,
      slots,
      version: typeof s.version === 'string' ? s.version : null,
      ...(targetHealthy ? {} : { error: `备槽 ${targetSlot} 未就绪或不健康，活动槽未受影响` }),
    }
  }

  /* ⑤ 观察窗口 watchdog 已迁至稳定层 control.mjs（P0-3）：
   * 旧实现的 observe() 注册在本插件（活动槽进程内），切槽成功后控制层 await stopSlot(oldSlot)
   * 会杀掉宿主，watchdog 随之消失，自动回退是空壳。现在由常驻控制层持有观察任务，
   * update.mjs 切槽请求带 observe:true，控制层在切换完成后启动窗口并自行回退。 */

  /* 当前状态：版本、是否蓝绿、更新源、最近一次检查/更新结果。 */
  svc.route('/privhub/api/update/status', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (!requireAdmin(req, res)) return
    const dep = await deploymentState()
    if (dep.deployment === 'unmanaged') {
      return json(res, 200, {
        ok: true, managed: false, deployment: 'unmanaged', current: appVersion(),
        reason: dep.reason, nextStep: dep.nextStep,
      })
    }
    try {
      const r = await controlCall('/control/update/status', { timeoutMs: CONTROL_FAST_MS })
      /* 控制层已带 deployment/reason/nextStep；以其为准（not-ready 也要如实下传）。 */
      const deployment = typeof r.deployment === 'string' ? r.deployment : dep.deployment
      json(res, 200, {
        ...r, ok: true, managed: true, current: r.current || appVersion(),
        deployment,
        reason: typeof r.reason === 'string' ? r.reason : dep.reason,
        nextStep: typeof r.nextStep === 'string' ? r.nextStep : dep.nextStep,
        observe: r.observe,
      })
    } catch (e) {
      /* 控制层短暂不可用（切换中）不应把管理页打成错误页：给出可解释 not-ready 状态。 */
      json(res, 200, {
        ok: true, managed: true, deployment: 'not-ready', current: appVersion(),
        controlReachable: false, reason: dep.reason, nextStep: dep.nextStep,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }, 'update-status')

  /* 切换前排空（G13 同源）：前端在「立即更新」前先取，未完成数≠0 时禁用按钮。 */
  svc.route('/privhub/api/update/drain', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (!requireAdmin(req, res)) return
    const dep = await deploymentState()
    if (dep.deployment !== 'ready') {
      return json(res, 200, {
        ok: false, managed: dep.managed, deployment: dep.deployment,
        reason: dep.reason, nextStep: dep.nextStep, error: dep.reason,
      })
    }
    try {
      json(res, 200, { ok: true, managed: true, deployment: 'ready', ...await drainState() })
    } catch (e) { fail(res, e) }
  }, 'update-drain')

  /* 备槽健康摘要：供前端在观察窗口实时显示六步进度。 */
  svc.route('/privhub/api/update/health', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (!requireAdmin(req, res)) return
    const dep = await deploymentState()
    if (dep.deployment !== 'ready') {
      return json(res, 200, {
        ok: false, managed: dep.managed, deployment: dep.deployment,
        reason: dep.reason, nextStep: dep.nextStep, error: dep.reason,
      })
    }
    try {
      const s = await controlCall('/control/status', { timeoutMs: CONTROL_FAST_MS })
      const raw = Array.isArray(s.slots) ? s.slots as Array<Record<string, unknown>> : []
      const activeSlot = raw.find((x) => x.active === true)
      const targetSlot = SLOT_IDS.find((id) => id !== String(activeSlot?.id ?? '')) || SLOT_IDS[0]
      json(res, 200, { ...await healthOf(targetSlot), ok: true, managed: true, targetSlot })
    } catch (e) { fail(res, e) }
  }, 'update-health')

  /* 检查更新：git 源要 clone，给足 15 分钟；HTTP 源通常秒级。 */
  svc.route('/privhub/api/update/check', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const u = requireAdmin(req, res)
    if (!u) return
    const body = await readJsonBody<Record<string, unknown>>(req, res)
    if (body === null) return
    if (!managed()) return json(res, 200, { ok: false, managed: false, error: managedState().reason })
    try {
      const r = await controlCall('/control/update/check', { method: 'POST', body: {}, timeoutMs: CONTROL_TIMEOUT_MS })
      audit(u.username, 'update_check', 'runtime', `candidate=${String(r.candidate || '')} newer=${String(r.newer)}`)
      json(res, 200, r)
    } catch (e) { fail(res, e) }
  }, 'update-check')

  /* 一键更新（蓝绿六步）：三态门禁→排空→判定备槽→代理控制层切换
   * （控制层内部完成「部署备槽→待命预热→切流前 storeCheck→健康检查→切 upstream」，
   *  并在切流后由稳定层持有观察窗口/异常回退；本插件不再前置健康门禁、不持有 watchdog）。 */
  svc.route('/privhub/api/update/apply', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const u = requireAdmin(req, res)
    if (!u) return
    const body = await readJsonBody<Record<string, unknown>>(req, res)
    if (body === null) return

    /* 三态门禁：not-ready 是可解释状态，放行更新会失败；绝不当直连模式放行门控。 */
    const dep = await deploymentState()
    if (dep.deployment !== 'ready') {
      return json(res, 409, {
        ok: false, managed: dep.managed, deployment: dep.deployment,
        code: dep.deployment === 'unmanaged' ? 'PRIVHUB_UNMANAGED' : 'PRIVHUB_DEPLOY_NOT_READY',
        reason: dep.reason, nextStep: dep.nextStep, error: dep.reason,
      })
    }

    let jobId: string | null = null
    try {
      /* ②→③ 先取控制层状态确定备槽（当前活动槽的 counterpart）。 */
      const st = await controlCall('/control/status', { timeoutMs: CONTROL_FAST_MS })
      const rawSlots = Array.isArray(st.slots) ? st.slots as Array<Record<string, unknown>> : []
      const activeSlot = rawSlots.find((x) => x.active === true)
      const targetSlot = String(body.slot ?? '') || SLOT_IDS.find((id) => id !== String(activeSlot?.id ?? '')) || SLOT_IDS[0]
      if (activeSlot && targetSlot === String(activeSlot.id)) {
        return json(res, 409, { ok: false, error: '目标槽就是当前活动槽，拒绝更新', code: 'PRIVHUB_BAD_SLOT' })
      }

      /* 切换前排空请求（运维篇三 + G13 P2-33）：新鲜未完成数≠0 不动活动槽。
       * 6.3（issue#13）：drainState 已叠加超时维度，僵尸不计入 pending；409 响应带 stale 明细供运维定位。 */
      const drain = await drainState()
      if (!drain.drained) {
        return json(res, 409, {
          ok: false, error: drain.hint, code: 'PRIVHUB_UPDATE_NOT_DRAINED',
          pending: drain.pending, drained: false, tasks: drain.tasks,
          stale: drain.stale, staleTasks: drain.staleTasks,
        })
      }

      /* 排空通过后才开真 job（真 id）——否则本次 job 会把自己算进未完成数造成自锁。 */
      jobId = await openJob(u.username)
      atom(jobId, 'update:target-selected', `active=${String(activeSlot?.id ?? '?')} target=${targetSlot}`)
      atom(jobId, 'update:drain-check', `drained=${drain.drained} pending=${drain.pending} stale=${drain.stale} source=${drain.source}`)

      /* ①④ 代理控制层启动 update.mjs apply（内含部署备槽→待命预热→storeCheck→切 upstream）。
       * 控制层立即返回 started，实际切换在后台；稳定层在切流后启动观察窗口。 */
      const r = await controlCall('/control/update/apply', { method: 'POST', body: { jobId }, timeoutMs: CONTROL_FAST_MS })
      atom(jobId, 'update:switch-issued', `started=${String(r.started)} pid=${String(r.pid ?? '')} target=${targetSlot}`)
      audit(u.username, 'update_apply', 'runtime', `started=${String(r.started)} pid=${String(r.pid || '')} target=${targetSlot}`)
      /* 后台 apply 的下载/组装/切换失败发生在本次 HTTP 响应之后，由稳定层回执驱动 job 收口。 */
      watchApplyJob(jobId)

      json(res, 200, {
        ...r, ok: true, managed: true, started: true, targetSlot, jobId,
        drain: { drained: true, pending: 0 },
        observeWindowMs: OBSERVE_WINDOW_MS,
        observeHost: 'stable-layer',
        sequence: ['deploy-standby', 'prewarm', 'store-check', 'drain-check', 'switch', 'observe(stable)', 'standby-old'],
      })
    } catch (e) {
      atom(jobId, 'update:apply-error', '', 'fail', e instanceof Error ? e.message : String(e))
      await finalizeJob(jobId ?? '', false, e instanceof Error ? e.message : String(e),
        (e as Error & { code?: string })?.code || null)
      fail(res, e)
    }
  }, 'update-apply')

  /* 更新源配置。 */
  svc.route('/privhub/api/update/config', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const u = requireAdmin(req, res)
    if (!u) return
    const body = await readJsonBody<Record<string, unknown>>(req, res)
    if (body === null) return
    if (!managed()) return json(res, 200, { ok: false, managed: false, error: managedState().reason })
    try {
      const r = await controlCall('/control/update/config', { method: 'POST', body, timeoutMs: CONTROL_FAST_MS })
      audit(u.username, 'update_config', 'runtime', `source=${String((body as Record<string, unknown>).source || '')}`)
      json(res, 200, r)
    } catch (e) { fail(res, e) }
  }, 'update-config')

  /* 人工回滚（失败切换 / 新版本异常时的出口）。同样异步：当前槽随后会被停掉。 */
  svc.route('/privhub/api/update/rollback', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const u = requireAdmin(req, res)
    if (!u) return
    const body = await readJsonBody<Record<string, unknown>>(req, res)
    if (body === null) return
    if (!managed()) return json(res, 200, { ok: false, managed: false, error: managedState().reason })
    const jobId = await openJob(u.username)
    try {
      const r = await controlCall('/control/update/rollback', { method: 'POST', body: { jobId }, timeoutMs: CONTROL_FAST_MS })
      atom(jobId, 'update:manual-rollback', `started=${String(r.started)} pid=${String(r.pid ?? '')}`)
      audit(u.username, 'update_rollback', 'runtime', `started=${String(r.started)} pid=${String(r.pid || '')}`)
      watchApplyJob(jobId)
      json(res, 200, r)
    } catch (e) {
      atom(jobId, 'update:manual-rollback-error', '', 'fail', e instanceof Error ? e.message : String(e))
      await finalizeJob(jobId ?? '', false, e instanceof Error ? e.message : String(e),
        (e as Error & { code?: string })?.code || null)
      fail(res, e)
    }
  }, 'update-rollback')

  /* 「关于」：给设置面板用的一站式版本说明（仅管理员）。 */
  svc.route('/privhub/api/update/about', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (!requireAdmin(req, res)) return

    const current = appVersion()
    const about: Record<string, unknown> = {
      ok: true,
      current,
      managed: managed(),
      deployment: managed() ? '蓝绿双槽（blue-green）' : '单进程直连',
      slots: [] as Array<Record<string, unknown>>,
      note: '',
      switchedAt: null,
      history: [] as Array<Record<string, unknown>>,
    }

    /* active.json 正本：按「实例根」找（蓝绿下槽进程 codeRoot 是 release 目录）。
     * A12：只有蓝绿部署（managed）才读它。直连模式下残留的 active.json 是历史文件，
     * 无条件读会把 slots/note/history/activeSlot 填成上一次蓝绿的旧状态，与 /update/status
     * 的「单进程直连 / 3.7.0」口径互相打架；非蓝绿时保持上面初始化的空值即可。 */
    if (managed()) try {
      const candidates = [
        process.env.PRIVHUB_DATA_ROOT, process.env.PRIVHUB_ROOT,
        resolve(codeRoot(), '..'), resolve(codeRoot(), '..', '..'), codeRoot(),
      ].filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      let a: Record<string, unknown> | null = null
      for (const root of candidates) {
        const f = join(root, 'config', 'active.json')
        try {
          if (!existsSync(f)) continue
          a = JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>
          break
        } catch { /* 换个候选继续找 */ }
      }
      if (a === null) throw new Error('active.json 未找到')
      about.activeVersion = typeof a.version === 'string' ? a.version : null
      about.activeSlot = typeof a.slot === 'string' ? a.slot : null
      about.switchedAt = typeof a.switchedAt === 'string' ? a.switchedAt : null
      about.note = typeof a.currentNote === 'string' ? a.currentNote : ''
      const sv = a.slotVersions && typeof a.slotVersions === 'object' ? a.slotVersions as Record<string, unknown> : {}
      const readVer = (id: string): string | null => (typeof sv[id] === 'string' ? sv[id] as string : null)
      about.slots = SLOT_IDS.map((id) => ({
        id, version: readVer(id), active: a.slot === id,
      }))
      const prev = a.previous && typeof a.previous === 'object' ? a.previous as Record<string, unknown> : null
      const hist: Array<Record<string, unknown>> = []
      if (typeof a.version === 'string') {
        hist.push({ version: a.version, slot: a.slot ?? null, at: a.switchedAt ?? null, current: true })
      }
      if (prev && typeof prev.version === 'string' && prev.version !== a.version) {
        hist.push({ version: prev.version, slot: prev.slot ?? null, at: prev.switchedAt ?? null, current: false })
      }
      about.history = hist
    } catch { /* active.json 缺失/损坏：非蓝绿部署下属正常，保持空 */ }

    /* 控制层可达时补「槽是否健康」——失败不影响关于页。 */
    if (managed()) {
      try {
        const s = await controlCall('/control/update/status', { timeoutMs: CONTROL_FAST_MS }) as Record<string, unknown>
        about.controlReachable = true
        if (typeof s.version === 'string' && s.version !== '') about.current = s.version
        if (Array.isArray(s.slots)) {
          about.slots = (s.slots as Array<Record<string, unknown>>).map((x) => ({
            id: x.id, version: x.version ?? null, active: x.active === true,
            healthy: x.healthy === true, port: x.port ?? null,
          }))
        }
        if (typeof s.currentVersion === 'string' && s.currentVersion !== '') about.current = s.currentVersion
      } catch {
        about.controlReachable = false
      }
    }
    json(res, 200, about)
  }, 'update-about')

  /* 槽重启（含成功切槽后旧槽被停机）后补收口：稳定层回执仍在，不丢终态。 */
  void reconcileProvenFailedJobs()
}
