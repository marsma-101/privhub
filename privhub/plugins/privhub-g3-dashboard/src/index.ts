/**
 * privhub-g3-dashboard —— G3 项目驾驶舱（后端只读聚合面）
 *
 * 蓝图依据：PrivHub全功能蓝图v2.md:49（G3 项目驾驶舱 · 项目总览统计 ✔）
 *          + 同文件:104（G3 调用清单：I1 核身 / I3.stats 数量容量类型 / I2 项目可见判权）。
 *
 * ## 这一条接口是什么
 *   GET /privhub/api/dashboard/overview —— 前端 overview.js（L1 首页首屏）的完整数据源。
 *   前端契约以 privhub-shell-home/client/overview.js 的消费为准（见该文件 :85-169）：
 *     { ok, projects[], totals{projects,visible,withTasks,tasks,done,blockers,
 *       blockedProjects,avgPercent,buckets{todo,doing,review,done}}, truncated,
 *       search{q,matched,truncated}|null, tasksDisabled, mine{total,open,project,...}, personal }
 *   me.js / project-head.js 也吃同一份数据（mine / personal / projects[].node / .dueAt），
 *   所以这里一次性把契约给全，不让三个调用方各自拿到半份。
 *
 * ## 三条不可越界的事实（与 overview.js:10-16 对应）
 *   1. **可见范围服务端算**：indexableProjects + 逐个 canAccess；前端不拼项目清单。
 *      个人空间已被 indexableProjects 排除；管理员也看不到别人的个人空间（canAccess 内核）。
 *   2. **不编造进度**：没有任务卡的项目 hasBoard=false、percent=null（前端显示「—」而非 0%）。
 *   3. **统计口径**：totals.projects = 截断后条数（受上限 60 限制），
 *      totals.visible = 未截断的可见总数（KPI「可见项目」用它，否则 500 个会被显示成 60 个）。
 *      ?q= 在截断之前按**全量可见名单**筛；totals 不随 q 变化（KPI 是全盘口径）。
 *
 * ## 数据来源（蓝图调用点逐个标注）
 *   · I1 核身：ctx.privhub.requireUser(req,res)（兼容层），I1 privhubAuth 权威由它内部兜底。
 *   · I2 判权：ctx.privhub.indexableProjects(u) + ctx.privhub.canAccess(u,p)。
 *   · I3.stats：ctx.fileindex.api.stats({project_id}) —— 每项目的文件数/容量/类型分布；
 *     只在首屏项目里取（截断之后），不做全库递归扫描。
 *   · 任务数据：G4 自持真相源 data/tasks.json（task-board/src/core.ts:29 的 TASKS_FILE），
 *     经 ctx.storage.readText 读，投影/汇总纯逻辑在本文件内实现（口径与 G4 的 summarizeBoard 一致）。
 *   · 成员数：扫用户表（users[].projects，仅普通用户），不递归扫文件。
 *
 * ## 零相对 import：所有服务用 ctx.reflect.get 探测，L3 自动发现装配期不报装配错。
 *
 * @module privhub-g3-dashboard
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

export const name = 'privhub-g3-dashboard'
/* 不 inject：L3 在 core 之后挂载，依赖全部运行期 reflect 探测，缺失时路由给 503 而不是拖垮进程。 */
export const inject: string[] = []

/* ============ 底座最小契约（只声明本插件用到的方法） ============ */

type Bucket = 'todo' | 'doing' | 'review' | 'done'
const BUCKETS: Bucket[] = ['todo', 'doing', 'review', 'done']

interface UserLike {
  username: string
  role: string
  projects?: readonly string[]
  displayName?: string
}
interface UserRecordLike extends UserLike { projects?: readonly string[] }

interface PrivhubLike {
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  requireUser(req: IncomingMessage, res: ServerResponse): UserLike | null
  indexableProjects(user: UserLike): Promise<string[]>
  canAccess(user: UserLike, project: string): boolean
  personalDirOf(user: UserLike): string | null
  /** F2-05/07 双保险：users.personalDir + retiredPersonalDirs 权威判定（core 已实现）。 */
  isPersonalDir?(name: string): boolean
  ownerOfPersonalDir?(name: string): string | null
  listFiles(project: string, subPath?: string): Promise<unknown[]>
  users?: Map<string, UserRecordLike>
}
interface StorageLike { readText(file: string): Promise<string> }
interface CapLike { can(user: UserLike | null, feature: string, need?: string): boolean }
interface StatsResult {
  /** I3IndexApi 的结构化结果：{ok,value,code?,error?}（index-api.ts:33-41）。 */
  ok: boolean
  value?: { count: number; bytes: number; by_type: Record<string, number> }
  code?: string
  error?: string
}
interface FileIndexLike {
  api?: { stats(input: { project_id?: string }): StatsResult | Promise<StatsResult> }
}

