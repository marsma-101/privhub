/**
 * privhub-task-calendar — 任务日历服务端（G5，批次4 / 蓝图 P0-4）
 *
 * ## 数据源（本次改造的核心）
 *
 * 日历**不再每次全量拉看板**。本插件在服务端订阅 I5 事件总线
 * `task:due-changed`（G4 发布），按项目维护一份「截止日缓存」：
 *
 *   - G4 每次 due_date / status 变更 / 删除 → 事件增量更新缓存；
 *   - 浏览器首次打开某项目 → 用 G4 快照接口建一次初始缓存（seed），
 *     seed 之后靠事件增量维护，不再逐次拉整板；
 *   - 浏览器经 SSE 收增量（event: due-changed），只改自己那份视图。
 *
 * 第一期只显示任务截止日，**没有独立日程表**（蓝图 P0-4 的简化项）。
 *
 * ## 接口（都走 ctx.privhub.route + requireUser + canAccess）
 *
 *   GET /privhub/api/calendar/dues?project=<name>              读本地缓存快照
 *   POST /privhub/api/calendar/seed  {project, tasks:[...]}    用 G4 快照建初始缓存
 *   GET /privhub/api/calendar/stream?project=<name>            SSE 增量推送
 *
 * 为什么 seed 由浏览器带上来而不是服务端回环调 G4：跨服务 HTTP 回环拿不到
 * 当前用户的会话 token（服务自身账号无用户身份），强行造系统身份会绕过
 * G4 的 canAccess 判权；让浏览器用同一个 api() 读 G4 快照并回灌，权限链完整。
 *
 * 拖动改期仍回写 G4 原接口 PATCH /privhub/api/taskboard/cards {project,id,dueDate}，
 * 由前端直调；G4 落库后发布 task:due-changed，本插件缓存与所有在线客户端同步。
 *
 * ## 契约（G4 提供，dev-g4 2026-11-27 确认）
 *
 *   task:due-changed payload（单卡、snake_case）：
 *     { task_id, project_id, due_date: number|null, title, status, action: 'changed'|'deleted' }
 *   G4 初始快照：GET /privhub/api/taskboard/due-snapshot?project=
 *     → { ok:true, tasks: [{task_id,project_id,due_date,title,status}] }
 *     只含 due_date 非空且 status≠done 的卡。
 *
 * ## 调用纪律
 *
 * 零相对 import（无 `../../privhub-core/...`）：json / 鉴权 / token 解析全部本地实现，
 * 仅依赖 cordis 框架与 node 内置模块。
 *
 * @module privhub-task-calendar/server
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const name = 'privhub-task-calendar'
export const inject = ['privhub', 'eventBus', 'cap']

/* ---------------- 本地工具（零相对 import） ---------------- */

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  } catch { /* 客户端已断开 */ }
}

/** 与 privhub-core.tokenOf 同口径：Bearer 优先，回退会话 Cookie（privhub_sid）。 */
function tokenOf(req: IncomingMessage): string {
  const h = req.headers.authorization
  if (typeof h === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(h)
    if (m) return m[1]
  }
  const cookie = req.headers.cookie || ''
  for (const part of cookie.split(';')) {
    const kv = part.trim()
    if (kv.startsWith('privhub_sid=')) {
      try { return decodeURIComponent(kv.slice('privhub_sid='.length)) } catch { return kv.slice(12) }
    }
  }
  return ''
}

function queryParam(req: IncomingMessage, key: string): string {
  try { return new URL(String(req.url ?? '/'), 'http://x').searchParams.get(key) ?? '' } catch { return '' }
}

function str(v: unknown, max = 256): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}

function isDueNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/* ---------------- 本地缓存的形状 ---------------- */

/** 一条日历条目（第一期只有任务截止日，无独立日程）。 */
interface DueEntry {
  task_id: string
  project_id: string
  due_date: number
  title: string
  status: string
}

