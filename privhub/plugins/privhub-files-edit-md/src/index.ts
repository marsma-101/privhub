/**
 * 私域枢纽 Markdown 在线编辑插件（privhub-files-edit-md，F16 / C14）—— G2 改造版
 *
 * 蓝图依据：派工单-批次4补-G2 / 蓝图修订批次1 P0-1(files.save+乐观锁) /
 *           P2-12(并发编辑) / P2-13(删后保存拒绝) / 子篇3-B(J2 写入链)。
 *
 * ## 调用清单（逐条可查）
 *   - I1 核身：svc.requireUser(req, res)
 *   - I2 判权：svc.canAccess(u, project)
 *   - J2 文件原子（全走 ctx.files，零 HTTP 跳跃、零 I3 直调）：
 *     · files.read(id)                                  读取正文（GET /api/doc）
 *     · files.save({id, bytes, expectedUpdatedAt, actor})  保存正文（PUT /api/doc）
 *     · files.create({bytes, logicalPath, project, actor})  新建 .md（首次保存）
 *   - I4 记账：ctx.ledger.entry({actor, action, target, detail, source:'plugin'})
 *     版本快照元数据也记 I4（action=doc:snapshot），不建第二套「版本账本」。
 *   - I5 事件：ctx.eventBus.publish('file:saved', {project, path, doc}) — F17 全文/图谱消费
 *
 * ## 路由
 *   GET  /privhub/api/doc?project=&path=              读取 .md（读权限，仅 .md）
 *   PUT  /privhub/api/doc                             保存（写权限 + 乐观锁 + 删后拒绝）
 *   GET  /privhub/api/doc/versions?project=&path=     版本快照列表（倒序，上限 20）
 *
 * ## 并发/删后语义（P2-12 / P2-13）
 *   GET 回带 `version`（= 索引条目 at，J2 乐观锁基准）与 `mtime`（物理 mtime，仅展示）。
 *   PUT 收 `expectedUpdatedAt`：
 *     · J2 返回 status 423 + code E_CONFLICT → 409 + "文件已被他人修改，请刷新"（P2-12）
 *     · J2 返回 status 423 + code E_DELETED  → 409 + "该文件已在回收站"（P2-13）
 *     · 人话提示，前端不再「确认强制覆盖」（乐观锁不可绕过）。
 *
 * ## 版本快照（派工单第 4 条）
 *   TODO(J2/I4): 上游 J2/I4 均未暴露快照 API —— 按派工单「保留原逻辑」继续执行：
 *   保存/回滚前把上一版字节快照写入 data/doc-versions/，索引 index.json，上限 20 版；
 *   整段读-改-写置 svc.withFileLock，且每一次快照额外记 I4（doc:snapshot）。
 *   待 J2.files.snapshot(id) 落地后改为直接调用，撤掉这份本地快照目录。
 *
 * ## 零相对 import
 *   HTTP 工具 / JSON 存取 / I3 读辅助就地实现，服务经 ctx.reflect 惰性取。
 *
 * @module privhub-files-edit-md
 */

import { readFile, writeFile, mkdir, stat, unlink, realpath } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'privhub-files-edit-md'
export const inject: string[] = ['privhub', 'eventBus']

/* ============ HTTP 工具（就地实现，消除相对 import） ============ */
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
  return new Promise((resolve, reject) => {
    const limit = max > 0 ? max : MAX_BODY_BYTES
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) { req.destroy(); reject(new Error('请求体过大')); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/* ============ JSON 存取（就地实现，消除对 privhub-core 的相对 import） ============
 * 与 core.readJsonStore 同纪律：损坏 → 隔离存证 + 抛错，绝不当作「没有历史」继续写。 */
async function loadJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(file, 'utf8')
    if (raw.trim() === '') return fallback
    return JSON.parse(raw) as T
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    try {
      if (existsSync(file)) {
        await mkdir(join(dirname(file), 'quarantine'), { recursive: true })
        await writeFile(join(dirname(file), 'quarantine', Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), await readFile(file))
      }
    } catch { /* 隔离失败也不能掩盖原始错误 */ }
    throw new Error('版本索引损坏，已隔离存证：' + (e instanceof Error ? e.message : String(e)))
  }
}

