/**
 * privhub-task-board — G4 任务看板（批次4 改造版）
 *
 * 依据：派工单-批次4 G4 · 蓝图修订批次1 P0-4（tasks 表）/ P2-27（附件路径）/ P2-28（I5 发布）
 *
 * 权威数据源是 G4 自持的 **tasks 表**（`data/tasks.json`，一行一任务，雪花主键）。
 * 看板只是这张表的视图：四列 = status(todo|doing|review|done)，卡片 = 任务行。
 * 附件落在 `<项目>/.board-attachments/<task_id>/`（P2-27）。
 *
 * 集成契约（前置依赖已就绪）：
 *   - I2 `ctx.acl.can(user, action, project, path)` → 文件级判权（命中拒绝规则即 403）。
 *   - I4 `ctx.ledger.entry({actor, action, target, detail, source:'plugin'})` → 写操作记账。
 *   - I5 `ctx.eventBus.publish(type, payload, from)` → 'task:changed' / 'task:assigned' /
 *     'task:due-changed'（G5 订阅增量），发布失败不阻断业务。
 *
 * 路由（svc.route 为 exact 匹配，资源标识走 query/body）：
 *   GET    /privhub/api/taskboard                ?project=            读看板（视图）
 *   GET    /privhub/api/taskboard/due-snapshot   ?project=            截止日快照（G5 初始化）
 *   POST   /privhub/api/taskboard/cards          {project,title,...}  建卡（雪花 task_id）
 *   PATCH  /privhub/api/taskboard/cards          {project,id,dueDate,...} 改卡（拖动改期兼容）
 *   DELETE /privhub/api/taskboard/cards          ?project=&id=        删卡
 *   POST   /privhub/api/taskboard/cards/move     {project,id,toColumnId,order}  拖拽
 *   POST   /privhub/api/taskboard/cards/review   {project,id,action}  审核流
 *   POST/PATCH/DELETE /privhub/api/taskboard/columns  列显示名/WIP（视图配置）
 *
 * 装配套路：零跨插件相对 import —— core / I2 / I4 / I5 全以结构化最小契约注入。
 * 鉴权顺序：requireUser(401) → 项目名合法(400) → I2 ACL(403) → canAccess(403) → 锁内读写。
 *
 * @module privhub-task-board
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PrivhubRoute } from './route-shim'
import {
  DONE_COL, REJECT_LABEL, REVIEW_COL,
  TASKS_FILE,
  attachmentPathOf, boardFromRows, columnIdOf, ensureReviewColumn, isTaskStatus, loadTasks, loadView,
  migrateLegacyRows, newTaskId, normalizeStatusOrder, normalizeTaskRow,
  rowToCard, saveTasks, saveView, statusOfColumn,
  type Priority, type RelatedFile, type TaskRow, type TaskStatus, type ViewConfig,
} from './core'

export const name = 'privhub-task-board'
export const inject = ['storage', 'privhub', 'acl', 'ledger', 'eventBus', 'cap']

/* ==================== 最小服务契约（零相对 import） ==================== */

interface UserLike { username: string; role: string; projects?: readonly string[] }
interface StorageLike {
  readText(file: string): Promise<string>
  writeText(file: string, data: string): Promise<void>
}
interface AclDecision { allow: boolean; ruleId?: string }
interface AclLike {
  can(user: { username: string; role: string }, action: string, project: string, relPath?: string): AclDecision | undefined
}
interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string; source?: 'middleware' | 'plugin' }): Promise<unknown>
  /** 通知面板读取「通知失败」账本（蓝图 bp-fe.md:248：投递失败记入账本并在通知面板标记）。 */
  query?(filter?: { action?: string; limit?: number }): Promise<Array<{
    at?: number; user?: string; action: string; target?: string; detail?: string
  }>>
}
interface EventBusLike {
  publish(type: string, payload: unknown, from?: string): void
  declareEmit(name: string, plugin: string, desc?: string): void
}
interface CapLike {
  can(user: UserLike, feature: string, action: string): boolean
}
interface PrivHubLike {
  route: PrivhubRoute
  requireUser(req: IncomingMessage, res: ServerResponse): UserLike | null
  isValidProjectName(name: string): boolean
  canAccess(user: UserLike, project: string): boolean
  withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T>
}

