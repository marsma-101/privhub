/**
 * G7 搬移流水线 —— 纯函数，每步独立可测（批次5 重写）
 *
 * ## 六原子链（子篇 3-D §二；job_id 关联，每步一条 I4 原子）
 *
 * ```
 * ① 读源   readSource      J1.store.read(id)            → 明文字节
 * ② 形态   transform       I6.encrypt/decrypt（按 mode） → 目标字节 + 形态
 * ③ 领名   allocateTarget  I3.allocName（日期/ext/形态） → 物理名 M<日期><hex>.<ext>[.enc]
 * ④ 写目标 writeTarget     J1.store.writeAt(指定物理名) → 读回 MD5（G7-FIX-01）
 * ⑤ 删源   deleteSource    J1.store.delete(id)          → 删旧字节（id 此刻仍指向源）
 * ⑥ 改指向 repoint         J2.files.repoint             → id 指向新物理版本
 * ```
 *
 * ## 为什么这样分层
 *
 * 旧 runMove 是 280 行单闭包：resolve/形态/领名/写盘/删源/改指向/镜像/删源镜像
 * 揉在一起，改一处碰全身（主人点名「多次修改总有问题」的病根之一）。
 * 这里每步是独立纯函数，只认显式依赖束 + spec + 上一步结果，不认识 ctx、
 * 不共享可变闭包变量 —— 单测可直接喂假依赖逐个验证。
 *
 * ## 写目标为什么走 J1.store.writeAt 而非 J1.store.write（G7-FIX-01 修正）
 *
 * J1.store.write 内部调 I3.createFile **另起一个索引行**并用另一套计数器领名，
 * 与 ③ I3.allocName 的名字不一致，还会留下孤儿索引行——所以不能调它。
 * G7-FIX-01 给 J1 补了 writeAt(bytes, physicalName, volumeId, opts)：只按 ③ 裁决的
 * 物理名写字节，**不 createFile / 不另起索引行 / 不改指向**，落盘后读回比对字节。
 * 这样 ③→④→⑥ 共用同一物理名，G 层不再直接 writeFile/rename（分层合规）。
 * J1.store 仍用于 ①读源 / ⑤删源（字节唯一通道），J2.repoint 用于 ⑥。
 *
 * ## tmp 命名（统一一种格式）
 *
 * `<目标目录>/<物理名>.g7tmp` —— 落位 ID + 单一后缀，失败清理一条路径。
 * 旧实现 `.pid.relocate.tmp` + glob 遍历双命名清理彻底消失。
 *
 * @module privhub-svc-storage/storeops/pipeline
 */

import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { readFile, unlink, stat } from 'node:fs/promises'
import type { StoreOpsDeps, TransformMode } from './deps'
import type { SourceSnapshot } from './types'
import { plainExtKey } from './prealign'

/* ---------------- 结构化契约（每步的输入/输出，可测） ---------------- */

/** 单文件搬移规格（orchestrator 组装后冻结）。 */
export interface MoveSpec extends SourceSnapshot {
  targetVolumeId: string | null
  mode: TransformMode
  actor: string
  jobId: string
  /** 目标落盘目录（resolve 阶段按卷 layout 算出）。 */
  targetDir: string
}

export type ResolvedSource = {
  ok: true
  targetDir: string
} | {
  ok: false
  reason: string
}

export interface Transformed {
  /** 目标字节。 */
  bytes: Buffer
  /** 目标是否密文。 */
  encrypted: boolean
  /** 明文长度（校验用）。 */
  plainSize: number
  /** 目标字节 MD5。 */
  md5: string
}

export interface Allocated {
  /** I3 裁决的物理名（含 ext 与 .enc）。 */
  physicalName: string
  /** 目标绝对路径。 */
  targetPath: string
  /** 统一 tmp 路径（<物理名>.g7tmp）。 */
  tmpPath: string
}

export interface Written extends Allocated {
  bytes: number
}

export interface VerifyResult {
  ok: boolean
  reason?: string
}

/* ---------------- 纯函数步骤 ---------------- */

