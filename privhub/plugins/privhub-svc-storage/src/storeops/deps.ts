/**
 * G7 显式依赖装配（批次5 重写）
 *
 * ## 为什么单独一个文件
 *
 * 旧 storeops 的五个病根里有两个是「依赖获取」：
 *   · 每次请求调 `fileindexOf(ctx)` / `volumesOf(ctx)` / `storeinfoOf(ctx)` 做 reflect 探测（45 处）；
 *   · 路由注册靠父插件 60 秒轮询等 privhub（装配顺序耦合）。
 *
 * 这里把「取依赖」收敛成**一个解析器、一次成功即缓存**：
 *   · 所有服务形状就地声明（跨插件 import 一律为零 —— 相对 import 只允许本插件内 `./`）；
 *   · 解析结果是不可变 bundle，后续流水线只认这个 bundle，不再认识 ctx；
 *   · 可选依赖（crypto）缺失时由 storage 的等价能力兜底，不阻塞装配。
 *
 * 说明：父插件 svc-storage/src/index.ts 的 `registerDeferredRoutes` 轮询是
 * volumes/storeinfo/storeops 三兄弟**共用的路由注册闸门**，不在 G7 改动范围内；
 * G7 自身不再依赖它做任何服务解析（依赖在这里一次解析完成）。
 *
 * @module privhub-svc-storage/storeops/deps
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'

/** 形态类型定义归 types.ts；此处再导出供 pipeline/orchestrator/routes 统一从 deps 取。 */
export type { TransformMode } from './types'

/* ---------------- 服务最小形状（就地声明，不 import 任何插件实现） ---------------- */

export interface UserLike { username: string; role?: string }

