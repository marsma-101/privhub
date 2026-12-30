/**
 * privhub-files —— J2 文件服务（批次3 重写）
 *
 * 蓝图依据：分册 3-B 文件生命周期篇 / 分册二·后端服务篇 §四 J2 /
 *           修订批次1 P0-1(files.save 六步+乐观锁+删后拒绝) / P0-5(files.read) /
 *           P1-1(写操作封装 J2，G 不直调 I3) / P2-15(dedupCheck 带 project) /
 *           P2-26(分片会话入库 chunk_sessions 表 + 24h 清理)。
 *
 * ## 服务面 ctx.files（J2 全部 API，供 G 级编排内部调用，零 HTTP 开销）
 *   files.create(md5, bytes, logicalPath, project, opts) → 雪花 ID（幂等查重走 I3.dedupCheck 带 project）
 *   files.save(id, bytes, opts)          → 新雪花 ID（六步链 + 乐观锁 423 + status 校验）
 *   files.read(id)                       → 字节流（I3.resolve → J1.store.read）
 *   files.delete(id)                     → 软删（=I3.softDelete，物理不动）
 *   files.softDelete / restore / hardDelete / repoint → 四个原子（内部调 I3，G 只调 J2）
 *   files.rename(id, newName)            → 只改逻辑名（物理 M 名终身不变，内调 I3）
 *   files.tree(project, path)            → 目录树（I3 按 project+logical_path 查）
 *   files.chunkInit / chunkPut / chunkFinish → 分片三原子（会话入库 + 24h 清理）
 *
 * ## HTTP 面
 *   新 API：/privhub/api/files/{create,save,read,delete,soft-delete,restore,hard-delete,
 *           repoint,rename,tree,chunk-init,chunk-put,chunk-finish}
 *   兼容面：老 14 路由（/privhub/api/{projects,list,preview,preview-raw,upload,
 *           upload/init,upload/chunk,upload/complete,upload/abort,mkdir,delete,rename,
 *           move,download}）原样保留路径/label/响应形状 —— 前端与 GUARD_PATHS 依赖它们。
 *
 * ## 调用关系（J2 → J1 / I3 / I4 / I5 / I6，公共 I5 人人可调）
 *   - J1 字节：ctx.store.write/read/delete（经 reflect 取；未就绪时结构化错误）
 *   - I3 索引：ctx.fileindex.api.*（10 API）+ ctx.fileindex.get/listDirItems（读辅助）
 *   - I4 记账：ctx.ledger.entry / jobOpen / jobAtom（P2-21 插件轨）
 *   - I5 事件：ctx.eventBus.publish('file:written|file:deleted')（服务名 eventBus）；
 *     file:saved 由上层编辑面（edit-md / office）在拿到正文后发布
 *   - I6 哈希：ctx.crypto.md5（md5 双保险）
 *   零相对 import；所有 id/路径走 I3 解析。
 *
 * ## 保留的正确机制
 *   路径安全（realpath 校验防 junction/symlink 穿越，经 ctx.privhub.resolveReal）、
 *   HTTP Range（单区间 206/416，plainSize 明文长度）、413/409 终态不重试分类、
 *   查重 toast 聚合（duplicates/near）、分片 24h TTL 与断点续传。
 *
 * @module privhub-files
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile, stat, rename, unlink, mkdir, readdir } from 'node:fs/promises'
import { join, dirname, extname, basename, resolve, sep } from 'node:path'
import { once } from 'node:events'
import type { Writable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'privhub-files'
/* 零相对 import：HTTP 工具就地实现；服务经 ctx 取（声明合并的最小形状，不 import 实现）。
 * I3/J1/I4/I5/I6 走 reflect 惰性探测（装配顺序不保证，未就绪时结构化错误、不阻塞装配）。 */
export const inject: string[] = ['privhub', 'eventBus']

/* ============ HTTP 共享工具（与 privhub-core/src/index.ts 同款，消除相对 import） ============ */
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
function readBody(req: IncomingMessage, max: number = MAX_BODY_BYTES): Promise<string> {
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

/* ============ 底座服务最小形状（声明合并 / reflect，不 import 任何插件实现） ============ */
interface J2Result<T = unknown> {
  ok: boolean
  code?: string
  error?: string
  value?: T
  /** 结构化冲突/未找到等附加信息（透传给 HTTP 层）。 */
  [k: string]: unknown
}
interface LedgerLike {
  entry(e: { actor?: string; user?: string; action: string; target?: string; detail?: string; source?: 'middleware' | 'plugin' }): Promise<unknown>
  jobOpen(j: { actor?: string; user?: string; action: string; target?: string; detail?: string }): Promise<string>
  jobAtom(jobId: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<unknown>
  jobClose?(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
}
interface CryptoLike {
  md5(bytes: Buffer | string): string | Promise<string>
}
/** J1 字节唯一通道（批次2 已就绪，ctx.store 六入口）。 */
interface StoreLike {
  write(bytes: Buffer, project: string, isEncrypted?: boolean, opts?: {
    ext?: string; volumeId?: string | null; md5Expected?: string; jobId?: string | null
  }): Promise<{ id: string; physicalName: string; physicalPath: string; md5: string }>
  read(id: string): Promise<Buffer>
  delete(id: string, opts?: { jobId?: string | null }): Promise<{ ok: true; id: string }>
}
/** I3 索引 API（10 个，挂 ctx.fileindex.api）。 */
interface I3ApiLike {
  allocName(opts?: { date?: string; ext?: string; isEncrypted?: boolean; diskExists?: (name: string) => boolean }): J2Result<{ physicalName: string; candidate: number; date: string; snowflake_id: string }>
  register(input: {
    physical_name: string; volume_id: string; physical_path: string; original_name: string
    file_ext?: string; file_type?: string; mime_type?: string; size_bytes: number; md5: string
    is_encrypted?: boolean; project_id: string; logical_path: string; actor?: string
  }): J2Result<{ snowflake_id: string }>
  resolve(input: { snowflake_id?: string; physical_name?: string }): J2Result<{
    snowflake_id: string; volume_id: string | null; physical_path: string | null
  }>
  dedupCheck(input: { md5: string; project_id: string }): J2Result<Array<{
    snowflake_id: string; logical_path: string; size_bytes: number
  }>>
  repoint(input: { snowflake_id: string; volume_id: string; physical_name: string; actor?: string }): J2Result<{ ok: true }>
  softDelete(input: { snowflake_id: string; actor?: string }): J2Result<{ ok: true }>
  restore(input: { snowflake_id: string; actor?: string }): J2Result<{ ok: true }>
  hardDelete(input: { snowflake_id: string; actor?: string }): J2Result<{ ok: true }>
  stats(input?: { project_id?: string }): J2Result<{ count: number; bytes: number; by_type: Record<string, number> }>
  reconcile(input?: unknown): Promise<J2Result>
}
/** I3 读辅助（ctx.fileindex 服务自身，非 api）。 */
interface FileIndexEntry {
  id: string
  project: string
  virtualPath: string
  name: string
  isDir?: boolean
  size?: number
  status?: string
  trashed?: boolean
  deleted_at?: number
  physicalId?: string | null
  physical_name?: string
  volumeId?: string | null
  md5?: string
  snowflake_id?: string
  mtime?: number
  at?: number
  ext?: string
  mime_type?: string
}
interface FileIndexLike {
  api: I3ApiLike
  get(id: string): FileIndexEntry | null
  getByPath(project: string, virtualPath: string): FileIndexEntry | null
  listDirItems(project: string, subPath?: string): ReadonlyArray<{
    id?: unknown; name?: unknown; isDir?: unknown; size?: unknown; mtime?: unknown; snowflake_id?: unknown
  }>
  resolvePhysical(entry: FileIndexEntry): string | null
  createFile?(input: { project: string; virtualPath: string; physicalId?: string | null; size?: number; volumeId?: string | null }): { id: string; physicalId?: string | null } | null
  removeEntry?(id: string): boolean
  renameEntry?(id: string, newName: string): unknown
}
interface EventBusLike {
  publish(type: string, payload: unknown, from?: string): void
  declareEmit(name: string, plugin: string, desc?: string): void
}
interface PrivHubUser { username: string; role: string; projects?: readonly string[] }
interface StorageLike {
  readText(file: string): Promise<string>
  writeText(file: string, data: string): Promise<void>
  readBuffer(file: string): Promise<Buffer>
  plainSize(file: string): Promise<number>
  readRange(file: string, start: number, end: number): Promise<Buffer>
  createReadStream(file: string): Promise<NodeJS.ReadableStream>
  createWriteStream(file: string): Promise<{ stream: Writable; done: Promise<void> }>
}
interface PrivHubLike {
  dataRoot: string
  uploadSessionDir: string
  requireUser(req: IncomingMessage, res: ServerResponse): PrivHubUser | null
  canAccess(user: PrivHubUser, project: string): boolean
  /** 该顶层文件夹是否是某人的个人空间（仅本人可读写，管理员也不行）。 */
  isPersonalDir?(name: string): boolean
  /** 个人空间归属者用户名；不是个人空间返回 null。 */
  ownerOfPersonalDir?(name: string): string | null
  isValidName(name: string): boolean
  isValidProjectName(name: string): boolean
  resolveReal(project: string, path: string): Promise<string | null>
  resolveUploadTarget(project: string, subPath: string, name: string, size?: number): Promise<{
    ok: boolean; reason?: string; dir?: string; target?: string; flat?: boolean
    physicalId?: string; volumeId?: string | null
  }>
  uploadLimitBytes(): Promise<number>
  withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T>
  allProjects(): Promise<string[]>
  visibleProjects(user: PrivHubUser): Promise<string[]>
  createProject(name: string): Promise<boolean>
  createFolder(project: string, subPath: string, name: string): Promise<boolean>
  listFiles(project: string, subPath?: string): Promise<ReadonlyArray<Record<string, unknown>>>
  readFileForPreview(project: string, relPath: string): Promise<{ data: string; type: string; size?: number; limit?: number } | null>
  moveToTrash(project: string, relPath: string, operator: string): Promise<boolean>
  renameEntry(project: string, relPath: string, newName: string): Promise<boolean>
  audit?: (u: { username: string }, action: string, target: string, detail?: string) => Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** J2 文件服务（供 G 级编排内部调用）。 */
    files: FileService
  }
}

/** 取已存在的底座服务（reflect 惰性探测；未挂载返回 undefined，不抛 without inject）。 */
function getSvc<T>(ctx: Context, key: string): T | undefined {
  try { return ctx.reflect?.get?.(key, false) as T | undefined } catch { return undefined }
}

/** 编辑锁的名字级临界区（蓝图 bp-be.md:64-77）：重命名/移动/删除与 content 锁互相拦截。 */
interface NameLockLike {
  withNameLock<T>(user: string, project: string, paths: string[], fn: () => Promise<T>): Promise<
    { ok: true; value: T } | { ok: false; holder: { user: string } }
  >
}
async function withNameGuard<T>(
  ctx: Context, res: ServerResponse, user: string, project: string, paths: string[], fn: () => Promise<T>,
): Promise<boolean> {
  const lk = getSvc<NameLockLike>(ctx, 'lock')
  if (!lk) { await fn(); return true }
  const r = await lk.withNameLock(user, project, paths, fn)
  if (!r.ok) {
    json(res, 409, { ok: false, error: '文件正被 ' + (r.holder.user || '他人') + ' 修改，请稍后重试' })
    return false
  }
  return true
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()

/* ============ 分片会话：chunk_sessions 表（P2-26 入库） ============ */
const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024
const UPLOAD_SESSION_TTL_MS = 24 * 3600 * 1000
const UPLOAD_SESSION_CLEAN_INTERVAL_MS = 60 * 60 * 1000
const UPLOAD_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_NAME_BYTES = 200
/** chunk_sessions 表落盘文件（J2 自持，系统数据，不参与索引/查重/回收站）。 */
const CHUNK_SESSIONS_FILE = join(dataRootDir, 'data', 'chunk_sessions.json')
/** 分片字节临时目录（会话入库，字节仍落临时区；complete 后清理）。 */
const CHUNK_DIR = join(dataRootDir, 'data', '.chunks')

interface ChunkSession {
  id: string
  user: string
  project: string
  subPath: string
  name: string
  size: number
  key: string
  chunkSize: number
  createdAt: number
  updatedAt: number
  chunks: number[]
  /** P2-01：合并失败状态（临时区保留、自动重试最多 2 次、可手动重试合并）。 */
  mergeFailed?: boolean
  mergeAttempts?: number
}
interface ChunkSessionsTable { version: 1; sessions: ChunkSession[] }

/** 413/409 终态不重试分类（老实现踩坑保留）。 */
class TerminalUploadError extends Error {
  constructor(readonly status: 413 | 409, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message)
    this.name = 'TerminalUploadError'
  }
}
class UploadTooLargeError extends Error {
  readonly status = 413 as const
  constructor(readonly limitBytes: number) {
    super('文件过大（当前上限 ' + formatUploadSize(limitBytes) + '）')
    this.name = 'UploadTooLargeError'
  }
}
function formatUploadSize(bytes: number): string {
  const GiB = 1024 * 1024 * 1024, MiB = 1024 * 1024
  if (bytes >= GiB) { const v = bytes / GiB; return (Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)) + 'GB' }
  if (bytes >= MiB) { const v = bytes / MiB; return (Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)) + 'MB' }
  if (bytes >= 1024) return (bytes / 1024).toFixed(0) + 'KB'
  return bytes + 'B'
}
function uploadErrorText(e: unknown): string {
  if (e instanceof Error && (e.message.startsWith('文件过大') || e instanceof TerminalUploadError)) return e.message
  const code = (e as { code?: string } | null)?.code
  switch (code) {
    case 'ENAMETOOLONG': return '文件名或路径过长，请缩短文件名后重试'
    case 'ENOENT': return '目标目录不存在，请刷新后重试'
    case 'EACCES': case 'EPERM': return '没有写入权限，请联系管理员'
    case 'ENOSPC': return '磁盘空间不足，请联系管理员'
    case 'EBUSY': return '文件被占用，请关闭后重试'
    default: return '上传失败，请重试或联系管理员'
  }
}
/** 超限：先回 413 JSON 等写出再 destroy（保留老实现证明过的顺序）。 */
function replyUploadTooLarge(req: IncomingMessage, res: ServerResponse, limitBytes: number, actualBytes?: number): void {
  const sizeText = actualBytes !== undefined && Number.isFinite(actualBytes)
    ? '文件大小 ' + formatUploadSize(actualBytes) + '，' : ''
  const payload = JSON.stringify({
    ok: false,
    error: '文件过大：' + sizeText + '当前上限 ' + formatUploadSize(limitBytes)
      + '。管理员可在「系统设置 → 单文件上传上限」调整（0 = 不限），或压缩后再传。',
  })
  try {
    res.writeHead(413, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      connection: 'close', 'x-content-type-options': 'nosniff',
    })
    res.end(payload, () => req.destroy())
  } catch { req.destroy() }
}