/* ============ 底座服务最小形状（reflect 惰性取，零 import 实现） ============ */
interface User { username: string }
interface PrivHubLike {
  requireUser(req: IncomingMessage, res: ServerResponse): User | null
  canAccess(user: User, project: string): boolean
  route(path: string, h: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  resolveReal(project: string, relPath: string): Promise<string | null>
  withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T>
}
interface J2Result<T = unknown> {
  ok: boolean
  code?: string
  error?: string
  status?: number
  value?: T
  [k: string]: unknown
}
interface FilesLike {
  read(id: string): Promise<J2Result<Buffer>>
  save(input: { id: string; bytes: Buffer; expectedUpdatedAt?: number; actor?: string }): Promise<J2Result<{ snowflake_id: string; physicalName: string }>>
  create(input: { bytes: Buffer; logicalPath: string; project: string; actor?: string }): Promise<J2Result<{ snowflake_id: string; physicalName: string; dedup?: boolean }>>
}
interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string; source?: 'plugin' }): Promise<unknown>
}
interface EventBusLike {
  publish?(type: string, payload: unknown, from?: string): void
  declareEmit?(name: string, plugin: string, desc?: string): void
}
/** S7 透明存储：readText/writeText 自动识别 PHENC1 并解密（根因 6 版本索引损坏）。 */
interface StorageLike {
  readText(file: string): Promise<string>
  writeText(file: string, text: string): Promise<void>
}
/** I3 读辅助（仅 getByPath / get，拿 id / at / mtime / status；写操作全走 J2）。 */
interface IndexEntry {
  id?: string
  snowflake_id?: string
  at?: number
  mtime?: number
  status?: string
  trashed?: boolean
}
interface FileIndexLike {
  getByPath(project: string, virtualPath: string): IndexEntry | null
  get(id: string): IndexEntry | null
}
interface LockLike {
  isLockedByOther(username: string, project: string, path: string): { user: string } | null
  isHeldBy?(username: string, project: string, path: string): boolean
}

function getSvc<T>(ctx: Context, key: string): T | undefined {
  try { return ctx.reflect?.get?.(key, false) as T | undefined } catch { return undefined }
}

function isMd(path: string): boolean {
  return /\.md$/i.test(path)
}
function busyMsg(holder: string): string {
  return '文件正被 ' + holder + ' 修改，请稍后重试'
}

/** 版本快照目录（保留原逻辑，见顶部 TODO）。 */
const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const VERSIONS_DIR = join(dataRootDir, 'data', 'doc-versions')
const INDEX_FILE = join(VERSIONS_DIR, 'index.json')
const MAX_VERSIONS = 20
interface VersionRec { at: number; file: string }
type VersionIndex = Record<string, VersionRec[]>