/** resolve（非 I4 原子，前置）：校验源在盘存在 + 按卷 layout 算目标目录。 */
export function resolveSource(spec: SourceSnapshot, targetVolumeId: string | null, deps: StoreOpsDeps): ResolvedSource {
  if (!spec.sourcePath || !existsSync(spec.sourcePath)) {
    return { ok: false, reason: '源字节不存在：' + (spec.sourcePath || '(空)') }
  }
  return { ok: true, targetDir: deps.volumes.writeDirOf(targetVolumeId, spec.project, spec.mtime || Date.now()) }
}

/** 原子 ①：读源。J1 字节唯一通道，store.read 透明解密返回明文字节。 */
export function readSource(spec: MoveSpec, deps: StoreOpsDeps): Promise<Buffer> {
  /* issue #7：批量搬移优先走线程池读（解密不阻塞主线程）；未提供时回落同步 read。 */
  const s = deps.store
  if (typeof s.readPooled === 'function') return s.readPooled(spec.id)
  return s.read(spec.id)
}

/**
 * 原子 ②：形态转换（I6）。蓝图 bp-gen.md:41 / bp-3D.md:104-116：
 * 两态下均不面向新写入开放主动加密、不产生新密文；
 * decrypt → 明文；keep → 存量密文保持密文（仅换物理版本），源明文保持。
 */
export async function transform(plain: Buffer, mode: TransformMode, sourceEncrypted: boolean, deps: StoreOpsDeps): Promise<Transformed> {
  const wantEncrypted = mode === 'keep' && sourceEncrypted
  /* issue #7：加密走线程池（批量路径 CPU 密集，主线程不阻塞）；线程池同程返回目标
   * 字节 MD5，省掉主线程一次同步 createHash（32MB 约 36ms，第二个阻塞源）。
   * 明文形态分支（decrypt/keep 且源明文）字节就是 plain，但 G7 仍要 MD5 —— 同样走池。 */
  if (wantEncrypted && typeof deps.crypto.encryptPooled === 'function') {
    const r = await deps.crypto.encryptPooled(plain)
    return { bytes: r.data, encrypted: true, plainSize: plain.length, md5: r.md5 ?? deps.crypto.md5(r.data) }
  }
  if (!wantEncrypted) {
    const md5 = typeof deps.crypto.md5Pooled === 'function' ? await deps.crypto.md5Pooled(plain) : deps.crypto.md5(plain)
    return { bytes: plain, encrypted: false, plainSize: plain.length, md5 }
  }
  const bytes = Buffer.from(await deps.crypto.encrypt(plain))
  return { bytes, encrypted: wantEncrypted, plainSize: plain.length, md5: deps.crypto.md5(bytes) }
}

/**
 * 原子 ③：领新名（I3.allocName）。
 * 目标形态决定 .enc 后缀；磁盘占用回调用「索引已用 + 目标目录已占」兜底（P2-35）。
 */
export function allocateTarget(spec: MoveSpec, t: Transformed, deps: StoreOpsDeps): Allocated {
  /* 依赖束就绪即绑定 J1 写原子（幂等）——orchestrator 每次搬移都经 allocateTarget，
   * 不依赖路由是否注册；registerRoutes 也会绑定一次，两条路径都汇到同一原子。 */
  const storeWithWriteAt = deps.store as unknown as { writeAt?: WriteAt } | undefined
  if (storeWithWriteAt && typeof storeWithWriteAt.writeAt === 'function') bindWriteAt(storeWithWriteAt.writeAt)
  /* 联合测试 F3：解密成明文后物理名不再带 .enc，扩展名须按明文口径
   * 去掉老密文 .enc（plainExtKey 与 bp-3C §6.9 对齐），否则明文字节被命名 M*.enc、
   * resolvePhysical 又按 ext='enc' 拼回 .enc → 文件找不到。 */
  const ext = t.encrypted
    ? spec.ext.replace(/^\.+/, '')
    : plainExtKey(spec.virtualPath || spec.ext, spec.ext)
  const r = deps.fileindex.api.allocName({
    ext,
    isEncrypted: t.encrypted,
    diskExists: (name: string) => {
      const used = deps.fileindex.all().some((e) => (e.physical_name ?? e.physicalId) === name)
      if (used) return true
      try { return existsSync(join(spec.targetDir, name)) } catch { return false }
    },
  })
  if (!r.ok || !r.value) throw new Error('I3.allocName 失败：' + (r.error ?? '未知错误'))
  const physicalName = r.value.physicalName
  const targetPath = join(spec.targetDir, physicalName)
  return { physicalName, targetPath, tmpPath: targetPath + '.g7tmp' }
}

