/**
 * privhub-task-board · core —— 任务表的「数据契约 + 表存储 + 看板视图投影 + 汇总」
 *
 * 批次4 改造（派工单 G4 · 蓝图修订批次1 P0-4 / P2-27 / P2-28）：
 *   - 权威数据源从 `data/taskboards/<project>.json`（单 JSON 整包读写）改为
 *     **G4 自持的 tasks 表** `data/tasks.json`（一行一任务，按 task_id 主键增删改）。
 *   - status 收敛为蓝图四态 `todo | doing | review | done`；**看板只是这张表的视图**
 *     （列 = 状态，卡片 = 任务行），不再是独立真相源。
 *   - 附件路径约定（P2-27）：`<项目>/.board-attachments/<task_id>/`；
 *     `attachment_refs` 里的每个条目都是这个前缀下的**项目内相对路径**。
 *   - 零跨插件相对 import：存储读取 / HTTP 工具 / 雪花 ID 全部自持。
 *
 * 本文件**不注册任何路由、不持有 ctx**，只放纯逻辑；谁调用谁负责鉴权与记账。
 * 这样项目看板等消费方仍能用同一个加载器读同一份数据，进度不可能漂移。
 *
 * @module privhub-task-board/core
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/* ==================== 路径 ==================== */

const codeRootDir = process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || codeRootDir
const DATA_DIR = join(dataRootDir, 'data')

/** tasks 表（G4 自持，一行一任务）。 */
export const TASKS_FILE = join(DATA_DIR, 'tasks.json')
/** 看板视图配置（仅列的显示名 / WIP 上限；不承载任务真相）。 */
export const VIEWS_FILE = join(DATA_DIR, 'taskboard-views.json')
/** 老版单看板文件目录（仅用于一次性迁移，迁移后不再写入）。 */
const LEGACY_BOARDS_DIR = join(DATA_DIR, 'taskboards')

/* ==================== 契约 ==================== */

/** 蓝图 P0-4 规定的四态。看板的四列就是这四个状态，不再有任意自定义状态。 */
export type TaskStatus = 'todo' | 'doing' | 'review' | 'done'
export const TASK_STATUSES: readonly TaskStatus[] = ['todo', 'doing', 'review', 'done']
export function isTaskStatus(v: unknown): v is TaskStatus {
  return v === 'todo' || v === 'doing' || v === 'review' || v === 'done'
}

export type Priority = 'low' | 'normal' | 'high' | 'urgent'
const PRIORITIES: readonly Priority[] = ['low', 'normal', 'high', 'urgent']
export function isPriority(v: unknown): v is Priority {
  return typeof v === 'string' && (PRIORITIES as readonly string[]).includes(v)
}

export interface RelatedFile { project: string; path: string }

/**
 * tasks 表一行。前 11 个字段是蓝图 P0-4 的硬契约（snake_case，与原表结构逐字对齐）；
 * 后面 5 个是**看板视图字段**（沿用老客户端的优先级/标签/关联文件/创建人/列内序），
 * 它们不改变「status 是唯一权威状态」这一事实，只是挂在行上的展示元数据。
 */
export interface TaskRow {
  /** PK：雪花 ID（字符串承载，避免 JS 精度丢失）。 */
  task_id: string
  project_id: string
  title: string
  desc: string
  status: TaskStatus
  /** 被指派人（user_id / 用户名 / 名册智能体名）；空串 = 未指派。 */
  assignee: string
  /** 截止日：毫秒时间戳；null = 无截止日。G5 日历的增量事件源。 */
  due_date: number | null
  /** 附件引用：P2-27 约定的 `.board-attachments/<task_id>/` 下的项目内相对路径。 */
  attachment_refs: string[]
  created_at: number
  updated_at: number
  /* ---- 看板视图字段（非蓝图核心列，仅为兼容既有客户端） ---- */
  order: number
  priority: Priority
  labels: string[]
  created_by: string
  related_files: RelatedFile[]
}

