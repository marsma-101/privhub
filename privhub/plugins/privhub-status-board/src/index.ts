/**
 * privhub-status-board —— G13 状态看板（后端只读查询面）
 *
 * 蓝图依据：修订批次1 P1-5（G13 改读 I4）+ P2-32（重启改重试）+ 运维篇三（蓝绿前排空请求）。
 *
 * 数据契约（**只读投影，不另存一份进度**）：
 *   · 任务进度、原子状态、未完成清单、失败重放计划一律来自 I4（ctx.ledger）：
 *       ledger.progress(jobId) / ledger.listIncomplete() / ledger.replayPlan(jobId)
 *   · job_id = G7/G1 等编排任务产生的关联键，**本插件只把它当 key 查 I4，
 *     绝不直接调用任何 G7/G1/G* 编排插件**（蓝图 P1-5 明令）。
 *
 * HTTP 面（全部 adminOnly，三级权限映射：状态看板属 🔴系统级，仅超管 sys_admin）：
 *   GET /privhub/api/status/jobs            未完成/失败任务列表（来源 listIncomplete + progress）
 *   GET /privhub/api/status/progress?job_id= 单个任务进度（来源 progress）
 *   GET /privhub/api/status/replay?job_id=   失败任务重放计划（来源 replayPlan）
 *   GET /privhub/api/status/health           账本健康摘要（来源 ledger.stats）
 *   GET /privhub/api/status/drain            蓝绿切换前的「排空请求」状态（新鲜未完成数=0 才允许；超时僵尸单列告警）
 *   POST /privhub/api/status/retry           {job_id} 逐任务「重试」：登记重试请求 + emit job:retry-requested
 *   POST /privhub/api/status/close           {job_id,reason?} 人工收口超时僵尸或 0 原子空壳（仅 sys_admin + 仅 running）
 *
 * 「重试」语义（P2-32：逐任务重试，不是重启整个服务）：
 *   · 本插件**不执行**任务本身（那是 G7/G1 编排的事）。它只做两件事：
 *       ① I4 记一条 status:retry-requested 流水（可追溯谁在什么时间请求重试哪个 job）
 *       ② emit 'job:retry-requested' 事件（job_id 仅作载荷关联键），由真正的编排方订阅执行
 *   · 前端调用前先取 replayPlan，界面展示将从第几个原子续跑；replayable=false 时按钮禁用。
 *
 * 相对 import 只取 **叶子模块** `privhub-core/src/roles`（角色判定单一来源，零 IO）；
 * I4 账本用 ctx.reflect 最小面探测，不 import 插件实现。
 *
 * @module privhub-status-board
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'privhub-status-board'
export const inject = ['privhubAuth', 'webServer', 'eventBus']

/* 6.3（issue#13）· 蓝图 §6.3：僵尸任务超时阈值。running 且 openedAt 超此值视为僵尸，
 * 不再计入排空阻塞（只告警），避免十几天的旧任务永久卡住蓝绿切换。正常任务零变化。 */
const STALE_JOB_MS = 24 * 3600 * 1000

/* issue#17（蓝图 bp-3D §6.3）：backup:run 0 原子空壳的短宽限期。
 * 空壳 = running + total=0 + atoms=[] + 超过宽限期；它没有任何可续跑原子，
 * 不计入 drain 阻塞并允许管理员在 24h 前手动收口。宽限期内的在途任务零变化。 */
const EMPTY_SHELL_GRACE_MS = 5 * 60 * 1000
const EMPTY_SHELL_ACTION = 'backup:run'
const isEmptyShell = (p: {
  status: string; action?: string; total: number; atoms?: unknown[]; openedAt?: number
} | null, now: number): boolean => !!p
  && p.status === 'running'
  && p.action === EMPTY_SHELL_ACTION
  && p.total === 0
  && (!p.atoms || p.atoms.length === 0)
  && now - Number(p.openedAt ?? 0) > EMPTY_SHELL_GRACE_MS

/* ============ 底座最小契约（结构化探测，不 import 其它插件实现） ============ */

interface AuthLike {
  requireUser(req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null
}

interface WebServerLike {
  register(opts: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }, label?: string): () => void
}