export function apply(ctx: Context): void {
  const svc = getSvc<PrivHubLike>(ctx, 'privhub')!
  const files = getSvc<FilesLike>(ctx, 'files')
  const ledger = getSvc<LedgerLike>(ctx, 'ledger') ?? getSvc<LedgerLike>(ctx, 'audit')
  const bus = getSvc<EventBusLike>(ctx, 'eventBus')
  const lock = getSvc<LockLike>(ctx, 'lock')
  const storage = getSvc<StorageLike>(ctx, 'storage')

  /* E1 事件声明（注册表） */
  bus?.declareEmit?.('audit:logged', 'privhub-files-edit-md', '写操作成功审计广播（S1 闭环）')
  bus?.declareEmit?.('file:saved', 'privhub-files-edit-md', '文档保存广播（带 doc 内容，索引/图谱直用）')
  bus?.declareEmit?.('file:changed', 'privhub-files-edit-md', '文档保存 → fulltext 索引维护')

  /** I4 记账（append-only；失败不阻断业务）。 */
  const entry = (actor: string, action: string, target: string, detail: string): void => {
    if (!ledger) return
    void ledger.entry({ actor, action, target, detail, source: 'plugin' }).catch(() => { /* 记账不阻断 */ })
  }
  /** 审计埋点（兼容旧 F13；底层仍走 I4，不建第二套）。 */
  const audit = async (u: User, action: string, target: string, detail?: string): Promise<void> => {
    if (!ledger) return
    try { await ledger.entry({ actor: u.username, action, target, detail: detail ?? '', source: 'plugin' }) } catch { /* 不阻断 */ }
  }
  /** I5 事件（file:saved 带 doc；file:changed 供 fulltext）。 */
  const emitSaved = (project: string, path: string, doc: string): void => {
    try { bus?.publish?.('file:saved', { project, path, doc }, 'privhub-files-edit-md') } catch { /* 不阻断 */ }
    try { bus?.publish?.('file:changed', { project, path, action: 'saved' }, 'privhub-files-edit-md') } catch { /* 不阻断 */ }
  }

  /** 版本索引读写：走 S7 透明存储，PHENC1 密文自动解密（旧库迁移后 index.json 被加密，
   *  直接 JSON.parse 会抛「版本索引损坏」，PUT 更新已有文件必失败）。storage 不可用时
   *  退回原来的明文 loadJson（从没迁移过的老部署照常工作）。 */
  const readVersionIndex = async (): Promise<VersionIndex> => {
    if (!storage) return loadJson<VersionIndex>(INDEX_FILE, {})
    try {
      const raw = await storage.readText(INDEX_FILE)
      return raw.trim() === '' ? {} : JSON.parse(raw) as VersionIndex
    } catch {
      return loadJson<VersionIndex>(INDEX_FILE, {})
    }
  }
  const writeVersionIndex = async (index: VersionIndex): Promise<void> => {
    const text = JSON.stringify(index, null, 2)
    if (storage) await storage.writeText(INDEX_FILE, text)
    else await writeFile(INDEX_FILE, text)
  }

  /** 查索引条目（仅读：拿稳定 ID + 乐观锁基准 at + status）。 */
  const findEntry = (project: string, path: string): IndexEntry | null => {
    const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
    try { return fi?.getByPath?.(project, path) ?? null } catch { return null }
  }
  /** 乐观锁基准：J2 比对的是 entry.at（repoint 时刷新），与 mtime 区分。 */
  const versionOf = (e: IndexEntry | null): number => Number(e?.at ?? e?.mtime ?? 0)
  /** 稳定 ID：J2.save 用雪花 ID，回退索引 id。 */
  const idOf = (e: IndexEntry): string => e.snowflake_id ?? e.id ?? ''

  /**
   * 版本快照：保存/回滚前把上一版字节存入 doc-versions/，索引 index.json（上限 20）。
   * TODO(J2/I4): 上游未暴露快照 API —— 先保留原逻辑；整段置锁防并发丢记录（D6），
   * 并额外记 I4（doc:snapshot）。注意：正文落盘本身仍全走 J2，快照只是旁路历史。
   */
  async function snapshot(project: string, path: string, e: IndexEntry | null): Promise<void> {
    const id = idOf(e ?? {})
    if (!id || !files) return
    const r = await files.read(id)
    if (!r.ok || !Buffer.isBuffer(r.value)) return
    const at = Date.now()
    const hash = createHash('sha1').update(project + '::' + path).digest('hex').slice(0, 8)
    const file = `${hash}_${at}.md`
    await mkdir(VERSIONS_DIR, { recursive: true })
    await writeFile(join(VERSIONS_DIR, file), r.value)
    const key = project + '::' + path
    await svc.withFileLock(INDEX_FILE, async () => {
      const index = await readVersionIndex()
      const list = index[key] ?? []
      list.push({ at, file })
      while (list.length > MAX_VERSIONS) {
        const old = list.shift()
        if (old) await unlink(join(VERSIONS_DIR, old.file)).catch(() => {})
      }
      index[key] = list
      await writeVersionIndex(index)
    })
    entry('system', 'doc:snapshot', project + '/' + path, JSON.stringify({
      snowflake_id: id, version: versionOf(e), file, at, max: MAX_VERSIONS,
    }))
  }

  /* ---- 读取 .md（J2.files.read） ---- */
  svc.route('/privhub/api/doc', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      if (req.method === 'GET') {
        const project = url.searchParams.get('project') ?? ''
        const path = url.searchParams.get('path') ?? ''
        if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
        if (!isMd(path)) return json(res, 400, { ok: false, error: '仅支持 .md 文档' })
        const e = findEntry(project, path)
        if (!e || versionOf(e) === 0) return json(res, 404, { ok: false, error: '文档不存在' })
        if (!files) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })
        const r = await files.read(idOf(e))
        if (!r.ok) {
          if (r.code === 'E_DELETED') return json(res, 409, { ok: false, error: '该文件已在回收站', deleted: true })
          return json(res, 404, { ok: false, error: r.error ?? '文档不存在' })
        }
        const real = await svc.resolveReal(project, path)
        let mtime = versionOf(e)
        if (real) {
          try { mtime = (await stat(real)).mtimeMs } catch { /* 物理 mtime 仅展示 */ }
        }
        json(res, 200, {
          ok: true,
          doc: Buffer.isBuffer(r.value) ? r.value.toString('utf8') : '',
          mtime,
          version: versionOf(e),
          id: idOf(e),
        })
        return
      }
      if (req.method !== 'PUT') return json(res, 405, { ok: false, error: 'method not allowed' })
      if (!files) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })

      let body: any
      try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
      const project = String(body.project ?? '')
      const path = String(body.path ?? '')
      const doc = String(body.doc ?? '')
      if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
      if (!isMd(path)) return json(res, 400, { ok: false, error: '仅支持 .md 文档' })
      const held = lock?.isLockedByOther?.(u.username, project, path)
      if (held) return json(res, 409, { ok: false, error: busyMsg(held.user), holder: held.user })
      /* 蓝图 bp-be.md:74：编辑器保存时校验锁仍归本人持有；失效/归他人则拒绝写入，不静默覆盖。 */
      if (body.requireLock === true && lock && !(lock.isHeldBy?.(u.username, project, path))) {
        return json(res, 409, { ok: false, error: '文件已被他人更新或编辑锁已失效，请重新打开该文件', conflict: true, lockLost: true })
      }

      const e = findEntry(project, path)
      const expected = Number(body.expectedUpdatedAt ?? 0) || undefined
      const bytes = Buffer.from(doc, 'utf8')

      /* 新建 .md：首次保存无索引条目 → J2.create（不自己写字节）。 */
      if (!e || versionOf(e) === 0) {
        const c = await files.create({ bytes, logicalPath: path, project, actor: u.username })
        if (!c.ok) return json(res, 400, { ok: false, error: c.error ?? '新建失败' })
        const fresh = findEntry(project, path)
        const version = versionOf(fresh)
        emitSaved(project, path, doc)
        void audit(u, 'doc-save', project + '/' + path, 'create;bytes=' + bytes.length)
        entry(u.username, 'g2:doc:created', c.value?.snowflake_id ?? project + '/' + path, JSON.stringify({ project, path, size: bytes.length }))
        return json(res, 200, { ok: true, mtime: version, version, id: c.value?.snowflake_id ?? '' })
      }

      /* 删后保存（P2-13）前置：索引 status 非 normal / trashed → 拒绝。 */
      if ((e.status !== undefined && e.status !== 'normal') || e.trashed) {
        return json(res, 409, { ok: false, error: '该文件已在回收站', deleted: true })
      }

      /* 保存前存档上一版（保留能力 + I4 记账）。 */
      await snapshot(project, path, e)

      /* PUT 走 J2.files.save —— 六步链 + 乐观锁 + status 校验全在 J2 内。 */
      const r = await files.save({ id: idOf(e), bytes, expectedUpdatedAt: expected, actor: u.username })
      if (!r.ok) {
        if (r.status === 423 && r.code === 'E_CONFLICT') {
          return json(res, 409, { ok: false, error: '文件已被他人修改，请刷新', conflict: true, version: r.updatedAt })
        }
        if (r.status === 423 && r.code === 'E_DELETED') {
          return json(res, 409, { ok: false, error: '该文件已在回收站', deleted: true })
        }
        return json(res, 409, { ok: false, error: r.error ?? '保存失败', code: r.code })
      }

      /* 成功后：新基准回带（repoint 刷新 entry.at），I5 事件 + I4 记账。 */
      const fresh = findEntry(project, path)
      const version = versionOf(fresh) || versionOf(e) + 1
      emitSaved(project, path, doc)
      void audit(u, 'doc-save', project + '/' + path, 'bytes=' + bytes.length)
      entry(u.username, 'g2:doc:saved', r.value?.snowflake_id ?? idOf(e), JSON.stringify({ project, path, bytes: bytes.length, expectedUpdatedAt: expected ?? null }))
      json(res, 200, { ok: true, mtime: version, version, id: r.value?.snowflake_id ?? idOf(e) })
    } catch (err) {
      json(res, 400, { ok: false, error: err instanceof Error ? err.message : '读写失败' })
    }
  }, 'doc-readwrite')

  /* ---- 通用文本保存（txt/json 等非 md；无版本存档，字节仍走 J2） ---- */
  svc.route('/privhub/api/text/save', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    if (!files) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })
    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const project = String(body.project ?? '')
    const path = String(body.path ?? '')
    const text = String(body.text ?? '')
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const held = lock?.isLockedByOther?.(u.username, project, path)
    if (held) return json(res, 409, { ok: false, error: busyMsg(held.user), holder: held.user })
    const e = findEntry(project, path)
    const bytes = Buffer.from(text, 'utf8')
    try {
      const r = e && versionOf(e) > 0
        ? await files.save({ id: idOf(e), bytes, expectedUpdatedAt: Number(body.expectedUpdatedAt ?? 0) || undefined, actor: u.username })
        : await files.create({ bytes, logicalPath: path, project, actor: u.username })
      if (!r.ok) {
        if (r.status === 423 && r.code === 'E_CONFLICT') return json(res, 409, { ok: false, error: '文件已被他人修改，请刷新', conflict: true })
        if (r.status === 423 && r.code === 'E_DELETED') return json(res, 409, { ok: false, error: '该文件已在回收站', deleted: true })
        return json(res, 409, { ok: false, error: r.error ?? '保存失败', code: r.code })
      }
      const fresh = findEntry(project, path)
      emitSaved(project, path, text)
      void audit(u, 'text-save', project + '/' + path, 'bytes=' + bytes.length)
      entry(u.username, 'g2:text:saved', r.value?.snowflake_id ?? project + '/' + path, JSON.stringify({ project, path, bytes: bytes.length }))
      json(res, 200, { ok: true, version: versionOf(fresh) })
    } catch (err) {
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : '保存失败' })
    }
  }, 'text-save')

  /* ---- 回滚到指定版本（回滚也留档；字节经 J2.files.save 回写） ---- */
  svc.route('/privhub/api/doc/restore', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    try {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
      if (!files) return json(res, 503, { ok: false, error: 'J2 文件服务未就绪' })
      let body: any
      try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
      const project = String(body.project ?? '')
      const path = String(body.path ?? '')
      const at = Number(body.version ?? 0)
      if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
      if (!isMd(path)) return json(res, 400, { ok: false, error: '仅支持 .md 文档' })
      const held = lock?.isLockedByOther?.(u.username, project, path)
      if (held) return json(res, 409, { ok: false, error: busyMsg(held.user), holder: held.user })
      const index = await readVersionIndex()
      const rec = (index[project + '::' + path] ?? []).find((v) => v.at === at)
      if (!rec) return json(res, 404, { ok: false, error: '版本不存在' })
      const snap = await readFile(join(VERSIONS_DIR, rec.file))
      const e = findEntry(project, path)
      if (!e || versionOf(e) === 0) return json(res, 404, { ok: false, error: '文档不存在' })
      if ((e.status !== undefined && e.status !== 'normal') || e.trashed) {
        return json(res, 409, { ok: false, error: '该文件已在回收站', deleted: true })
      }
      await snapshot(project, path, e) // 回滚前先存档当前版（回滚可逆）
      const r = await files.save({
        id: idOf(e), bytes: snap,
        expectedUpdatedAt: Number(body.expectedUpdatedAt ?? 0) || undefined, actor: u.username,
      })
      if (!r.ok) {
        if (r.status === 423 && r.code === 'E_CONFLICT') return json(res, 409, { ok: false, error: '文件已被他人修改，请刷新', conflict: true })
        if (r.status === 423 && r.code === 'E_DELETED') return json(res, 409, { ok: false, error: '该文件已在回收站', deleted: true })
        return json(res, 409, { ok: false, error: r.error ?? '回滚失败', code: r.code })
      }
      const fresh = findEntry(project, path)
      emitSaved(project, path, snap.toString('utf8'))
      void audit(u, 'doc-restore', project + '/' + path, 'version@' + new Date(at).toISOString())
      entry(u.username, 'g2:doc:restored', r.value?.snowflake_id ?? idOf(e), JSON.stringify({ project, path, version: at }))
      json(res, 200, { ok: true, version: versionOf(fresh) })
    } catch (err) {
      json(res, 400, { ok: false, error: err instanceof Error ? err.message : '回滚失败' })
    }
  }, 'doc-restore')

  /* ---- 版本快照列表（倒序，上限 20；共享 index.json + 锁） ---- */
  svc.route('/privhub/api/doc/versions', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const project = url.searchParams.get('project') ?? ''
      const path = url.searchParams.get('path') ?? ''
      if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
      const index = await readVersionIndex()
      const list = (index[project + '::' + path] ?? []).slice().reverse()
      json(res, 200, { ok: true, versions: list })
    } catch (err) {
      json(res, 400, { ok: false, error: err instanceof Error ? err.message : '读取失败' })
    }
  }, 'doc-versions')
}