/** 看板一列（视图对象）。id 固定为 `col_<status>`，内置列不可增删。 */
export interface Column { id: string; title: string; order: number; wipLimit: number | null }
/** 卡片 = 任务行在视图里的投影（保持老客户端字段形状，新增 status / 附件信息）。 */
export interface Card {
  id: string
  title: string
  desc: string
  assignee: string
  priority: Priority
  dueDate: number | null
  columnId: string
  /** 与 columnId 一一对应的权威状态。 */
  status: TaskStatus
  order: number
  labels: string[]
  relatedFiles: RelatedFile[]
  /** 附件目录（项目内相对路径）：`.board-attachments/<task_id>/`。 */
  attachmentRefs: string[]
  attachmentPath: string
  createdBy: string
  createdAt: number
  updatedAt: number
  source: 'human'
}
export interface Board {
  project: string
  columns: Column[]
  cards: Card[]
  updatedAt: number
}

/** 内置列 id（与老版一致，保证既有审核流前端零改动）。 */
export const REVIEW_COL = 'col_review'
export const DONE_COL = 'col_done'
export const TODO_COL = 'col_todo'
export const DOING_COL = 'col_doing'
/** 退回重做时给卡片打的标签。 */
export const REJECT_LABEL = '退回重做'

export function columnIdOf(status: TaskStatus): string {
  return 'col_' + status
}
export function statusOfColumn(columnId: string): TaskStatus | null {
  const s = columnId.startsWith('col_') ? columnId.slice(4) : ''
  return isTaskStatus(s) ? s : null
}
export function attachmentPathOf(taskId: string): string {
  return `.board-attachments/${taskId}/`
}

export function defaultColumns(): Column[] {
  return [
    { id: TODO_COL, title: '待办', order: 0, wipLimit: null },
    { id: DOING_COL, title: '进行中', order: 1, wipLimit: null },
    /* 内置「待审核」列（默认看板含此列）：审核流挂在它身上，列 id 固定不可删除。 */
    { id: REVIEW_COL, title: '待审核', order: 2, wipLimit: null },
    { id: DONE_COL, title: '已完成', order: 3, wipLimit: null },
  ]
}

/**
 * 兼容占位（旧 tests/integrity.mjs 的契约断言扫描 `ensureReviewColumn(b)`）：
 * 批次4 起列由 status 四态固定，服务端恒返回四列，老看板不存在「缺审核列」的情况；
 * 本函数保留为 no-op，只为不破坏既有契约扫描，读路径仍会调用它（见 index.ts 无需调用，
 * 因为 boardFromRows 总用 defaultColumns / loadView 补齐）。
 */
export function ensureReviewColumn(b: Board): void {
  if (!b || !Array.isArray(b.columns)) return
  if (!b.columns.some((c) => c.id === REVIEW_COL)) {
    const at = b.columns.findIndex((c) => c.id === DONE_COL)
    const col: Column = { id: REVIEW_COL, title: '待审核', order: 0, wipLimit: null }
    if (at >= 0) b.columns.splice(at, 0, col)
    else b.columns.push(col)
    b.columns.forEach((c, i) => { c.order = i })
  }
}

/* ==================== 雪花 ID ==================== */

/**
 * 雪花 ID（蓝图 3A §一）：`<时间戳41bit><机器号10bit><序列12bit>`。
 * 与 I3 的机器号 1 区分，默认 2，避免任务 ID 与文件 ID 撞号。
 */
const SNOWFLAKE_EPOCH = Date.UTC(2026, 0, 1)
const SEQ_BITS = 12
const MACHINE_BITS = 10
const MAX_SEQ = (1 << SEQ_BITS) - 1

export class Snowflake {
  private lastMs = 0
  private seq = 0
  constructor(private readonly machineId = 2) {
    const m = Number(machineId)
    this.machineId = Number.isInteger(m) && m >= 0 && m < (1 << MACHINE_BITS) ? m : 2
  }
  next(now = Date.now()): string {
    let ts = now - SNOWFLAKE_EPOCH
    if (ts < 0) ts = 0
    if (ts === this.lastMs) {
      this.seq++
      if (this.seq > MAX_SEQ) {
        while (now - SNOWFLAKE_EPOCH <= this.lastMs) now = Date.now()
        ts = now - SNOWFLAKE_EPOCH
        this.lastMs = ts
        this.seq = 0
      }
    } else {
      this.lastMs = ts
      this.seq = 0
    }
    const id = (BigInt(ts) << BigInt(MACHINE_BITS + SEQ_BITS))
      | (BigInt(this.machineId) << BigInt(SEQ_BITS))
      | BigInt(this.seq)
    return id.toString()
  }
}