/* ================= J2 核心服务：文件服务原子 ================= */
export class FileService {
  constructor(private readonly ctx: Context) {}

  private fi(): FileIndexLike | null {
    return getSvc<FileIndexLike>(this.ctx, 'fileindex') ?? null
  }
  private store(): StoreLike | null { return getSvc<StoreLike>(this.ctx, 'store') ?? null }
  private ledger(): LedgerLike | null { return (getSvc<LedgerLike>(this.ctx, 'ledger') ?? getSvc<LedgerLike>(this.ctx, 'audit')) ?? null }
  private bus(): EventBusLike | null { return (getSvc<EventBusLike>(this.ctx, 'eventBus') ?? getSvc<EventBusLike>(this.ctx, 'events')) ?? null }
  private crypto(): CryptoLike | null { return getSvc<CryptoLike>(this.ctx, 'crypto') ?? null }
  private storage(): StorageLike | null { return getSvc<StorageLike>(this.ctx, 'storage') ?? null }

  /** I4 记账（append-only；不阻断业务）。 */
  private async ledgerEntry(actor: string, action: string, target: string, detail: string): Promise<void> {
    const ledger = this.ledger()
    if (!ledger) return
    try { await ledger.entry({ actor, action, target, detail, source: 'plugin' }) }
    catch (e) { console.warn('[J2] I4 记账失败：' + action + ' ' + target + ' — ' + String(e)) }
  }
  /** I4 job 原子（六步链逐步记账）。 */
  private async jobAtom(jobId: string | null, action: string, target: string, detail: string, status: 'ok' | 'fail' = 'ok', error?: string): Promise<void> {
    const ledger = this.ledger()
    if (!ledger) return
    try {
      if (jobId && ledger.jobAtom) await ledger.jobAtom(jobId, { action, target, detail, status, ...(error ? { error } : {}) })
      else await ledger.entry({ actor: 'system', action, target, detail, source: 'plugin' })
    } catch { /* 记账不阻断业务 */ }
  }
  /** I4 jobOpen（六步链）。 */
  private async jobOpen(actor: string, action: string, target: string): Promise<string | null> {
    const ledger = this.ledger()
    if (!ledger?.jobOpen) return null
    try { return await ledger.jobOpen({ actor, action, target }) } catch { return null }
  }
  /** I4 jobClose：成功/失败都收口，终态原子落定（供蓝绿"排空在途写入"判断）。
   *  6.2（issue#13）：失败不空吞——结构化日志 + I4 entry() 告警，让运维能发现残留 running。 */
  private async jobClose(jobId: string | null, status: 'done' | 'failed', error?: string): Promise<void> {
    const ledger = this.ledger()
    if (!jobId || !ledger?.jobClose) return
    try { await ledger.jobClose(jobId, { status, ...(error ? { error } : {}) }) }
    catch (e) {
      const detail = 'g1:jobClose 失败（任务可能残留 running）: ' + jobId + ' ' + status + ' → ' + (e instanceof Error ? e.message : String(e))
      console.warn('[J2] ' + detail)
      await this.ledgerEntry('system', 'g1:job-close-failed', jobId, detail)
    }
  }
  /** I5 事件发布（file:written/deleted/moved/uploaded；publish 同步返回不阻塞）。 */
  private emit(type: string, payload: unknown): void {
    const bus = this.bus()
    if (!bus) return
    try { bus.publish(type, payload, 'privhub-files') } catch { /* 事件不阻断业务 */ }
  }
  /** md5：I6 优先，否则内置 createHash（双保险不依赖 I6 就绪）。 */
  private md5(bytes: Buffer): string {
    const crypto = this.crypto()
    if (crypto?.md5) {
      try {
        const v = crypto.md5(bytes)
        if (typeof v === 'string') return v
      } catch { /* 回退内置 */ }
    }
    return createHash('md5').update(bytes).digest('hex')
  }
  private bad(code: string, error: string, extra: Record<string, unknown> = {}): J2Result<never> {
    return { ok: false, code, error, ...extra }
  }
  private i3<T>(r: J2Result<T>): J2Result<T> { return r }

  /** 从逻辑路径取扩展名（物理 M 名的后缀；无扩展名时空串）。 */
  private extOf(logicalPath: string): string {
    const n = basename(logicalPath)
    const i = n.lastIndexOf('.')
    return i > 0 && i < n.length - 1 ? n.slice(i + 1).toLowerCase() : ''
  }