/** I4 账本的最小面（只取 G13 需要的三个查询 + stats + entry）。 */
interface LedgerLike {
  progress(jobId: string): Promise<{
    jobId: string
    status: 'running' | 'done' | 'failed' | 'cancelled'
    action?: string
    target?: string
    actor?: string
    openedAt?: number
    closedAt?: number
    error?: string
    total: number
    ok: number
    failed: number
    atoms: Array<{ id: string; at: number; action: string; target?: string; detail?: string; status: 'ok' | 'fail'; error?: string }>
  } | null>
  listIncomplete(): Promise<Array<{ jobId: string; openedAt: number; actor: string; action: string; target?: string; detail?: string }>>
  replayPlan(jobId: string): Promise<{
    jobId: string
    status: 'running' | 'done' | 'failed' | 'cancelled'
    replayable: boolean
    reason?: string
    resumeFrom?: number
    steps: Array<{ seq: number; at: number; action: string; target?: string; detail?: string; status: 'ok' | 'fail'; error?: string }>
  } | null>
  stats(): Promise<{ healthy: boolean; jobs?: { open: number; closed: number; incomplete: number } }>
  entry(e: { actor?: string; action: string; target?: string; detail?: string }): Promise<unknown>
  query?(filter: { action?: string; target?: string; limit?: number }): Promise<Array<{
    action?: string; target?: string; detail?: string; at?: number; user?: string; actor?: string
  }>>
  /** issue#18：已收口失败任务清单（只读 I4 内存索引，供看板呈现失败原因）。 */
  failedJobList?(limit?: number): Promise<Array<{
    jobId: string; action?: string; target?: string; actor?: string
    openedAt?: number; closedAt?: number; error?: string
    total: number; ok: number; failed: number
  }>>
  /** 6.3（issue#13）：人工收口僵尸任务（管理员手动 close 出口）。 */
  jobClose?(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/* 角色强弱取 core 单一来源（两套值域并列兼容）；就地 import 叶子模块，不引 Service。 */
import { roleAtLeast } from '../../privhub-core/src/roles'

/** 从 ctx.reflect 探测 I4（与 svc-crypto 同款口径：拿不到就是不可用，不报装配错）。 */
function ledgerOf(ctx: Context): LedgerLike | null {
  const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
  const v = r?.get?.('ledger', false) as LedgerLike | undefined
  if (!v || typeof v.progress !== 'function' || typeof v.listIncomplete !== 'function') return null
  return v
}

export function apply(ctx: Context): void {
  /* 服务一律走 ctx.reflect.get 取（与 svc-crypto 同款口径：零 import、装配期可
   * 探测、未装载不报装配错）。I4 的 ctx.ledger 别名同理。 */
  const reflect = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
  const auth = reflect?.get?.('privhubAuth', false) as AuthLike
  const webServer = reflect?.get?.('webServer', false) as WebServerLike
  const ledger = ledgerOf(ctx)
  const eventBus = reflect?.get?.('eventBus', false) as {
    declareEmit?: (name: string, plugin: string, desc?: string) => void
  } | undefined

  /* G13 请求「重试」的事件：编排方（G7/G1）订阅后按 job_id 自行决定续跑。
   * job_id 只是关联键 —— 本插件 emit 后不等待任何编排结果，进度仍回读 I4。 */
  eventBus?.declareEmit?.('job:retry-requested', 'privhub-status-board', 'G13 状态看板逐任务重试请求（job_id 关联键）')

  /** 系统管理员准入（2026-12-03 三级权限映射表：状态看板属 🔴系统级，仅超管）。
   * 此前门槛是 project_admin（管理员也能进），与「系统相关功能只归超管」冲突。 */
  const adminOnly = (req: IncomingMessage, res: ServerResponse): { username: string } | null => {
    const u = auth.requireUser(req, res)
    if (!u) return null
    if (!roleAtLeast(u.role, 'sys_admin')) {
      json(res, 403, { ok: false, error: '仅系统管理员' })
      return null
    }
    return u
  }

  /* 维护态写隔离统一走 core 的 PrivHubStore.route（bp-ops.md:154-155 P0-08 打回点）：
   * 此前本插件自建 route() 直调 webServer.register，绕过 core 的 frozen/maintenance 闸门，
   * 使 /status/retry 与 /status/close 在恢复维护窗口仍可写账本。core 不可用时按同口径
   * 就地返回 503 PRIVHUB_MAINTENANCE，不留旁路。 */
  const privhub = reflect?.get?.('privhub', false) as {
    route?: (path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string) => void
    maintenance?: { active: boolean }
  } | undefined
  const route = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label: string): void => {
    if (typeof privhub?.route === 'function') {
      privhub.route(path, handler, label)
      return
    }
    ctx.effect(() => {
      webServer.register({ kind: 'exact', path, handler: (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase()
        if (privhub?.maintenance?.active && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
          json(res, 503, {
            ok: false,
            code: 'PRIVHUB_MAINTENANCE',
            error: '系统处于恢复维护窗口，已隔离用户写操作，请稍后重试',
          })
          return
        }
        return handler(req, res)
      } }, label)
      return () => { /* webServer 按 effect 生命周期回收 exact 路由 */ }
    }, label)
  }

  /** 账本不可用时的统一应答：界面显示明确原因，不拿空数组冒充「没有任务」。 */
  const noLedger = (res: ServerResponse): void => {
    json(res, 503, { ok: false, error: 'I4 日志账本未装载（ctx.ledger 不可用），状态看板无法读取任务进度' })
  }

  /* ---------- 未完成/失败任务列表 ----------
   * 来源：I4.listIncomplete()（未完成任务永不归档）→ 逐个 progress() 折叠进度与状态。
   * 注意「失败但未 close」与「失败已 close」都要能看到：
   *   · 未 close 的失败：listIncomplete 命中（jobs 无 close 条）
   *   · 已 close 的失败：listIncomplete 不命中，但 atoms 里有 fail —— 由前端「只看失败」
   *     切换时通过 /status/replay?job_id= 单独查看（listIncomplete 不含它）。
   * 首屏按未完成清单给全貌，这正是蓝绿切换前的排空依据。 */
  route('/privhub/api/status/jobs', async (req, res) => {
    if (!adminOnly(req, res)) return
    if (!ledger) return noLedger(res)
    try {
      const incomplete = await ledger.listIncomplete()
      /* A11（性能）：progress(jobId) 每次都把整本 I4 原子账本（实测 3845 条）读一遍再过滤，
       * 原先对 100 个未完成任务逐个 await ⇒ 100 次全量读 ⇒ >60s 超时。这里做两件事：
       *   ① 分页：默认只取前 20 条（最多 200），total 回带未完成总数，前端不拿到的可翻页/点单条进度；
       *   ② 页内并发：Promise.all 让这 20 次读并行，而不是串行累加。
       * incomplete（未完成总数）与 jobs[] 的 9 个字段口径一字不变；ctx.ledger 本体与
       * /status/drain、/status/retry 都没碰。 */
      const url = new URL(req.url ?? '/', 'http://x')
      const rawLimit = Number(url.searchParams.get('limit') ?? '20')
      const rawOffset = Number(url.searchParams.get('offset') ?? '0')
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 20
      const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
      const page = incomplete.slice(offset, offset + limit)
      const jobs: Array<{
        jobId: string; action: string; target: string; actor: string; openedAt: number
        status: string; total: number; ok: number; failed: number; error: string
      }> = await Promise.all(page.map(async (it) => {
        const p = await ledger.progress(it.jobId)
        return {
          jobId: it.jobId,
          // job_id 仅是关联键：action/target 直接来自 I4 的开记录，不调 G7/G1
          action: it.action,
          target: it.target ?? '',
          actor: it.actor,
          openedAt: it.openedAt,
          status: p ? p.status : 'running',
          total: p ? p.total : 0,
          ok: p ? p.ok : 0,
          failed: p ? p.failed : 0,
          error: p?.error ?? '',
        }
      }))
      /* issue#18：已收口失败任务与 g8:* 告警作为**附加字段**透出，
       * 让状态看板把失败原因与告警显示出来；jobs/incomplete/total/note 原口径一字不变。 */
      const failedJobs = ledger.failedJobList ? await ledger.failedJobList(20) : []
      const auditEntries = ledger.query ? await ledger.query({ limit: 200 }) : []
      const alerts = auditEntries
        .filter((e) => /^(g8:|backup:engine-not-ready|backup:orphan-closed)/.test(String(e.action ?? '')))
        .slice(0, 20)
      json(res, 200, {
        ok: true,
        jobs,
        failedJobs,
        alerts,
        incomplete: incomplete.length,
        total: incomplete.length,
        limit,
        offset,
        note: '进度来自 I4.progress(job_id)；job_id 为编排任务关联键，仅供关联读取。本页 ' + jobs.length + '/' + incomplete.length + ' 条（limit=' + limit + ' offset=' + offset + '）。',
      })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '读取任务列表失败' })
    }
  }, 'status-jobs')

  /* ---------- 单任务进度 ---------- */
  route('/privhub/api/status/progress', async (req, res) => {
    if (!adminOnly(req, res)) return
    if (!ledger) return noLedger(res)
    const jobId = new URL(req.url ?? '/', 'http://x').searchParams.get('job_id') || ''
    if (!jobId) return json(res, 400, { ok: false, error: '缺少 job_id' })
    try {
      const p = await ledger.progress(jobId)
      if (!p) return json(res, 404, { ok: false, error: '任务不存在（job_id 无对应 I4 记录）' })
      json(res, 200, { ok: true, progress: p })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '读取任务进度失败' })
    }
  }, 'status-progress')

  /* ---------- 失败任务重放计划 ---------- */
  route('/privhub/api/status/replay', async (req, res) => {
    if (!adminOnly(req, res)) return
    if (!ledger) return noLedger(res)
    const jobId = new URL(req.url ?? '/', 'http://x').searchParams.get('job_id') || ''
    if (!jobId) return json(res, 400, { ok: false, error: '缺少 job_id' })
    try {
      const plan = await ledger.replayPlan(jobId)
      if (!plan) return json(res, 404, { ok: false, error: '任务不存在（job_id 无对应 I4 记录）' })
      json(res, 200, { ok: true, plan })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '读取重放计划失败' })
    }
  }, 'status-replay')

  /* ---------- 账本健康摘要（给状态页顶部一张卡） ---------- */
  route('/privhub/api/status/health', async (req, res) => {
    if (!adminOnly(req, res)) return
    if (!ledger) return noLedger(res)
    try {
      const s = await ledger.stats()
      json(res, 200, { ok: true, healthy: !!s.healthy, jobs: s.jobs ?? null })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '读取账本状态失败' })
    }
  }, 'status-health')

  /* ---------- 蓝绿切换前的「排空请求」步骤（运维篇三 P2-33） ----------
   * 返回是否可以安全切换：未完成数 = 0 才允许。这里只读，不替 G11 做切换决策。
   * 6.3（issue#13）：叠加超时维度——openedAt 超 24h 的 running 视为僵尸，不计入
   * 阻塞（pending 只数新鲜任务），单列 stale/staleJobs 告警 + 指引用人工 close 出口。
   * 健康任务判定零变化：无僵尸时 pending/drained 与原口径完全一致。 */
  route('/privhub/api/status/drain', async (req, res) => {
    if (!adminOnly(req, res)) return
    if (!ledger) return noLedger(res)
    try {
      const list = await ledger.listIncomplete()
      const now = Date.now()
      const fresh = list.filter((x) => now - Number(x.openedAt) <= STALE_JOB_MS)
      const stale = list.filter((x) => now - Number(x.openedAt) > STALE_JOB_MS)
      const staleJobs = stale.slice(0, 20).map((x) => ({
        jobId: x.jobId, action: x.action, target: x.target ?? '',
        openedAt: x.openedAt, ageHours: Math.round((now - Number(x.openedAt)) / 3600000),
      }))
      /* issue#17：0 原子空壳不阻塞排空；progress 读不到时保守计入阻塞，不放宽健康门禁。 */
      const progressList = await Promise.all(fresh.map(async (x) => {
        try { return await ledger.progress(x.jobId) } catch { return null }
      }))
      const emptyShells = fresh.filter((x, i) => isEmptyShell(progressList[i], now)).map((x) => ({
        jobId: x.jobId, action: x.action, target: x.target ?? '',
        openedAt: x.openedAt, ageMinutes: Math.round((now - Number(x.openedAt)) / 60000),
      }))
      const emptyIds = new Set(emptyShells.map((x) => x.jobId))
      const blocking = fresh.filter((x) => !emptyIds.has(x.jobId))
      /* issue#18 小白 REVISE：提示条与顶部「未完成任务」卡片口径一致、全大白话，
       * 不甩裸接口路径，直接告诉管理员点界面上哪个按钮。 */
      const baseHint = blocking.length === 0 && stale.length === 0
        ? (emptyShells.length
            ? '当前没有挡住切换的任务，可以继续蓝绿切换；账本里还有 ' + emptyShells.length + ' 个 0 原子空跑任务（超过 ' + Math.round(EMPTY_SHELL_GRACE_MS / 60000) + ' 分钟，没有任何可续跑步骤），管理员在下方点「人工收口空跑」即可收口。'
            : '无未完成任务，可继续蓝绿切换')
        : blocking.length > 0
          ? '仍有 ' + blocking.length + ' 个未完成任务挡住切换' + (stale.length ? '，另有 ' + stale.length + ' 个超时僵尸任务' : '') + '，请等待完成或逐任务重试后再切换'
          : '没有挡住切换的任务，但有 ' + stale.length + ' 个超时僵尸任务（超过 24 小时）占用账本；管理员在下方点「人工收口僵尸」即可收口'
      json(res, 200, {
        ok: true,
        drained: blocking.length === 0,
        pending: blocking.length,
        emptyShells,
        emptyShellCount: emptyShells.length,
        emptyShellGraceMs: EMPTY_SHELL_GRACE_MS,
        stale: stale.length,
        staleJobs,
        thresholdsMs: STALE_JOB_MS,
        hint: baseHint,
      })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '读取排空状态失败' })
    }
  }, 'status-drain')

  /* ---------- 逐任务「重启」（bp-3C §3.1 P1-07：重跑已收口为失败的任务链） ----------
   * 仅系统管理员 + 二次确认 + 进行中幂等 + 同一任务链最多 3 次（达上限标「需人工处置」）；
   * 记账 + 发事件，不直接调用 G7/G1（蓝图：job_id 仅关联键，也不重启服务进程）。 */
  const MAX_RESTARTS = 3
  const restartInFlight = new Set<string>()
  const restartCount = async (jobId: string): Promise<number> => {
    try {
      const rows = await ledger?.query?.({ action: 'status:retry-requested', target: jobId, limit: 1000 })
      return Array.isArray(rows) ? rows.filter((r) => r.target === jobId && r.action === 'status:retry-requested').length : 0
    } catch { return 0 }
  }
  route('/privhub/api/status/retry', async (req, res) => {
    const u = adminOnly(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    if (!ledger) return noLedger(res)
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> } catch {
      return json(res, 400, { ok: false, error: 'invalid json' })
    }
    const jobId = String(body.job_id ?? '').trim()
    if (!jobId) return json(res, 400, { ok: false, error: '缺少 job_id' })
    if (body.confirm !== true) {
      return json(res, 400, { ok: false, error: '重跑失败任务链须系统管理员二次确认（confirm=true）' })
    }
    if (restartInFlight.has(jobId)) return json(res, 409, { ok: false, error: '重启进行中', code: 'PRIVHUB_RESTART_IN_PROGRESS' })
    try {
      const plan = await ledger.replayPlan(jobId)
      if (!plan) return json(res, 404, { ok: false, error: '任务不存在（job_id 无对应 I4 记录）' })
      if (!plan.replayable || plan.status !== 'failed') {
        return json(res, 409, { ok: false, error: plan.reason ?? '该任务不可重启（仅已收口为失败的任务链可重跑）' })
      }
      const used = await restartCount(jobId)
      if (used >= MAX_RESTARTS) {
        return json(res, 409, {
          ok: false, code: 'PRIVHUB_RESTART_LIMIT',
          error: '需人工处置：同一任务链最多重启 ' + MAX_RESTARTS + ' 次（已用 ' + used + ' 次），转对账人工确认',
          restartCount: used, restartLimit: MAX_RESTARTS, manualRequired: true,
        })
      }
      restartInFlight.add(jobId)
      try {
        await ledger.entry({
          actor: u.username,
          action: 'status:retry-requested',
          target: jobId,
          detail: JSON.stringify({ resumeFrom: plan.resumeFrom ?? 1, steps: plan.steps.length, restartNo: used + 1, confirm: true }),
        })
        const emit = ctx.emit as unknown as (name: string, payload: unknown) => void
        emit('job:retry-requested', { jobId, requestedBy: 'status-board', at: Date.now(), restartNo: used + 1 })
        json(res, 200, {
          ok: true,
          jobId,
          queued: true,
          restartCount: used + 1,
          restartLimit: MAX_RESTARTS,
          resumeFrom: plan.resumeFrom ?? 1,
          note: '重启请求已登记并广播；重跑失败任务链由编排方消费 job:retry-requested 完成，原任务链记录保留，进度仍以 I4 为准。',
        })
      } finally { restartInFlight.delete(jobId) }
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '重试请求失败' })
    }
  }, 'status-retry')

  /* ---------- 6.3（issue#13）· 人工收口僵尸任务 ----------
   * 蓝绿切换被僵尸 running 卡住、且无法重试（retry 仅 failed）时的管理员出口。
   * 安全门禁：仅 sys_admin；仅对「running 且已超时」的僵尸放行（健康在途任务不许裸收口）；
   * 先检查任务存在与状态，再 jobClose(failed) + entry 审计，收敛为终态、从 listIncomplete 消失。 */
  route('/privhub/api/status/close', async (req, res) => {
    const u = adminOnly(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    if (!ledger) return noLedger(res)
    if (!ledger.jobClose) return json(res, 503, { ok: false, error: 'I4 账本不支持 jobClose，无法人工收口' })
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> } catch {
      return json(res, 400, { ok: false, error: 'invalid json' })
    }
    const jobId = String(body.job_id ?? '').trim()
    if (!jobId) return json(res, 400, { ok: false, error: '缺少 job_id' })
    const reason = String(body.reason ?? '').trim().slice(0, 500) || '管理员人工收口僵尸任务'
    try {
      const p = await ledger.progress(jobId)
      if (!p) return json(res, 404, { ok: false, error: '任务不存在（job_id 无对应 I4 记录）' })
      if (p.status !== 'running') {
        return json(res, 409, { ok: false, error: '仅 running 任务可人工收口（当前 ' + p.status + '）' })
      }
      const now = Date.now()
      const ageMs = now - Number(p.openedAt ?? 0)
      /* issue#17：24h 门禁只放宽给「0 原子空壳」；健康在途任务（含宽限期内刚开的 backup:run）
       * 与其它任务仍须 >24h，鉴权门禁（仅 sys_admin）零变化。 */
      const shell = isEmptyShell(p, now)
      if (ageMs <= STALE_JOB_MS && !shell) {
        return json(res, 409, { ok: false, error: '任务未超时（' + Math.round(ageMs / 60000) + ' 分钟），拒绝收口健康在途任务' })
      }
      await ledger.jobClose(jobId, {
        status: 'failed',
        error: (shell ? '管理员人工收口 0 原子空跑任务：' : '管理员人工收口：') + reason,
      })
      await ledger.entry({
        actor: u.username,
        action: 'status:close',
        target: jobId,
        detail: JSON.stringify({ reason, ageHours: Math.round(ageMs / 3600000), ageMinutes: Math.round(ageMs / 60000), emptyShell: shell, ok: p.ok, total: p.total }),
      })
      json(res, 200, {
        ok: true,
        jobId,
        status: 'failed',
        emptyShell: shell,
        note: (shell ? '0 原子空跑任务' : '僵尸任务') + '已收口为 failed，不再计入排空阻塞；既已终态，本任务不可重试，请由编排方按新 job 续跑。',
      })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '人工收口失败' })
    }
  }, 'status-close')

}

/** 读请求体（与 privhub-core 的 readBody 同语义，但零相对 import 故就地实现）。 */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const LIMIT = 1024 * 1024
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > LIMIT) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