const taskSnowflake = new Snowflake(Number(process.env.PRIVHUB_TASKBOARD_MACHINE_ID ?? 2))
/** 发一个任务主键。 */
export function newTaskId(): string {
  return taskSnowflake.next()
}

/* ==================== 表存储（D4：损坏即中止，绝不静默覆盖） ==================== */

export interface StorageLike {
  readText(file: string): Promise<string>
  writeText(file: string, data: string): Promise<void>
}

function looksLikeTaskRows(v: unknown): boolean {
  return Array.isArray(v) && v.every((r) => !!r && typeof r === 'object' && typeof (r as TaskRow).task_id === 'string')
}

async function readJson<T>(storage: StorageLike, file: string, fallback: T, check?: (v: unknown) => boolean): Promise<T> {
  if (!existsSync(file)) return fallback
  let text: string
  try { text = await storage.readText(file) }
  catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return fallback
    throw new Error(`数据文件读取失败（${file}）：${e instanceof Error ? e.message : String(e)}`)
  }
  if (text.trim() === '') return fallback
  let parsed: unknown
  try { parsed = JSON.parse(text) }
  catch (e) { throw new Error(`数据文件损坏，已中止本次操作以免覆盖（${file}）：${e instanceof Error ? e.message : String(e)}`) }
  if (check && !check(parsed)) throw new Error(`数据文件形状不符，已中止本次操作以免覆盖（${file}）`)
  return parsed as T
}

/** 把任意输入规范成一行合法任务（写表前的唯一入口）。 */
export function normalizeTaskRow(raw: Record<string, unknown>, project: string): TaskRow {
  const taskId = typeof raw.task_id === 'string' && raw.task_id !== '' ? raw.task_id : newTaskId()
  const status = isTaskStatus(raw.status) ? raw.status : 'todo'
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback
  const refs: string[] = Array.isArray(raw.attachment_refs)
    ? (raw.attachment_refs as unknown[])
      .filter((x): x is string => typeof x === 'string' && x !== '' && !x.includes('..') && !x.startsWith('/'))
      .slice(0, 200)
    : []
  const related: RelatedFile[] = Array.isArray(raw.related_files)
    ? (raw.related_files as Record<string, unknown>[])
      .filter((x) => !!x && typeof x === 'object')
      .map((x) => ({ project: String(x.project ?? '').slice(0, 200), path: String(x.path ?? '').slice(0, 1000) }))
      .filter((x) => x.project !== '' && x.path !== '' && !x.path.includes('..'))
      .slice(0, 50)
    : []
  const labels: string[] = Array.isArray(raw.labels)
    ? (raw.labels as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '').slice(0, 20)
    : []
  return {
    task_id: taskId,
    project_id: typeof raw.project_id === 'string' && raw.project_id !== '' ? raw.project_id : project,
    title: String(raw.title ?? '').slice(0, 200),
    desc: String(raw.desc ?? '').slice(0, 20000),
    status,
    assignee: String(raw.assignee ?? '').slice(0, 64),
    due_date: raw.due_date === null || raw.due_date === undefined ? null : num(raw.due_date, 0) || null,
    attachment_refs: refs,
    created_at: num(raw.created_at, Date.now()),
    updated_at: num(raw.updated_at, Date.now()),
    order: Math.trunc(num(raw.order, 0)),
    priority: isPriority(raw.priority) ? raw.priority : 'normal',
    labels,
    created_by: String(raw.created_by ?? '').slice(0, 64),
    related_files: related,
  }
}

/** 读整张 tasks 表（不是某个项目的看板包）。 */
export async function loadTasks(storage: StorageLike): Promise<TaskRow[]> {
  const rows = await readJson<unknown[]>(storage, TASKS_FILE, [], looksLikeTaskRows)
  return rows.map((r) => normalizeTaskRow(r as Record<string, unknown>, String((r as TaskRow).project_id ?? '')))
}