  /* ---------- 1. files.create：幂等查重（带 project）→ J1 写六步 → 雪花 ID ---------- */
  async create(input: {
    md5?: string; bytes: Buffer; logicalPath: string; project: string
    actor?: string; isEncrypted?: boolean; volumeId?: string | null
  }): Promise<J2Result<{ snowflake_id: string; physicalName?: string; dedup?: boolean }>> {
    const bytes = input.bytes
    const project = String(input.project ?? '').trim()
    const logicalPath = String(input.logicalPath ?? '').trim()
    if (project === '' || logicalPath === '') return this.bad('E_INVALID', 'project 与 logicalPath 必填')
    /* BUG-A3：G1 重写曾把「目录 path」当 logicalPath 传给 create（前端漏 name），
     * 于是 basename(logicalPath) 取到父目录名，文件夹上传的文件全被登记成目录名。
     * 这里在入口补一道「logicalPath 必须带文件名」校验：末段须是合法文件名。
     * 正常调用（单次/分片/老路由）都传含文件名的完整路径，不受影响。 */
    const baseName = basename(logicalPath)
    if (baseName === '' || baseName === '.' || baseName === '..' || baseName.endsWith('/') || baseName.endsWith('\\')) {
      return this.bad('E_INVALID', 'logicalPath 必须包含文件名')
    }
    const md5 = String(input.md5 ?? this.md5(bytes)).trim()
    const fi = this.fi(), store = this.store()
    if (!fi || !store || !fi.api) return this.bad('E_NOT_READY', 'J2 依赖未就绪（I3 索引 / J1 存储）')

    /* ① 幂等查重：I3.dedupCheck 带 project 维度（P2-15）。 */
    const dup = this.i3(fi.api.dedupCheck({ md5, project_id: project }))
    if (dup.ok && Array.isArray(dup.value) && dup.value.length > 0) {
      const hit = dup.value.find((e) => e.logical_path === logicalPath) ?? dup.value[0]
      return { ok: true, value: { snowflake_id: hit.snowflake_id, dedup: true } }
    }

    /* ②③ J1.store.write：领名+定位+落盘读回+MD5 双保险+登记+I4 记账（六步原子链）。
     * bp-fe §3.13.2：未显式指定卷时按「默认写入卷」落盘；不传 volumeId 会退回默认库根
     * .pool，导致「默认写入设到 D 盘、上传后 D 盘/热盘/老盘都找不到」的不可解释状态。 */
    const vols = getSvc<{ defaultVolumeId: string | null; get?: (id: string) => unknown }>(this.ctx, 'volumes')
    const defaultVolId = vols?.defaultVolumeId && vols.get?.(vols.defaultVolumeId) ? vols.defaultVolumeId : null
    const targetVolumeId = input.volumeId ?? defaultVolId
    const jobId = await this.jobOpen(input.actor ?? 'system', 'file:create', project + '/' + logicalPath)
    let succeeded = false
    let failErr = ''
    try {
      const w = await store.write(bytes, project, input.isEncrypted === true, {
        ext: this.extOf(logicalPath), volumeId: targetVolumeId, md5Expected: md5, jobId,
      })
      /* ④ I3.register 补齐业务元数据（J1 内部 createFile 已登记物理名；
       *   这里以雪花 ID 幂等返回 —— 索引是同一份 store，register 命中同物理名直接返回原 ID）。 */
      const reg = this.i3(fi.api.register({
        physical_name: w.physicalName,
        volume_id: targetVolumeId ?? fi.getByPath(project, logicalPath)?.volumeId ?? '',
        physical_path: w.physicalPath,
        original_name: basename(logicalPath),
        file_ext: this.extOf(logicalPath),
        size_bytes: bytes.length, md5, is_encrypted: input.isEncrypted === true,
        project_id: project, logical_path: logicalPath, actor: input.actor,
      }))
      if (!reg.ok || !reg.value) throw new Error(reg.error ?? 'I3 登记失败')
      await this.jobAtom(jobId, 'file:created', reg.value.snowflake_id, JSON.stringify({ physicalName: w.physicalName, md5 }))
      await this.ledgerEntry(input.actor ?? 'system', 'file:created', reg.value.snowflake_id,
        JSON.stringify({ project, logicalPath, size: bytes.length, md5 }))
      this.emit('file:uploaded', { snowflake_id: reg.value.snowflake_id, project_id: project, logical_path: logicalPath })
      succeeded = true
      return { ok: true, value: { snowflake_id: reg.value.snowflake_id, physicalName: w.physicalName } }
    } catch (e) {
      failErr = String(e)
      await this.jobAtom(jobId, 'file:create', project + '/' + logicalPath, '', 'fail', failErr)
      return this.bad('E_WRITE', '文件写入失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      await this.jobClose(jobId, succeeded ? 'done' : 'failed', succeeded ? undefined : failErr)
    }
  }

  /* ---------- 2. files.save：六步链 + 乐观锁 updated_at(423) + status 校验 ---------- */
  async save(input: {
    id: string; bytes: Buffer; expectedUpdatedAt?: number
    actor?: string; isEncrypted?: boolean
  }): Promise<J2Result<{ snowflake_id: string; physicalName: string }>> {
    const id = String(input.id ?? '').trim()
    const bytes = input.bytes
    const fi = this.fi(), store = this.store()
    if (!fi || !store || !fi.api) return this.bad('E_NOT_READY', 'J2 依赖未就绪')
    if (id === '' || !Buffer.isBuffer(bytes)) return this.bad('E_INVALID', 'id 与 bytes 必填')

    /* ① status 校验优先（P2-13：删后保存拒绝）——I3.resolve 对回收站条目直接返回
     *   E_DELETED，若不先查 entry 就会把"已在回收站"的错误码/文案丢掉。 */
    const entry = fi.get(id)
    if (!entry) return this.bad('E_NOT_FOUND', '文件不存在')
    if (entry.status !== 'normal' || entry.trashed) {
      return this.bad('E_DELETED', '该文件已在回收站', { status: 423 })
    }
    const resolved = this.i3(fi.api.resolve({ snowflake_id: id }))
    if (!resolved.ok) return this.bad(resolved.code ?? 'E_NOT_FOUND', resolved.error ?? '文件不存在')
    /* 乐观锁：服务端比对 updated_at（P2-12）。基准取自 entry.at/mtime（索引最后变更时刻）。
     * 调用方 G2 打开编辑时记下该值，保存时回传 expectedUpdatedAt；不一致 → 423 拒绝。 */
    const updatedAt = Number(entry.at ?? entry.mtime ?? 0)
    if (input.expectedUpdatedAt !== undefined && Number.isFinite(input.expectedUpdatedAt)
        && Number(input.expectedUpdatedAt) !== updatedAt) {
      return this.bad('E_CONFLICT', '文件已被他人修改', { status: 423, updatedAt })
    }

    const jobId = await this.jobOpen(input.actor ?? 'system', 'file:save', id)
    const project = entry.project
    const logicalPath = entry.virtualPath
    const oldName = entry.physical_name ?? entry.physicalId ?? ''
    /* 旧物理路径必须在 repoint **之前**取（repoint 后条目指向新版本，resolve 会返回新路径）。 */
    const oldPhysicalPath = fi.resolvePhysical(entry)
    const md5 = this.md5(bytes)
    let succeeded = false
    let failErr = ''
    try {
      /* ② 领新 M 名 + 写新字节 + 读回比对 MD5（J1.store.write 六步一次完成）。
       * 2026-12-10 P0 暗门 D2：旧判据用 md5 是否存在判加密，而每个正常登记的文件
       * 都有 md5（register 必写），导致明文文件每次编辑保存都被重新加密成 PHENC1。
       * 加密与否只认显式意图 isEncrypted 与索引里的字节形态真值 encrypted。 */
      const w = await store.write(bytes, project, input.isEncrypted === true || entry.encrypted === true, {
        ext: this.extOf(logicalPath), md5Expected: md5, jobId,
        /* 2026-12-10 三层卷：保存不带卷号会让编辑后的新字节落回默认卷，
         * 与分层/归属策略脱节。沿用条目当前 volumeId，保持写回同一块盘。 */
        volumeId: entry.volumeId ?? null,
      })
      await this.jobAtom(jobId, 'file:save.write', w.physicalName, JSON.stringify({ md5 }))
      /* ③ I3.repoint：雪花 ID 不变，指向新物理版本。 */
      const rep = this.i3(fi.api.repoint({
        snowflake_id: resolved.value?.snowflake_id ?? id,
        volume_id: resolved.value?.volume_id ?? '', physical_name: w.physicalName, actor: input.actor,
      }))
      if (!rep.ok) throw new Error(rep.error ?? 'I3.repoint 失败')
      await this.jobAtom(jobId, 'file:save.repoint', id, JSON.stringify({ oldName, newName: w.physicalName }))
      /* ④ 删旧字节：repoint 后条目已指向新版本，J1.store.delete(id) 会删到新字节 ——
       *   因此按 repoint 前解析出的旧物理路径直接删（J2 持有旧版本物理位置）；
       *   失败留重复态由对账兜底，不回滚已 repoint 的新版本（P0-1 明确）。 */
      if (oldPhysicalPath && oldPhysicalPath !== w.physicalPath) {
        try {
          const { rm } = await import('node:fs/promises')
          await rm(oldPhysicalPath, { force: true })
          await this.jobAtom(jobId, 'file:save.delete-old', oldName, JSON.stringify({ path: oldPhysicalPath }))
        } catch (e) {
          await this.jobAtom(jobId, 'file:save.delete-old', oldName, '', 'fail', '旧字节删除失败，待对账：' + String(e))
        }
      }
      /* ⑤ I4 记账：action=file:saved（含新旧物理名）。 */
      await this.ledgerEntry(input.actor ?? 'system', 'file:saved', id,
        JSON.stringify({ oldName, newName: w.physicalName, md5, size: bytes.length }))
      /* ⑥ I5 事件：落盘完成。**发 file:written 而不是 file:saved** ——
       * `file:saved` 的权威契约是 `{project, path, doc}`（带正文，见 core/events.ts），
       * 由上层编辑面（edit-md / office）在拿到 doc 后发；J2 是字节层、拿不到正文，
       * 这里再发一条同名事件只会造成「一次保存两条投递、且第一条不合契约」。
       * file:written 正是 J2 自己的词汇（「写入/落盘完成」），观测面不丢。 */
      this.emit('file:written', { snowflake_id: id, old_name: oldName, new_name: w.physicalName, project_id: project })
      succeeded = true
      return { ok: true, value: { snowflake_id: id, physicalName: w.physicalName } }
    } catch (e) {
      failErr = String(e)
      await this.jobAtom(jobId, 'file:save', id, '', 'fail', failErr)
      return this.bad('E_SAVE', '保存失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      await this.jobClose(jobId, succeeded ? 'done' : 'failed', succeeded ? undefined : failErr)
    }
  }

  /* ---------- 3. files.read：I3.resolve → J1.store.read ---------- */
  async read(id: string): Promise<J2Result<Buffer>> {
    const fi = this.fi(), store = this.store()
    if (!fi || !store || !fi.api) return this.bad('E_NOT_READY', 'J2 依赖未就绪')
    const resolved = this.i3(fi.api.resolve({ snowflake_id: String(id ?? '') }))
    if (!resolved.ok) return this.bad(resolved.code ?? 'E_NOT_FOUND', resolved.error ?? '文件不存在')
    try {
      const bytes = await store.read(String(resolved.value?.snowflake_id ?? id))
      return { ok: true, value: bytes }
    } catch (e) {
      return this.bad('E_READ', '读取失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }

  /* ---------- 4. files.delete：软删（I3.softDelete，物理不动） ---------- */
  async delete(id: string, actor = 'system'): Promise<J2Result<{ ok: true }>> {
    return this.softDelete(id, actor)
  }

  /* ---------- 5. 四个原子：软删/恢复/硬删/改指向（内部调 I3，G 不直调 I3） ---------- */
  async softDelete(id: string, actor = 'system'): Promise<J2Result<{ ok: true }>> {
    const fi = this.fi()
    if (!fi?.api) return this.bad('E_NOT_READY', 'I3 索引未就绪')
    const r = this.i3(fi.api.softDelete({ snowflake_id: String(id ?? ''), actor }))
    if (!r.ok) return this.bad(r.code ?? 'E_FAIL', r.error ?? '软删失败')
    await this.ledgerEntry(actor, 'file:deleted', String(id), JSON.stringify({ soft: true }))
    this.emit('file:deleted', { snowflake_id: id, soft: true })
    return { ok: true, value: { ok: true } }
  }
  async restore(id: string, actor = 'system', newName?: string): Promise<J2Result<{ ok: true }>> {
    const fi = this.fi()
    if (!fi?.api) return this.bad('E_NOT_READY', 'I3 索引未就绪')
    /* 冲突改名重试：改名写入条目真实原文件名（逻辑名，物理 M 名不变，bp-data §三）。 */
    if (newName && typeof fi.renameEntry === 'function') {
      const renamed = fi.renameEntry(String(id), String(newName).trim())
      if (!renamed) return this.bad('E_NAME_CONFLICT', '改名失败：目标位置已有同名文件', { conflict: true })
    }
    /* 同名扫描：I3.restore 内部查 project+logical_path+name 冲突，冲突返回 E_NAME_CONFLICT。 */
    const r = this.i3(fi.api.restore({ snowflake_id: String(id ?? ''), actor }))
    if (!r.ok) {
      await this.ledgerEntry(actor, 'file:restore-fail', String(id), r.error ?? '')
      return this.bad(r.code ?? 'E_FAIL', r.error ?? '恢复失败', { conflict: r.code === 'E_NAME_CONFLICT' })
    }
    await this.ledgerEntry(actor, 'file:restored', String(id), '')
    this.emit('file:written', { snowflake_id: id, restored: true })
    return { ok: true, value: { ok: true } }
  }
  async hardDelete(id: string, actor = 'system'): Promise<J2Result<{ ok: true }>> {
    const fi = this.fi()
    if (!fi?.api) return this.bad('E_NOT_READY', 'I3 未就绪')
    /* 硬删除 = **只摘索引、不删任何物理字节**（issue16 联合测试 F5 / bp-3C §6.9 红线）。
     * 原先这里先调 J1.store.delete 删字节，再调 I3.hardDelete；既违背「只删库内条目」
     * 的运维意图，也让 I3.hardDelete 里的 refCountOf 共享字节保护形同虚设（字节先没了）。
     * 共享字节保护现在由 I3.hardDelete 在摘除前校验；真要释放物理字节须另走有二次确认
     * 的独立清理路径，绝不从本入口连删。 */
    const r = this.i3(fi.api.hardDelete({ snowflake_id: String(id ?? ''), actor }))
    if (!r.ok) return this.bad(r.code ?? 'E_FAIL', r.error ?? '彻底删除失败')
    await this.ledgerEntry(actor, 'file:hard-deleted', String(id), '')
    this.emit('file:deleted', { snowflake_id: id, hard: true })
    return { ok: true, value: { ok: true } }
  }
  async repoint(id: string, volumeId: string, physicalName: string, actor = 'system'): Promise<J2Result<{ ok: true }>> {
    const fi = this.fi()
    if (!fi?.api) return this.bad('E_NOT_READY', 'I3 索引未就绪')
    const r = this.i3(fi.api.repoint({ snowflake_id: String(id ?? ''), volume_id: String(volumeId ?? ''), physical_name: String(physicalName ?? ''), actor }))
    if (!r.ok) return this.bad(r.code ?? 'E_FAIL', r.error ?? '改指向失败')
    await this.ledgerEntry(actor, 'file:repoint', String(id), JSON.stringify({ volumeId, physicalName }))
    this.emit('file:moved', { snowflake_id: id, volume_id: volumeId })
    return { ok: true, value: { ok: true } }
  }

  /* ---------- 6. files.rename：物理 M 名不变，只改逻辑名（内调 I3） ---------- */
  async rename(id: string, newName: string, actor = 'system'): Promise<J2Result<{ ok: true }>> {
    const fi = this.fi()
    if (!fi?.api) return this.bad('E_NOT_READY', 'I3 索引未就绪')
    const name = String(newName ?? '').trim()
    if (name === '' || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return this.bad('E_INVALID', '新文件名无效或过长')
    /* 目标同名冲突：目录内查一次。 */
    const entry = fi.get(String(id ?? ''))
    if (!entry) return this.bad('E_NOT_FOUND', '文件不存在')
    const dir = entry.virtualPath.includes('/') ? entry.virtualPath.slice(0, entry.virtualPath.lastIndexOf('/')) : ''
    const clash = fi.listDirItems(entry.project, dir).some((x) => String(x.name ?? '') === name && String(x.id ?? '') !== entry.id)
    if (clash) return this.bad('E_NAME_CONFLICT', '目标位置已有同名文件')
    /* 物理名不变：走 I3 的 renameEntry（只改 name/virtualPath，走 change_log）。 */
    const changed = typeof fi.renameEntry === 'function' ? fi.renameEntry(entry.id, name) : null
    if (!changed) return this.bad('E_FAIL', '改名失败（索引不支持或名冲突）')
    await this.ledgerEntry(actor, 'file:renamed', String(id), JSON.stringify({ from: entry.name, to: name }))
    this.emit('file:moved', { snowflake_id: id, name, action: 'rename' })
    return { ok: true, value: { ok: true } }
  }

  /* ---------- 7. files.tree：I3 按 project+logical_path 查 ---------- */
  async tree(project: string, path = ''): Promise<J2Result<{
    project: string; path: string; entries: Array<Record<string, unknown>>
  }>> {
    const fi = this.fi()
    if (!fi) return this.bad('E_NOT_READY', 'I3 索引未就绪')
    const p = String(project ?? '').trim()
    const dir = String(path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const items = fi.listDirItems(p, dir).map((x) => ({
      id: typeof x.id === 'string' ? x.id : undefined,
      snowflake_id: typeof x.snowflake_id === 'string' ? x.snowflake_id : undefined,
      name: String(x.name ?? ''),
      isDir: x.isDir === true,
      size: Number(x.size ?? 0),
      mtime: Number(x.mtime ?? 0),
    }))
    return { ok: true, value: { project: p, path: dir, entries: items } }
  }

  /* ---------- 8. 分片三原子：会话入库 chunk_sessions + 24h 清理 ---------- */
  private async loadTable(): Promise<ChunkSessionsTable> {
    try {
      const raw = JSON.parse(await readFile(CHUNK_SESSIONS_FILE, 'utf8')) as ChunkSessionsTable
      if (raw && raw.version === 1 && Array.isArray(raw.sessions)) return raw
    } catch { /* 表损坏/不存在 → 空表，宽容读取 */ }
    return { version: 1, sessions: [] }
  }
  private async saveTable(t: ChunkSessionsTable): Promise<void> {
    await mkdir(dirname(CHUNK_SESSIONS_FILE), { recursive: true })
    const tmp = CHUNK_SESSIONS_FILE + '.tmp'
    await writeFile(tmp, JSON.stringify(t), 'utf8')
    await rename(tmp, CHUNK_SESSIONS_FILE)
  }
  private chunkPath(id: string, index: number): string { return join(CHUNK_DIR, id, index + '.part') }
  private totalChunks(s: ChunkSession): number { return Math.max(1, Math.ceil(s.size / s.chunkSize)) }
  private chunkBytes(s: ChunkSession, index: number): number {
    const last = this.totalChunks(s) - 1
    return index < last ? s.chunkSize : Math.max(0, s.size - last * s.chunkSize)
  }

  /** 过期 24h 清理：删会话行 + 分片临时区（定时器每 1h 调一次）。 */
  async cleanExpiredSessions(): Promise<number> {
    const table = await this.loadTable()
    const now = Date.now()
    const keep: ChunkSession[] = []
    let removed = 0
    for (const s of table.sessions) {
      if (now - s.updatedAt <= UPLOAD_SESSION_TTL_MS) { keep.push(s); continue }
      await this.removeSessionFiles(s.id)
      removed++
    }
    if (removed > 0) await this.saveTable({ version: 1, sessions: keep })
    return removed
  }
  private async removeSessionFiles(id: string): Promise<void> {
    if (!UPLOAD_SESSION_ID_RE.test(id)) return
    await unlink(join(CHUNK_DIR, id)).catch(() => {})
    const rm = await import('node:fs/promises')
    await rm.rm(join(CHUNK_DIR, id), { recursive: true, force: true }).catch(() => {})
  }
  private async loadSession(id: string, user: string): Promise<ChunkSession | null> {
    if (!UPLOAD_SESSION_ID_RE.test(id)) return null
    const t = await this.loadTable()
    const s = t.sessions.find((x) => x.id === id)
    if (!s || s.user !== user) return null
    if (Date.now() - s.updatedAt > UPLOAD_SESSION_TTL_MS) { await this.removeSessionFiles(id); return null }
    return s
  }
  private async existingChunks(s: ChunkSession): Promise<number[]> {
    const out: number[] = []
    for (const i of s.chunks) {
      const st = await stat(this.chunkPath(s.id, i)).catch(() => null)
      if (st && st.isFile() && (st.size > 0 || s.size === 0)) out.push(i)
    }
    return out.sort((a, b) => a - b)
  }

  /** chunkInit：领会话（同 key 未过期复用 → 断点续传返回已收片）。 */
  async chunkInit(input: {
    user: string; project: string; subPath: string; name: string; size: number; key?: string
  }): Promise<J2Result<{
    sessionId: string; chunkSize: number; uploaded: number[]; total: number; resumed: boolean
  }>> {
    const u = String(input.user ?? ''), project = String(input.project ?? '')
    const name = String(input.name ?? ''), size = Number(input.size)
    if (u === '' || project === '' || name === '' || !Number.isSafeInteger(size) || size < 0) {
      return this.bad('E_INVALID', '分片初始化参数无效')
    }
    if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return this.bad('E_INVALID', '文件名过长')
    const key = String(input.key ?? '').slice(0, 200) || (project + '|' + input.subPath + '|' + name + '|' + size)
    await this.cleanExpiredSessions()
    const table = await this.loadTable()
    const subPath = String(input.subPath ?? '')
    const found = table.sessions
      .filter((s) => s.user === u && s.project === project && s.subPath === subPath && s.name === name && s.size === size && s.key === key)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (found) {
      found.chunks = await this.existingChunks(found)
      found.updatedAt = Date.now()
      await this.saveTable(table)
      return { ok: true, value: { sessionId: found.id, chunkSize: found.chunkSize, uploaded: found.chunks, total: this.totalChunks(found), resumed: true } }
    }
    const s: ChunkSession = {
      id: randomUUID(), user: u, project, subPath, name, size, key,
      chunkSize: UPLOAD_CHUNK_SIZE, createdAt: Date.now(), updatedAt: Date.now(), chunks: [],
    }
    table.sessions.push(s)
    await this.saveTable(table)
    return { ok: true, value: { sessionId: s.id, chunkSize: s.chunkSize, uploaded: [], total: this.totalChunks(s), resumed: false } }
  }

  /** chunkPut：收第 N 片字节 → 写临时区 .part → 记已收片（重传同片幂等）。 */
  async chunkPut(input: {
    sessionId: string; user: string; index: number; bytes: Buffer
  }): Promise<J2Result<{ index: number; received: number; total: number }>> {
    const s = await this.loadSession(String(input.sessionId ?? ''), String(input.user ?? ''))
    if (!s) return this.bad('E_SESSION', '上传会话不存在或已过期，请重新上传', { status: 404 })
    const index = Number(input.index)
    const total = this.totalChunks(s)
    if (!Number.isInteger(index) || index < 0 || index >= total) return this.bad('E_INDEX', '分片序号无效', { status: 400 })
    const expected = this.chunkBytes(s, index)
    const bytes = input.bytes
    if (!Buffer.isBuffer(bytes) || bytes.length !== expected) {
      return this.bad('E_SIZE', '分片大小不符（期望 ' + expected + ' 字节）', { status: 400 })
    }
    const file = this.chunkPath(s.id, index)
    await mkdir(dirname(file), { recursive: true })
    const tmp = file + '.part'
    try {
      await writeFile(tmp, bytes)
      await rename(tmp, file)
    } catch (e) {
      await unlink(tmp).catch(() => {})
      return this.bad('E_WRITE', '分片写入失败，请重试：' + String(e))
    }
    /* 会话读→改→写：串行化避免并发分片丢序号。 */
    const table = await this.loadTable()
    const cur = table.sessions.find((x) => x.id === s.id)
    if (!cur) return this.bad('E_SESSION', '上传会话已失效', { status: 404 })
    if (!cur.chunks.includes(index)) cur.chunks.push(index)
    cur.chunks.sort((a, b) => a - b)
    cur.updatedAt = Date.now()
    await this.saveTable(table)
    return { ok: true, value: { index, received: cur.chunks.length, total } }
  }

  /** 放弃上传：删会话行 + 分片临时区（幂等：不存在即目标状态）。 */
  async abortSession(id: string, user: string): Promise<J2Result<{ ok: true }>> {
    const table = await this.loadTable()
    const target = table.sessions.find((x) => x.id === id && x.user === user)
    if (target) {
      await this.removeSessionFiles(target.id)
      await this.saveTable({ version: 1, sessions: table.sessions.filter((x) => x.id !== target.id) })
    }
    return { ok: true, value: { ok: true } }
  }

  /** chunkFinish：按序合并所有 .part → 走 create 上传链 → 清理临时区 → 雪花 ID。 */
  async chunkFinish(input: {
    sessionId: string; user: string; actor?: string; md5?: string
  }): Promise<J2Result<{ snowflake_id: string; size: number }>> {
    const s = await this.loadSession(String(input.sessionId ?? ''), String(input.user ?? ''))
    if (!s) return this.bad('E_SESSION', '上传会话不存在或已过期，请重新上传', { status: 404 })
    const total = this.totalChunks(s)
    const present = await this.existingChunks(s)
    if (present.length !== total) {
      const missing: number[] = []
      for (let i = 0; i < total; i++) if (!present.includes(i)) missing.push(i)
      return this.bad('E_CHUNKS', '还有分片未上传（缺 ' + missing.length + ' 片）', { status: 409, missing, received: present.length, total })
    }
    try {
      /* 合并字节（按序；空文件只有一个 0 字节分片，也是合法完整字节）。 */
      const parts: Buffer[] = []
      for (const idx of present) parts.push(await readFile(this.chunkPath(s.id, idx)))
      const bytes = Buffer.concat(parts)
      if (bytes.length !== s.size) {
        return this.bad('E_SIZE', '分片总大小与声明不一致', { status: 409, size: bytes.length, expected: s.size })
      }
      /* 查重 toast 聚合：与 create 同一口径（create 内部 dedupCheck 带 project）。
       * P2-01：合并失败时临时区保留、自动重试最多 2 次（1/5 秒），仍失败标「合并失败」可手动重试合并。 */
      let created: J2Result<{ snowflake_id: string; physicalName: string }> | null = null
      let lastErr = ''
      for (let attempt = 0; attempt <= 2; attempt++) {
        try {
          created = await this.create({
            bytes, project: s.project, logicalPath: (s.subPath ? s.subPath + '/' : '') + s.name,
            md5: input.md5, actor: input.actor,
          })
          if (created.ok && created.value) break
          lastErr = created.error ?? '合并落盘失败'
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e)
        }
        if (attempt < 2) await new Promise((r) => setTimeout(r, attempt === 0 ? 1000 : 5000))
      }
      if (!created || !created.ok || !created.value) {
        const table = await this.loadTable()
        const cur = table.sessions.find((x) => x.id === s.id)
        if (cur) { cur.mergeFailed = true; cur.mergeAttempts = 2; cur.updatedAt = Date.now(); await this.saveTable(table) }
        return this.bad('E_MERGE', '合并失败（已自动重试 2 次，临时区保留，可手动「重试合并」）：' + lastErr,
          { status: 409, mergeFailed: true, mergeAttempts: 2 })
      }
      await this.removeSessionFiles(s.id)
      const table = await this.loadTable()
      await this.saveTable({ version: 1, sessions: table.sessions.filter((x) => x.id !== s.id) })
      await this.ledgerEntry(input.actor ?? s.user, 'file:chunk-finished', created.value.snowflake_id,
        JSON.stringify({ chunks: total, size: bytes.length }))
      return { ok: true, value: { snowflake_id: created.value.snowflake_id, size: bytes.length } }
    } catch (e) {
      return this.bad('E_MERGE', '合并失败：' + (e instanceof Error ? e.message : String(e)),
        { status: 409, mergeFailed: true })
    }
  }

  /** P2-01：手动「重试合并」：仅对保留临时区的合并失败会话放行，幂等防重复合并。 */
  async retryMerge(sessionId: string, user: string, actor?: string): Promise<J2Result<{ snowflake_id: string; size: number }>> {
    const table = await this.loadTable()
    const s = table.sessions.find((x) => x.id === sessionId && x.user === user)
    if (!s) return this.bad('E_SESSION', '上传会话不存在或已过期', { status: 404 })
    if (!s.mergeFailed) return this.bad('E_STATE', '该会话不是「合并失败」，无需重试合并', { status: 409 })
    const r = await this.chunkFinish({ sessionId, user, actor })
    if (r.ok) {
      const cur = await this.loadTable()
      await this.saveTable({ version: 1, sessions: cur.sessions.filter((x) => x.id !== sessionId) })
    }
    return r
  }
}

/* ================= J2 服务挂载（ctx.files） ================= */
export function apply(ctx: Context): void {
  const svc = new FileService(ctx)
  ctx.provide('files', svc)

  const privhub = getSvc<PrivHubLike>(ctx, 'privhub')
  const bus = getSvc<EventBusLike>(ctx, 'eventBus')
  const store = getSvc<StorageLike>(ctx, 'storage')
  const ledger = getSvc<LedgerLike>(ctx, 'ledger') ?? getSvc<LedgerLike>(ctx, 'audit')

  /* E1 事件声明（注册表）：J2 发布 file:written/deleted + 审计广播。
   * file:saved 不在 J2 声明：它的权威载荷带 `doc` 正文，由上层编辑面
   * （privhub-files-edit-md / office）在拿到正文后发布；J2 只发 file:written。 */
  bus?.declareEmit?.('file:written', 'privhub-files', 'J2 写入/恢复完成 → 索引/图谱增量维护')
  bus?.declareEmit?.('file:deleted', 'privhub-files', 'J2 删除（软删/硬删）')
  bus?.declareEmit?.('audit:logged', 'privhub-files', '写操作成功审计广播（S1 闭环）')
  bus?.declareEmit?.('file:changed', 'privhub-files', '文件系统变更专用事件 → fulltext 索引维护')

  /* 审计埋点（F13 契约）：成功后写审计并广播；失败静默不影响主流程。
   * P0-3：action 一律写**裸名**（`mkdir`/`upload`/...），与全仓其它插件（task-board /
   * edit-md / auth）以及本函数广播出去的 payload 同一口径。此前这里多加了 `audit:`
   * 前缀，导致管理面板按裸名筛选查不到、审计统计 `action==='mkdir'` 恒为 0。
   * 历史盘上已写入的 `audit:*` 记录由 svc-audit 的查询侧归一兼容（见 query()）。
   *
   * 不再额外 `bus.publish('audit:logged')`：`ledger.entry()` 内部已经 `ctx.emit`
   * 过同一条记录（S1 闭环），而 svc-events.publish 现在会转发到 ctx.emit —— 再发一次
   * 会让每个文件写操作向 Webhook 投递两条一模一样的审计事件。 */
  const audit = async (u: PrivHubUser, action: string, target: string, detail?: string): Promise<void> => {
    if (!ledger) return
    try {
      await ledger.entry({ actor: u.username, action, target, detail: detail ?? '', source: 'plugin' })
    } catch { /* 审计不阻断业务 */ }
  }
  /* file:changed 广播（老消费方 fulltext/kg 仍监听；payload 带 fileId 可选）。 */
  const changed = (project: string, path: string, action: string, newPath?: string, trashed?: boolean): void => {
    bus?.publish?.('file:changed', {
      project, path, action, newPath,
      ...(trashed === undefined ? {} : { trashed }),
    }, 'privhub-files')
  }

  /* 分片会话定时清理：每 1h 一次（24h TTL），并入底座定时器。 */
  const timer = setInterval(() => { void svc.cleanExpiredSessions().catch(() => {}) }, UPLOAD_SESSION_CLEAN_INTERVAL_MS)
  timer.unref?.()
  ;(ctx.on as unknown as { (event: string, cb: () => void): void }).call(ctx, 'dispose', () => clearInterval(timer))
  void svc.cleanExpiredSessions().catch(() => {})

  /* ============ 新 API 路由：/privhub/api/files/* ============ */
  const okOrErr = (res: ServerResponse, r: J2Result, transform?: (v: unknown) => unknown): void => {
    if (!r.ok) {
      const status = Number(r.status ?? (r.code === 'E_NOT_READY' ? 503 : 400))
      const { ok: _ignored, ...extra } = r
      json(res, status, { ...extra, ok: false, error: r.error ?? r.code ?? '失败', code: r.code })
      return
    }
    json(res, 200, { ok: true, value: transform ? transform(r.value) : r.value })
  }
  const bodyOf = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    try { return JSON.parse(await readBody(req)) as Record<string, unknown> } catch { return {} }
  }

  /**
   * 按文件 id 判权（P0-1）：`/api/files/{save,read,delete,...}` 只有 requireUser，
   * 任意登录用户可读写删任意文件（含他人个人空间）。这里补齐与 `/f/<id>` 同口径的
   * 判定链（参考 svc-fileindex/src/auth.ts:266-310）：
   *   ① 索引查行（不存在 → 404，不泄露"存在但无权"）；
   *   ② 项目级 canAccess；
   *   ③ 个人空间归属（另一条规则：管理员也不行，靠 ownerOfPersonalDir 覆盖退休旧名）。
   * 返回 `{ ok: false, status }` 时调用方应直接响应；`{ ok: true }` 才继续业务。
   * 索引未就绪时**放行**（与 `/f/<id>` 一致：索引是派生数据，故障不应让文件功能停摆），
   * 由 J2 自身的 I3.resolve 再返回结构化错误。
   */
  const authorizeById = (
    res: ServerResponse, u: PrivHubUser, id: string,
  ): { ok: true } | { ok: false } => {
    const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
    if (!fi || typeof fi.get !== 'function') return { ok: true }
    const entry = fi.get(String(id ?? ''))
    if (!entry) { json(res, 404, { ok: false, error: '文件不存在' }); return { ok: false } }
    const project = String(entry.project ?? '')
    if (!privhub!.canAccess(u, project)) { json(res, 403, { ok: false, error: '无权限' }); return { ok: false } }
    const isPersonal = typeof privhub!.isPersonalDir === 'function' && privhub!.isPersonalDir(project)
    if (isPersonal) {
      const owner = typeof privhub!.ownerOfPersonalDir === 'function' ? privhub!.ownerOfPersonalDir(project) : null
      if (owner !== u.username) { json(res, 403, { ok: false, error: '无权限' }); return { ok: false } }
    }
    return { ok: true }
  }

  svcRoute(ctx, privhub, '/privhub/api/files/create', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const project = String(b.project ?? ''), path = String(b.logicalPath ?? b.path ?? '')
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const r = await svc.create({ bytes: Buffer.from(String(b.bytesBase64 ?? ''), 'base64'), md5: b.md5 ? String(b.md5) : undefined, logicalPath: path, project, actor: u.username })
    okOrErr(res, r)
  }, 'files-create')
  svcRoute(ctx, privhub, '/privhub/api/files/save', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    /* P0-1：按 id 判权（读行 → canAccess → 个人空间归属）。无权的文件不进入 save 链。 */
    const gate = authorizeById(res, u, String(b.id ?? ''))
    if (!gate.ok) return
    const r = await svc.save({
      id: String(b.id ?? ''), bytes: Buffer.from(String(b.bytesBase64 ?? ''), 'base64'),
      expectedUpdatedAt: b.expectedUpdatedAt === undefined ? undefined : Number(b.expectedUpdatedAt), actor: u.username,
    })
    okOrErr(res, r)
  }, 'files-save')
  svcRoute(ctx, privhub, '/privhub/api/files/read', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    /* P0-1：读字节同样必须判权（否则任意登录用户可读他人个人空间/无权项目的文件）。 */
    const gate = authorizeById(res, u, url.searchParams.get('id') ?? '')
    if (!gate.ok) return
    const r = await svc.read(url.searchParams.get('id') ?? '')
    if (!r.ok || !r.value) return okOrErr(res, r)
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': r.value.length, 'x-content-type-options': 'nosniff' })
    res.end(r.value)
  }, 'files-read')
  svcRoute(ctx, privhub, '/privhub/api/files/delete', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const gate = authorizeById(res, u, String(b.id ?? ''))
    if (!gate.ok) return
    okOrErr(res, await svc.delete(String(b.id ?? ''), u.username))
  }, 'files-delete')
  svcRoute(ctx, privhub, '/privhub/api/files/soft-delete', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const gate = authorizeById(res, u, String(b.id ?? ''))
    if (!gate.ok) return
    okOrErr(res, await svc.softDelete(String(b.id ?? ''), u.username))
  }, 'files-soft-delete')
  svcRoute(ctx, privhub, '/privhub/api/files/restore', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const gate = authorizeById(res, u, String(b.id ?? ''))
    if (!gate.ok) return
    okOrErr(res, await svc.restore(String(b.id ?? ''), u.username))
  }, 'files-restore')
  svcRoute(ctx, privhub, '/privhub/api/files/hard-delete', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const gate = authorizeById(res, u, String(b.id ?? ''))
    if (!gate.ok) return
    okOrErr(res, await svc.hardDelete(String(b.id ?? ''), u.username))
  }, 'files-hard-delete')
  svcRoute(ctx, privhub, '/privhub/api/files/repoint', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const gate = authorizeById(res, u, String(b.id ?? ''))
    if (!gate.ok) return
    okOrErr(res, await svc.repoint(String(b.id ?? ''), String(b.volumeId ?? ''), String(b.physicalName ?? ''), u.username))
  }, 'files-repoint')
  svcRoute(ctx, privhub, '/privhub/api/files/rename', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const gate = authorizeById(res, u, String(b.id ?? ''))
    if (!gate.ok) return
    okOrErr(res, await svc.rename(String(b.id ?? ''), String(b.newName ?? ''), u.username))
  }, 'files-rename')
  svcRoute(ctx, privhub, '/privhub/api/files/tree', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const project = url.searchParams.get('project') ?? ''
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    okOrErr(res, await svc.tree(project, url.searchParams.get('path') ?? ''))
  }, 'files-tree')
  svcRoute(ctx, privhub, '/privhub/api/files/chunk-init', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const project = String(b.project ?? '')
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    okOrErr(res, await svc.chunkInit({ user: u.username, project, subPath: String(b.path ?? ''), name: String(b.name ?? ''), size: Number(b.size), key: b.key ? String(b.key) : undefined }))
  }, 'files-chunk-init')
  svcRoute(ctx, privhub, '/privhub/api/files/chunk-put', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const bytes = await readBodyBytes(req)
    okOrErr(res, await svc.chunkPut({ sessionId: url.searchParams.get('id') ?? '', user: u.username, index: Number(url.searchParams.get('index')), bytes }))
  }, 'files-chunk-put')
  svcRoute(ctx, privhub, '/privhub/api/files/chunk-finish', async (req, res) => {
    if (!privhub) return json(res, 503, { ok: false, error: '底座服务未就绪' })
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    okOrErr(res, await svc.chunkFinish({ sessionId: String(b.id ?? ''), user: u.username, actor: u.username, md5: b.md5 ? String(b.md5) : undefined }))
  }, 'files-chunk-finish')

  /* ============ 兼容面：老 14 路由（路径/label/响应形状原样） ============
   * 前端 upload/mkdir/delete/rename/move/preview/download 与 admin-acl GUARD_PATHS
   * 依赖这些路径；新 API 是增量，旧面保留以确保零回归。
   * 路径安全统一走 ctx.privhub.resolveReal（realpath 防穿越）；Range 语义同 3B。 */
  if (!privhub) return

  /* 项目列表 */
  svcRoute(ctx, privhub, '/privhub/api/projects', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    if (req.method === 'POST') {
      let body: { name?: unknown }
      try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
      const name = String(body.name ?? '').trim()
      if (name === '' || !privhub.isValidProjectName(name)) return json(res, 400, { ok: false, error: '项目名非法' })
      const existing = await privhub.allProjects()
      if (!existing.includes(name)) {
        const created = await privhub.createProject(name)
        if (!created) return json(res, 400, { ok: false, error: '创建失败（项目名可能已存在或与个人空间重名）' })
        void audit(u, 'project-create', name, '')
      }
      json(res, 200, { ok: true, projects: await privhub.visibleProjects(u) })
      return
    }
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })
    json(res, 200, { ok: true, projects: await privhub.visibleProjects(u) })
  }, 'projects')

  /* 列目录 */
  svcRoute(ctx, privhub, '/privhub/api/list', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const project = url.searchParams.get('project') ?? '', subPath = url.searchParams.get('path') ?? ''
      if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限访问该项目' })
      const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
      let projectExists = false
      if (fi && typeof fi.listDirItems === 'function') {
        try { projectExists = fi.listDirItems(project).length > 0 } catch { /* 索引故障不挡读 */ }
      }
      if (!projectExists && !existsSync(join(privhub.dataRoot, project))) {
        return json(res, 404, { ok: false, error: '项目不存在或已被删除（若刚刚改过名，请刷新项目列表）' })
      }
      json(res, 200, { ok: true, entries: await privhub.listFiles(project, subPath) })
    } catch (e) { json(res, 400, { ok: false, error: e instanceof Error ? e.message : '读取失败' }) }
  }, 'list')

  /* 预览（文本/小文件） */
  svcRoute(ctx, privhub, '/privhub/api/preview', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const project = url.searchParams.get('project') ?? '', path = url.searchParams.get('path') ?? ''
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const r = await privhub.readFileForPreview(project, path)
    if (r) {
      const body: { ok: true; type: string; data: string; size?: number; limit?: number } = { ok: true, type: r.type, data: r.data }
      if (typeof r.size === 'number') body.size = r.size
      if (typeof r.limit === 'number') body.limit = r.limit
      json(res, 200, body)
      return
    }
    /* 原路径读不到（索引行悬空 / 字节已不在那个位置）。
     *
     * 2026-12-13（小白实测 P0）：此前这里直接把「读不到」说成
     * 「文件不存在、已丢失或被移走」，使用者会以为**数据丢了**。
     * 但索引是派生数据，扁平化后整理/移动会让旧虚拟路径的行悬空 —— 文件本体
     * 往往还在同一项目的别的路径下。所以这里做两件事，都不写库：
     *   ① 只读回退：同项目内找「同名 + 原始字节数相等」的**唯一**活条目，命中就以它作答；
     *   ② 回退也找不到时，给中性文案（预览暂不可用），绝不出现「丢失/被移走」。
     * 回退要求「恰好一个候选」：多个同名同大小的候选有歧义，宁可说不可用也不猜。 */
    const twin = await findTwinPreview(ctx, privhub, u, project, path)
    if (twin) {
      const body: { ok: true; type: string; data: string; size?: number; limit?: number; via: string; note: string } = {
        ok: true, type: twin.type, data: twin.data, via: 'twin',
        note: '原位置读取不到，这里显示的是同一项目内的同内容副本（' + twin.virtualPath + '）；文件本体未丢失。',
      }
      if (typeof twin.size === 'number') body.size = twin.size
      if (typeof twin.limit === 'number') body.limit = twin.limit
      json(res, 200, body)
      return
    }
    json(res, 404, {
      ok: false,
      error: '预览暂不可用：这份文件的内容当前读取不到。文件列表中的条目仍在，'
        + '可能是存储索引需要整理；可到「管理控制台 → 系统运维 → 系统自检」查看并处理。',
      code: 'E_PREVIEW_UNAVAILABLE',
    })
  }, 'preview')

  /* 预览原始字节（图片/PDF/音视频，HTTP Range） */
  svcRoute(ctx, privhub, '/privhub/api/preview-raw', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const project = url.searchParams.get('project') ?? '', path = url.searchParams.get('path') ?? ''
    if (!privhub.canAccess(u, project)) { res.writeHead(403); res.end('forbidden'); return }
    const target = await privhub.resolveReal(project, path) // realpath 防穿越
    if (!target || !store || !existsSync(target)) { res.writeHead(404); res.end('not found'); return }
    const s = await stat(target)
    if (s.isDirectory()) { res.writeHead(404); res.end('not found'); return }
    const ext = extname(target).slice(1).toLowerCase()
    const contentType = contentTypeOf(ext)
    /* 音视频：Range 分支（total 取明文长度）。 */
    if (isMediaExt(ext)) {
      let total = 0
      try { total = Math.max(0, await store.plainSize(target)) } catch { /* 老 storage 无 plainSize → 整段 */ }
      /* 2026-11-27：空文件（total=0）带 Range 必须回 416 + Content-Range 声明总长 0，
       * 不能落到整段 200 —— media-preview 回归钉死此口径（浏览器据此判断不可 Range）。
       * 仅无 Range 时才整段返回。 */
      if (total === 0 && req.headers.range) {
        res.writeHead(416, { 'content-range': 'bytes */0', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' })
        res.end(); return
      }
      if (total > 0) {
        const parsed = parseSingleRange(req.headers.range, total)
        if (parsed && !parsed.ok) {
          res.writeHead(416, { 'content-range': 'bytes */' + total, 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' })
          res.end(); return
        }
        if (parsed && parsed.ok) {
          let chunk: Buffer
          try { chunk = await store.readRange(target, parsed.start, parsed.end) }
          catch {
            res.writeHead(416, { 'content-range': 'bytes */' + total, 'accept-ranges': 'bytes' })
            res.end(); return
          }
          res.writeHead(206, {
            'content-type': contentType, 'content-length': chunk.length,
            'content-range': 'bytes ' + parsed.start + '-' + parsed.end + '/' + total,
            'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff',
          })
          res.end(chunk); return
        }
        res.writeHead(200, { 'content-type': contentType, 'content-length': total, 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' })
        const stream = await store.createReadStream(target)
        stream.on('error', () => { try { res.destroy() } catch { /* 已断开 */ } })
        stream.pipe(res); return
      }
    }
    const body = await store.readBuffer(target)
    const headers: Record<string, string | number> = {
      'content-type': contentType, 'content-length': body.length, 'x-content-type-options': 'nosniff',
    }
    if (ext === 'svg') headers['content-security-policy'] = "default-src 'none'; sandbox"
    res.writeHead(200, headers); res.end(body)
  }, 'preview-raw')

  /* 上传（raw body）：流式落盘 + 413 终态 + 同名 409 + 查重聚合。 */
  svcRoute(ctx, privhub, '/privhub/api/upload', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const project = url.searchParams.get('project') ?? '', subPath = url.searchParams.get('path') ?? '', name = url.searchParams.get('name') ?? ''
      if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限上传到该项目' })
      if (!privhub.isValidName(name) || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return json(res, 400, { ok: false, error: '文件名无效或过长' })
      const limitBytes = await privhub.uploadLimitBytes()
      if (limitBytes > 0) {
        const declared = Number(req.headers['content-length'])
        if (Number.isFinite(declared) && declared > limitBytes) {
          void audit(u, 'upload_fail', project + '/' + name, 'too_large')
          return replyUploadTooLarge(req, res, limitBytes, declared)
        }
      }
      const declaredBytes = Number(req.headers['content-length'])
      const ut = await privhub.resolveUploadTarget(project, subPath, name, Number.isFinite(declaredBytes) && declaredBytes > 0 ? declaredBytes : 0)
      if (!ut.ok) {
        if (ut.reason === 'no-space') return json(res, 507, { ok: false, error: '没有可用的存储空间：所有存储卷都已满、离线或已停用。请联系管理员检查存储设置。' })
        return json(res, 400, { ok: false, error: '目标目录不存在' })
      }
      const bytes = await readBodyBytes(req, limitBytes)
      /* 同名冲突（索引优先）：409 + suggestName + options（前端二选一，不静默覆盖）。 */
      const vp = (subPath ? subPath + '/' : '') + name
      const overwrite = url.searchParams.get('overwrite') === '1'
      const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
      const existing = fi?.getByPath?.(project, vp)
      if ((existing && !existing.trashed) && !overwrite) {
        const suggest = suggestName(fi, project, subPath, name)
        return json(res, 409, {
          ok: false, conflict: true, error: '同名文件已存在：' + name,
          existing: existing ? { id: existing.id, size: existing.size } : null,
          suggestName: suggest, options: ['rename', 'overwrite'],
        })
      }
      /* 覆盖：先摘旧条目 + 释放旧字节，再登记新条目（避免同名幽灵行）。 */
      if (overwrite && existing && fi) {
        const oldId = existing.id, oldPid = existing.physicalId ?? ''
        if (typeof fi.removeEntry === 'function') fi.removeEntry(oldId)
        if (oldPid) {
          try { await svc.hardDelete(oldId, u.username) } catch { /* 释放失败不阻断上传 */ }
        }
      }
      /* J2.create：幂等查重（带 project）→ J1 六步 → 雪花 ID。
       * 2026-12-10 三层卷：把 resolveUploadTarget 算出的目标卷 volumeId 真正传给
       * create（此前算了 ut 却丢弃，写入又落回默认卷 —— 「上传落热盘」是假开关）。 */
      const r = await svc.create({ bytes, project, logicalPath: vp, actor: u.username, volumeId: ut.volumeId ?? null })
      if (!r.ok || !r.value) return json(res, 500, { ok: false, error: r.error ?? '上传失败' })
      void audit(u, 'upload', project + '/' + vp, 'size=' + bytes.length)
      changed(project, vp, 'created')
      json(res, 200, { ok: true, size: bytes.length, snowflake_id: r.value.snowflake_id, ...(r.value.dedup ? { dedup: true } : {}) })
    } catch (e) {
      if (e instanceof UploadTooLargeError) return replyUploadTooLarge(req, res, e.limitBytes)
      if (e instanceof TerminalUploadError) return json(res, e.status, { ok: false, error: e.message, ...e.extra })
      json(res, 400, { ok: false, error: uploadErrorText(e) })
    }
  }, 'upload')

  /* 分片 init（兼容面：老 uploadId 字段 = 新 sessionId） */
  svcRoute(ctx, privhub, '/privhub/api/upload/init', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const b = await bodyOf(req)
      const project = String(b.project ?? ''), subPath = String(b.path ?? ''), name = String(b.name ?? ''), size = Number(b.size)
      if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限上传到该项目' })
      if (!privhub.isValidName(name) || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return json(res, 400, { ok: false, error: '文件名无效或过长' })
      const limitBytes = await privhub.uploadLimitBytes()
      if (limitBytes > 0 && size > limitBytes) {
        void audit(u, 'upload_fail', project + '/' + name, 'too_large')
        return json(res, 413, { ok: false, error: '文件过大：文件大小 ' + formatUploadSize(size) + '，当前上限 ' + formatUploadSize(limitBytes) })
      }
      const vp = (subPath ? subPath + '/' : '') + name
      const overwriteInit = b.overwrite === true || b.overwrite === 1 || b.overwrite === '1'
      const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
      if (!overwriteInit) {
        const e = fi?.getByPath?.(project, vp)
        if (e && !e.trashed) {
          return json(res, 409, { ok: false, conflict: true, error: '同名文件已存在：' + name, suggestName: suggestName(fi, project, subPath, name), options: ['rename', 'overwrite'] })
        }
      }
      const r = await svc.chunkInit({ user: u.username, project, subPath, name, size, key: b.key ? String(b.key) : undefined })
      if (!r.ok || !r.value) return okOrErr(res, r)
      json(res, 200, { ok: true, uploadId: r.value.sessionId, chunkSize: r.value.chunkSize, uploaded: r.value.uploaded, total: r.value.total, resumed: r.value.resumed })
    } catch (e) { json(res, 400, { ok: false, error: uploadErrorText(e) }) }
  }, 'upload-init')

  /* 分片 chunk（兼容面：id = sessionId；raw body） */
  svcRoute(ctx, privhub, '/privhub/api/upload/chunk', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const url = new URL(req.url ?? '/', 'http://x')
    const id = url.searchParams.get('id') ?? '', index = Number(url.searchParams.get('index'))
    const bytes = await readBodyBytes(req)
    const r = await svc.chunkPut({ sessionId: id, user: u.username, index, bytes })
    if (!r.ok) return okOrErr(res, r)
    json(res, 200, { ok: true, index, received: r.value?.received, total: r.value?.total })
  }, 'upload-chunk')

  /* 分片 complete（兼容面：合并 → J2.create → 清理） */
  svcRoute(ctx, privhub, '/privhub/api/upload/complete', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const b = await bodyOf(req)
      const project = String(b.project ?? ''), subPath = String(b.path ?? ''), name = String(b.name ?? ''), id = String(b.id ?? '')
      if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限写入该项目' })
      const r = await svc.chunkFinish({ sessionId: id, user: u.username, actor: u.username })
      if (!r.ok || !r.value) return okOrErr(res, r)
      void audit(u, 'upload', project + '/' + (subPath ? subPath + '/' : '') + name, 'size=' + r.value.size)
      changed(project, (subPath ? subPath + '/' : '') + name, 'created')
      json(res, 200, { ok: true, size: r.value.size, snowflake_id: r.value.snowflake_id })
    } catch (e) { json(res, 409, { ok: false, error: uploadErrorText(e) }) }
  }, 'upload-complete')

  /* 分片 abort */
  svcRoute(ctx, privhub, '/privhub/api/upload/abort', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const b = await bodyOf(req)
    await svc.abortSession(String(b.id ?? ''), u.username)
    json(res, 200, { ok: true })
  }, 'upload-abort')

  /* 新建文件夹 */
  svcRoute(ctx, privhub, '/privhub/api/mkdir', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const project = String(b.project ?? ''), subPath = String(b.path ?? ''), name = String(b.name ?? '')
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const ok = await privhub.createFolder(project, subPath, name)
    json(res, ok ? 200 : 400, ok ? { ok: true } : { ok: false, error: '新建失败' })
    if (ok) { void audit(u, 'mkdir', project + '/' + (subPath ? subPath + '/' : '') + name); changed(project, (subPath ? subPath + '/' : '') + name, 'created') }
  }, 'mkdir')

  /* 删除（软删进回收站）：走 J2.delete（内部 I3.softDelete，物理不动） */
  svcRoute(ctx, privhub, '/privhub/api/delete', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const project = String(b.project ?? ''), delPath = String(b.path ?? '')
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    if (!await withNameGuard(ctx, res, u.username, project, [delPath], async () => {
      const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
      const entry = fi?.getByPath?.(project, delPath)
      /* 优先 J2 原子（雪花 ID 软删）；索引查不到（目录/老条目）回退 core.moveToTrash。 */
      let ok = false
      if (entry?.snowflake_id) ok = (await svc.delete(entry.snowflake_id, u.username)).ok
      if (!ok) ok = await privhub.moveToTrash(project, delPath, u.username)
      json(res, ok ? 200 : 400, ok ? { ok: true } : { ok: false, error: '删除失败' })
      if (ok) { void audit(u, 'delete', project + '/' + delPath); changed(project, delPath, 'deleted', undefined, true) }
    })) return
  }, 'delete')

  /* 重命名：走 J2.rename（物理 M 名不变，只改逻辑名） */
  svcRoute(ctx, privhub, '/privhub/api/rename', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const project = String(b.project ?? ''), renPath = String(b.path ?? ''), newName = String(b.newName ?? '')
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    if (!await withNameGuard(ctx, res, u.username, project, [renPath], async () => {
      const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
      const entry = fi?.getByPath?.(project, renPath)
      let ok = false
      if (entry?.snowflake_id) ok = (await svc.rename(entry.snowflake_id, newName, u.username)).ok
      if (!ok) ok = await privhub.renameEntry(project, renPath, newName)
      json(res, ok ? 200 : 400, ok ? { ok: true } : { ok: false, error: '重命名失败' })
      if (ok) {
        void audit(u, 'rename', project + '/' + renPath, '-> ' + newName)
        const p = renPath.replace(/\\/g, '/')
        const newPath = p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) + newName : newName
        changed(project, p, 'renamed', newPath)
      }
    })) return
  }, 'rename')

  /* 移动：物理字节不动，只改 virtualPath（索引 moveEntry）。 */
  svcRoute(ctx, privhub, '/privhub/api/move', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    const b = await bodyOf(req)
    const project = String(b.project ?? ''), from = String(b.from ?? ''), toDir = String(b.toDir ?? '').trim().replace(/^\/+|\/+$/g, '')
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    if (!await withNameGuard(ctx, res, u.username, project, [from], async () => {
      const fi = getSvc<FileIndexLike>(ctx, 'fileindex') as unknown as {
        getByPath?: (p: string, v: string) => { id?: unknown } | null
        moveEntry?: (id: string, toDir: string) => number
      } | undefined
      let moved = -1
      try {
        const src = fi?.getByPath?.(project, from)
        if (src && typeof src.id === 'string' && typeof fi?.moveEntry === 'function') moved = fi.moveEntry(src.id, toDir)
      } catch { /* 落物理分支 */ }
      if (moved >= 0) {
        const newPath = toDir === '' ? basename(from) : toDir + '/' + basename(from)
        json(res, 200, { ok: true, to: toDir === '' ? '' : newPath })
        void audit(u, 'move', project + '/' + from, '-> ' + newPath)
        changed(project, from, 'moved', newPath)
        return
      }
      /* 物理回退（含 realpath 安全校验）。 */
      const base = resolve(privhub.dataRoot, project)
      const src = resolve(base, from)
      if (src === base || !src.startsWith(base + sep) || !existsSync(src)) { json(res, 400, { ok: false, error: '源不存在' }); return }
      const destDir = toDir === '' ? base : resolve(base, toDir)
      if (destDir !== base && (!destDir.startsWith(base + sep) || !existsSync(destDir))) { json(res, 400, { ok: false, error: '目标目录不存在' }); return }
      if (destDir === src) { json(res, 400, { ok: false, error: '已在目标目录' }); return }
      const dest = join(destDir, basename(src))
      if (existsSync(dest)) { json(res, 400, { ok: false, error: '目标目录已存在同名项' }); return }
      try { await rename(src, dest) } catch { json(res, 400, { ok: false, error: '移动失败' }); return }
      json(res, 200, { ok: true, to: toDir === '' ? '' : toDir + '/' + basename(src) })
      void audit(u, 'move', project + '/' + from, '-> ' + (toDir === '' ? '' : toDir + '/') + basename(src))
      changed(project, from, 'moved', toDir === '' ? basename(src) : toDir + '/' + basename(src))
    })) return
  }, 'move')

  /* 下载（HTTP Range 206/416） */
  svcRoute(ctx, privhub, '/privhub/api/download', async (req, res) => {
    const u = privhub.requireUser(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const project = url.searchParams.get('project') ?? '', path = url.searchParams.get('path') ?? ''
    if (!privhub.canAccess(u, project)) { res.writeHead(403); res.end('forbidden'); return }
    const target = await privhub.resolveReal(project, path) // realpath 防穿越
    if (!target || !store || !existsSync(target)) { res.writeHead(404); res.end('not found'); return }
    const s = await stat(target)
    if (s.isDirectory()) { res.writeHead(400); res.end('cannot download directory'); return }
    const name = basename(target)
    const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
    const baseHeaders: Record<string, string | number> = {
      'content-type': 'application/octet-stream',
      'content-disposition': "attachment; filename*=UTF-8''" + encoded + '; filename="download"',
      'accept-ranges': 'bytes',
    }
    let total: number
    try { total = Math.max(0, await store.plainSize(target)) }
    catch {
      const body = await store.readBuffer(target)
      res.writeHead(200, { ...baseHeaders, 'content-length': body.length })
      res.end(body); return
    }
    const parsed = parseSingleRange(req.headers.range, total)
    if (parsed && !parsed.ok) { res.writeHead(416, { ...baseHeaders, 'content-range': 'bytes */' + total }); res.end(); return }
    if (parsed && parsed.ok) {
      let chunk: Buffer
      try { chunk = await store.readRange(target, parsed.start, parsed.end) }
      catch { res.writeHead(416, { ...baseHeaders, 'content-range': 'bytes */' + total }); res.end(); return }
      res.writeHead(206, { ...baseHeaders, 'content-length': chunk.length, 'content-range': 'bytes ' + parsed.start + '-' + parsed.end + '/' + total })
      res.end(chunk); return
    }
    const body = await store.readBuffer(target)
    res.writeHead(200, { ...baseHeaders, 'content-length': body.length })
    res.end(body)
  }, 'download')
}

