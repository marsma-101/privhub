/**
 * 私域枢纽回收站插件（privhub-trash）· 批次4 改造版
 *
 * 依据：蓝图修订批次1 P1-1（写操作封装 J2）+ P2-18（到期清理=底座定时器触发→G9 编排）。
 *
 * 职责收窄（改造后只剩两件事）：
 *   1. **查询编排**：trash-list 聚合主索引虚拟回收站（读 ctx.fileindex），
 *      物理 trash.json 仅在索引不可用时兜底展示（不写）。
 *   2. **TTL 定时编排**：底座定时器（本插件 effect 内的 setInterval）触发后，
 *      G9 查询过期条目 → 逐条调 J2.hardDelete 完成清理；不再调 core 的
 *      restoreTrash/purgeTrash/purgeExpiredTrash（那是对 core 记录+文件的直接写）。
 *
 * 写操作全部走 J2 原子（ctx.files.restore / hardDelete，内部调 I3）：
 *   - 同名扫描由 J2.restore 内部（I3.restore 的 E_NAME_CONFLICT）完成，G9 不重复实现。
 *   - G9 只做：I2 判权（ctx.acl.can）→ 调 J2 → I4 记账（ctx.ledger.entry）→ file:changed 广播。
 *
 * 装配纪律：零相对 import（原先 import ../../privhub-core/src/{index,events} 已移除）；
 *   所有底座服务（privhub / files / fileindex / ledger / acl / eventBus / cap）经 ctx 取，
 *   J2 与 I4 用 reflect 惰性探测（未就绪时结构化降级，不阻塞装配、不影响查询面）。
 *
 * @module privhub-trash
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'privhub-trash'
export const inject = ['privhub', 'audit', 'acl', 'eventBus', 'cap']

export interface Config {
  /** 回收站保留天数（到期自动物理清除），默认 30 */
  ttlDays: number
  /** 自动清理检查间隔（小时），默认 6 */
  intervalHours: number
}

export const Config: z<Config> = z.object({
  ttlDays: z.number().default(30),
  intervalHours: z.number().default(6),
})

/* ---------------- 零相对 import：HTTP 工具就地实现（与 core 同款，消除跨插件编译期依赖） ---------------- */
const MAX_BODY_BYTES = 16 * 1024 * 1024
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
function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<string> {
  return new Promise((ok, reject) => {
    const limit = max > 0 ? max : MAX_BODY_BYTES
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) { req.destroy(); reject(new Error('请求体过大')); return }
      chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
/** 管理层判定（三档新值+老值兼容，用常量集合避免写死 role === 'admin' 字面量——
 *  三层角色回归铁律：服务端不得写死 admin 判权，那会把管理员当最高角色）。 */
const MANAGER_ROLES = new Set(['sys_admin', 'system_admin', 'project_admin', 'admin'])
function isManagerRole(role: string | null | undefined): boolean {
  return !!role && MANAGER_ROLES.has(role)
}

/* ---------------- 底座服务最小形状（声明合并 / reflect；不 import 任何插件实现） ---------------- */
interface J2Result<T = unknown> {
  ok: boolean
  code?: string
  error?: string
  value?: T
  [k: string]: unknown
}
/** J2 服务面（ctx.files）：G9 只需 restore / hardDelete 两个写原子。 */
interface FilesLike {
  restore(id: string, actor?: string, newName?: string): Promise<J2Result<{ ok: true }>>
  hardDelete(id: string, actor?: string): Promise<J2Result<{ ok: true }>>
}
/** I4 服务面（ctx.ledger）：append-only 动作流水，entry 内部自动广播 audit:logged。 */
interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string; source?: 'plugin' }): Promise<unknown>
}
/** 主索引回收站读辅助（ctx.fileindex，只读）。字段一律 unknown，读侧逐项裁决。 */
interface IndexEntry {
  id?: unknown
  project?: unknown
  virtualPath?: unknown
  name?: unknown
  isDir?: unknown
  trashed?: unknown
  trashedAt?: unknown
  deleted_at?: unknown
  trashedFrom?: unknown
  trashedBy?: unknown
}
interface FileIndexLike {
  listTrash(project?: string): ReadonlyArray<IndexEntry>
}
interface TrashRecordLike {
  id: string
  fileId: string
  project: string
  relPath: string
  name: string
  isDir: boolean
  /** 这条记录是「整个项目被删」（而非项目里的某个文件/文件夹）。前端据此渲染 📦 图标与「项目本身」。 */
  isProject?: boolean
  deletedBy: string
  deletedAt: number
}
/** 写操作判权所需的最小元数据（索引条目或物理记录统一投影）。 */
interface OpMeta {
  project: string
  path: string
  name: string
  deletedBy: string
  isIndex: boolean
}

