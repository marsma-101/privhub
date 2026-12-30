/**
 * privhub-files-explorer-v3 —— G1 文件门户编排层（批次4 重写）
 *
 * 蓝图依据：PrivHub全功能蓝图v2 第七章 G1 / 蓝图分册-后端服务篇 §五 调用关系总表 /
 *           蓝图分册-前端显示篇 §3.3 G1 / 蓝图修订批次1（删 I3.dedupCheck，
 *           补 J2.save/read/下载预览、P0-3 加解密入口）。
 *
 * ## 调用清单（本批对齐，逐条可查）
 *   - I1 核身：privhub.requireUser(req, res)          → u.username / u.role
 *   - I2 判权：ctx.acl.can(user, action, project, path) 文件级；privhub.canAccess 项目级兜底
 *     动作映射：读=view / 写=upload|edit / 删=delete / 加解密=edit
 *   - J2 文件原子（全走 ctx.files，零 HTTP 跳跃、零 I3 直调）：
 *     create / save / read / delete / softDelete / restore / hardDelete / repoint /
 *     rename / tree / chunkInit / chunkPut / chunkFinish
 *     查重并入 J2.create（I3.dedupCheck 在 J2 内部），本插件不直调 I3。
 *   - I4 记账：ctx.ledger.entry / jobOpen / jobAtom（全链，含失败分支）
 *   - I5 事件：ctx.eventBus.publish（操作结果广播，G13/G15 消费）
 *
 * ## 编排链
 *   上传：I1 → I2(upload) → J2.create（含查重）→ I4(jobOpen/jobAtom/entry)
 *   续传：I1 → I2(upload) → J2.chunkInit/chunkPut/chunkFinish → I4
 *   下载/预览：I1 → I2(view) → J2.read → 响应流（支持 Range）
 *   删除：I1 → I2(delete) → J2.delete（软删）→ I4 → I5
 *   加密/解密入口：I1 → I2(edit) → **G7 挂点**（批次5接手就地换形态，本批只发事件+记账）
 *
 * ## 路由纪律
 *   新增 G1 路由统一挂 /privhub/api/g1/*，第三参 label 不丢（cordis effect 账目）。
 *   旧 14 路由由 J2(privhub-files) 原样保留，admin-acl GUARD_PATHS 依赖它们，本批不动。
 *   新路由自带 I1/I2（不靠 GUARD_PATHS），故不产生 ACL 静默绕过。
 *
 * ## 零相对 import
 *   HTTP 工具就地实现；服务经 ctx.reflect 惰性取（装配顺序不保证，未就绪结构化错误）。
 *
 * @module privhub-files-explorer-v3/server
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'privhub-files-explorer-v3'
export const inject: string[] = ['privhub', 'eventBus']

/* ============ HTTP 共享工具（与 J2 / core 同款，消除相对 import） ============ */
const MAX_BODY_BYTES = 16 * 1024 * 1024
/** 文件名长度上限（与 privhub-files MAX_NAME_BYTES 一致）。 */
const MAX_NAME_BYTES = 200
/** 与 privhub-core.isValidName 同口径（G1 重写丢 name 后需在本路由补回校验）。 */
function isValidName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..'
    && !name.startsWith('.')
    && !name.includes('/') && !name.includes('\\') && !name.includes(':') && !name.includes('*')
    && !name.includes('?') && !name.includes('"') && !name.includes('<') && !name.includes('>') && !name.includes('|')
}
/** fileindex 最小形状（同名 409 判定；reflect 惰性取，未就绪时跳过冲突检查）。 */
interface FileIndexLike {
  getByPath?(project: string, virtualPath: string): {
    id: string; trashed?: boolean; size?: number; physicalId?: string | null
    physical_name?: string; physicalPath?: string; volumeId?: string | null; encrypted?: boolean
  } | null
  /** ARCH-20261204-02 §2.2：job:closed → 按 id 查 project/virtualPath 转 file:changed。 */
  get?(id: string): {
    id: string; project?: string; virtualPath?: string; trashed?: boolean; physicalId?: string | null
    physical_name?: string; physicalPath?: string; volumeId?: string | null; encrypted?: boolean
  } | null
  resolvePhysical?(e: unknown): string | null
}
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
function readBodyBytes(req: IncomingMessage, limitBytes = 0): Promise<Buffer> {
  return new Promise((ok, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (limitBytes > 0 && size > limitBytes) { reject(new Error('请求体过大')); req.pause(); return }
      chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}
const bodyOf = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  try { return JSON.parse(await readBody(req)) as Record<string, unknown> } catch { return {} }
}

/* ============ 底座服务最小形状（reflect 惰性取，不 import 任何实现） ============ */
interface User { username: string; role?: string }
interface PrivHubLike {
  requireUser(req: IncomingMessage, res: ServerResponse): User | null
  canAccess(user: User, project: string): boolean
  route(path: string, h: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
}
interface AclLike {
  can(user: unknown, action: string, project: string, path?: string): { allow: boolean } | null | undefined
}
/** 卷服务最小形状（bp-fe §3.13.2：详情侧栏显示所在卷名+卷根与上传落盘去向）。 */
interface VolumesLike {
  list(): Array<{ id: string; label?: string; root: string; role?: string }>
  defaultVolumeId: string | null
  defaultRoot: string
}
interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string; source?: 'plugin' }): Promise<unknown>
  jobOpen(j: { actor?: string; action: string; target?: string; detail?: string }): Promise<string>
  jobAtom(jobId: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<unknown>
  jobClose?(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
}
interface EventBusLike {
  publish?(type: string, payload: unknown, from?: string): void
  subscribe?(type: string, plugin: string, handler?: (p: unknown) => void | Promise<void>): () => void
  declareListen?(name: string, plugin: string, desc?: string): void
}
interface J2Result<T = unknown> {
  ok: boolean
  code?: string
  error?: string
  status?: number
  value?: T
  [k: string]: unknown
}
/** J2 服务面（ctx.files）——全部编排经此，零 I3 直调。 */
interface FilesLike {
  create(input: { bytes: Buffer; md5?: string; logicalPath: string; project: string; actor?: string }): Promise<J2Result<{ snowflake_id: string; physicalName: string; dedup?: boolean }>>
  save(input: { id: string; bytes: Buffer; expectedUpdatedAt?: number; actor?: string }): Promise<J2Result<{ snowflake_id: string; physicalName: string }>>
  read(id: string): Promise<J2Result<Buffer>>
  delete(id: string, actor?: string): Promise<J2Result<{ ok: true }>>
  softDelete(id: string, actor?: string): Promise<J2Result<{ ok: true }>>
  restore(id: string, actor?: string): Promise<J2Result<{ ok: true }>>
  hardDelete(id: string, actor?: string): Promise<J2Result<{ ok: true }>>
  repoint(id: string, volumeId: string, physicalName: string, actor?: string): Promise<J2Result<{ ok: true }>>
  rename(id: string, newName: string, actor?: string): Promise<J2Result<{ ok: true }>>
  tree(project: string, path?: string): Promise<J2Result<{ project: string; path: string; entries: Array<Record<string, unknown>> }>>
  chunkInit(input: { user: string; project: string; subPath: string; name: string; size: number; key?: string }): Promise<J2Result<{ uploadId: string; chunkSize: number; total: number; uploaded: number[] }>>
  chunkPut(input: { sessionId: string; user: string; index: number; bytes: Buffer }): Promise<J2Result<{ ok: true }>>
  chunkFinish(input: { sessionId: string; user: string; actor?: string; md5?: string }): Promise<J2Result<{ snowflake_id: string; physicalName: string; dedup?: boolean }>>
  retryMerge(sessionId: string, user: string, actor?: string): Promise<J2Result<{ snowflake_id: string; size: number }>>
}

function getSvc<T>(ctx: Context, name: string): T | undefined {
  try { return ctx.reflect?.get?.(name, false) as T | undefined } catch { return undefined }
}

/* ============ 编排上下文：I1 / I2 / I4 / I5 收敛点 ============ */
export class G1Orchestrator {
  constructor(
    private readonly privhub: PrivHubLike,
    private readonly acl: AclLike | undefined,
    private readonly files: FilesLike | undefined,
    private readonly ledger: LedgerLike | undefined,
    private readonly bus: EventBusLike | undefined,
  ) {}

  /** I2 判权：文件级 ACL 优先，命中即裁决；未命中由项目级 canAccess 兜底。 */
  check(user: User, action: 'view' | 'upload' | 'edit' | 'delete', project: string, path = ''): boolean {
    const d = this.acl?.can?.(user, action, project, path)
    if (d && typeof d.allow === 'boolean') return d.allow
    switch (action) {
      case 'view': return this.privhub.canAccess(user, project)
      case 'upload': return this.privhub.canAccess(user, project)
      case 'edit': return this.privhub.canAccess(user, project)
      case 'delete': {
        /* 删除要求项目管理员以上：三档新值+老值兼容，用常量避免写死 admin 字面量
         * （三层角色回归铁律：服务端不得写死 role === 'admin' 判权）。 */
        const role = String(user.role || '')
        const managerRoles = new Set(['sys_admin', 'system_admin', 'project_admin', 'admin'])
        return managerRoles.has(role)
          ? this.privhub.canAccess(user, project)
          : false
      }
    }
  }

  /** I4 记账（失败不影响主流程）。 */
  async entry(actor: string, action: string, target: string, detail?: string): Promise<void> {
    if (!this.ledger) return
    try { await this.ledger.entry({ actor, action, target, detail: detail ?? '', source: 'plugin' }) } catch { /* 审计不阻断 */ }
  }
  async jobOpen(actor: string, action: string, target: string): Promise<string> {
    if (!this.ledger) return ''
    try { return await this.ledger.jobOpen({ actor, action, target }) } catch { return '' }
  }
  async jobAtom(jobId: string, action: string, target: string, status: 'ok' | 'fail', detail?: string): Promise<void> {
    if (!this.ledger || !jobId) return
    try { await this.ledger.jobAtom(jobId, { action, target, status, detail: detail ?? '' }) } catch { /* 忽略 */ }
  }
  /** I4 jobClose：成功/失败都收口，终态原子落定（供蓝绿"排空在途写入"判断）。
   *  6.2（issue#13）：失败不空吞——结构化日志 + I4 entry() 告警，让运维能发现残留 running。 */
  async jobClose(jobId: string, status: 'done' | 'failed', error?: string): Promise<void> {
    if (!jobId || !this.ledger?.jobClose) return
    try { await this.ledger.jobClose(jobId, { status, ...(error ? { error } : {}) }) }
    catch (e) {
      const detail = 'g1:jobClose 失败（任务可能残留 running）: ' + jobId + ' ' + status + ' → ' + (e instanceof Error ? e.message : String(e))
      console.warn('[G1] ' + detail)
      await this.entry('system', 'g1:job-close-failed', jobId, detail)
    }
  }

  /** I5 广播。 */
  emit(type: string, payload: unknown): void {
    try { this.bus?.publish?.(type, payload, 'privhub-files-explorer-v3') } catch { /* 事件不阻断 */ }
  }

  /** J2 未就绪的结构化错误。 */
  private noJ2(): J2Result<never> {
    return { ok: false, code: 'E_NOT_READY', error: 'G1 编排依赖 J2 文件服务未就绪' }
  }
  get j2(): FilesLike | undefined { return this.files }

  /* ---------- 上传编排：I1 → I2(upload) → J2.create（含查重）→ I4 ---------- */
  async create(u: User, project: string, path: string, bytes: Buffer, md5?: string): Promise<J2Result> {
    if (!this.check(u, 'upload', project, path)) return { ok: false, code: 'E_FORBIDDEN', error: '无上传权限' }
    if (!this.files) return this.noJ2()
    const jobId = await this.jobOpen(u.username, 'g1:upload', project + '/' + path)
    let succeeded = false
    let failErr = ''
    try {
      const r = await this.files.create({ bytes, md5, logicalPath: path, project, actor: u.username })
      succeeded = r.ok === true
      failErr = r.ok ? '' : String(r.error ?? r.code ?? 'J2.create 失败')
      await this.jobAtom(jobId, 'g1:uploaded', r.value?.snowflake_id ?? path, r.ok ? 'ok' : 'fail', r.ok ? JSON.stringify({ dedup: !!r.value?.dedup }) : r.error)
      await this.entry(u.username, 'g1:file:created', r.value?.snowflake_id ?? project + '/' + path, JSON.stringify({ project, path, size: bytes.length, dedup: !!r.value?.dedup }))
      if (r.ok) this.emit('file:uploaded', { project, path, snowflake_id: r.value?.snowflake_id, actor: u.username })
      return r
    } catch (e) {
      failErr = String(e)
      await this.jobAtom(jobId, 'g1:upload', path, 'fail', failErr)
      return { ok: false, code: 'E_WRITE', error: '上传失败：' + (e instanceof Error ? e.message : String(e)) }
    } finally {
      await this.jobClose(jobId, succeeded ? 'done' : 'failed', succeeded ? undefined : failErr)
    }
  }

  /* ---------- 断点续传编排：I1 → I2(upload) → J2 分片三原子 → I4 ---------- */
  async chunkInit(u: User, project: string, path: string, name: string, size: number, key?: string): Promise<J2Result> {
    if (!this.check(u, 'upload', project, path)) return { ok: false, code: 'E_FORBIDDEN', error: '无上传权限' }
    if (!this.files) return this.noJ2()
    return this.files.chunkInit({ user: u.username, project, subPath: path, name, size, key })
  }
  async chunkPut(u: User, sessionId: string, index: number, bytes: Buffer): Promise<J2Result> {
    if (!this.files) return this.noJ2()
    return this.files.chunkPut({ sessionId, user: u.username, index, bytes })
  }
  async chunkFinish(u: User, sessionId: string, md5?: string): Promise<J2Result> {
    if (!this.files) return this.noJ2()
    const jobId = await this.jobOpen(u.username, 'g1:chunk-upload', sessionId)
    let succeeded = false
    let failErr = ''
    try {
      const r = await this.files.chunkFinish({ sessionId, user: u.username, actor: u.username, md5 })
      succeeded = r.ok === true
      failErr = r.ok ? '' : String(r.error ?? r.code ?? 'J2.chunkFinish 失败')
      await this.jobAtom(jobId, 'g1:chunk-finished', r.value?.snowflake_id ?? sessionId, r.ok ? 'ok' : 'fail', r.ok ? '' : r.error)
      await this.entry(u.username, 'g1:file:created', r.value?.snowflake_id ?? sessionId, JSON.stringify({ sessionId, dedup: !!r.value?.dedup }))
      if (r.ok) this.emit('file:uploaded', { snowflake_id: r.value?.snowflake_id, actor: u.username })
      return r
    } catch (e) {
      failErr = String(e)
      await this.jobAtom(jobId, 'g1:chunk-upload', sessionId, 'fail', failErr)
      return { ok: false, code: 'E_WRITE', error: '合并失败：' + (e instanceof Error ? e.message : String(e)) }
    } finally {
      await this.jobClose(jobId, succeeded ? 'done' : 'failed', succeeded ? undefined : failErr)
    }
  }
  /** P2-01 手动「重试合并」：委托 J2 真实实现，归属校验由 FileService.retryMerge 按 user 执行。 */
  async retryMerge(u: User, sessionId: string): Promise<J2Result> {
    if (!this.files) return this.noJ2()
    return this.files.retryMerge(sessionId, u.username, u.username)
  }

  /* ---------- 下载/预览读链：I1 → I2(view) → J2.read ---------- */
  async read(u: User, id: string, project: string): Promise<J2Result<Buffer>> {
    if (!this.check(u, 'view', project)) return { ok: false, code: 'E_FORBIDDEN', error: '无读取权限' }
    if (!this.files) return this.noJ2()
    return this.files.read(id)
  }

  /* ---------- 删除编排：I1 → I2(delete) → J2.delete → I4 → I5 ---------- */
  async delete(u: User, id: string, project: string, path = ''): Promise<J2Result> {
    if (!this.check(u, 'delete', project, path)) return { ok: false, code: 'E_FORBIDDEN', error: '无删除权限' }
    if (!this.files) return this.noJ2()
    const jobId = await this.jobOpen(u.username, 'g1:delete', id)
    let succeeded = false
    let failErr = ''
    try {
      const r = await this.files.delete(id, u.username)
      succeeded = r.ok === true
      failErr = r.ok ? '' : String(r.error ?? r.code ?? 'J2.delete 失败')
      await this.jobAtom(jobId, 'g1:deleted', id, r.ok ? 'ok' : 'fail', r.ok ? '' : r.error)
      await this.entry(u.username, 'g1:file:deleted', id, JSON.stringify({ project, path }))
      if (r.ok) this.emit('file:deleted', { id, project, path, actor: u.username })
      return r
    } catch (e) {
      failErr = String(e)
      await this.jobAtom(jobId, 'g1:delete', id, 'fail', failErr)
      return { ok: false, code: 'E_FAIL', error: '删除失败：' + (e instanceof Error ? e.message : String(e)) }
    } finally {
      await this.jobClose(jobId, succeeded ? 'done' : 'failed', succeeded ? undefined : failErr)
    }
  }

  /* ---------- 加解密入口（G1 → G7）：I1 → I2(edit) → I4 → I5 → G7 六原子链 ----------
   * G1 不自行换形态：经 I5 发 g7:transform-request 调 G7（privhub-storeops 已订阅，
   * orchestrator.onTransformRequest 收 id/mode/actor 走六原子链就地换形态）。
   * 走事件而非 HTTP /storeops/transform：后者 guard 限 system_admin，会挡住 G1 中
   * 仅持编辑权的普通成员；事件路径的权限由本方法 I2(edit) 判定，两者语义一致。 */
  async transformRequest(u: User, id: string, project: string, mode: 'encrypt' | 'decrypt', path = ''): Promise<J2Result> {
    if (!this.check(u, 'edit', project, path)) return { ok: false, code: 'E_FORBIDDEN', error: '无加解密权限' }
    await this.entry(u.username, 'g1:transform:requested', id, JSON.stringify({ project, path, mode }))
    this.emit('g7:transform-request', { id, project, path, mode, actor: u.username, requestedBy: 'privhub-files-explorer-v3' })
    /* 202 受理：换形态由 G7 异步执行，进度走 G13 / move-status。 */
    return { ok: true, value: { accepted: true, id, mode, note: '已提交 G7 就地换形态，进度见 G13 状态看板' } }
  }
}

/* ============ 辅助：单区间 Range（保留 J2 既有语义） ============ */
function parseRange(header: string | undefined, total: number): { ok: true; start: number; end: number } | { ok: false; reason: string } | null {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return { ok: false, reason: 'syntax' }
  let start: number, end: number
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false, reason: 'syntax' }
    start = Math.max(0, total - suffix); end = total - 1
  } else {
    start = Number(m[1]); end = m[2] === '' ? total - 1 : Number(m[2])
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= total) return { ok: false, reason: 'range' }
    end = Math.min(end, total - 1)
  }
  return { ok: true, start, end }
}