/* ==================== HTTP 工具（自持，零相对 import） ==================== */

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

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const limit = 16 * 1024 * 1024
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) { req.destroy(); reject(new Error('请求体过大')); return }
      chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function queryParam(req: IncomingMessage, key: string): string {
  try { return new URL(String(req.url ?? '/'), 'http://x').searchParams.get(key) ?? '' }
  catch { return '' }
}

function str(v: unknown, max: number): string {
  return String(v ?? '').slice(0, max)
}

function cleanPriority(v: unknown): Priority | undefined {
  return v === 'low' || v === 'normal' || v === 'high' || v === 'urgent' ? v : undefined
}

function cleanLabels(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const x of v) {
    if (typeof x !== 'string') continue
    const s = x.trim().slice(0, 40)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= 20) break
  }
  return out
}

function cleanRelated(v: unknown): RelatedFile[] {
  if (!Array.isArray(v)) return []
  const out: RelatedFile[] = []
  for (const x of v) {
    if (!x || typeof x !== 'object') continue
    const project = str((x as { project?: unknown }).project, 200).trim()
    const path = str((x as { path?: unknown }).path, 1000).trim()
    if (project && path && !path.includes('..')) out.push({ project, path })
    if (out.length >= 50) break
  }
  return out
}

function cleanAttachmentRefs(v: unknown, taskId: string): string[] {
  if (!Array.isArray(v)) return []
  const prefix = attachmentPathOf(taskId)
  const out: string[] = []
  for (const x of v) {
    if (typeof x !== 'string') continue
    const s = x.trim().slice(0, 1000)
    if (!s || s.includes('..') || s.startsWith('/')) continue
    // 接受完整 `.board-attachments/<id>/name`、目录前缀、或纯文件名（自动补前缀）。
    const norm = s.startsWith(prefix) ? s : s.startsWith('.board-attachments/') ? s : prefix + s.replace(/^\/+/, '')
    if (!out.includes(norm)) out.push(norm)
    if (out.length >= 200) break
  }
  return out
}

const TITLE_MAX = 200
const DESC_MAX = 20000
const ASSIGNEE_MAX = 64

/* ==================== 装配 ==================== */