/** 写整张 tasks 表。调用方必须持有 `svc.withFileLock(TASKS_FILE, …)`。 */
export async function saveTasks(storage: StorageLike, rows: TaskRow[]): Promise<void> {
  await storage.writeText(TASKS_FILE, JSON.stringify(rows, null, 2))
}

/** 行内按 order 重排为 0..n-1（拖拽/删除后调用）。 */
export function normalizeStatusOrder(rows: TaskRow[], status: TaskStatus): void {
  rows.filter((r) => r.status === status).sort((a, b) => a.order - b.order).forEach((r, i) => { r.order = i })
}

/* ==================== 视图配置（只存显示名 / WIP，不存任务） ==================== */

export interface ViewConfig { columns: Column[] }

export async function loadView(storage: StorageLike, project: string): Promise<ViewConfig> {
  const all = await readJson<Record<string, ViewConfig>>(storage, VIEWS_FILE, {}, (v) => !!v && typeof v === 'object' && !Array.isArray(v))
  const raw = all[project]
  const cols = defaultColumns()
  if (raw && Array.isArray(raw.columns)) {
    for (const c of raw.columns) {
      const hit = cols.find((x) => x.id === c?.id)
      if (!hit) continue
      if (typeof c.title === 'string' && c.title.trim()) hit.title = String(c.title).slice(0, 40)
      if (c.wipLimit === null) hit.wipLimit = null
      else if (typeof c.wipLimit === 'number' && Number.isFinite(c.wipLimit)) hit.wipLimit = Math.trunc(c.wipLimit)
    }
  }
  return { columns: cols }
}

export async function saveView(storage: StorageLike, project: string, view: ViewConfig): Promise<void> {
  const all = await readJson<Record<string, ViewConfig>>(storage, VIEWS_FILE, {}, (v) => !!v && typeof v === 'object' && !Array.isArray(v))
  all[project] = { columns: defaultColumns().map((d) => {
    const c = view.columns.find((x) => x.id === d.id) ?? d
    return { id: d.id, title: c.title, order: d.order, wipLimit: c.wipLimit }
  }) }
  await storage.writeText(VIEWS_FILE, JSON.stringify(all, null, 2))
}

/* ==================== 视图投影（看板 = tasks 表的只读视图） ==================== */

export function rowToCard(row: TaskRow): Card {
  return {
    id: row.task_id,
    title: row.title,
    desc: row.desc,
    assignee: row.assignee,
    priority: row.priority,
    dueDate: row.due_date,
    columnId: columnIdOf(row.status),
    status: row.status,
    order: row.order,
    labels: [...row.labels],
    relatedFiles: row.related_files.map((f) => ({ ...f })),
    attachmentRefs: [...row.attachment_refs],
    attachmentPath: attachmentPathOf(row.task_id),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    source: 'human',
  }
}

export function boardFromRows(project: string, rows: TaskRow[], view?: ViewConfig): Board {
  const cols = view?.columns ?? defaultColumns()
  const cards = rows.filter((r) => r.project_id === project).map(rowToCard)
  return {
    project,
    columns: cols.map((c) => ({ ...c })),
    cards,
    updatedAt: rows.reduce((m, r) => Math.max(m, r.updated_at), 0) || Date.now(),
  }
}

/* ==================== 汇总（项目看板 / G16 取数用） ==================== */

export const SUMMARY_CARDS_MAX = 200

export interface TaskSummaryColumn { id: string; title: string; order: number; count: number; wipLimit: number | null }
export interface TaskSummaryCard {
  id: string; title: string; columnId: string; order: number; priority: Priority
  assignee: string; dueDate: number | null; labels: string[]; updatedAt: number
}
export interface TaskSummary {
  total: number
  byColumn: TaskSummaryColumn[]
  doneColumnId: string
  doneCount: number
  donePercent: number
  cards: TaskSummaryCard[]
  cardsTruncated: boolean
  updatedAt: number
}

