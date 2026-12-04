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
 * 零相对 import：只 node:* 与 @deepseek-ai/cordis 类型；json/readJsonBody 就地实现，
 * 不再 import ../../privhub-core/src/index（零跨插件相对路径）。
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

export const name = 'privhub-update'
export const inject = ['privhub', 'audit', 'cap']

const CONTROL_TIMEOUT_MS = 16 * 60 * 1000
const CONTROL_FAST_MS = 15_000
/** 观察窗口默认 10 分钟（运维篇三 §三⑤）；每 5s 探一次健康。 */
const OBSERVE_WINDOW_MS = 10 * 60 * 1000
const OBSERVE_POLL_MS = 5_000
/** 连续多少次不健康才判定异常回滚（避免单次抖动误回滚）。 */
const OBSERVE_FAIL_STREAK = 3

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

function controlToken(): string {
  return process.env.PRIVHUB_CONTROL_TOKEN?.trim() || ''
}

function managed(): boolean {
  return controlToken() !== ''
}

/** 控制层状态：运行中、蓝绿部署、有令牌。直连模式为 false。 */
function managedState(): { managed: boolean; reason?: string } {
  if (managed()) return { managed: true }
  return {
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

  /* ---------- I4 原子记账助手：有账本就 jobOpen/jobAtom/jobClose，没有就静默降级（不阻断更新） ---------- */
  const jobIdOf = (): string => `redeploy-${new Date().toISOString().slice(0, 10)}`
  const atom = (jobId: string | null, action: string, detail: string, status: 'ok' | 'fail' = 'ok', error?: string): void => {
    if (!ledger || !jobId) return
    void ledger.jobAtom(jobId, {
      action,
      target: 'runtime',
      detail,
      status,
      ...(error ? { error } : {}),
    }).catch(() => null)
  }
  const openJob = (actor: string): string | null => {
    if (!ledger) return null
    const id = jobIdOf()
    void ledger.jobOpen({ actor, action: 'update:redeploy', target: 'runtime', detail: 'G11 蓝绿六步' })
      .then(() => atom(id, 'update:job-open', `jobId=${id}`))
      .catch(() => null)
    return id
  }
  const closeJob = (jobId: string | null, status: 'done' | 'failed' | 'cancelled', error?: string): void => {
    if (!ledger || !jobId) return
    void ledger.jobClose(jobId, { status, ...(error ? { error } : {}) }).catch(() => null)
  }

  /** 切换前排空：与 G13 /status/drain 同源（I4.listIncomplete），未完成数=0 才放行。 */
  const drainState = async (): Promise<{ drained: boolean; pending: number; source: string; hint: string }> => {
    if (!ledger) {
      // 账本未装载：保守不放行（宁可拒绝切换，也不在未知未完成数下切槽）
      return { drained: false, pending: -1, source: 'ledger-unavailable', hint: 'I4 账本未装载，无法确认排空状态，已阻止切换' }
    }
    const list = await ledger.listIncomplete()
    const pending = list.length
    return {
      drained: pending === 0,
      pending,
      source: 'i4:listIncomplete',
      hint: pending === 0 ? '无未完成任务，可继续蓝绿切换' : `仍有 ${pending} 个未完成任务，请等待完成或逐任务重试后再切换`,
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

  /** ⑤ 观察窗口 watchdog：apply 启动后独立跑（不阻塞管理请求），异常自动回滚。 */
  const observe = (opts: {
    jobId: string | null; actor: string; targetSlot: string; expectedVersion: string | null;
    onDone?: () => void;
  }): void => {
    const { jobId, actor, targetSlot, expectedVersion } = opts
    atom(jobId, 'update:observe-begin', `slot=${targetSlot} windowMs=${OBSERVE_WINDOW_MS} expected=${expectedVersion ?? '?'}`)
    const deadline = Date.now() + OBSERVE_WINDOW_MS
    let failStreak = 0
    const tick = async (): Promise<void> => {
      if (Date.now() >= deadline) {
        atom(jobId, 'update:observe-ok', `slot=${targetSlot} 观察窗口正常结束`)
        closeJob(jobId, 'done')
        opts.onDone?.()
        return
      }
      try {
        const h = await healthOf(targetSlot)
        if (h.ok) { failStreak = 0 }
        else { failStreak += 1 }
        if (failStreak >= OBSERVE_FAIL_STREAK) {
          atom(jobId, 'update:observe-fail', `slot=${targetSlot} 连续 ${failStreak} 次不健康`, 'fail', h.error)
          audit(actor, 'update_observe_rollback', 'runtime', `slot=${targetSlot} streak=${failStreak} reason=${h.error ?? ''}`)
          try {
            const r = await controlCall('/control/update/rollback', { method: 'POST', body: {}, timeoutMs: CONTROL_FAST_MS })
            atom(jobId, 'update:auto-rollback', `started=${String(r.started)} pid=${String(r.pid ?? '')}`)
          } catch (e) {
            atom(jobId, 'update:auto-rollback-error', '', 'fail', e instanceof Error ? e.message : String(e))
          }
          closeJob(jobId, 'failed', '观察窗口异常，已触发自动回滚')
          opts.onDone?.()
          return
        }
      } catch (e) {
        failStreak += 1
        atom(jobId, 'update:observe-probe-error', `streak=${failStreak}`, 'fail', e instanceof Error ? e.message : String(e))
      }
      setTimeout(() => { void tick() }, OBSERVE_POLL_MS)
    }
    void tick()
  }

  /* 当前状态：版本、是否蓝绿、更新源、最近一次检查/更新结果。 */
  svc.route('/privhub/api/update/status', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (!requireAdmin(req, res)) return
    const state = managedState()
    if (!state.managed) {
      return json(res, 200, {
        ok: true, managed: false, current: appVersion(), reason: state.reason,
      })
    }
    try {
      const r = await controlCall('/control/update/status', { timeoutMs: CONTROL_FAST_MS })
      json(res, 200, { ...r, ok: true, managed: true, current: r.current || appVersion() })
    } catch (e) {
      /* 控制层短暂不可用（切换中）不应把管理页打成错误页：给出可解释状态。 */
      json(res, 200, {
        ok: true, managed: true, current: appVersion(), controlReachable: false,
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
    if (!managed()) return json(res, 200, { ok: false, managed: false, error: managedState().reason })
    try {
      json(res, 200, { ok: true, managed: true, ...await drainState() })
    } catch (e) { fail(res, e) }
  }, 'update-drain')

  /* 备槽健康摘要：供前端在观察窗口实时显示六步进度。 */
  svc.route('/privhub/api/update/health', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (!requireAdmin(req, res)) return
    if (!managed()) return json(res, 200, { ok: false, managed: false, error: managedState().reason })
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

  /* 一键更新（蓝绿六步）：先排空→判定备槽→健康检查（不过不动活动槽）→
   * 代理控制层切换（F3 基础件执行 upstream+reload）→开观察窗口（异常自动回滚）。 */
  svc.route('/privhub/api/update/apply', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const u = requireAdmin(req, res)
    if (!u) return
    const body = await readJsonBody<Record<string, unknown>>(req, res)
    if (body === null) return
    if (!managed()) return json(res, 200, { ok: false, managed: false, error: managedState().reason })
    const jobId = openJob(u.username)
    try {
      /* ②→③ 前后先取控制层状态，确定备槽（当前活动槽的 counterpart）。 */
      const st = await controlCall('/control/status', { timeoutMs: CONTROL_FAST_MS })
      const rawSlots = Array.isArray(st.slots) ? st.slots as Array<Record<string, unknown>> : []
      const activeSlot = rawSlots.find((x) => x.active === true)
      const targetSlot = String(body.slot ?? '') || SLOT_IDS.find((id) => id !== String(activeSlot?.id ?? '')) || SLOT_IDS[0]
      if (activeSlot && targetSlot === String(activeSlot.id)) {
        atom(jobId, 'update:apply-reject-active', `slot=${targetSlot}`, 'fail', '目标槽就是当前活动槽')
        closeJob(jobId, 'failed', '目标槽就是当前活动槽')
        return json(res, 409, { ok: false, error: '目标槽就是当前活动槽，拒绝更新', code: 'PRIVHUB_BAD_SLOT' })
      }
      atom(jobId, 'update:target-selected', `active=${String(activeSlot?.id ?? '?')} target=${targetSlot}`)

      /* 切换前排空请求（运维篇三 + G13 P2-33）：未完成数≠0 不动活动槽。 */
      const drain = await drainState()
      atom(jobId, 'update:drain-check', `drained=${drain.drained} pending=${drain.pending} source=${drain.source}`, drain.drained ? 'ok' : 'fail', drain.drained ? undefined : drain.hint)
      if (!drain.drained) {
        closeJob(jobId, 'cancelled', drain.hint)
        return json(res, 409, {
          ok: false, error: drain.hint, code: 'PRIVHUB_UPDATE_NOT_DRAINED',
          pending: drain.pending, drained: false,
        })
      }

      /* ③ 健康检查（切流前）：备槽必须 healthy。不过只报错、活动槽完全不动。 */
      const h = await healthOf(targetSlot)
      atom(jobId, 'update:pre-switch-health', JSON.stringify({ targetSlot, targetHealthy: h.targetHealthy, version: h.version }), h.ok ? 'ok' : 'fail', h.ok ? undefined : h.error)
      if (!h.ok) {
        closeJob(jobId, 'failed', h.error)
        return json(res, 409, {
          ok: false, error: h.error || `备槽 ${targetSlot} 健康检查未通过`, code: 'PRIVHUB_UPDATE_UNHEALTHY',
          health: h,
        })
      }

      /* ①④ 代理控制层启动 update.mjs apply（内含部署备槽→预热→F3 切 upstream）。
       * 控制层立即返回 started，实际切换在后台；watchdog 接着盯观察窗口。 */
      const r = await controlCall('/control/update/apply', { method: 'POST', body: {}, timeoutMs: CONTROL_FAST_MS })
      atom(jobId, 'update:switch-issued', `started=${String(r.started)} pid=${String(r.pid ?? '')} target=${targetSlot}`)
      audit(u.username, 'update_apply', 'runtime', `started=${String(r.started)} pid=${String(r.pid || '')} target=${targetSlot}`)

      /* ⑤ 观察窗口：独立 watchdog，异常自动回滚并记原子；正常结束记 ok。 */
      observe({ jobId, actor: u.username, targetSlot, expectedVersion: h.version })

      json(res, 200, {
        ...r, ok: true, managed: true, started: true, targetSlot, jobId,
        drain: { drained: true, pending: 0 },
        observeWindowMs: OBSERVE_WINDOW_MS,
        sequence: ['deploy-standby', 'health-check', 'drain-check', 'switch', 'observe', 'standby-old'],
      })
    } catch (e) {
      atom(jobId, 'update:apply-error', '', 'fail', e instanceof Error ? e.message : String(e))
      closeJob(jobId, 'failed', e instanceof Error ? e.message : String(e))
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
    const jobId = openJob(u.username)
    try {
      const r = await controlCall('/control/update/rollback', { method: 'POST', body: {}, timeoutMs: CONTROL_FAST_MS })
      atom(jobId, 'update:manual-rollback', `started=${String(r.started)} pid=${String(r.pid ?? '')}`)
      audit(u.username, 'update_rollback', 'runtime', `started=${String(r.started)} pid=${String(r.pid || '')}`)
      json(res, 200, r)
    } catch (e) {
      atom(jobId, 'update:manual-rollback-error', '', 'fail', e instanceof Error ? e.message : String(e))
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
}