export interface PrivHubLike {
  requireUser(req: IncomingMessage, res: ServerResponse): UserLike | null
  route(path: string, h: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  readonly standby: boolean
  readonly dataRoot: string
  /** 蓝图 6.8：个人空间目录权威判定（含已退休旧名映射）；缺失时按索引 personal 标记兜底。 */
  isPersonalDir?(name: string): boolean
  onActivate(fn: () => void | Promise<void>): () => void
}

/** J1 存储引擎（ctx.storage）：形态探测 + 强制写流。 */
export interface StorageLike {
  isEncrypted(file: string): Promise<boolean>
  readBuffer(file: string): Promise<Buffer>
  createForcedWriteStream(file: string, encrypt: boolean): Promise<{ stream: NodeJS.WritableStream; done: Promise<void> }>
}

/** J1 字节唯一通道（ctx.store）。 */
export interface StoreLike {
  read(id: string): Promise<Buffer>
  /** issue #7：批量搬移专用线程池读（解密不阻塞主线程）；缺失时回落 read。 */
  readPooled?(id: string): Promise<Buffer>
  delete(id: string, opts?: { jobId?: string | null }): Promise<{ ok: true; id: string }>
  write?(bytes: Buffer, project: string, isEncrypted?: boolean, opts?: Record<string, unknown>): Promise<unknown>
}

export interface FileIndexEntryLike {
  id: string
  project: string
  virtualPath: string
  name: string
  ext: string
  physicalId: string | null
  physical_name?: string
  volumeId?: string | null
  source: 'pool' | 'legacy'
  isDir?: boolean
  mtime?: number
  snowflake_id?: string
  size?: number
  contentHash?: string
  sha256?: string
  encrypted?: boolean
  trashed?: boolean
  personal?: boolean
  legacyPath?: string
  legacyRoot?: string
  physicalPath?: string
  physical_path?: string
}

export interface I3ApiLike {
  allocName(opts?: {
    date?: string; ext?: string; isEncrypted?: boolean; diskExists?: (name: string) => boolean
  }): { ok: boolean; value?: { physicalName: string; candidate: number; date: string; snowflake_id: string }; error?: string }
  repoint(input: { snowflake_id: string; volume_id: string; physical_name: string; actor?: string }): { ok: boolean; error?: string }
  /** 索引变更流水（蓝图 bp-data 二：先记流水再摘除重复索引条目）。 */
  tables?: {
    appendLog(row: { id: string; snowflake_id: string; action: string; detail: string; occurred_at: number }): void
  }
}

/** I3 主索引（ctx.fileindex）。 */
export interface FileIndexLike {
  api: I3ApiLike
  get(id: string): FileIndexEntryLike | null
  all(): ReadonlyArray<FileIndexEntryLike>
  resolvePhysical(e: FileIndexEntryLike): string | null
  /** 阶段二事务：在同一逻辑事务内写 source/encrypted/size 等字段（内部 reindex+markDirty，不落盘）。 */
  bridgeMutate?(id: string, mutate: (e: FileIndexEntryLike) => void): FileIndexEntryLike | null
  /** 仅摘除索引条目，**不删物理字节**（蓝图 6.9 红线）。 */
  bridgeDrop?(id: string): boolean
  /** 单一落盘路径：每条落位后调用一次。 */
  commit(): Promise<void>
  /* ---- 哈希倒排表（蓝图 3-D §3.2）---- */
  /** 按内容哈希查全部持有该内容的条目（跨项目，排除回收站）。 */
  findByContentHash?(hash: string): FileIndexEntryLike[]
  /** 把内容哈希写进条目（幂等；走 reindex 同步倒排表）。 */
  setContentHash?(id: string, hash: string): boolean
}

export interface VolumeRecordLike {
  id: string
  label?: string
  root: string
  enabled?: boolean
}

/** 卷服务（ctx.volumes）。 */
export interface VolumesLike {
  list(): VolumeRecordLike[]
  get?(id: string): VolumeRecordLike | null
  poolDirOf(volumeId: string | null | undefined): string
  writeDirOf(volumeId: string | null | undefined, project: string, mtime: number): string
  readonly defaultVolumeId: string | null
  readonly defaultRoot: string
  setDefault?(id: string | null): Promise<{ ok: true } | { ok: false; error: string }>
}

/** 存储信息收集（ctx.storeinfo）：scan+build 串接用。 */
export interface StoreInfoLike {
  scanVolume(volumeId: string | null, opts?: {
    signal?: { aborted: boolean }
    onProgress?: (done: number, total: number, current: string) => void
  }): Promise<{ scanned: number; created: number; updated: number; failed: Array<{ path: string; error: string }> }>
  status?(volumeId: string | null): Promise<unknown>
}

/** I4 账本（ctx.ledger）。 */
export interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string; source?: 'plugin' }): Promise<unknown>
  jobOpen(j: { actor?: string; action: string; target?: string; detail?: string }): Promise<string>
  jobAtom(jobId: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<unknown>
  jobClose(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
  progress(jobId: string): Promise<{
    jobId: string
    status: 'running' | 'done' | 'failed' | 'cancelled'
    action?: string
    target?: string
    actor?: string
    error?: string
    total: number
    ok: number
    failed: number
    atoms: Array<{
      id: string; at: number; action: string; target?: string; detail?: string
      status: 'ok' | 'fail'; error?: string
    }>
  } | null>
  listIncomplete?(): Promise<Array<{ jobId: string; action: string; target?: string; detail?: string }>>
}

/** I5 事件总线（ctx.eventBus）。 */
export interface EventBusLike {
  publish(type: string, payload: unknown, from?: string): void
  subscribe(type: string, plugin: string, handler?: (payload: unknown) => void | Promise<void>): () => void
  declareEmit?(name: string, plugin: string, desc?: string): void
  declareListen?(name: string, plugin: string, desc?: string): void
}

/** J2 文件服务（ctx.files）—— 改指向唯一入口。 */
export interface FilesLike {
  repoint(id: string, volumeId: string, physicalName: string, actor?: string): Promise<{
    ok: boolean; code?: string; error?: string
  }>
}

/** I6 加解密机（ctx.crypto）；缺失时由 storage 的等价能力兜底。 */
export interface CryptoLike {
  encrypt(bytes: Buffer, key?: Buffer | string): Buffer | Promise<Buffer>
  /** 蓝图 6.7：老密钥可显式传入（32B Buffer 或字符串），不传用当前全局密钥。 */
  decrypt(bytes: Buffer, key?: Buffer | string): Buffer | Promise<Buffer>
  md5(bytes: Buffer): string
  isEncrypted?(bytes: Buffer): boolean
  /** issue #7：线程池版（批量路径用；缺失时回落 encrypt/decrypt）。 */
  encryptPooled?(bytes: Buffer): Promise<{ data: Buffer; md5?: string }>
  decryptPooled?(bytes: Buffer): Promise<{ data: Buffer; md5?: string }>
  /** issue #7：线程池 MD5（明文形态分支用；缺失时回落 md5）。 */
  md5Pooled?(bytes: Buffer): Promise<string>
  /** 内容哈希：线程池 SHA-256（建表/迁移查重用；缺失时回落内置）。 */
  sha256Pooled?(bytes: Buffer): Promise<string>
  sha256?(bytes: Buffer): string
}

/** 注入给流水线的完整依赖束。 */
export interface StoreOpsDeps {
  privhub: PrivHubLike
  storage: StorageLike
  store: StoreLike
  fileindex: FileIndexLike
  volumes: VolumesLike
  storeinfo: StoreInfoLike | null
  ledger: LedgerLike | null
  eventBus: EventBusLike | null
  files: FilesLike
  crypto: CryptoLike
  dataRoot: string
}

/** reflect 取已存在的底座服务（未挂载返回 undefined，不抛）。全仓只此一处 reflect。 */
export function getSvc<T>(ctx: Context, key: string): T | undefined {
  try { return ctx.reflect?.get?.(key, false) as T | undefined } catch { return undefined }
}

/** 内置 MD5（兜底；I6 在时用 I6.md5）。Node 内置，零依赖。 */
function md5Of(b: Buffer): string {
  return createHash('md5').update(b).digest('hex')
}

/**
 * 建一个「一次解析成功即缓存」的依赖解析器。
 * 装配期各服务到位时间不同（crypto/files 属 L3、可能晚于路由注册），
 * 所以失败时返回 null 由调用方降级 503，下次再试；成功后永不 reflect。
 */
export function createDepsResolver(ctx: Context): () => StoreOpsDeps | null {
  let cached: StoreOpsDeps | null = null
  return () => {
    if (cached) return cached
    const privhub = getSvc<PrivHubLike>(ctx, 'privhub')
    const storage = getSvc<StorageLike>(ctx, 'storage')
    const store = getSvc<StoreLike>(ctx, 'store')
    const fileindex = getSvc<FileIndexLike>(ctx, 'fileindex')
    const volumes = getSvc<VolumesLike>(ctx, 'volumes')
    const files = getSvc<FilesLike>(ctx, 'files')
    if (!privhub || !storage || !store || !fileindex || !volumes || !files) return null

    const cryptoSvc = getSvc<CryptoLike>(ctx, 'crypto')
    /* I6 缺失兜底：storage 的 encryptBuffer/decryptBuffer 是逐字节等价实现
     * （见 svc-storage §I6 委托注释），不装 crypto 插件的老部署照常工作。 */
    const st = getSvc<{
      encryptBuffer(b: Buffer): Promise<Buffer>
      decryptBuffer(b: Buffer): Promise<Buffer>
    }>(ctx, 'storage')
    const crypto: CryptoLike = cryptoSvc && typeof cryptoSvc.encrypt === 'function' && typeof cryptoSvc.decrypt === 'function'
      ? {
          encrypt: (b, key) => cryptoSvc.encrypt(b, key),
          decrypt: (b, key) => cryptoSvc.decrypt(b, key),
          md5: (b) => (typeof cryptoSvc.md5 === 'function' ? cryptoSvc.md5(b) : md5Of(b)),
          isEncrypted: cryptoSvc.isEncrypted ? (b) => cryptoSvc.isEncrypted!(b) : undefined,
          /* issue #7：批量路径优先走线程池（主线程不被同步 AES/md5 阻塞）。 */
          ...(typeof cryptoSvc.encryptPooled === 'function'
            ? { encryptPooled: (b: Buffer) => cryptoSvc.encryptPooled!(b) } : {}),
          ...(typeof cryptoSvc.decryptPooled === 'function'
            ? { decryptPooled: (b: Buffer) => cryptoSvc.decryptPooled!(b) } : {}),
          ...(typeof cryptoSvc.md5Pooled === 'function'
            ? { md5Pooled: (b: Buffer) => cryptoSvc.md5Pooled!(b) } : {}),
          /* 内容哈希：线程池 SHA-256（建表/迁移查重走线程池，主线程不阻塞）。 */
          ...(typeof cryptoSvc.sha256Pooled === 'function'
            ? { sha256Pooled: (b: Buffer) => cryptoSvc.sha256Pooled!(b) } : {}),
          ...(typeof cryptoSvc.sha256 === 'function'
            ? { sha256: (b: Buffer) => cryptoSvc.sha256!(b) } : {}),
        }
      : {
          encrypt: (b) => st!.encryptBuffer(b),
          decrypt: (b) => st!.decryptBuffer(b),
          md5: (b) => md5Of(b),
        }

    cached = {
      privhub, storage, store, fileindex, volumes, files, crypto,
      storeinfo: getSvc<StoreInfoLike>(ctx, 'storeinfo') ?? null,
      ledger: getSvc<LedgerLike>(ctx, 'ledger') ?? getSvc<LedgerLike>(ctx, 'audit') ?? null,
      eventBus: getSvc<EventBusLike>(ctx, 'eventBus') ?? getSvc<EventBusLike>(ctx, 'events') ?? null,
      dataRoot: String(privhub.dataRoot || ''),
    }
    return cached
  }
}