/**
 * 原子 ④：写目标（G7-FIX-01 改走 J1.store.writeAt 原子）。
 *
 * J1 在 writeAt 内部完成「唯一 tmp 名 → 读回比对 → rename 落位 → 落盘再比对」，
 * 且不碰 I3 索引、不另起行；G7 只负责把 ③ 裁决的物理名与目标目录交给 J1。
 * 签名保持 (a, t) 不变（orchestrator / selftest 现有调用方零改动）：
 * writeAt 依赖由 registerRoutes 通过 bindWriteAt 注入（显式装配，非全局隐式 reflect）。
 */
type WriteAt = (bytes: Buffer, physicalName: string, volumeId: string | null,
  opts?: { targetDir?: string; md5Expected?: string; project?: string; jobId?: string | null }) =>
  Promise<{ physicalName: string; physicalPath: string; bytes: number; md5: string }>

let writeAtAtom: WriteAt | null = null
/** 由 storeops/index.ts 在依赖就绪后绑定 J1.store.writeAt（幂等）。 */
export function bindWriteAt(fn: WriteAt): void { writeAtAtom = fn }

export async function writeTarget(a: Allocated, t: Transformed): Promise<Written> {
  if (!writeAtAtom) throw new Error('G7 写目标未就绪：J1.store.writeAt 未绑定（先注册 storeops 路由）')
  /* 清掉旧实现留下的同名 .g7tmp 残留（命名格式未变；新实现用唯一 tmp 名）。 */
  await unlink(a.tmpPath).catch(() => { /* 不在就不在 */ })
  const r = await writeAtAtom(t.bytes, a.physicalName, null, {
    targetDir: join(a.targetPath, '..'),
    md5Expected: t.md5,
  })
  return { ...a, bytes: r.bytes }
}

/** 校验（④ 的一部分，独立可测）：目标盘上字节逐字节等于期望。 */
export async function verifyTarget(w: Written, t: Transformed): Promise<VerifyResult> {
  const st = await stat(w.targetPath).catch(() => null)
  if (!st) return { ok: false, reason: '目标字节不存在：' + w.targetPath }
  const disk = await readFile(w.targetPath)
  if (!disk.equals(t.bytes)) return { ok: false, reason: '目标字节不一致：' + w.targetPath }
  return { ok: true }
}

/**
 * 原子 ⑤：删源。
 * 默认走 J1.store.delete(id)（字节唯一通道，id 此刻仍指向源）；
 * 若调用方给了显式 sourcePath 且与当前指针不一致（续跑/重复态），按显式路径删，
 * 避免「指针已变时 store.delete 误删目标字节」——与 J2.save 删旧版本同一口径。
 */
export async function deleteSource(spec: MoveSpec, deps: StoreOpsDeps, explicitPath?: string): Promise<void> {
  if (explicitPath && deps.fileindex.get(spec.id)) {
    const cur = deps.fileindex.resolvePhysical(deps.fileindex.get(spec.id)!)
    if (cur && cur !== explicitPath) {
      const { rm } = await import('node:fs/promises')
      await rm(explicitPath, { force: true })
      return
    }
  }
  await deps.store.delete(spec.id, { jobId: spec.jobId })
}

/** 原子 ⑥：改指向。J2.repoint（内部调 I3.repoint），不再手写三连。 */
export async function repoint(spec: MoveSpec, physicalName: string, deps: StoreOpsDeps): Promise<void> {
  const r = await deps.files.repoint(spec.id, String(spec.targetVolumeId ?? ''), physicalName, spec.actor)
  if (!r.ok) throw new Error('J2.repoint 失败：' + (r.error ?? r.code ?? '未知错误'))
}

/** 失败清理：统一一条 tmp 路径。 */
export async function cleanupTmp(a: Allocated | null): Promise<void> {
  if (!a) return
  await unlink(a.tmpPath).catch(() => { /* 不在就不在 */ })
}
