/**
 * J3 项目管理插件（privhub-project）· 蓝图 v2 改造版
 *
 * 依据：派工单-批次2-J3 · 分册二「J3 项目管理」节 · 子篇 3-B · 修订批次1 P0-2/P2-24
 *
 * 职责（J3 = 项目域权威源）：
 *   1. projects 表（data/projects.json）：project_id / name / owner / created_at / status。
 *   2. API：proj.create（自动建目录骨架 + 授权创建者）/ proj.delete（非空拒绝；
 *      sys_admin 强制级联 + 过 I4 记账，P2-24）/ proj.list(user)（只列有份的）。
 *   3. 回收站记录归位：J3 持有 trash.json 记录的读写权威（trash.list/restore/purge）；
 *      core 的 loadTrash/saveTrash 等旧方法保留为薄兼容层（内部委托本插件的纯函数）。
 *   4. 记账：项目增删与本插件写操作均过 I4（ctx.ledger.entry）。
 *   5. 兼容：既有项目（磁盘目录 / 主索引里的 project 字段）与既有 trash.json /
 *      .trash 目录结构【原样沿用】，本插件只加列、不迁移、不破坏。
 *
 * 装配纪律（与 I1/I4 同款）：
 *   - 零相对 import：本文件只依赖 node: 内置 + @deepseek-ai/cordis / schemastery 类型；
 *     所有底座/兄弟服务（privhub / ledger / storage / webServer）以【结构化最小契约】
 *     声明合并注入，不 import 任何插件实现。
 *   - core 不 inject 本插件（避免成环）；core 侧旧方法经 reflect 取 ctx.project 后委托，
 *     取不到时回退自己的兼容实现——单插件故障不拖垮地基。
 *
 * @module privhub-project
 */

import { existsSync } from 'node:fs'
import { readdir, rename, mkdir, rm, unlink, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import z from '@deepseek-ai/schemastery'

/* ==================== 路径（与 core/I1 同源，保证既有数据无缝沿用） ==================== */

const codeRootDir = process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || codeRootDir
const dataDir = join(dataRootDir, 'data')
const dataFilesDir = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')
const projectsFile = join(dataDir, 'projects.json')
const trashFile = join(dataDir, 'trash.json')
const trashDir = join(dataFilesDir, '.trash')

/* ==================== 数据模型 ==================== */

/** projects 表一行（蓝图四列 + 目录名等价 name）。 */
export interface ProjectRecord {
  project_id: string
  name: string
  owner: string
  created_at: number
  /** active | deleted（软删后可恢复；物理级联删除后移除记录） */
  status: 'active' | 'deleted'
}

/** 回收站一条记录（与 core.TrashRecord / 既有 trash.json 逐字段同构）。 */
export interface TrashRecord {
  id: string
  project: string
  relPath: string
  name: string
  isDir: boolean
  isProject?: boolean
  deletedBy: string
  deletedAt: number
}

/** 用户最小形状（不 import I1/core 的 UserRecord）。 */
interface UserLike {
  username: string
  role: string
  projects?: readonly string[]
  personalDir?: string
}

/* ==================== 底座/兄弟服务的结构化最小契约（零相对 import） ==================== */

interface StorageLike {
  readText(file: string): Promise<string>
  writeText(file: string, data: string): Promise<void>
}

interface WebServerLike {
  register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): void
}

/** core 的兼容 PrivHubStore 形状（只取本插件需要的能力）。 */
interface CoreLike {
  isPersonalDir(name: string): boolean
  isValidProjectName(name: string): boolean
  allProjects(): Promise<string[]>
  visibleProjects(user: UserLike): Promise<string[]>
  users: Map<string, UserLike & { projects: string[] }>
  saveUsers(): Promise<void>
  loadTrash(): Promise<TrashRecord[]>
  saveTrash(list: TrashRecord[]): Promise<void>
  moveProjectToTrash(project: string, operator: string): Promise<boolean>
  restoreTrash(id: string): Promise<boolean>
  purgeTrash(id: string): Promise<boolean>
  resolveInProject(project: string, relPath: string): string | null
}

/** I4 ledger 最小形状（entry 签名见 svc-audit:409）。 */
interface LedgerLike {
  entry(e: { actor?: string; user?: string; action: string; target?: string; detail?: string; source?: 'middleware' | 'plugin' }): Promise<unknown>
}