/** G4 事件载荷 / 快照记录（宽容读取：未知字段忽略）。 */
interface DueRecord {
  task_id?: unknown
  project_id?: unknown
  due_date?: unknown
  title?: unknown
  status?: unknown
  action?: unknown
}

/** 一条 SSE 客户端连接。 */
interface SseClient {
  project: string
  res: ServerResponse
}

/** I5 事件总线的最小面（避免拖入 EventsRegistry 的类型依赖）。 */
interface EventBusLike {
  subscribe(type: string, plugin: string, handler: (payload: unknown) => void | Promise<void>): () => void
}

/** privhub 服务的最小面。 */
interface PrivHubLike {
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  requireUser(req: IncomingMessage, res: ServerResponse): UserRecordLike | null
  canAccess(user: UserRecordLike, project: string): boolean
  me?(token: string): UserRecordLike | null
}
interface UserRecordLike { username: string; role: string; projects?: readonly string[] }

/** 功能开关服务的最小面（ctx.cap.can；管理员恒为 true）。 */
interface CapLike {
  can(actor: unknown, feature: string, need?: string): boolean
}

/** seed 请求体。 */
interface SeedBody {
  project?: unknown
  tasks?: unknown
}

/** 读取 seed 的请求体（走 svc.route 时 body 未被 webServer 预处理，需自己读流）。 */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { buf += c; if (buf.length > 1024 * 1024) req.destroy(new Error('body too large')) })
    req.on('end', () => resolve(buf))
    req.on('error', reject)
  })
}