/** 纯函数：把一份看板视图压成进度摘要。 */
export function summarizeBoard(board: Board): TaskSummary {
  const cols = [...board.columns].sort((a, b) => a.order - b.order)
  const byColumn: TaskSummaryColumn[] = cols.map((c) => ({
    id: c.id, title: c.title, order: c.order,
    count: board.cards.filter((k) => k.columnId === c.id).length,
    wipLimit: c.wipLimit,
  }))
  const total = board.cards.length
  const done = byColumn.find((c) => c.id === DONE_COL)
  const doneCount = done ? done.count : 0
  const donePercent = total > 0 ? Math.round((doneCount / total) * 100) : 0
  const colIndex = new Map(cols.map((c, i) => [c.id, i]))
  const ordered = [...board.cards].sort((a, b) => {
    const ca = colIndex.has(a.columnId) ? (colIndex.get(a.columnId) as number) : cols.length
    const cb = colIndex.has(b.columnId) ? (colIndex.get(b.columnId) as number) : cols.length
    return (ca - cb) || ((Number(a.order) || 0) - (Number(b.order) || 0))
  })
  const cards: TaskSummaryCard[] = ordered.slice(0, SUMMARY_CARDS_MAX).map((k) => ({
    id: k.id, title: k.title, columnId: k.columnId, order: Number(k.order) || 0,
    priority: k.priority, assignee: k.assignee, dueDate: k.dueDate,
    labels: Array.isArray(k.labels) ? k.labels : [], updatedAt: k.updatedAt,
  }))
  return {
    total, byColumn, doneColumnId: DONE_COL, doneCount, donePercent,
    cards, cardsTruncated: board.cards.length > SUMMARY_CARDS_MAX, updatedAt: board.updatedAt,
  }
}

/** 便捷入口：读 tasks 表 + 投影 + 汇总。 */
export async function loadTaskSummary(storage: StorageLike, project: string): Promise<TaskSummary> {
  return summarizeBoard(boardFromRows(project, await loadTasks(storage)))
}

/* ==================== 老数据一次性迁移（只读识别，首次写入才落盘） ==================== */

function looksLikeBoard(v: unknown): boolean {
  const b = v as Board
  return !!b && typeof b === 'object' && Array.isArray((b as Board).columns) && (b as Board).columns.length > 0 && Array.isArray((b as Board).cards)
}

export function legacyBoardFile(project: string): string {
  return join(LEGACY_BOARDS_DIR, project + '.json')
}

/**
 * 把老版单 JSON 看板读成 tasks 行（不写盘）。
 * 自定义列统一归入 `doing` —— 四态枚举里没有「自定义状态」，这是唯一无损于工作语义的落点。
 * 老卡片 id 不复用：新行一律发雪花主键；老附件路径若指向旧目录则改挂到新目录。
 */
export async function migrateLegacyRows(storage: StorageLike, project: string): Promise<TaskRow[]> {
  const file = legacyBoardFile(project)
  if (!existsSync(file)) return []
  const board = await readJson<Board>(storage, file, defaultBoard(project) as Board, looksLikeBoard)
  return (board.cards ?? []).map((card) => {
    const status = statusOfColumn(card.columnId) ?? 'doing'
    const taskId = newTaskId()
    const oldPrefix = attachmentPathOf(String(card.id ?? ''))
    const refs = (card as Card).attachmentRefs?.length
      ? (card as Card).attachmentRefs.map((p) => p.startsWith(oldPrefix) ? attachmentPathOf(taskId) + p.slice(oldPrefix.length) : p)
      : ((card as Card).relatedFiles ?? [])
        .filter((f) => f.project === project && f.path.includes('.board-attachments/'))
        .map((f) => f.path.replace(oldPrefix, attachmentPathOf(taskId)))
    return normalizeTaskRow({
      task_id: taskId,
      project_id: project,
      title: card.title,
      desc: card.desc,
      status,
      assignee: card.assignee,
      due_date: card.dueDate,
      attachment_refs: refs,
      created_at: card.createdAt,
      updated_at: card.updatedAt,
      order: card.order,
      priority: card.priority,
      labels: card.labels,
      created_by: card.createdBy,
      related_files: card.relatedFiles,
    }, project)
  })
}

function defaultBoard(project: string): Board {
  return { project, columns: defaultColumns(), cards: [], updatedAt: Date.now() }
}