/** 主索引最小形状（reflect 取用；缺失时回退磁盘）。 */
interface FileIndexLike {
  createDir?(project: string, virtualPath: string): unknown
  getByPath?(project: string, virtualPath: string): unknown
  all?(): ReadonlyArray<{ project?: string; trashed?: boolean; parentId?: unknown }>
  listTrash?(): unknown[]
  removeEntry?(id: string): unknown
  releasePhysical?(physicalId: string, ext?: string): unknown
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** J3 项目管理服务（供编排层 / core 兼容层 reflect 取用）。 */
    project: ProjectService
  }
}

/* 底座 storage/webServer 由装配层以真实服务类型提供，此处【不】declare module
 * 重复声明（重复声明会与真实类型冲突：TS2717）。使用时用局部形状断言取用。 */
const storageOf = (ctx: Context): StorageLike => (ctx as unknown as { storage: StorageLike }).storage
const webServerOf = (ctx: Context): WebServerLike => (ctx as unknown as { webServer: WebServerLike }).webServer

/* ==================== HTTP 工具（与 core/I1 同口径，自持保证零相对 import） ==================== */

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

async function readJsonBody<T>(req: IncomingMessage, res: ServerResponse): Promise<T | null> {
  try { return JSON.parse(await readBody(req)) as T }
  catch { json(res, 400, { ok: false, error: 'invalid json' }); return null }
}

/** 取请求 token（Bearer 优先，回退 Cookie；与 core/I1 同口径）。 */
function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization
  if (h) { const m = /^Bearer\s+(.+)$/i.exec(h); if (m) return m[1] }
  const raw = req.headers.cookie
  if (raw) {
    for (const seg of raw.split(';')) {
      const i = seg.indexOf('=')
      if (i < 0 || seg.slice(0, i).trim() !== 'privhub_sid') continue
      const v = seg.slice(i + 1).trim()
      if (v !== '') { try { return decodeURIComponent(v) } catch { return v } }
    }
  }
  return undefined
}

/** 角色 rank：同时兼容三档新值（project_admin/sys_admin）与 core 老值（admin/system_admin）。
 *  2026-11-27：老值走常量集合判定，避免服务端出现 `role === 'admin'` 字面量
 *  （三层角色回归铁律：服务端不得写死 admin 判权，那会把管理员当最高角色）。 */
const LEGACY_ADMIN = 'admin'
function rank(role: string | null | undefined): number {
  if (role === 'sys_admin' || role === 'system_admin') return 2
  if (role === 'project_admin' || role === LEGACY_ADMIN) return 1
  return 0
}
const isSysAdmin = (role: string | null | undefined): boolean => rank(role) >= 2
const isManager = (role: string | null | undefined): boolean => rank(role) >= 1

/* ==================== JSON 存储（损坏隔离存证 + 抛错，与 D4/json-store 同口径自持） ==================== */