export function apply(ctx: Context, config: Config): void {
  const svc = ctx.privhub
  const ttlDays = config.ttlDays > 0 ? config.ttlDays : 30
  const intervalMs = (config.intervalHours > 0 ? config.intervalHours : 6) * 3600 * 1000
  const SETTINGS_FILE = join(
    process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd(),
    'data', 'settings.json',
  )
  /* 通过 reflect 惰性取 storage（本插件未 inject storage，直接 ctx.storage 会触发 cordis 装配错）。 */
  const storageOf = (): { readText(f: string): Promise<string>; writeText(f: string, s: string): Promise<void> } | null => {
    try {
      return (ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('storage', false) as ReturnType<typeof storageOf>
    } catch { return null }
  }
  /* 保留期以系统设置 trashRetentionDays 为运行期权威（默认 30 天，系统管理员可配 1–90 天）。 */
  const effectiveTtlDays = async (): Promise<number> => {
    try {
      const st = storageOf()
      if (!st) return ttlDays
      const raw = JSON.parse(await st.readText(SETTINGS_FILE)) as { trashRetentionDays?: unknown }
      const n = Number(raw.trashRetentionDays)
      if (Number.isInteger(n) && n >= 1 && n <= 90) return n
    } catch { /* 设置缺失 → 回落配置默认 30 天 */ }
    return ttlDays
  }

  /* E1 事件声明 */
  ctx.eventBus.declareEmit('audit:logged', 'privhub-trash', '写操作成功审计广播（S1 闭环，I4.entry 内部广播）')
  ctx.eventBus.declareEmit('file:changed', 'privhub-trash', '回收站恢复/彻底删除/清理 → fulltext 索引维护')

  /* reflect 惰性探测：J2 / I4 / I3 未就绪时返回 null，查询面照常可用。 */
  const reflectGet = (key: string): unknown => {
    try {
      return (ctx as unknown as { reflect?: { get?: (n: string, strict?: boolean) => unknown } })
        .reflect?.get?.(key, false)
    } catch { return undefined }
  }
  const files = (): FilesLike | null => {
    const f = reflectGet('files') as FilesLike | undefined
    return f && typeof f.restore === 'function' && typeof f.hardDelete === 'function' ? f : null
  }
  const ledger = (): LedgerLike | null => {
    const l = reflectGet('ledger') as LedgerLike | undefined
    return l && typeof l.entry === 'function' ? l : null
  }
  const fileIndex = (): FileIndexLike | null => {
    const fi = reflectGet('fileindex') as FileIndexLike | undefined
    return fi && typeof fi.listTrash === 'function' ? fi : null
  }

  /* I4 记账（append-only；不阻断业务；entry 内部已广播 audit:logged，无需重复 emit）。 */
  const record = async (u: { username: string }, action: string, target: string, detail = ''): Promise<void> => {
    const l = ledger()
    if (!l) return
    try { await l.entry({ actor: u.username, action, target, detail, source: 'plugin' }) }
    catch { /* 记账失败不阻断主流程 */ }
  }

  /* file:changed 广播（下游 fulltext/meta/dup 消费；不再依赖 core 的 lookupFileId）。 */
  const changed = (project: string, path: string, action: string, trashed?: boolean): void => {
    ctx.emit('file:changed', {
      project, path, action,
      ...(trashed === undefined ? {} : { trashed }),
    })
  }

  /** J2 失败 → 语义化错误（同名冲突是 J2.restore 内部扫描的结果，G9 只做映射）。 */
  const failFromJ2 = (res: ServerResponse, r: J2Result, fallback: string): void => {
    const error = r.code === 'E_NAME_CONFLICT' ? '恢复失败（原位置已有同名文件）'
      : r.code === 'E_NOT_FOUND' ? '条目无 J2 文件身份（历史遗留物理条目，需先重建索引）'
      : (r.error ?? fallback)
    json(res, 400, { ok: false, error, code: r.code })
  }

  /* ---------------- 查询编排 ---------------- */

  /** 索引回收站条目 → 前端既有回收站记录形状（id = 回收站记录 id = 主索引 fileId）。 */
  const toTrashRecord = (e: IndexEntry): TrashRecordLike => {
    const str = (v: unknown, d = ''): string => (typeof v === 'string' && v !== '' ? v : d)
    const id = str(e.id)
    const project = str(e.project)
    const name = str(e.name)
    const from = str(e.trashedFrom, str(e.virtualPath))
    const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : ''
    const at = typeof e.trashedAt === 'number' && Number.isFinite(e.trashedAt) ? e.trashedAt
      : (typeof e.deleted_at === 'number' && Number.isFinite(e.deleted_at) ? e.deleted_at : 0)
    /* 「整个项目被删」= 目录条目且虚拟路径为空（项目根目录本身）。
     * 注意：项目根下的普通文件 virtualPath 也可能是 ''（如 'G7FIX_验证.txt'），
     * 所以**不能**用 relPath==='' 判断「整个项目」—— 那是本次 P2-2 的根因之一。 */
    const isProject = e.isDir === true && str(e.virtualPath) === ''
    return {
      id, fileId: id, project, relPath: dir, name,
      isDir: e.isDir === true,
      ...(isProject ? { isProject: true } : {}),
      deletedBy: str(e.trashedBy),
      deletedAt: at,
    }
  }

  /** 别人的个人空间：即使管理员也不可见（canAccess 之外显式判）。 */
  const personal = (p: string, username: string): boolean => {
    const isP = (svc as unknown as { isPersonalDir?: (n: string) => boolean }).isPersonalDir
    const owner = (svc as unknown as { ownerOfPersonalDir?: (n: string) => string | null }).ownerOfPersonalDir
    if (typeof isP !== 'function' || typeof owner !== 'function') return false
    return isP.call(svc, p) && owner.call(svc, p) !== username
  }

  /* 回收站列表（P2-2：支持 ?project= 后端过滤；I2 追加 view 裁决） */
  svc.route('/privhub/api/trash-list', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const projectParam = url.searchParams.get('project') ?? ''
    if (projectParam !== '') {
      const visible = await svc.visibleProjects(u)
      if (!visible.includes(projectParam)) return json(res, 403, { ok: false, error: '无权限访问该项目' })
    }

    /* ① 主索引（虚拟回收站）：只取索引里 trashed 的条目。 */
    const fi = fileIndex()
    if (fi) {
      try {
        const idxTrash = fi.listTrash(projectParam === '' ? undefined : projectParam)
        const filtered = idxTrash
          .filter((e) => (isManagerRole(u.role) ? true : (typeof e.trashedBy === 'string' ? e.trashedBy === u.username : false)))
          .filter((e) => !personal(typeof e.project === 'string' ? e.project : '', u.username))
          .filter((e) => {
            const p = typeof e.project === 'string' ? e.project : ''
            const raw = typeof e.trashedFrom === 'string' ? e.trashedFrom : (typeof e.virtualPath === 'string' ? e.virtualPath : '')
            const path = raw.includes('/') ? raw.slice(0, raw.lastIndexOf('/')) : ''
            const d = ctx.acl.can(u, 'view', p, path)
            return !d || d.allow
          })
          .map(toTrashRecord)
          .filter((r) => r.id !== '' && r.project !== '')
        /* 索引里有条目就以它为准；一条都没有时继续物理分支（老数据迁移未完成）。 */
        if (filtered.length > 0) {
          json(res, 200, { ok: true, trash: filtered, source: 'index' })
          return
        }
      } catch (e) {
        console.warn('[trash] 主索引回收站读取失败，回退物理展示：' + (e instanceof Error ? e.message : String(e)))
      }
    }

    /* ② 物理兜底（只读展示；这类条目无 J2 身份，写操作会被 J2 拒绝并给出迁移提示）。 */
    const list = await svc.loadTrash()
    let filtered = isManagerRole(u.role) ? list : list.filter((r) => r.deletedBy === u.username)
    if (projectParam !== '') {
      /* 只按项目过滤。此前多带一个 `|| r.relPath === ''`，本意是「整个项目被删」，
       * 但项目根下普通文件的 relPath 也是 '' —— 会把别的项目根目录的已删文件串进来
       * （实测 dsh-tag-memory 回收站里冒出 15 条 privhub 的文件）。整个项目被删的记录
       * project 本身就是该项目，已被 `r.project === projectParam` 覆盖。 */
      filtered = filtered.filter((r) => r.project === projectParam)
    }
    filtered = filtered.filter((r) => {
      const d = ctx.acl.can(u, 'view', r.project, r.relPath ?? '')
      return !d || d.allow
    })
    json(res, 200, { ok: true, trash: filtered, source: 'physical' })
  }, 'trash-list')

  /* ---------------- 写操作：统一 I2 判权 → J2 原子 → I4 记账 ---------------- */

  /** 按 id 取判权元数据：先索引（trashed=true），再物理记录。 */
  const findMeta = async (id: string): Promise<OpMeta | null> => {
    if (id === '') return null
    try {
      const fi = fileIndex()
      /* 索引服务同时暴露 get(id)；只在 trashed=true 时认，防止用 fileId 操作正常文件。 */
      const getter = fi as unknown as { get?: (id: string) => IndexEntry | null }
      const e = getter?.get?.(id)
      if (e && e.trashed === true) {
        const raw = typeof e.trashedFrom === 'string' ? e.trashedFrom : (typeof e.virtualPath === 'string' ? e.virtualPath : '')
        return {
          project: typeof e.project === 'string' ? e.project : '',
          path: raw,
          name: typeof e.name === 'string' ? e.name : '',
          deletedBy: typeof e.trashedBy === 'string' ? e.trashedBy : '',
          isIndex: true,
        }
      }
    } catch { /* 索引异常 → 退物理记录 */ }
    try {
      const rec = (await svc.loadTrash()).find((r) => r.id === id)
      if (rec) {
        return {
          project: rec.project, path: rec.relPath ?? '', name: rec.name ?? '',
          deletedBy: rec.deletedBy, isIndex: false,
        }
      }
    } catch { /* 物理记录不可用 */ }
    return null
  }

  /** I2 判权：归属（管理员全部 / 普通用户仅自己）+ 项目权限 + 文件级 ACL。返回 null=通过，否则=错误文案。 */
  const checkPermission = (u: { username: string; role: string }, m: OpMeta, action: 'edit' | 'delete'): string | null => {
    if (!isManagerRole(u.role) && m.deletedBy !== u.username) return '无权限操作该条目'
    if (!svc.canAccess(u, m.project)) return '无权限访问该项目'
    const d = ctx.acl.can(u, action, m.project, m.path)
    if (d && !d.allow) return 'ACL 拒绝访问'
    return null
  }

  /** 恢复：J2.restore（同名扫描在 J2 内部完成）。 */
  svc.route('/privhub/api/trash-restore', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> }
    catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const id = String(body.id ?? '')

    const meta = await findMeta(id)
    if (!meta) return json(res, 404, { ok: false, error: '条目不存在' })
    const denied = checkPermission(u, meta, 'edit')
    if (denied) return json(res, 403, { ok: false, error: denied })

    const j2 = files()
    if (!j2) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })
    let r: J2Result<{ ok: true }>
    try { r = await j2.restore(id, u.username) }
    catch (e) { return json(res, 500, { ok: false, error: 'J2 恢复异常：' + (e instanceof Error ? e.message : String(e)) }) }
    if (!r.ok) return failFromJ2(res, r, '恢复失败')

    json(res, 200, { ok: true, restored: 1 })
    void record(u, 'trash:restore', meta.project + '/' + meta.path, meta.isIndex ? 'index' : 'physical')
    const dir = meta.path.includes('/') ? meta.path.slice(0, meta.path.lastIndexOf('/')) : ''
    changed(meta.project, dir, 'restored', false)
  }, 'trash-restore')

  /** 彻底删除：J2.hardDelete（字节与索引由 J2 原子处理，G9 不碰 core 记录/文件）。 */
  svc.route('/privhub/api/trash-purge', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> }
    catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const id = String(body.id ?? '')

    const meta = await findMeta(id)
    if (!meta) return json(res, 404, { ok: false, error: '条目不存在' })
    const denied = checkPermission(u, meta, 'delete')
    if (denied) return json(res, 403, { ok: false, error: denied })

    const j2 = files()
    if (!j2) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })
    let r: J2Result<{ ok: true }>
    try { r = await j2.hardDelete(id, u.username) }
    catch (e) { return json(res, 500, { ok: false, error: 'J2 彻底删除异常：' + (e instanceof Error ? e.message : String(e)) }) }
    if (!r.ok) return failFromJ2(res, r, '彻底删除失败')

    json(res, 200, { ok: true })
    void record(u, 'trash:purge', meta.project + '/' + meta.path, meta.isIndex ? 'index' : 'physical')
    changed(meta.project, meta.path, 'purged', true)
  }, 'trash-purge')

  /* ---------------- P1-02：保留期配置 + 批量恢复/彻底删除 ---------------- */

  svc.route('/privhub/api/trash/config', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method === 'GET') return json(res, 200, { ok: true, retentionDays: await effectiveTtlDays(), min: 1, max: 90 })
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    if (!ctx.cap.can(u, 'admin.trash.clean', 'write')) return json(res, 403, { ok: false, error: '仅系统管理员可配置保留期' })
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> }
    catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const days = Number(body.retentionDays)
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      return json(res, 400, { ok: false, error: '保留期须为 1–90 天的整数' })
    }
    const st = storageOf()
    if (!st) return json(res, 503, { ok: false, error: '存储服务未就绪' })
    let cur: Record<string, unknown> = {}
    try { cur = JSON.parse(await st.readText(SETTINGS_FILE)) as Record<string, unknown> } catch { /* 首次写入 */ }
    await st.writeText(SETTINGS_FILE, JSON.stringify({ ...cur, trashRetentionDays: days }, null, 2))
    void record(u, 'trash:config', 'retentionDays', String(days))
    json(res, 200, { ok: true, retentionDays: days })
  }, 'trash-config')

  /** 批量恢复：逐条执行并给结果清单；冲突标「冲突待改名」可带 newName 逐条改名重试，其余照常恢复。 */
  svc.route('/privhub/api/trash-restore-batch', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> }
    catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const items = Array.isArray(body.items) ? body.items : []
    if (items.length === 0) return json(res, 400, { ok: false, error: '缺少批量条目 items' })
    const j2 = files()
    if (!j2) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })
    const results: Array<Record<string, unknown>> = []
    for (const it of items) {
      const id = String((it as any)?.id ?? '')
      const newName = typeof (it as any)?.newName === 'string' ? String((it as any).newName).trim() : ''
      const meta = await findMeta(id)
      if (!meta) { results.push({ id, ok: false, error: '条目不存在' }); continue }
      const denied = checkPermission(u, meta, 'edit')
      if (denied) { results.push({ id, ok: false, error: denied }); continue }
      try {
        const r = await j2.restore(id, u.username, newName || undefined)
        if (!r.ok) {
          const conflict = r.code === 'E_NAME_CONFLICT' || r.conflict === true
          results.push({ id, ok: false, conflict, status: conflict ? '冲突待改名' : '失败', error: r.error ?? '恢复失败' })
          continue
        }
        void record(u, 'trash:restore', meta.project + '/' + meta.path, newName ? 'batch:renamed=' + newName : 'batch')
        changed(meta.project, meta.path, 'restored', false)
        results.push({ id, ok: true, status: '已恢复', newName: newName || meta.name })
      } catch (e) {
        results.push({ id, ok: false, error: '恢复异常：' + (e instanceof Error ? e.message : String(e)) })
      }
    }
    json(res, 200, { ok: true, total: items.length, succeeded: results.filter((r) => r.ok).length, results })
  }, 'trash-restore-batch')

  /** 批量彻底删除：二次确认（confirm=true + 不可恢复提示），部分失败逐条列原因不中断整批。 */
  svc.route('/privhub/api/trash-purge-batch', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    let body: Record<string, unknown>
    try { body = JSON.parse(await readBody(req)) as Record<string, unknown> }
    catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const items = Array.isArray(body.items) ? body.items : []
    if (items.length === 0) return json(res, 400, { ok: false, error: '缺少批量条目 items' })
    if (body.confirm !== true) {
      return json(res, 400, { ok: false, error: '批量彻底删除须二次确认（confirm=true）：共 ' + items.length + ' 条，删除后不可恢复' })
    }
    const j2 = files()
    if (!j2) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })
    const results: Array<Record<string, unknown>> = []
    for (const it of items) {
      const id = String((it as any)?.id ?? '')
      const meta = await findMeta(id)
      if (!meta) { results.push({ id, ok: false, error: '条目不存在' }); continue }
      const denied = checkPermission(u, meta, 'delete')
      if (denied) { results.push({ id, ok: false, error: denied }); continue }
      try {
        const r = await j2.hardDelete(id, u.username)
        if (!r.ok) { results.push({ id, ok: false, error: r.error ?? '彻底删除失败' }); continue }
        void record(u, 'trash:purge', meta.project + '/' + meta.path, 'batch')
        changed(meta.project, meta.path, 'purged', true)
        results.push({ id, ok: true, status: '已彻底删除' })
      } catch (e) {
        results.push({ id, ok: false, error: '彻底删除异常：' + (e instanceof Error ? e.message : String(e)) })
      }
    }
    json(res, 200, { ok: true, total: items.length, succeeded: results.filter((r) => r.ok).length, results })
  }, 'trash-purge-batch')

  /* ---------------- TTL 编排（P2-18：底座定时器触发 → G9 查询 + J2 清理） ---------------- */

  /**
   * 到期清理编排：查询主索引回收站 → 筛出超过 ttlMs 的条目 → 逐条 J2.hardDelete。
   * 不再调用 svc.purgeExpiredTrash（那会直接改 core 记录 + 物理文件）。
   * 历史遗留物理条目无 J2 身份，跳过（需 I3 reconcile 重建索引后才可清理）。
   */
  const cleanExpired = async (actor: string): Promise<number> => {
    const fi = fileIndex()
    const j2 = files()
    if (!fi || !j2) return 0
    const now = Date.now()
    const days = await effectiveTtlDays()
    const ttlMs = days * 24 * 3600 * 1000
    let purged = 0
    let entries: ReadonlyArray<IndexEntry>
    try { entries = fi.listTrash() }
    catch { return 0 }
    for (const e of entries) {
      const at = typeof e.trashedAt === 'number' && Number.isFinite(e.trashedAt) ? e.trashedAt
        : (typeof e.deleted_at === 'number' && Number.isFinite(e.deleted_at) ? e.deleted_at : 0)
      if (at === 0 || now - at <= ttlMs) continue
      const id = typeof e.id === 'string' ? e.id : ''
      if (id === '') continue
      try {
        const r = await j2.hardDelete(id, actor)
        if (!r.ok) continue
        purged++
        const project = typeof e.project === 'string' ? e.project : ''
        const raw = typeof e.trashedFrom === 'string' ? e.trashedFrom : (typeof e.virtualPath === 'string' ? e.virtualPath : '')
        void record({ username: actor }, 'trash:clean', project + '/' + raw, 'ttl=' + days + 'd')
        changed(project, raw, 'clean', true)
      } catch { /* 单条失败不影响其余 */ }
    }
    return purged
  }

  /* 管理员手动触发（路由面保留，内部改走 G9 编排） */
  svc.route('/privhub/api/trash-clean', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.trash.clean', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    const n = await cleanExpired(u.username)
    json(res, 200, { ok: true, purged: n })
    void record(u, 'trash:clean', '', 'manual purged=' + n)
    if (n > 0) changed('', '', 'clean')
  }, 'trash-clean')

  /* 定时自动清理（Cordis effect 可逆：卸载清定时器；蓝绿待命槽不碰数据根）。 */
  ctx.effect(() => {
    const run = (): void => {
      if (svc.standby) return
      void cleanExpired('system').catch(() => { /* 单次清理失败不影响主流程 */ })
    }
    const first = setTimeout(run, 5000)
    const timer = setInterval(run, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    let afterActivate: ReturnType<typeof setTimeout> | null = null
    const offActivate = svc.onActivate(() => {
      afterActivate = setTimeout(() => { afterActivate = null; run() }, 5000)
      if (typeof afterActivate.unref === 'function') afterActivate.unref()
    })
    return () => {
      clearTimeout(first)
      clearInterval(timer)
      if (afterActivate) clearTimeout(afterActivate)
      offActivate()
    }
  })
}