export function apply(ctx: Context): void {
  const svc = (ctx as unknown as { privhub: unknown }).privhub as PrivHubLike
  const storage = (ctx as unknown as { storage: StorageLike }).storage
  const acl = (ctx as unknown as { acl?: AclLike }).acl ?? null
  const ledger = (ctx as unknown as { ledger?: LedgerLike }).ledger ?? null
  const bus = (ctx as unknown as { eventBus?: EventBusLike }).eventBus
  const cap = (ctx as unknown as { cap?: CapLike }).cap ?? null

  /* ---- 事件声明（I5 登记簿） ---- */
  bus?.declareEmit?.('audit:logged', 'privhub-task-board', '看板写操作成功审计广播（S1 闭环）')
  bus?.declareEmit?.('task:changed', 'privhub-task-board', '任务看板变更（任务增删改、拖拽、审核）')
  bus?.declareEmit?.('task:assigned', 'privhub-task-board', '任务指派通知（assignee 变更）')
  bus?.declareEmit?.('task:due-changed', 'privhub-task-board', '任务截止日变更（G5 日历订阅）')

  /* ---- I4 记账（append-only；失败不阻断业务） ---- */
  const record = async (actor: string, action: string, target: string, detail: string): Promise<void> => {
    if (!ledger) return
    try { await ledger.entry({ actor, action, target, detail, source: 'plugin' }) }
    catch { /* 记账不阻断业务 */ }
  }

  /* ---- I5 发布（同步返回、异常吞掉；发布失败不阻塞发布方，返回是否成功） ---- */
  const emit = (type: string, payload: unknown): boolean => {
    if (!bus) return true
    try { bus.publish(type, payload, 'privhub-task-board'); return true }
    catch { return false }
  }
  const notifyAssignment = (project: string, taskId: string, assignee: string, title: string): void => {
    if (!emit('task:assigned', { project_id: project, task_id: taskId, assignee, title })) {
      void record('system', 'taskboard:notify-failed', project, `task_id=${taskId} assignee=${assignee}`)
    }
  }

  /* ---- 领域事件：due-changed 单卡载荷（G5 契约，snake_case） ---- */
  const duePayload = (row: TaskRow, action: 'changed' | 'deleted'): Record<string, unknown> => ({
    task_id: row.task_id,
    project_id: row.project_id,
    due_date: row.due_date,
    title: row.title,
    status: row.status,
    action,
  })

  /* ---- I2 判权：文件级规则命中 allow:false → 403；未命中由 canAccess 兜底 ---- */
  const aclDenied = (u: UserLike, action: string, project: string): boolean => {
    if (!acl || typeof acl.can !== 'function') return false
    try { const d = acl.can(u, action, project, ''); return !!d && d.allow === false }
    catch { return false }
  }

  const featureOn = (u: UserLike, feature: string, action: string): boolean =>
    !cap || typeof cap.can !== 'function' || cap.can(u, feature, action)

  /* 蓝图 bp-fe.md:229-249 状态机与卡片权限：
   * 相邻前进/回退，禁跳列、禁从「已完成」流回；指派/改截止日/删除/归档仅管理员。 */
  const STATUS_ORDER: TaskStatus[] = ['todo', 'doing', 'review', 'done']
  const ROLE_RANK: Record<string, number> = { user: 0, project_admin: 1, admin: 1, sys_admin: 2, system_admin: 2 }
  const isManager = (u: UserLike): boolean => (ROLE_RANK[String(u.role)] ?? 0) >= 1
  /* 蓝图 bp-fe.md:242：可见成员可编辑本人创建或指派给本人的卡片；管理员不受限。 */
  const canEditCard = (u: UserLike, row: TaskRow): boolean =>
    isManager(u) || row.created_by === u.username || row.assignee === u.username
  const canTransition = (from: TaskStatus, to: TaskStatus): boolean =>
    from !== 'done' && from !== to && Math.abs(STATUS_ORDER.indexOf(to) - STATUS_ORDER.indexOf(from)) === 1
  const transitionError = (from: TaskStatus, to: TaskStatus): string =>
    `不允许从 ${columnIdOf(from)} 直接流转到 ${columnIdOf(to)}（仅允许相邻前进或相邻回退，已完成不可流回）`

  /* ---- 首次从老单 JSON 看板迁移到 tasks 表（幂等：表已有该项目的行即跳过） ---- */
  const ensureMigrated = async (project: string): Promise<void> => {
    const rows = await loadTasks(storage)
    if (rows.some((r) => r.project_id === project)) return
    const legacy = await migrateLegacyRows(storage, project)
    if (legacy.length === 0) return
    await saveTasks(storage, [...rows, ...legacy])
    await record('system', 'taskboard:migrated', project, `从旧看板迁移 ${legacy.length} 张卡片到 tasks 表`)
  }

  /* ---- R1 读看板（视图） ---- */
  svc.route('/privhub/api/taskboard', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!featureOn(u, 'task.write', 'read')) return json(res, 403, { ok: false, error: '任务看板功能已关闭' })
    const project = queryParam(req, 'project')
    if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    if (aclDenied(u, 'view', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const [rows, view] = await Promise.all([loadTasks(storage), loadView(storage, project)])
    // 读看板时补齐内置列（老看板自动获得「待审核」）：四态视图恒有该列，兼容断言不失效。
    const board = boardFromRows(project, rows, view)
    ensureReviewColumn(board)
    json(res, 200, { ok: true, board })
  }, 'taskboard')

  /* ---- 通知面板（蓝图 bp-fe.md:235,243,248）：与我相关的任务变更 + 通知失败标记 ---- */
  svc.route('/privhub/api/taskboard/notifications', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })
    const project = queryParam(req, 'project')
    if (project && !svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    if (project && !svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const entries = ledger?.query ? await ledger.query({ limit: 100 }).catch(() => []) : []
    const notifications: Array<{
      at: number; action: string; target: string; detail: string; failed: boolean; label: string
    }> = []
    for (const e of entries) {
      if (!/^taskboard[-:]/.test(e.action)) continue
      const p = e.target ?? ''
      if (!svc.canAccess(u, p)) continue
      if (project && p !== project) continue
      const failed = e.action === 'taskboard:notify-failed'
      const mine = e.user === u.username || String(e.detail ?? '').includes('assignee=' + u.username)
      /* 通知失败对相关项目可见（便于发现投递异常），其余仅列与我相关的变更。 */
      if (!failed && !mine) continue
      notifications.push({
        at: Number(e.at ?? 0), action: e.action, target: p, detail: String(e.detail ?? ''),
        failed, label: failed ? '通知失败' : '任务变更',
      })
    }
    json(res, 200, { ok: true, notifications, notifyFailed: notifications.filter((x) => x.failed).length })
  }, 'taskboard-notifications')

  /* ---- G5 依赖：截止日快照（建缓存用；只含未完成且有截止日的任务） ---- */
  svc.route('/privhub/api/taskboard/due-snapshot', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!featureOn(u, 'task.write', 'read')) return json(res, 403, { ok: false, error: '任务看板功能已关闭' })
    const project = queryParam(req, 'project')
    if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    if (aclDenied(u, 'view', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const rows = (await loadTasks(storage)).filter((r) => r.project_id === project && r.status !== 'done' && r.due_date !== null)
    json(res, 200, { ok: true, tasks: rows.map((r) => ({
      task_id: r.task_id, project_id: r.project_id, due_date: r.due_date, title: r.title, status: r.status,
    })) })
  }, 'taskboard-due-snapshot')

  /* ---- R2/R3/R4 卡片（tasks 行） ---- */
  svc.route('/privhub/api/taskboard/cards', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!featureOn(u, 'task.write', 'write')) return json(res, 403, { ok: false, error: '任务写入功能已关闭' })

    if (req.method === 'DELETE') {
      const project = queryParam(req, 'project')
      const id = queryParam(req, 'id')
      if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
      if (aclDenied(u, 'delete', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
      if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
      if (!isManager(u)) return json(res, 403, { ok: false, error: '无权限：仅项目管理员与系统管理员可删除或归档卡片' })
      let deleted: TaskRow | null = null
      try {
        await svc.withFileLock(TASKS_FILE, async () => {
          const rows = await loadTasks(storage)
          const hit = rows.find((r) => r.task_id === id && r.project_id === project)
          if (!hit) return
          deleted = hit
          const next = rows.filter((r) => r !== hit)
          normalizeStatusOrder(next, hit.status)
          await saveTasks(storage, next)
        })
      } catch (e) {
        return json(res, 500, { ok: false, error: '删除失败：' + (e instanceof Error ? e.message : String(e)) })
      }
      if (!deleted) return json(res, 404, { ok: false, error: '任务不存在' })
      const row = deleted as TaskRow
      json(res, 200, { ok: true })
      emit('task:changed', { project, action: 'card-delete', cardId: id, task_id: id })
      if (row.due_date !== null) emit('task:due-changed', duePayload({ ...row, due_date: null, updated_at: Date.now() }, 'deleted'))
      await record(u.username, 'taskboard-card-delete', project, 'task_id=' + id)
      return
    }

    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const project = str(body.project, 200)
    if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    if (aclDenied(u, 'edit', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })

    if (req.method === 'POST') {
      const title = str(body.title, TITLE_MAX).trim()
      if (!title) return json(res, 400, { ok: false, error: '标题不能为空' })
      const columnId = body.columnId ? String(body.columnId) : columnIdOf('todo')
      const status = statusOfColumn(columnId) ?? (isTaskStatus(body.status) ? body.status : 'todo')
      if (status !== 'todo') return json(res, 400, { ok: false, error: '新建卡片只能落在「待办」列' })
      if ((body.assignee !== undefined && str(body.assignee, ASSIGNEE_MAX).trim() !== '')
        || (body.dueDate !== undefined && body.dueDate !== null)
        || (body.due_date !== undefined && body.due_date !== null)) {
        if (!isManager(u)) return json(res, 403, { ok: false, error: '无权限：仅项目管理员与系统管理员可指派或改截止日' })
      }
      let failed = ''
      let created: TaskRow | null = null
      try {
        await svc.withFileLock(TASKS_FILE, async () => {
          await ensureMigrated(project)
          const rows = await loadTasks(storage)
          const view = await loadView(storage, project)
          const col = view.columns.find((c) => c.id === columnId)
          if (!col) { failed = '目标列不存在'; return }
          const inCol = rows.filter((r) => r.project_id === project && r.status === status).length
          if (col.wipLimit !== null && inCol >= col.wipLimit) { failed = `「${col.title}」已达 WIP 上限 ${col.wipLimit}`; return }
          const now = Date.now()
          const taskId = newTaskId()
          const row = normalizeTaskRow({
            task_id: taskId, project_id: project, title,
            desc: str(body.desc, DESC_MAX), status,
            assignee: str(body.assignee, ASSIGNEE_MAX).trim(),
            due_date: typeof body.dueDate === 'number' && Number.isFinite(body.dueDate) ? body.dueDate : null,
            attachment_refs: cleanAttachmentRefs(body.attachmentRefs, taskId),
            created_at: now, updated_at: now, order: inCol,
            priority: cleanPriority(body.priority) ?? 'normal',
            labels: cleanLabels(body.labels),
            created_by: u.username,
            related_files: cleanRelated(body.relatedFiles),
          }, project)
          rows.push(row)
          await saveTasks(storage, rows)
          created = row
        })
      } catch (e) {
        return json(res, 500, { ok: false, error: '建卡失败：' + (e instanceof Error ? e.message : String(e)) })
      }
      if (!created) return json(res, 400, { ok: false, error: failed || '建卡失败' })
      const row = created as TaskRow
      json(res, 200, { ok: true, card: rowToCard(row) })
      emit('task:changed', { project, action: 'card-create', cardId: row.task_id, task_id: row.task_id, title: row.title, columnId: columnIdOf(row.status) })
      if (row.assignee) notifyAssignment(project, row.task_id, row.assignee, row.title)
      if (row.due_date !== null) emit('task:due-changed', duePayload(row, 'changed'))
      await record(u.username, 'taskboard-card-create', project, 'task_id=' + row.task_id + ' title=' + title)
      return
    }

    if (req.method === 'PATCH') {
      const id = str(body.id || body.task_id, 64)
      if (!id) return json(res, 400, { ok: false, error: '缺少任务 id' })
      const priority = body.priority === undefined ? undefined : cleanPriority(body.priority)
      if (body.priority !== undefined && priority === undefined) return json(res, 400, { ok: false, error: 'priority 无效' })
      if (body.status !== undefined && !isTaskStatus(body.status) && !statusOfColumn(String(body.status))) {
        return json(res, 400, { ok: false, error: 'status 无效' })
      }
      const wantsAssign = typeof body.assignee === 'string'
      const wantsDue = body.dueDate !== undefined || body.due_date !== undefined
      if ((wantsAssign || wantsDue) && !isManager(u)) {
        return json(res, 403, { ok: false, error: '无权限：仅项目管理员与系统管理员可指派或改截止日' })
      }
      let before: TaskRow | null = null
      let after: TaskRow | null = null
      let patchError = ''
      let patchCode = 400
      try {
        await svc.withFileLock(TASKS_FILE, async () => {
          const rows = await loadTasks(storage)
          const row = rows.find((r) => r.task_id === id && r.project_id === project)
          if (!row) return
          before = { ...row, related_files: row.related_files.map((f) => ({ ...f })), attachment_refs: [...row.attachment_refs] }
          if (body.expectedUpdatedAt !== undefined && Number(body.expectedUpdatedAt) !== row.updated_at) {
            patchError = '卡片已被他人更新，请刷新后重试'; patchCode = 409; after = null; return
          }
          if (row.status === 'done') {
            patchError = '已完成卡片不可编辑，只可查看或归档'; patchCode = 403; after = null; return
          }
          if (!canEditCard(u, row)) {
            patchError = '无权限：仅卡片创建人或指派人可编辑此卡片'; patchCode = 403; after = null; return
          }
          const oldStatus = row.status
          if (typeof body.title === 'string') {
            const t = str(body.title, TITLE_MAX).trim()
            if (!t) { after = null; return }
            row.title = t
          }
          if (typeof body.desc === 'string') row.desc = str(body.desc, DESC_MAX)
          if (typeof body.assignee === 'string') row.assignee = str(body.assignee, ASSIGNEE_MAX).trim()
          if (priority) row.priority = priority
          if (body.dueDate !== undefined || body.due_date !== undefined) {
            const v = body.dueDate !== undefined ? body.dueDate : body.due_date
            row.due_date = v === null ? null : (typeof v === 'number' && Number.isFinite(v) ? v : row.due_date)
          }
          if (body.labels !== undefined) row.labels = cleanLabels(body.labels)
          if (body.relatedFiles !== undefined) row.related_files = cleanRelated(body.relatedFiles)
          if (body.attachmentRefs !== undefined) row.attachment_refs = cleanAttachmentRefs(body.attachmentRefs, row.task_id)
          if (typeof body.order === 'number' && Number.isFinite(body.order)) row.order = Math.trunc(body.order)
          if (body.status !== undefined || body.columnId !== undefined) {
            const nextStatus = body.status !== undefined
              ? (isTaskStatus(body.status) ? body.status : statusOfColumn(String(body.status)))
              : statusOfColumn(String(body.columnId))
            if (nextStatus && nextStatus !== oldStatus) {
              if (!canTransition(oldStatus, nextStatus)) {
                patchError = transitionError(oldStatus, nextStatus); patchCode = 400; after = null; return
              }
              row.status = nextStatus
            }
          }
          row.updated_at = Date.now()
          normalizeStatusOrder(rows, row.status)
          if (row.status !== oldStatus) normalizeStatusOrder(rows, oldStatus)
          await saveTasks(storage, rows)
          after = row
        })
      } catch (e) {
        return json(res, 500, { ok: false, error: '保存失败：' + (e instanceof Error ? e.message : String(e)) })
      }
      if (!after) return json(res, patchError ? patchCode : 404, { ok: false, error: patchError || '任务不存在或标题为空' })
      const newRow = after as TaskRow
      const oldRow = (before as TaskRow | null)
      json(res, 200, { ok: true, card: rowToCard(newRow) })
      emit('task:changed', { project, action: 'card-update', cardId: id, task_id: id, status: newRow.status })
      if (oldRow && oldRow.assignee !== newRow.assignee && newRow.assignee) {
        notifyAssignment(project, id, newRow.assignee, newRow.title)
      }
      if (oldRow && oldRow.project_id === project && oldRow.due_date !== newRow.due_date) {
        emit('task:due-changed', duePayload(newRow, 'changed'))
      }
      await record(u.username, 'taskboard-card-update', project, 'task_id=' + id)
      return
    }

    json(res, 405, { ok: false, error: 'method not allowed' })
  }, 'taskboard-cards')

  /* ---- R5 拖拽改列 + 排序 ---- */
  svc.route('/privhub/api/taskboard/cards/move', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!featureOn(u, 'task.write', 'write')) return json(res, 403, { ok: false, error: '任务写入功能已关闭' })
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const project = str(body.project, 200)
    if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    if (aclDenied(u, 'edit', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const id = str(body.id || body.task_id, 64)
    /* P0-6：目标列**不存在**是「资源不存在」→ 404；缺参数/格式不对才是 400。
     * 此前一律 400「目标列无效」，与「缺 id / 非法 json」等请求语法错误混为一谈，
     * 契约漂移（tests/taskboard.mjs 明确期望 404，语义上也更准确：列是资源）。
     * 空值/非 col_ 形状仍按参数错误 400 处理，避免把「没传」也报成「不存在」。 */
    const toColumnId = str(body.toColumnId, 64)
    if (toColumnId === '') return json(res, 400, { ok: false, error: '缺少目标列' })
    const toStatus = statusOfColumn(toColumnId)
    if (!toStatus) return json(res, 404, { ok: false, error: '目标列不存在' })
    let failed = ''
    let patchCode = 400
    let movedFrom = ''
    let changedRow: TaskRow | null = null
    try {
      await svc.withFileLock(TASKS_FILE, async () => {
        const rows = await loadTasks(storage)
        const row = rows.find((r) => r.task_id === id && r.project_id === project)
        if (!row) { failed = '任务不存在'; return }
        const from = row.status
        if (body.expectedUpdatedAt !== undefined && Number(body.expectedUpdatedAt) !== row.updated_at) {
          failed = '卡片已被他人更新，请刷新后重试'; patchCode = 409; return
        }
        if (!canEditCard(u, row)) {
          failed = '无权限：仅卡片创建人或指派人可流转此卡片'; patchCode = 403; return
        }
        if (from !== toStatus && !canTransition(from, toStatus)) {
          failed = transitionError(from, toStatus); patchCode = 400; return
        }
        const others = rows.filter((r) => r.project_id === project && r.status === toStatus && r.task_id !== id).sort((a, b) => a.order - b.order)
        if (from !== toStatus) {
          const view = await loadView(storage, project)
          const col = view.columns.find((c) => c.id === toColumnId)
          if (col && col.wipLimit !== null && others.length >= col.wipLimit) {
            failed = `「${col.title}」已达 WIP 上限 ${col.wipLimit}`; patchCode = 400; return
          }
        }
        const want = typeof body.order === 'number' && Number.isFinite(body.order) ? Math.trunc(body.order) : others.length
        const idx = Math.max(0, Math.min(others.length, want))
        row.status = toStatus
        movedFrom = columnIdOf(from)
        others.splice(idx, 0, row)
        others.forEach((r, i) => { r.order = i })
        row.updated_at = Date.now()
        if (from !== toStatus) normalizeStatusOrder(rows, from)
        await saveTasks(storage, rows)
        changedRow = row
      })
    } catch (e) {
      return json(res, 500, { ok: false, error: '移动失败：' + (e instanceof Error ? e.message : String(e)) })
    }
    if (!changedRow) return json(res, failed ? patchCode : 404, { ok: false, error: failed || '移动失败' })
    const row = changedRow as TaskRow
    json(res, 200, { ok: true })
    emit('task:changed', {
      project, action: 'card-move', cardId: id, task_id: id, columnId: toColumnId, status: row.status,
      ...(movedFrom && movedFrom !== toColumnId ? { fromColumnId: movedFrom } : {}),
    })
    if (row.due_date !== null) emit('task:due-changed', duePayload(row, 'changed'))
    await record(u.username, 'taskboard-card-move', project, `task_id=${id} → ${toColumnId}`)
  }, 'taskboard-cards-move')

  /* ---- R9 审核流：提交审核 / 通过 / 退回重做 ---- */
  svc.route('/privhub/api/taskboard/cards/review', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!featureOn(u, 'task.write', 'write')) return json(res, 403, { ok: false, error: '任务写入功能已关闭' })
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const project = str(body.project, 200)
    if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    if (aclDenied(u, 'edit', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const id = str(body.id || body.task_id, 64)
    const action = str(body.action, 16)
    /* 蓝图 bp-fe.md:241：退回重做 = review→doing 的相邻回退（不跳列回待办）。 */
    const targetStatus: TaskStatus = action === 'approve' ? 'done' : action === 'reject' ? 'doing' : action === 'submit' ? 'review' : null as unknown as TaskStatus
    if (!isTaskStatus(targetStatus)) return json(res, 400, { ok: false, error: 'action 需为 submit / approve / reject' })

    let failed = ''
    let patchCode = 400
    let fromStatus: TaskStatus | null = null
    let reviewed: TaskRow | null = null
    try {
      await svc.withFileLock(TASKS_FILE, async () => {
        const rows = await loadTasks(storage)
        const row = rows.find((r) => r.task_id === id && r.project_id === project)
        if (!row) { failed = '任务不存在'; patchCode = 404; return }
        if (!canEditCard(u, row)) { failed = '无权限：仅卡片创建人或指派人可流转此卡片'; patchCode = 403; return }
        fromStatus = row.status
        if (!canTransition(fromStatus, targetStatus)) {
          failed = transitionError(fromStatus, targetStatus); return
        }
        const others = rows.filter((r) => r.project_id === project && r.status === targetStatus && r.task_id !== id).sort((a, b) => a.order - b.order)
        row.status = targetStatus
        row.order = others.length
        row.updated_at = Date.now()
        if (action === 'reject') {
          if (!row.labels.includes(REJECT_LABEL)) row.labels = [...row.labels, REJECT_LABEL].slice(0, 20)
        } else {
          row.labels = row.labels.filter((l) => l !== REJECT_LABEL)
        }
        normalizeStatusOrder(rows, targetStatus)
        if (fromStatus !== targetStatus) normalizeStatusOrder(rows, fromStatus as TaskStatus)
        await saveTasks(storage, rows)
        reviewed = row
      })
    } catch (e) {
      return json(res, 500, { ok: false, error: '操作失败：' + (e instanceof Error ? e.message : String(e)) })
    }
    if (!reviewed) return json(res, failed ? patchCode : 404, { ok: false, error: failed || '操作失败' })
    const row = reviewed as TaskRow
    json(res, 200, { ok: true, columnId: columnIdOf(row.status), status: row.status })
    emit('task:changed', {
      project, action: 'card-review', cardId: id, task_id: id, review: action,
      columnId: columnIdOf(row.status), status: row.status,
      ...(fromStatus && fromStatus !== row.status ? { fromColumnId: columnIdOf(fromStatus) } : {}),
    })
    if (row.due_date !== null) emit('task:due-changed', duePayload(row, 'changed'))
    await record(u.username, 'taskboard-card-review', project, `task_id=${id} ${action} → ${row.status}`)
  }, 'taskboard-cards-review')

  /* ---- R6/R7/R8 列（视图配置：显示名 / WIP；任务状态不可增删） ---- */
  svc.route('/privhub/api/taskboard/columns', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!featureOn(u, 'task.write', 'write')) return json(res, 403, { ok: false, error: '任务写入功能已关闭' })

    if (req.method === 'DELETE') {
      const project = queryParam(req, 'project')
      const id = queryParam(req, 'id')
      if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
      if (aclDenied(u, 'edit', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
      if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
      if (statusOfColumn(id)) return json(res, 400, { ok: false, error: '「待审核」是内置列，不可删除（四态状态列均不可删）' })
      return json(res, 400, { ok: false, error: '自定义列已废弃（批次4：看板列=任务状态，固定四列）' })
    }

    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const project = str(body.project, 200)
    if (!svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    if (aclDenied(u, 'edit', project)) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    if (req.method === 'POST') return json(res, 400, { ok: false, error: '自定义列已废弃（批次4：看板列=任务状态，固定四列）' })

    if (req.method === 'PATCH') {
      const id = str(body.id, 64)
      const status = statusOfColumn(id)
      if (!status) return json(res, 400, { ok: false, error: '自定义列已废弃' })
      let badWip = false
      let ok = false
      try {
        await svc.withFileLock(TASKS_FILE, async () => {
          const view: ViewConfig = await loadView(storage, project)
          const col = view.columns.find((c) => c.id === id)
          if (!col) return
          if (typeof body.title === 'string') {
            const t = str(body.title, 40).trim()
            if (!t) return
            col.title = t
          }
          if (body.wipLimit === null) col.wipLimit = null
          else if (typeof body.wipLimit === 'number' && Number.isFinite(body.wipLimit)) {
            const w = Math.trunc(body.wipLimit)
            if (w < 1 || w > 999) { badWip = true; return }
            col.wipLimit = w
          }
          await saveView(storage, project, view)
          ok = true
        })
      } catch (e) {
        return json(res, 500, { ok: false, error: '设置失败：' + (e instanceof Error ? e.message : String(e)) })
      }
      if (!ok) return json(res, 400, { ok: false, error: badWip ? 'WIP 上限需为 1–999 的整数' : '列不存在或列名为空' })
      json(res, 200, { ok: true })
      emit('task:changed', { project, action: 'column-update', columnId: id })
      await record(u.username, 'taskboard-column-update', project, 'id=' + id)
      return
    }

    json(res, 405, { ok: false, error: 'method not allowed' })
  }, 'taskboard-columns')
}