export function apply(ctx: Context): void {
  const svc = ctx.privhub as unknown as PrivHubLike
  const bus = ctx.eventBus as unknown as EventBusLike | undefined
  const cap = ctx.cap as unknown as CapLike | undefined

  /* task_id → 条目。全局一张表（按 project_id 过滤），事件与快照共用。 */
  const cache = new Map<string, DueEntry>()
  /** 在线 SSE 客户端。 */
  const clients = new Set<SseClient>()

  const canRead = (u: unknown): boolean => !cap || cap.can(u, 'task.write', 'read')
  /**
   * 鉴权：直接用 me + 本地回包（不伪造 res）。
   * SSE 同源 EventSource 自动带 HttpOnly 会话 Cookie（privhub_sid），无需把 token 放进 URL。
   */
  function auth(req: IncomingMessage, res: ServerResponse): UserRecordLike | null {
    const u = svc.me ? svc.me(tokenOf(req)) : null
    if (!u) { sendJson(res, 401, { ok: false, error: '请先登录' }); return null }
    return u
  }

  /** 把一条事件/快照记录规整成缓存条目；无效（无 id / 无 due_date / done）返回 null。 */
  function toEntry(raw: DueRecord): DueEntry | null {
    const id = str(raw.task_id, 64)
    const project = str(raw.project_id, 128)
    if (!id || !project || !isDueNumber(raw.due_date)) return null
    /* 第一期只显示未完成的任务：done 的卡不进日历。 */
    if (String(raw.status ?? '') === 'done') return null
    return {
      task_id: id,
      project_id: project,
      due_date: raw.due_date,
      title: str(raw.title, 200),
      status: str(raw.status, 32) || 'todo',
    }
  }

  /** 推送增量给该项目在线的浏览器（删除时 task_id 必须显式带，task 为 null）。 */
  function broadcast(project: string, entry: DueEntry | null, action: 'changed' | 'deleted', id: string): void {
    const frame = 'event: due-changed\ndata: ' + JSON.stringify({ project, action, task_id: id, task: entry }) + '\n\n'
    for (const c of clients) {
      if (c.project !== project) continue
      try { c.res.write(frame) } catch { clients.delete(c) }
    }
  }

  /* ---------- I5 订阅：task:due-changed → 增量维护本地缓存 ---------- */
  /* eventBus 未挂载（精简装配）时静默降级：日历只读快照、不更新——但绝不挡住插件加载。 */
  if (bus && typeof bus.subscribe === 'function') {
    ctx.effect(() => {
      const off = bus.subscribe('task:due-changed', 'privhub-task-calendar', (payload: unknown) => {
        const p = (payload && typeof payload === 'object' ? payload : {}) as DueRecord
        const id = str(p.task_id, 64)
        const project = str(p.project_id, 128)
        if (!id || !project) return
        if (str(p.action, 16) === 'deleted' || p.due_date === null) {
          cache.delete(id)
          broadcast(project, null, 'deleted', id)
          return
        }
        const entry = toEntry(p)
        if (!entry) {
          /* 状态变 done / 移出排期：从缓存移除，通知客户端删掉这张卡。 */
          cache.delete(id)
          broadcast(project, null, 'deleted', id)
          return
        }
        cache.set(id, entry)
        broadcast(project, entry, 'changed', id)
      })
      return () => { try { off() } catch { /* 卸载期，忽略 */ } }
    })
  } else {
    ctx.logger?.warn('[calendar] eventBus 未就绪：task:due-changed 增量缓存不可用，日历只显示快照')
  }

  /* ---------- R1：本地缓存快照 ---------- */
  svc.route('/privhub/api/calendar/dues', async (req, res) => {
    const u = auth(req, res)
    if (!u) return
    if (!canRead(u)) { sendJson(res, 403, { ok: false, error: '任务日历功能已关闭' }); return }
    const project = queryParam(req, 'project')
    if (!project || !svc.canAccess(u, project)) { sendJson(res, 403, { ok: false, error: '无权限访问该项目' }); return }
    const tasks = [...cache.values()].filter((e) => e.project_id === project)
    sendJson(res, 200, { ok: true, tasks })
  }, 'calendar-dues')

  /* ---------- R2：用 G4 快照建初始缓存（浏览器回灌，权限链完整） ---------- */
  svc.route('/privhub/api/calendar/seed', async (req, res) => {
    const u = auth(req, res)
    if (!u) return
    if (!canRead(u)) { sendJson(res, 403, { ok: false, error: '任务日历功能已关闭' }); return }
    let body: SeedBody
    try { body = JSON.parse(await readBody(req)) as SeedBody } catch { sendJson(res, 400, { ok: false, error: '请求体无效' }); return }
    const project = str(body.project, 128)
    if (!project || !svc.canAccess(u, project)) { sendJson(res, 403, { ok: false, error: '无权限访问该项目' }); return }
    const list = Array.isArray(body.tasks) ? body.tasks as DueRecord[] : []
    /* 只灌本项目的条目；每次 seed 全量替换该项目的旧条目（刷新 = 廉价对账，事件漏了也能自愈）。 */
    for (const [id, e] of cache) if (e.project_id === project) cache.delete(id)
    let count = 0
    for (const raw of list) {
      const entry = toEntry(raw)
      if (entry && entry.project_id === project) { cache.set(entry.task_id, entry); count++ }
    }
    sendJson(res, 200, { ok: true, count })
  }, 'calendar-seed')

  /* ---------- R3：SSE 增量推流 ---------- */
  svc.route('/privhub/api/calendar/stream', async (req, res) => {
    const u = auth(req, res)
    if (!u) return
    if (!canRead(u)) { sendJson(res, 403, { ok: false, error: '任务日历功能已关闭' }); return }
    const project = queryParam(req, 'project')
    if (!project || !svc.canAccess(u, project)) { sendJson(res, 403, { ok: false, error: '无权限访问该项目' }); return }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const client: SseClient = { project, res }
    clients.add(client)
    res.write('event: hello\ndata: ' + JSON.stringify({ project }) + '\n\n')
    const ping = setInterval(() => {
      try { res.write(': ping\n\n') } catch { /* 已断开 */ }
    }, 25000)
    const cleanup = (): void => { clearInterval(ping); clients.delete(client) }
    req.on('close', cleanup)
    res.on('close', cleanup)
  }, 'calendar-stream')
}