/** 一次总览最多聚合多少个项目（与旧聚合口径一致，防超大部署拖死首屏）。 */
const OVERVIEW_MAX_PROJECTS = 60

/** 任务行（G4 tasks.json 的硬契约，snake_case，见 task-board/src/core.ts:57-78）。 */
interface TaskRow {
  task_id: string
  project_id: string
  title: string
  status: 'todo' | 'doing' | 'review' | 'done'
  assignee: string
  due_date: number | null
  created_at: number
  updated_at: number
  order: number
}

interface BucketInfo { id: string; title: string; order: number; count: number; wipLimit: number | null }
interface CardLike {
  id: string
  title: string
  columnId: string
  assignee: string
  dueDate: number | null
  updatedAt: number
}
interface TaskSummary {
  total: number
  byColumn: BucketInfo[]
  doneColumnId: string
  doneCount: number
  donePercent: number
  cards: CardLike[]
  cardsTruncated: boolean
  updatedAt: number
}

interface BlockerReason { kind: 'overdue' | 'wip' | 'plan' | 'partial'; text: string }
interface OverviewProject {
  project: string
  hasBoard: boolean
  total: number
  doneCount: number
  percent: number | null
  buckets: Record<Bucket, number>
  blockers: number
  reasons: BlockerReason[]
  node: string
  members: number | null
  files: number | null
  bytesText: string
  dueAt: number | null
  health: 'good' | 'warn' | 'normal'
  updatedAt: number | null
}
interface OverviewTotals {
  projects: number
  visible: number
  withTasks: number
  tasks: number
  done: number
  blockers: number
  blockedProjects: number
  avgPercent: number | null
  buckets: Record<Bucket, number>
}
interface OverviewInput {
  project: string
  tasks: TaskSummary | null
  // dashboard 计划数据（node/blocked 项），从 data/dashboards/<project>.json 读
  plan: Array<{ text: string; state: string; note?: string }>
  members?: number
  files?: number | null
  bytesText?: string
}

const emptyBuckets = (): Record<Bucket, number> => ({ todo: 0, doing: 0, review: 0, done: 0 })