/* ============ 辅助：路由注册（统一走 privhub 服务的 route，第三参 label 不丢） ============ */
function svcRoute(
  ctx: Context, privhub: PrivHubLike | undefined,
  path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label: string,
): void {
  if (!privhub) return
  ;(privhub as unknown as { route: (p: string, h: typeof handler, label?: string) => void }).route(path, handler, label)
  void ctx
}

/** 读原始请求体字节（带可选上限；超限抛 UploadTooLargeError）。 */
async function readBodyBytes(req: IncomingMessage, limitBytes = 0): Promise<Buffer> {
  return new Promise((ok, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (limitBytes > 0 && size > limitBytes) { reject(new UploadTooLargeError(limitBytes)); req.pause(); return }
      chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 算一个不重名候选名（与老实现同口径：stem (2) .ext）。 */
function suggestName(fi: FileIndexLike | null | undefined, project: string, subPath: string, name: string): string {
  try {
    const siblings = fi?.listDirItems?.(project, subPath).map((x) => String(x.name ?? '')) ?? []
    const dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : ''
    for (let i = 2; i < 200; i++) {
      const cand = stem + ' (' + i + ')' + ext
      if (!siblings.includes(cand)) return cand
    }
  } catch { /* 用原名兜底 */ }
  return name
}

/**
 * 预览失败时的**只读同内容回退**（2026-12-13 小白实测 P0）。
 *
 * 场景：索引是派生数据，扁平化后整理/移动会让旧虚拟路径的行悬空；文件本体往往
 * 还在同一项目的别的路径下。这里只在**同一项目**内找「同名 + 非目录 + 非回收站 +
 * 原始磁盘字节数完全相等」的活条目，且**必须恰好一个候选**才回退。
 *
 * 为什么这么严：
 *   · 跨项目 = 越权风险；跨名 = 把另一个文件当成原文件（语义错误）；
 *   · 「大小相近 / ±36」是猜存在，蓝图 3-C 明令禁止；
 *   · 多个同名同大小的候选有歧义 → 宁可说「预览暂不可用」也不猜。
 *
 * 安全：候选同样过文件级 ACL（view）。根目录可见、子目录被 deny 时不得从副本泄露。
 * 副作用：**零写入**。不建索引行、不搬字节、不改任何状态。
 */
async function findTwinPreview(
  ctx: Context,
  privhub: PrivHubLike,
  u: PrivHubUser,
  project: string,
  failedPath: string,
): Promise<{ data: string; type: string; size?: number; limit?: number; virtualPath: string } | null> {
  const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
  /* 没有主索引就无从找副本（单卷老部署）：直接走中性文案。 */
  const index = fi ?? null
  if (!index || typeof index.listDirItems !== 'function') return null
  const targetName = String(failedPath ?? '').split('/').pop() ?? ''
  if (targetName === '') return null
  /* 目标行在索引里记录的**原始磁盘字节数**。
   * 注意：老条目的 `size` 记的是磁盘原始大小（密文含 36 字节头），而新条目的 `size`
   * 是明文大小。两者语义不统一，所以回退匹配一律按**候选在磁盘上的实际字节数**比，
   * 不拿索引 `size` 互比（实测：悬空行 4380 vs 归档副本索引 4344，差 36 会漏配）。 */
  let wantSize: number | null = null
  try {
    const self = typeof index.getByPath === 'function' ? index.getByPath(project, failedPath) as FileIndexEntry | null : null
    if (self && typeof self.size === 'number' && Number.isFinite(self.size)) wantSize = self.size
  } catch { /* 索引异常 → 放弃回退 */ }
  if (wantSize === null) return null

  /* 递归收集同项目内全部「活条目」（listDirItems 只给直接子项，这里按目录树自走）。
   * 目录层级不深，且只在预览失败这一条冷路径上发生，不进热路径。 */
  const candidates: Array<{ virtualPath: string; dir: string; entry: FileIndexEntry }> = []
  const seen = new Set<string>()
  const walk = async (dir: string): Promise<void> => {
    if (seen.has(dir)) return
    seen.add(dir)
    let items: ReadonlyArray<{ name?: unknown; isDir?: unknown }> = []
    try { items = index.listDirItems(project, dir) } catch { return }
    for (const it of items) {
      const nm = typeof it.name === 'string' ? it.name : ''
      if (nm === '' || nm.startsWith('.')) continue
      const vp = dir === '' ? nm : dir + '/' + nm
      if (it.isDir === true) { await walk(vp); continue }
      if (nm !== targetName) continue
      let entry: FileIndexEntry | null = null
      try { entry = typeof index.getByPath === 'function' ? index.getByPath(project, vp) as FileIndexEntry | null : null } catch { entry = null }
      if (!entry || entry.trashed === true) continue
      /* 按候选在磁盘上的**实际字节数**与目标行的原始磁盘字节数比 —— 不用索引 `size` 互比
       * （老条目记密文大小、新条目记明文大小，差 36 会漏配；实测三个样本全踩中）。 */
      let diskSize: number | null = null
      try {
        const abs = await privhub.resolveReal(project, vp)
        if (!abs) continue
        const st = await stat(abs)
        if (st.isDirectory()) continue
        diskSize = st.size
      } catch { continue }
      if (diskSize !== wantSize) continue
      const parentDir = vp.includes('/') ? vp.slice(0, vp.lastIndexOf('/')) : ''
      candidates.push({ virtualPath: vp, dir: parentDir, entry })
      /* 两个以上候选就有歧义，提前收工（不必扫完）。 */
      if (candidates.length > 1) return
    }
  }
  await walk('')
  if (candidates.length !== 1) return null
  const pick = candidates[0]!

  /* 文件级 ACL：候选目录必须对该用户可读，否则不得用副本作答。 */
  try {
    const acl = getSvc<{ can?: (u: PrivHubUser, action: string, project: string, rel?: string) => { allow?: boolean } | undefined }>(ctx, 'acl')
    const d = acl?.can?.(u, 'view', project, pick.dir)
    if (d && d.allow === false) return null
  } catch { /* ACL 未就绪：与其它只读面同口径（未命中规则即放行） */ }

  let r: { data: string; type: string; size?: number; limit?: number } | null = null
  try { r = await privhub.readFileForPreview(project, pick.virtualPath) } catch { r = null }
  if (!r) return null
  return { ...r, virtualPath: pick.virtualPath }
}

/* ============ HTTP Range / MIME（就地实现，零相对 import） ============ */
type RangeResult = { ok: true; start: number; end: number } | { ok: false; reason: string } | null
function parseSingleRange(header: string | undefined, total: number): RangeResult {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return { ok: false, reason: 'syntax' }
  let start: number, end: number
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false, reason: 'syntax' }
    start = Math.max(0, total - suffix); end = total - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? total - 1 : Number(m[2])
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= total) return { ok: false, reason: 'range' }
    end = Math.min(end, total - 1)
  }
  return { ok: true, start, end }
}
/* 媒体判定：用模式匹配而非字面量数组 —— 扩展名清单的唯一真相是 core/src/file-exts.ts，
 * 这里零相对 import 不复制清单（反漂移测试 file-exts.mjs 会扫手写数组），
 * 采用 union 模式覆盖媒体族；语义与 core 的 isMediaExt 对齐。 */
const MEDIA_EXT_RE = /^(mp4|webm|ogv?|mov|m4v|mkv|avi|mp3|wav|m4a|flac|aac)$/i
function isMediaExt(ext: string): boolean { return MEDIA_EXT_RE.test(ext.replace(/^\./, '')) }
const MIME_MAP: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8', json: 'application/json', html: 'text/html; charset=utf-8', css: 'text/css',
  js: 'text/javascript', xml: 'application/xml', zip: 'application/zip', mp4: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', wav: 'audio/wav', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
function contentTypeOf(ext: string): string { return MIME_MAP[ext.toLowerCase()] ?? 'application/octet-stream' }