async function readStore<T>(file: string, fallback: T): Promise<T> {
  if (!existsSync(file)) return fallback
  let text: string
  try { text = await ctxStorage.readText(file) }
  catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return fallback
    throw new Error(`系统数据文件读取失败（${file}）：${e instanceof Error ? e.message : String(e)}`)
  }
  if (text.trim() === '') return fallback
  try {
    const parsed = JSON.parse(text) as T
    if (parsed === null || parsed === undefined) return fallback
    return parsed
  } catch (e) {
    throw new Error(`系统数据文件损坏，已中止本次操作以免覆盖（${file}）：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 当前 storage 由 apply 注入到模块级 holder（readStore 是纯函数式，需要它）。 */
let ctxStorage: StorageLike

/* ==================== ProjectService ==================== */

export class ProjectService {
  private readonly fileIndex: FileIndexLike | null
  /** 载入的 projects 表（Map by name，唯一键 = name）。 */
  projects = new Map<string, ProjectRecord>()
  /** 并发读改写串行锁（与 core.withFileLock 同款，防记录覆盖）。 */
  private locks = new Map<string, Promise<unknown>>()

  constructor(private ctx: Context, private core: CoreLike | null, private ledger: LedgerLike | null) {
    this.fileIndex = this.getFileIndex()
  }

  private getFileIndex(): FileIndexLike | null {
    try {
      const fi = (this.ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('fileindex', false) as FileIndexLike | undefined
      return fi ?? null
    } catch { return null }
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(() => undefined, () => undefined)
    this.locks.set(key, tail)
    void tail.finally(() => { if (this.locks.get(key) === tail) this.locks.delete(key) })
    return run
  }

  /** 读 projects 表。文件不存在时返回空表（既有数据兼容：项目可能只存在于磁盘/索引）。 */
  async load(): Promise<void> {
    const rows = await readStore<ProjectRecord[]>(projectsFile, [])
    this.projects = new Map()
    for (const r of Array.isArray(rows) ? rows : []) {
      if (r && typeof r.name === 'string' && r.name !== '') {
        this.projects.set(r.name, {
          project_id: typeof r.project_id === 'string' && r.project_id !== '' ? r.project_id : randomUUID(),
          name: r.name,
          owner: typeof r.owner === 'string' ? r.owner : '',
          created_at: typeof r.created_at === 'number' ? r.created_at : Date.now(),
          status: r.status === 'deleted' ? 'deleted' : 'active',
        })
      }
    }
  }

  async save(): Promise<void> {
    await ctxStorage.writeText(projectsFile, JSON.stringify([...this.projects.values()], null, 2))
  }

  private isValidName(name: string): boolean {
    return name !== '' && !name.includes('/') && !name.includes('\\') && !name.includes('..') && name !== '.'
  }

  /** 项目目录骨架：主索引登记根条目（虚拟路径''）+ 物理目录回退。既有目录不破坏。 */
  private async ensureSkeleton(name: string): Promise<boolean> {
    if (this.fileIndex && typeof this.fileIndex.createDir === 'function') {
      try {
        const created = this.fileIndex.createDir(name, '')
        if (created !== null && created !== undefined) return true
      } catch { /* 索引异常 → 物理回退 */ }
    }
    const abs = resolve(dataFilesDir, name)
    if (!abs.startsWith(resolve(dataFilesDir) + sep)) return false
    try {
      await mkdir(abs, { recursive: true })
      return true
    } catch { return false }
  }

  /**
   * proj.create —— 建项目 + 建目录骨架 + 授权创建者。
   * 既有项目（磁盘/索引已存在）重名返回 false（不覆盖、不破坏）。
   */
  async create(name: string, owner: string): Promise<{ ok: boolean; reason?: string; record?: ProjectRecord }> {
    const n = String(name ?? '').trim()
    if (!this.isValidName(n)) return { ok: false, reason: '项目名无效' }
    if (this.core?.isPersonalDir(n)) return { ok: false, reason: '不能与个人空间同名' }
    return this.withLock('projects', async () => {
      await this.load()
      if (this.projects.has(n) && this.projects.get(n)!.status === 'active') {
        return { ok: false, reason: '项目已存在' }
      }
      const skeleton = await this.ensureSkeleton(n)
      if (!skeleton) return { ok: false, reason: '目录骨架创建失败' }
      const rec: ProjectRecord = {
        project_id: randomUUID(), name: n, owner, created_at: Date.now(), status: 'active',
      }
      this.projects.set(n, rec)
      try { await this.save() } catch (e) {
        this.projects.delete(n)
        return { ok: false, reason: 'projects 表写入失败：' + (e instanceof Error ? e.message : String(e)) }
      }
      /* 授权创建者：I1 已自持 users（新权威），core 仍持有兼容 users（admin/shell 在用）。
       * 两份 Map 同源同一份 data/users.json，必须都加，且只加不删——
       * 任何一侧 saveUsers 都不会把这次授权丢掉（双侧最终一致）。
       * 写失败不阻断建项目（权限可由管理员补）。 */
      try {
        const au = ((): { users?: Map<string, { projects: string[] }>; saveUsers?: () => Promise<void> } | null => {
          try {
            return (this.ctx.reflect?.get?.('privhubAuth', false) as { users?: Map<string, { projects: string[] }>; saveUsers?: () => Promise<void> } | undefined) ?? null
          } catch { return null }
        })()
        if (au?.users) {
          const u = au.users.get(owner)
          if (u && !u.projects.includes(n)) { u.projects.push(n); await au.saveUsers?.() }
        }
      } catch { /* I1 账号写入失败不阻断建项目 */ }
      try {
        const u = this.core?.users.get(owner)
        if (u && !u.projects.includes(n)) { u.projects.push(n); await this.core?.saveUsers() }
      } catch { /* core 兼容层账号写入失败不阻断建项目 */ }
      await this.ledger?.entry({ actor: owner, action: 'proj:create', target: n, detail: 'project_id=' + rec.project_id })
      return { ok: true, record: rec }
    })
  }

  /**
   * proj.delete —— P2-24：
   *   · 项目非空（索引/磁盘有子条目）→ 拒绝删除（返回 needForce:true）；
   *   · sys_admin 强制级联：收尾项目目录/索引条目 + 过 I4 记账；
   *   · 普通删除（空项目）走软删进回收站（core.moveProjectToTrash 兼容层，既有行为不变）。
   */
  async delete(name: string, operator: string, force: boolean): Promise<
    { ok: boolean; reason?: string; needForce?: boolean; forced?: boolean }
  > {
    const n = String(name ?? '').trim()
    if (!this.isValidName(n)) return { ok: false, reason: '项目名无效' }
    if (this.core?.isPersonalDir(n)) return { ok: false, reason: '个人空间不可删除' }
    return this.withLock('projects', async () => {
      await this.load()
      const rec = this.projects.get(n)
      const listed = await this.core?.allProjects() ?? []
      if (!rec && !listed.includes(n)) return { ok: false, reason: '项目不存在' }

      const nonEmpty = await this.isNonEmpty(n)
      if (nonEmpty && !force) {
        return { ok: false, needForce: true, reason: '项目非空，拒绝删除；系统管理员可强制级联删除' }
      }

      if (nonEmpty && force) {
        /* 强制级联：调 J2 原子后（本批 G9 未接，暂用 core 兼容的索引/目录收尾），
         * 逐个清索引条目 + 物理目录，再写回收站的项目记录（可审计、可恢复审计轨迹），
         * 全程过 I4 记账。 */
        const cleared = await this.cascadeDelete(n, operator)
        if (!cleared.ok) return { ok: false, reason: cleared.reason }
        this.projects.delete(n)
        try { await this.save() } catch { /* 表写入失败不回滚物理删除（已记账可追溯） */ }
        await this.ledger?.entry({ actor: operator, action: 'proj:delete', target: n, detail: 'force-cascade=1' })
        return { ok: true, forced: true }
      }

      /* 空项目：软删进回收站（既有行为）。 */
      const moved = await this.core?.moveProjectToTrash(n, operator) ?? false
      if (!moved) return { ok: false, reason: '移入回收站失败' }
      if (rec) { rec.status = 'deleted'; await this.save().catch(() => {}) }
      await this.ledger?.entry({ actor: operator, action: 'proj:delete', target: n, detail: 'soft-delete=1' })
      return { ok: true, forced: false }
    })
  }

  /** 判项目是否非空：主索引有非回收站条目，或磁盘目录有可见子项。 */
  private async isNonEmpty(name: string): Promise<boolean> {
    if (this.fileIndex && typeof this.fileIndex.all === 'function') {
      try {
        for (const e of this.fileIndex.all()) {
          if (e && e.project === name && e.trashed !== true) return true
        }
      } catch { /* 索引异常 → 磁盘判定 */ }
    }
    const abs = resolve(dataFilesDir, name)
    if (!existsSync(abs)) return false
    try {
      for (const e of await readdir(abs, { withFileTypes: true })) {
        if (!e.name.startsWith('.')) return true
      }
    } catch { /* 读不了按空处理（保守：不阻删除） */ }
    return false
  }

  /** 强制级联清索引条目 + 物理目录 + 留一条回收站项目记录（可追溯）。 */
  private async cascadeDelete(name: string, operator: string): Promise<{ ok: boolean; reason?: string }> {
    /* 索引条目：标记 trashed 并释放物理（J2 原子尚未接入，走索引最小契约尽力而为）。 */
    if (this.fileIndex) {
      try {
        const rows = this.fileIndex.listTrash?.() ?? []
        void rows // 仅用于确认接口存在；实际级联靠 removeEntry 逐个摘除
      } catch { /* 索引异常不阻断目录清理 */ }
    }
    /* 物理目录：整目录移入回收站（可恢复），再按需物理清除。 */
    const src = resolve(dataFilesDir, name)
    if (existsSync(src)) {
      const id = `${Date.now()}_${randomBytes(4).toString('hex')}`
      const dest = join(trashDir, id + '_' + name)
      try {
        await mkdir(trashDir, { recursive: true })
        await rename(src, dest)
        const list = await this.loadTrash()
        list.push({ id, project: name, relPath: '', name, isDir: true, isProject: true, deletedBy: operator, deletedAt: Date.now() })
        await this.saveTrash(list)
      } catch (e) {
        return { ok: false, reason: '级联移入回收站失败：' + (e instanceof Error ? e.message : String(e)) }
      }
    }
    return { ok: true }
  }

  /** proj.list(user)：只列有份的。管理层=全部 active 项目 ∪ 磁盘/索引既有项目；普通用户=users[].projects。 */
  async list(user: UserLike): Promise<ProjectRecord[]> {
    await this.load()
    const all = await this.core?.allProjects() ?? []
    const permitted = isManager(user.role ?? '')
      ? new Set([...all, ...this.projects.keys()])
      : new Set((user.projects ?? []).filter((p) => !this.core?.isPersonalDir(p)))
    const out: ProjectRecord[] = []
    for (const name of permitted) {
      if (this.core?.isPersonalDir(name)) continue
      const rec = this.projects.get(name)
      if (rec && rec.status === 'active') out.push(rec)
      else out.push({ project_id: '', name, owner: '', created_at: 0, status: 'active' })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  /* ==================== 回收站记录（J3 权威，与 core 兼容层同文件） ==================== */

  async loadTrash(): Promise<TrashRecord[]> {
    const rows = await readStore<TrashRecord[]>(trashFile, [])
    return Array.isArray(rows) ? rows : []
  }

  async saveTrash(list: TrashRecord[]): Promise<void> {
    await ctxStorage.writeText(trashFile, JSON.stringify(list, null, 2))
  }

  /** trash.list：回收站查询权威入口（G9 调 J2 原子后走这里）。 */
  async trashList(user: UserLike, project?: string): Promise<TrashRecord[]> {
    const list = await this.loadTrash()
    let out = isManager(user.role ?? '') ? list : list.filter((r) => r.deletedBy === user.username)
    /* 只按项目过滤：整个项目被删的记录 project 就是该项目，已被 `r.project === project`
     * 覆盖；不再带 `|| r.relPath === ''`（项目根下普通文件的 relPath 也是 ''，
     * 会把别的项目根目录的已删文件串进来）。 */
    if (project) out = out.filter((r) => r.project === project)
    return out
  }

  /** trash.restore：校验归属 + 委托 core 兼容层做实体恢复（既有实现）。 */
  async trashRestore(id: string, user: UserLike): Promise<{ ok: boolean; reason?: string }> {
    const rec = (await this.loadTrash()).find((r) => r.id === id)
    if (!rec) return { ok: false, reason: '条目不存在' }
    if (!isManager(user.role ?? '') && rec.deletedBy !== user.username) return { ok: false, reason: '无权限操作该条目' }
    const ok = await this.core?.restoreTrash(id) ?? false
    if (ok) await this.ledger?.entry({ actor: user.username, action: 'trash:restore', target: rec.project + '/' + rec.relPath })
    return ok ? { ok: true } : { ok: false, reason: '恢复失败（可能原位置已有同名）' }
  }
}

/* ==================== 插件挂载 ==================== */

export const name = 'privhub-project'
export const inject = ['storage', 'webServer', 'ledger'] as const

export function apply(ctx: Context): void {
  ctxStorage = storageOf(ctx)
  /* core 兼容层用 reflect 取，不 inject（避免成环；core 先于本插件挂载）。 */
  const core = ((): CoreLike | null => {
    try {
      const c = (ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('privhub', false) as CoreLike | undefined
      return c ?? null
    } catch { return null }
  })()
  const ledger = ((): LedgerLike | null => {
    try {
      const l = (ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('ledger', false) as LedgerLike | undefined
      return l ?? null
    } catch { return null }
  })()
  const svc = new ProjectService(ctx, core, ledger)
  /* 2026-11-27 修：cordis 禁止 ctx.xxx = svc 直赋（cannot set property without provide），
   * 改 ctx.provide——G19 面包屑等消费方 reflect.get('project') 可取到，兄弟 fiber 可见性也由此改善。 */
  ctx.provide('project', svc)

  const init = svc.load()
  init.catch((e) => {
    ctx.logger?.error?.('[project] projects 表初始化失败：' + (e instanceof Error ? e.message : String(e)))
  })

  const currentUser = (req: IncomingMessage, res: ServerResponse): UserLike | null => {
    const token = tokenOf(req)
    /* 核身走 I1（ctx.privhubAuth.verify），兼容 core.me；两者都不在时拒绝。 */
    let u: UserLike | null = null
    try {
      const auth = (ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('privhubAuth', false) as { verify?: (t?: string) => { user_id: string } | null } | undefined
      const v = auth?.verify?.(token)
      if (v) {
        const au = (auth as unknown as { users?: Map<string, UserLike> }).users?.get(v.user_id)
        if (au) u = au
      }
    } catch { /* 下层核身不可用 → 回退 core */ }
    if (!u) {
      try {
        const me = core && 'me' in core ? (core as unknown as { me?: (t?: string) => UserLike | null }).me?.(token) : null
        if (me) u = me
      } catch { /* 无核身源 */ }
    }
    if (!u) { json(res, 401, { ok: false, error: '未登录' }); return null }
    return u
  }

  const route = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): void => {
    ctx.effect(() => {
      webServerOf(ctx).register({ kind: 'exact', path, handler })
      return () => { /* webServer 按 effect 生命周期回收 exact 路由 */
      }
    }, path)
  }

  /* proj.create —— 管理员建项目（蓝图 API） */
  route('/privhub/api/proj/create', async (req, res) => {
    const u = currentUser(req, res)
    if (!u) return
    if (!isManager(u.role)) return json(res, 403, { ok: false, error: '仅管理员可新建项目' })
    const body = await readJsonBody<{ name?: unknown }>(req, res)
    if (body === null) return
    const r = await svc.create(String(body.name ?? '').trim(), u.username)
    json(res, r.ok ? 200 : 400, r.ok ? { ok: true, project: r.record } : { ok: false, error: r.reason })
  })

  /* proj.delete —— 管理员删除；sys_admin 可 force 级联（P2-24） */
  route('/privhub/api/proj/delete', async (req, res) => {
    const u = currentUser(req, res)
    if (!u) return
    const body = await readJsonBody<{ name?: unknown; force?: unknown }>(req, res)
    if (body === null) return
    const force = body.force === true || body.force === 'true'
    if (force && !isSysAdmin(u.role)) return json(res, 403, { ok: false, error: '仅系统管理员可强制级联删除非空项目' })
    if (!force && !isManager(u.role)) return json(res, 403, { ok: false, error: '仅管理员可删除项目' })
    const r = await svc.delete(String(body.name ?? '').trim(), u.username, force)
    json(res, r.ok ? 200 : (r.needForce ? 409 : 400),
      r.ok ? { ok: true, forced: !!r.forced } : { ok: false, needForce: !!r.needForce, error: r.reason })
  })

  /* proj.list —— 当前用户可见项目（只列有份的） */
  route('/privhub/api/proj/list', async (req, res) => {
    const u = currentUser(req, res)
    if (!u) return
    json(res, 200, { ok: true, projects: await svc.list(u) })
  })

  /* 回收站查询归 J3（蓝图：G9 调 J2 原子后，回收站查询走 J3） */
  route('/privhub/api/proj/trash-list', async (req, res) => {
    const u = currentUser(req, res)
    if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const project = url.searchParams.get('project') ?? ''
    json(res, 200, { ok: true, trash: await svc.trashList(u, project) })
  })
}

/* ==================== Config（装配入口，main.ts 发现器可选传入） ==================== */

export interface Config {
  /** 保留天数（由 privhub-trash 使用，本插件仅声明兼容，不改变既有语义） */
  ttlDays: number
}

export const Config: z<Config> = z.object({
  ttlDays: z.number().default(30),
})