function svcOf<T>(ctx: Context, key: string): T | null {
  try {
    const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
    return (r?.get?.(key, false) as T | undefined) ?? null
  } catch { return null }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

function bytesText(n: number): string {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0, v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (i === 0 ? String(Math.round(v)) : v.toFixed(1)) + ' ' + units[i]
}

/* ============ G4 tasks.json → TaskSummary（与 task-board/src/core.ts:371 同口径） ============ */

const COL_TITLES: Record<string, string> = {
  col_todo: '待办', col_doing: '进行中', col_review: '待审核', col_done: '已完成',
}
const SUMMARY_CARDS_MAX = 200

function summarizeTasks(rows: TaskRow[], project: string): TaskSummary {
  const mine = rows.filter((r) => r.project_id === project)
  const byColumn: BucketInfo[] = (['col_todo', 'col_doing', 'col_review', 'col_done'] as const).map((id, order) => ({
    id, title: COL_TITLES[id], order,
    count: mine.filter((r) => r.status === (id.replace('col_', '') as TaskRow['status'])).length,
    wipLimit: null,
  }))
  const total = mine.length
  const doneCount = byColumn.find((c) => c.id === 'col_done')?.count ?? 0
  const donePercent = total > 0 ? Math.round((doneCount / total) * 100) : 0
  const ordered = [...mine].sort((a, b) => (a.order - b.order) || (a.created_at - b.created_at))
  const cards: CardLike[] = ordered.slice(0, SUMMARY_CARDS_MAX).map((r) => ({
    id: r.task_id,
    title: r.title || '',
    columnId: 'col_' + r.status,
    assignee: r.assignee || '',
    dueDate: typeof r.due_date === 'number' ? r.due_date : null,
    updatedAt: r.updated_at || r.created_at || 0,
  }))
  return {
    total, byColumn, doneColumnId: 'col_done', doneCount, donePercent,
    cards, cardsTruncated: mine.length > SUMMARY_CARDS_MAX,
    updatedAt: mine.reduce((m, r) => Math.max(m, r.updated_at || 0), 0),
  }
}

/* ============ 聚合纯逻辑（移植 _deprecated-review/overview.ts:221-296 的口径） ============ */

function bucketOfColumn(col: { id: string; title: string }, doneColumnId: string): Bucket {
  if (col.id === doneColumnId) return 'done'
  if (col.id === 'col_todo') return 'todo'
  if (col.id === 'col_doing') return 'doing'
  if (/待审核|审核|review/i.test(col.id) || /待审核|审核|review/i.test(col.title)) return 'review'
  if (/待办|未开始|todo|backlog/i.test(col.title)) return 'todo'
  return 'doing'
}

function blockerSignals(tasks: TaskSummary | null, plan: OverviewInput['plan']): { count: number; reasons: BlockerReason[] } {
  const reasons: BlockerReason[] = []
  let count = 0
  if (tasks) {
    const t0 = new Date(); t0.setHours(0, 0, 0, 0)
    const overdue = tasks.cards.filter((c) => c.columnId !== tasks.doneColumnId && c.dueDate !== null && c.dueDate < t0.getTime())
    if (overdue.length) {
      count += overdue.length
      reasons.push({ kind: 'overdue', text: overdue.length + ' 个任务已逾期未完成' })
    }
    for (const col of tasks.byColumn) {
      if (col.wipLimit !== null && col.count > col.wipLimit) {
        const over = col.count - col.wipLimit
        count += over
        reasons.push({ kind: 'wip', text: '「' + col.title + '」超出 WIP 上限 ' + over + ' 个（' + col.count + '/' + col.wipLimit + '）' })
      }
    }
    if (tasks.cardsTruncated) reasons.push({ kind: 'partial', text: '卡片明细已截断，逾期数与截止按已取回的部分统计' })
  }
  for (const p of plan) {
    if (p.state === 'blocked') { count++; reasons.push({ kind: 'plan', text: p.text + (p.note ? '（' + p.note + '）' : '') }) }
  }
  return { count, reasons }
}

function projectOverview(input: OverviewInput): OverviewProject {
  const { project, tasks, plan } = input
  const buckets = emptyBuckets()
  let total = 0, doneCount = 0
  if (tasks) {
    total = tasks.total
    doneCount = tasks.doneCount
    for (const col of tasks.byColumn) buckets[bucketOfColumn(col, tasks.doneColumnId)] += col.count
  }
  const { count, reasons } = blockerSignals(tasks, plan)
  const hasBoard = !!tasks && total > 0
  const percent = hasBoard ? tasks!.donePercent : null
  const health: OverviewProject['health'] = count > 0 ? 'warn' : (hasBoard && doneCount === total ? 'good' : 'normal')
  let dueAt: number | null = null
  if (tasks) {
    for (const c of tasks.cards) {
      if (c.columnId === tasks.doneColumnId || c.dueDate === null) continue
      if (dueAt === null || c.dueDate < dueAt) dueAt = c.dueDate
    }
  }
  const doing = plan.find((p) => p.state === 'doing')
  const pending = plan.find((p) => p.state === 'todo' || p.state === 'blocked')
  const node = doing ? doing.text : (pending ? pending.text : '')
  return {
    project, hasBoard, total, doneCount, percent, buckets,
    blockers: count, reasons, node,
    members: typeof input.members === 'number' ? input.members : null,
    files: input.files ?? null,
    bytesText: input.bytesText ?? '',
    dueAt, health,
    updatedAt: tasks ? tasks.updatedAt : null,
  }
}

function aggregateOverview(inputs: OverviewInput[], opts: { visibleTotal?: number } = {}): { projects: OverviewProject[]; totals: OverviewTotals; truncated: boolean; scannedAt: number } {
  const truncated = inputs.length > OVERVIEW_MAX_PROJECTS
  const used = truncated ? inputs.slice(0, OVERVIEW_MAX_PROJECTS) : inputs
  const projects = used.map(projectOverview)
  const buckets = emptyBuckets()
  let tasks = 0, done = 0, blockers = 0, withTasks = 0, pctSum = 0, blockedProjects = 0
  for (const p of projects) {
    tasks += p.total; done += p.doneCount; blockers += p.blockers
    if (p.blockers > 0) blockedProjects++
    for (const k of BUCKETS) buckets[k] += p.buckets[k]
    if (p.percent !== null) { withTasks++; pctSum += p.percent }
  }
  return {
    projects,
    totals: {
      projects: projects.length,
      visible: typeof opts.visibleTotal === 'number' ? opts.visibleTotal : projects.length,
      withTasks, tasks, done, blockers, blockedProjects,
      avgPercent: withTasks > 0 ? Math.round(pctSum / withTasks) : null,
      buckets,
    },
    truncated,
    scannedAt: Date.now(),
  }
}

/* ============ 装配 ============ */

export function apply(ctx: Context): void {
  const ph = svcOf<PrivhubLike>(ctx, 'privhub')
  const storage = svcOf<StorageLike>(ctx, 'storage')
  const cap = svcOf<CapLike>(ctx, 'cap')
  const fileindex = svcOf<FileIndexLike>(ctx, 'fileindex')
  if (!ph || typeof ph.route !== 'function' || typeof ph.requireUser !== 'function') {
    console.warn('[g3-dashboard] ctx.privhub 未就绪，项目总览路由未注册')
    return
  }

  const TASKS_FILE = join(
    process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd(),
    'data', 'tasks.json',
  )
  const DASHBOARDS_DIR = join(
    process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd(),
    'data', 'dashboards',
  )

  /** 读整张 tasks 表；读失败降级为空表（不编造数字、不让整页 500）。 */
  const loadTaskRows = async (): Promise<TaskRow[]> => {
    if (!storage) return []
    try {
      const text = await storage.readText(TASKS_FILE)
      const arr = JSON.parse(text)
      if (!Array.isArray(arr)) return []
      return arr.filter((r): r is TaskRow => !!r && typeof r === 'object' && typeof r.task_id === 'string' && typeof r.project_id === 'string')
    } catch { return [] }
  }

  /** 读项目的 dashboard 文档，只抽 plan 组件 items（node / 计划卡点口径）。 */
  const loadPlan = async (project: string): Promise<OverviewInput['plan']> => {
    if (!storage) return []
    try {
      const text = await storage.readText(join(DASHBOARDS_DIR, project + '.json'))
      const doc = JSON.parse(text) as { sections?: Array<{ widgets?: Array<{ type?: string; items?: Array<{ text?: string; state?: string; note?: string }> }> }> }
      const out: OverviewInput['plan'] = []
      for (const sec of doc.sections || []) {
        for (const w of sec.widgets || []) {
          if (w.type !== 'plan') continue
          for (const it of w.items || []) out.push({ text: String(it.text || ''), state: String(it.state || ''), note: it.note ? String(it.note) : undefined })
        }
      }
      return out
    } catch { return [] }
  }

  ph.route('/privhub/api/dashboard/overview', async (req, res) => {
    const u = ph!.requireUser(req, res)
    if (!u) return
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })

    const canTasks = !cap || typeof cap.can !== 'function' || cap.can(u, 'task.write', 'read')

    /* I2 可见范围：indexableProjects（排除个人空间）后逐个 canAccess。
     * 绝不用 allProjects —— 那会把无权项目/别人的私有目录算进 KPI。 */
    let all: string[]
    try { all = (await ph!.indexableProjects(u)).filter((p) => ph!.canAccess(u, p)) }
    catch (e) { return json(res, 500, { ok: false, error: '可见项目判定失败：' + (e instanceof Error ? e.message : String(e)) }) }
    /* F2-05/07 双保险（蓝图 3-C §7.7）：即便 indexableProjects 的实现（兼容层/未来回归）
     * 意外放出了个人空间，这里再按 users.personalDir / retiredPersonalDirs 权威过滤一层——
     * 个人空间只有归属者本人可能拿到，但总览里【任何人都不显示】（含本人：个人空间走"我的"入口）。 */
    if (typeof ph!.isPersonalDir === 'function') {
      all = all.filter((p) => !ph!.isPersonalDir!(p))
    }

    const q = String(new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? '').trim().toLowerCase()
    const scoped = all.slice(0, OVERVIEW_MAX_PROJECTS + 1) // 多取一个供 truncated 判定

    /* 成员数：只数普通用户（管理层对项目可见但不算项目成员），扫用户表即可，不递归扫文件。 */
    const memberCount = new Map<string, number>()
    try {
      const users = ph!.users
      if (users && typeof users.values === 'function') {
        for (const usr of users.values()) {
          if (!usr || usr.role !== 'user' || !Array.isArray(usr.projects)) continue
          for (const p of usr.projects) memberCount.set(p, (memberCount.get(p) || 0) + 1)
        }
      }
    } catch { /* 用户表不可读：成员数留空，不编造 */ }

    const rows = canTasks ? await loadTaskRows() : []
    const loadInput = async (p: string): Promise<OverviewInput> => {
      const [plan] = await Promise.all([loadPlan(p)])
      /* I3.stats（蓝图 G3 调用点）：文件数/容量/类型分布，截断后的首屏项目才取。
       * API 形状见 privhub-svc-fileindex/src/index-api.ts:367（返回 {ok,data:{count,...}}）。 */
      let files: number | null = null
      let bytes = ''
      if (fileindex?.api && typeof fileindex.api.stats === 'function') {
        try {
          const r = await fileindex.api.stats({ project_id: p })
          if (r && r.ok && r.value) { files = r.value.count; bytes = bytesText(r.value.bytes || 0) }
        } catch { /* I3 不可用：文件数留 null，前端显示「—」，不拿 0 冒充 */ }
      }
      return {
        project: p,
        tasks: canTasks ? summarizeTasks(rows, p) : null,
        plan,
        members: memberCount.get(p) ?? 0,
        files,
        bytesText: bytes,
      }
    }

    const inputs: OverviewInput[] = []
    for (const p of scoped) inputs.push(await loadInput(p))
    /* visibleTotal 传未截断数：「可见项目」KPI 是真实总数，不是截断后的 60。 */
    const result = aggregateOverview(inputs, { visibleTotal: all.length })

    /* ?q= 在截断之前按全量可见名单筛，命中但首屏之外的项目补读进来。
     * KPI（totals）仍按全盘，不随筛选漂移。 */
    let projects = result.projects
    let search: { q: string; matched: number; truncated: boolean } | null = null
    if (q) {
      const hits = all.filter((p) => p.toLowerCase().includes(q))
      const inScope = new Set(scoped)
      const extra = hits.filter((p) => !inScope.has(p)).slice(0, OVERVIEW_MAX_PROJECTS)
      const extraInputs: OverviewInput[] = []
      for (const p of extra) extraInputs.push(await loadInput(p))
      projects = [
        ...result.projects.filter((p) => p.project.toLowerCase().includes(q)),
        ...aggregateOverview(extraInputs).projects,
      ]
      search = { q, matched: hits.length, truncated: hits.length > projects.length }
    }

    /* 我的任务：按显示名/用户名匹配 assignee；跳转目标取「我的未完成最多」的项目。 */
    const names = new Set([String(u.displayName || ''), u.username].filter(Boolean))
    let mine = 0, mineOpen = 0
    let mineProject: string | null = null, mineProjectOpen = 0
    if (canTasks) {
      for (const it of inputs) {
        if (!it.tasks) continue
        let openHere = 0
        for (const c of it.tasks.cards) {
          if (!names.has(c.assignee)) continue
          mine++
          if (c.columnId !== it.tasks.doneColumnId) { mineOpen++; openHere++ }
        }
        if (openHere > mineProjectOpen) { mineProjectOpen = openHere; mineProject = it.project }
      }
    }

    /* 个人入口：只给本人的目录名与顶层条目数（非递归）；读失败 entries=null 不是 0。 */
    let personal: { dir: string; entries: number | null } | null = null
    const ownDir = typeof ph!.personalDirOf === 'function' ? ph!.personalDirOf(u) : null
    if (ownDir) {
      try {
        const list = await ph!.listFiles(ownDir, '')
        personal = { dir: ownDir, entries: Array.isArray(list) ? list.length : null }
      } catch { personal = { dir: ownDir, entries: null } }
    }

    /* 我的任务明细（me.js 用）：只来自 inputs（已按权限过滤），不另开查询路径。 */
    const myTasks: Array<{
      project: string; id: string; title: string; columnId: string; columnTitle: string
      done: boolean; dueDate: number | null; priority: string; labels: string[]
    }> = []
    let tasksPartial = false
    if (canTasks) {
      for (const it of inputs) {
        if (!it.tasks) continue
        if (it.tasks.cardsTruncated) tasksPartial = true
        const colTitle = new Map(it.tasks.byColumn.map((c) => [c.id, c.title]))
        for (const c of it.tasks.cards) {
          if (!names.has(c.assignee)) continue
          myTasks.push({
            project: it.project, id: c.id, title: c.title || '',
            columnId: c.columnId, columnTitle: colTitle.get(c.columnId) || '',
            done: c.columnId === it.tasks.doneColumnId, dueDate: c.dueDate,
            priority: '', labels: [],
          })
        }
      }
      myTasks.sort((a, b) => {
        if (a.done !== b.done) return a.done ? 1 : -1
        const da = a.dueDate === null ? Infinity : a.dueDate
        const db = b.dueDate === null ? Infinity : b.dueDate
        return da - db || a.project.localeCompare(b.project, 'zh-Hans-CN')
      })
    }

    /* P1-06：五项精确口径（bp-fe.md §3.6）。?project= 指定当前项目时按该项目算，
     * 否则按全部可见项目聚合；数据源不可用时返回 null（前台显示「—」，不以 0 冒充）。 */
    const projectParam = String(new URL(req.url ?? '/', 'http://x').searchParams.get('project') ?? '').trim()
    const metricProjects = projectParam ? (all.includes(projectParam) && !ph!.isPersonalDir?.(projectParam) ? [projectParam] : []) : all
    let fileCount: number | null = null
    let storageBytes: number | null = null
    if (fileindex?.api && typeof fileindex.api.stats === 'function') {
      try {
        fileCount = 0; storageBytes = 0
        for (const p of metricProjects) {
          const r = await fileindex.api.stats({ project_id: p })
          if (r && r.ok && r.value) { fileCount += r.value.count; storageBytes += r.value.bytes || 0 }
        }
      } catch { fileCount = null; storageBytes = null }
    }
    const scopedRows = projectParam ? rows.filter((r) => r.project_id === projectParam) : rows.filter((r) => metricProjects.includes(r.project_id))
    const notArchived = scopedRows.filter((r) => String(r.status) !== 'archived')
    const doneCards = notArchived.filter((r) => r.status === 'done').length
    const completionRate = notArchived.length > 0 ? Math.round((doneCards / notArchived.length) * 100) : (canTasks ? 0 : null)
    const ledger = (ctx as any).reflect?.get?.('ledger', false) ?? (ctx as any).ledger
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0); dayStart.setMilliseconds(0)
    const dayEnd = new Date(dayStart.getTime() + 86400000)
    const OPS = new Set(['upload', 'delete', 'restore', 'rename', 'save', 'move', 'card:create', 'card:update', 'card:move', 'card:review', 'card:delete'])
    let todayOps: number | null = null
    let failedChains: number | null = null
    if (ledger && typeof ledger.query === 'function') {
      try {
        const entries = await ledger.query({ from: dayStart.getTime(), to: dayEnd.getTime(), limit: 100000 })
        todayOps = entries.filter((e: any) => OPS.has(String(e.action ?? '').replace(/^audit:/, ''))
          && (!projectParam || String(e.target ?? '').includes(projectParam))).length
      } catch { todayOps = null }
    }
    if (ledger && typeof ledger.stats === 'function') {
      try { failedChains = (await ledger.stats()).jobs?.failed ?? null } catch { failedChains = null }
    }
    const t0 = dayStart.getTime()
    const overdueCards = notArchived.filter((r) => r.status !== 'done' && typeof r.due_date === 'number' && r.due_date < t0).length
    const blockerAlerts = (failedChains === null && overdueCards === 0)
      ? null
      : { overdueCards, failedChains, total: overdueCards + (failedChains ?? 0) }

    json(res, 200, {
      ok: true,
      ...result,
      projects,
      search,
      tasksDisabled: !canTasks,
      mine: { total: mine, open: mineOpen, project: mineProject, tasks: myTasks, partial: tasksPartial },
      personal,
      fiveMetrics: {
        fileCount, storageBytes, completionRate, todayOps,
        blockerAlerts,
        scope: projectParam || 'visible',
        refreshSeconds: 30,
        definitions: {
          fileCount: '当前项目状态「正常」的索引条目数（不含回收站中/悬空/孤儿，不含个人空间）',
          storageBytes: '上述条目大小之和（索引聚合计数，不整库重扫）',
          completionRate: '已完成/全部未归档卡片数，四舍五入整数百分比',
          todayOps: '当日已收口操作条数（本地时区自然日，不含查询与系统自检）',
          blockerAlerts: '逾期卡片数 + 失败任务链数，任一≥1 显示告警',
        },
      },
    })
  }, 'g3-dashboard-overview')
}