/* ============ 装配 ============ */
export function apply(ctx: Context): void {
  const privhub = getSvc<PrivHubLike>(ctx, 'privhub')
  const acl = getSvc<AclLike>(ctx, 'acl')
  const files = getSvc<FilesLike>(ctx, 'files')
  const ledger = getSvc<LedgerLike>(ctx, 'ledger') ?? getSvc<LedgerLike>(ctx, 'audit')
  const bus = getSvc<EventBusLike>(ctx, 'eventBus')
  if (!privhub) return

  const orch = new G1Orchestrator(privhub, acl, files, ledger, bus)

  /* I5 事件消费：G1 订阅 file:deleted / file:uploaded，仅登记监听（G13/G15 的进度与外推各自订阅）。
   * 不在此处做业务——G1 的编排在写操作里同步完成，事件用于跨插件解耦。 */
  bus?.declareListen?.('file:uploaded', 'privhub-files-explorer-v3')
  bus?.declareListen?.('file:deleted', 'privhub-files-explorer-v3')

  /* ---- G7 批次结束 → 逐条转 file:changed（ARCH-20261204-02 §2.2 / 蓝图 A17） ----
   *
   * 为什么在这里转：`job:closed` 的载荷只有 id（索引主键），而既有的刷新/全文/图谱/
   * Webhook 消费面全部认 `file:changed` 的 `{ project, path }`。由 G1 这个「文件门户」
   * 把 id 翻译成项目内路径，**复用既有消费面，不建第二套广播**。
   *
   * 容错纪律：
   *   · 索引是派生数据，查不到条目就跳过该条（不阻断其余）；
   *   · 逐条 publish 各自 try（一条坏了不影响后面的条目）；
   *   · handler 整体 catch —— 事件不阻断发布方（总线既有纪律）。 */
  const onJobClosed = (payload: unknown): void => {
    const p = (payload ?? {}) as { ids?: unknown; action?: unknown }
    const ids = Array.isArray(p.ids) ? p.ids.map((x) => String(x)).filter((x) => x !== '') : []
    if (ids.length === 0) return
    const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
    if (!fi || typeof fi.get !== 'function') return
    for (const id of ids) {
      let entry: { project?: string; virtualPath?: string; trashed?: boolean } | null = null
      try { entry = fi.get(id) ?? null } catch { entry = null }
      if (!entry || !entry.project || !entry.virtualPath) continue
      /* 逐字按 ARCH-20261204-02 §2.2 的转发契约：`action: 'transformed'`。
       * 既有的 file:changed 消费方（svc-meta / svc-dup）只对 renamed/moved/deleted/purged
       * 分支动作，这个新 action 对它们是无害的 no-op；前端刷新链路按 project/path 收口。 */
      try {
        bus?.publish?.('file:changed', {
          project: entry.project,
          path: entry.virtualPath,
          action: 'transformed',
          fileId: id,
        }, 'privhub-files-explorer-v3')
      } catch { /* 单条失败不影响其余条目 */ }
    }
  }
  bus?.declareListen?.('job:closed', 'privhub-files-explorer-v3', 'G7 批次结束 → 逐条转 file:changed')
  const offJobClosed = bus?.subscribe?.('job:closed', 'privhub-files-explorer-v3', onJobClosed)
  if (offJobClosed) ctx.effect(() => () => { try { offJobClosed() } catch { /* 忽略 */ } })

  const route = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>, label: string): void => {
    ;(privhub as unknown as { route: (p: string, h: typeof handler, l?: string) => void }).route(path, handler, label)
    void ctx
  }
  const okOrErr = (res: ServerResponse, r: J2Result): void => {
    if (!r.ok) {
      const status = Number(r.status ?? (r.code === 'E_NOT_READY' ? 503 : r.code === 'E_FORBIDDEN' ? 403 : 400))
      const { ok: _ignored, ...extra } = r
      json(res, status, { ...extra, ok: false, error: r.error ?? r.code ?? '失败' })
      return
    }
    json(res, 200, { ok: true, value: r.value ?? { ok: true } })
  }
  const userOf = (req: IncomingMessage, res: ServerResponse): User | null => privhub.requireUser(req, res)

  /* ---- 上传（单次）：I1 → I2 → J2.create（含查重）→ I4 ----
   * 原始字节走 XHR octet-stream（project/path/md5 在查询串），不做 base64 ——
   * base64 会让 32MB 文件膨胀 1/3 且 String.fromCharCode 展开会爆栈。 */
  route('/privhub/api/g1/upload', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const q = new URL(req.url ?? '/', 'http://x').searchParams
    const project = q.get('project') ?? '', path = q.get('path') ?? '', name = q.get('name') ?? ''
    /* BUG-A1：G1 重写时只从 query 读 project/path，把 name 丢了 → 根目录 path='' 触发
     * J2.create 的 'project 与 logicalPath 必填' 400，文件夹上传把文件名登记成父目录名。
     * 与老 /api/upload 契约对齐：读 name、校验、拼 logicalPath。 */
    if (!isValidName(name) || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) {
      json(res, 400, { ok: false, code: 'E_INVALID', error: '文件名无效或过长' }); return
    }
    const logicalPath = (path ? path + '/' : '') + name
    /* 同名冲突（409，不静默覆盖）：老路由同样语义；索引未就绪时跳过，交给 J2 兜底。 */
    const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
    const existing = fi?.getByPath?.(project, logicalPath)
    if (existing && !existing.trashed) {
      json(res, 409, { ok: false, code: 'E_CONFLICT', conflict: true, error: '同名文件已存在：' + name }); return
    }
    const bytes = await readBodyBytes(req)
    okOrErr(res, await orch.create(u, project, logicalPath, bytes, q.get('md5') ?? undefined))
  }, 'g1-upload')

  /* ---- 断点续传三原子：init / put / finish ---- */
  route('/privhub/api/g1/chunk-init', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const b = await bodyOf(req)
    okOrErr(res, await orch.chunkInit(u, String(b.project ?? ''), String(b.path ?? ''), String(b.name ?? ''), Number(b.size), b.key ? String(b.key) : undefined))
  }, 'g1-chunk-init')
  route('/privhub/api/g1/chunk-put', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const bytes = await readBodyBytes(req)
    okOrErr(res, await orch.chunkPut(u, url.searchParams.get('id') ?? '', Number(url.searchParams.get('index')), bytes))
  }, 'g1-chunk-put')
  route('/privhub/api/g1/chunk-finish', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const b = await bodyOf(req)
    okOrErr(res, await orch.chunkFinish(u, String(b.id ?? ''), b.md5 ? String(b.md5) : undefined))
  }, 'g1-chunk-finish')
  route('/privhub/api/g1/chunk-retry-merge', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const b = await bodyOf(req)
    okOrErr(res, await orch.retryMerge(u, String(b.id ?? '')))
  }, 'g1-chunk-retry-merge')

  /* ---- 下载/预览读链：I1 → I2 → J2.read → 响应流（Range 206/416） ---- */
  route('/privhub/api/g1/read', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const id = url.searchParams.get('id') ?? ''
    const project = url.searchParams.get('project') ?? ''
    const r = await orch.read(u, id, project)
    if (!r.ok || !r.value) { okOrErr(res, r); return }
    const buf = r.value
    const range = parseRange(req.headers.range, buf.length)
    if (range && !range.ok) { res.writeHead(416, { 'content-range': 'bytes */' + buf.length }); res.end(); return }
    if (range && range.ok) {
      const part = buf.subarray(range.start, range.end + 1)
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-length': part.length,
        'content-range': 'bytes ' + range.start + '-' + range.end + '/' + buf.length,
        'accept-ranges': 'bytes',
        'x-content-type-options': 'nosniff',
      })
      res.end(part)
      return
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': buf.length,
      'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff',
    })
    res.end(buf)
  }, 'g1-read')

  /* ---- 删除：I1 → I2 → J2.delete → I4 → I5 ---- */
  route('/privhub/api/g1/delete', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const b = await bodyOf(req)
    okOrErr(res, await orch.delete(u, String(b.id ?? ''), String(b.project ?? ''), String(b.path ?? '')))
  }, 'g1-delete')

  /* ---- 目录树：I1 → I2(view) → J2.tree ---- */
  route('/privhub/api/g1/tree', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const project = url.searchParams.get('project') ?? ''
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    if (!files) return okOrErr(res, { ok: false, code: 'E_NOT_READY', error: 'J2 未就绪' })
    okOrErr(res, await files.tree(project, url.searchParams.get('path') ?? ''))
  }, 'g1-tree')

  /* ---- 保存（编辑回写）：I1 → I2(edit) → J2.save → I4 → I5 ----
   * 原始字节走 octet-stream，id/project/expectedUpdatedAt 在查询串。 */
  route('/privhub/api/g1/save', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const q = new URL(req.url ?? '/', 'http://x').searchParams
    if (!orch.check(u, 'edit', q.get('project') ?? '')) return json(res, 403, { ok: false, error: '无编辑权限' })
    if (!files) return okOrErr(res, { ok: false, code: 'E_NOT_READY', error: 'J2 未就绪' })
    const jobId = await orch.jobOpen(u.username, 'g1:save', q.get('id') ?? '')
    let r
    let succeeded = false
    let failErr = ''
    try {
      r = await files.save({
        id: q.get('id') ?? '', bytes: await readBodyBytes(req),
        expectedUpdatedAt: q.get('expectedUpdatedAt') === null ? undefined : Number(q.get('expectedUpdatedAt')), actor: u.username,
      })
      succeeded = r.ok === true
      failErr = r.ok ? '' : String(r.error ?? r.code ?? 'J2.save 失败')
      await orch.jobAtom(jobId, 'g1:saved', r.value?.snowflake_id ?? (q.get('id') ?? ''), r.ok ? 'ok' : 'fail', r.ok ? '' : r.error)
      await orch.entry(u.username, 'g1:file:saved', r.value?.snowflake_id ?? (q.get('id') ?? ''), JSON.stringify({ project: q.get('project'), expectedUpdatedAt: q.get('expectedUpdatedAt') }))
      if (r.ok) orch.emit('file:saved', { id: r.value?.snowflake_id, actor: u.username })
    } catch (e) {
      failErr = String(e)
      throw e // 保持原有异常传播语义不变；finally 只负责 job 收口
    } finally {
      /* 收口在响应之前完成：response 返回即 job 已终态，蓝绿排空判断可信。 */
      await orch.jobClose(jobId, succeeded ? 'done' : 'failed', succeeded ? undefined : failErr)
    }
    okOrErr(res, r) // 响应体/状态与改动前逐字一致，仅在 job 收口后发送
  }, 'g1-save')

  /* ---- 单文件形态查询：I1 → I2(view) → 索引 ----
   *
   * 用途（ARCH-20261204-02 §2.3）：加解密是 202 受理型任务，前端受理后需要
   * 「单文件确认轮询」——每 5 秒查一次这条目的形态字段是否翻转，命中即完成。
   * 没有这个只读端点，普通成员就只能靠状态看板（他们没有入口）。
   *
   * 只回形态事实，不回物理路径/内容：`encrypted` 由条目物理名（`.enc` 后缀）
   * 或搬移阶段写入的 `encrypted` 字段判定，两者都是索引里的既有事实。 */
  route('/privhub/api/g1/file-state', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const id = url.searchParams.get('id') ?? ''
    const project = url.searchParams.get('project') ?? ''
    if (!id) return json(res, 400, { ok: false, error: '缺少 id' })
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
    if (!fi || typeof fi.get !== 'function') return json(res, 503, { ok: false, error: '主索引未就绪' })
    let entry: Record<string, unknown> | null = null
    try { entry = (fi.get(id) ?? null) as Record<string, unknown> | null } catch { entry = null }
    if (!entry) return json(res, 404, { ok: false, error: '文件不存在' })
    /* 项目不匹配视为不存在（防跨项目探测 id 是否存在）。 */
    if (typeof entry.project === 'string' && entry.project !== project) {
      return json(res, 404, { ok: false, error: '文件不存在' })
    }
    const name = String(entry.physical_name ?? entry.physicalId ?? '')
    const encrypted = entry.encrypted === true || name.endsWith('.enc')
    json(res, 200, { ok: true, id, encrypted, trashed: entry.trashed === true })
  }, 'g1-file-state')

  /* ---- 详情侧栏物理位置与上传落盘去向（bp-fe §3.13.2 唯一权威） ----
   * GET /privhub/api/g1/file-physical?project=&path=
   * 只读；按项目权限裁剪，个人空间仅本人可见；定位为空/悬空/卷未挂载给白话下一步，
   * 不编造路径。前端详情侧栏与上传完成提示同源消费本端点。 */
  route('/privhub/api/g1/file-physical', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const project = url.searchParams.get('project') ?? ''
    const path = url.searchParams.get('path') ?? ''
    if (!project || !path) return json(res, 400, { ok: false, error: '缺少 project 或 path' })
    if (!privhub.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const fi = getSvc<FileIndexLike>(ctx, 'fileindex')
    if (!fi || typeof fi.getByPath !== 'function') return json(res, 503, { ok: false, error: '主索引未就绪' })
    const e = fi.getByPath(project, path)
    if (!e || e.trashed) return json(res, 404, { ok: false, error: '文件不存在' })
    const vols = getSvc<VolumesLike>(ctx, 'volumes')
    const vol = e.volumeId ? (vols?.list?.().find((v) => v.id === e.volumeId) ?? null) : null
    const volumeId = vol?.id ?? e.volumeId ?? null
    const volumeRoot = vol?.root ?? (volumeId ? null : (vols?.defaultRoot ?? ''))
    const resolved = typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
    /* 联合测试 F3/F4：旧实现优先取索引里可能过时的 physicalPath 快照（①重扫会把
     * 已搬条目的快照写回老库路径），于是同一响应里 physicalName=M*.enc 而
     * physicalPath=老库路径，自相矛盾。以当前真实字节的 resolvePhysical 为准，
     * 物理名也从同一路径取 basename，保证「卷名/卷根/物理名/物理路径」四个字段一致。 */
    const snapshot = e.physicalPath || ''
    const physicalPath = (resolved && existsSync(resolved)) ? resolved
      : (snapshot && existsSync(snapshot)) ? snapshot
        : (resolved || snapshot || '')
    const aligned = !!physicalPath && existsSync(physicalPath) && (!volumeId || !!vol)
    const physicalName = aligned ? basename(physicalPath) : (e.physical_name ?? e.physicalId ?? '')
    const destinationType = !aligned ? 'unresolved'
      : (vol?.role === 'hot' ? 'hot' : (volumeId && vols?.defaultVolumeId === volumeId ? 'default-volume' : 'default-root'))
    const destinationText = destinationType === 'hot'
      ? '热盘中转（等待空闲搬往归属卷）'
      : destinationType === 'default-volume' ? '按默认写入卷直接落盘' : '默认库根兜底'
    json(res, 200, {
      ok: true,
      id: e.id,
      aligned,
      volumeId,
      volumeLabel: vol?.label || (volumeId ? '卷未挂载' : '默认库根'),
      volumeRoot: volumeRoot || '',
      physicalName,
      physicalPath: aligned ? physicalPath : '',
      encrypted: e.encrypted === true || physicalName.endsWith('.enc'),
      destinationType,
      destinationText,
      hint: aligned ? '' : '物理位置待对齐／卷未挂载，先走 ③目标盘预对齐或挂载该卷',
      explain: '默认写入卷决定文件最终归到哪块盘；热盘只负责接写入加速，是临时中转站，不是最终归宿。无论字节此刻在哪，界面按文件 ID 找到它，这里显示此刻真实的物理位置与物理文件名。',
    })
  }, 'g1-file-physical')

  /* ---- 加密/解密入口挂点：I1 → I2(edit) → G7（批次5） ---- */
  route('/privhub/api/g1/transform', async (req, res) => {
    const u = userOf(req, res); if (!u) return
    const b = await bodyOf(req)
    const mode = b.mode === 'encrypt' ? 'encrypt' : b.mode === 'decrypt' ? 'decrypt' : ''
    if (!mode) return json(res, 400, { ok: false, error: 'mode 必须是 encrypt 或 decrypt' })
    okOrErr(res, await orch.transformRequest(u, String(b.id ?? ''), String(b.project ?? ''), mode, String(b.path ?? '')))
  }, 'g1-transform')
}
