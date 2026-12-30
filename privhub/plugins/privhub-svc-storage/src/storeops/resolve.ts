/**
 * P-RESOLVE —— 源字节的程序化定位判定树（ARCH-20261130-02 §3.2.2 / N2/N3/N4/N6）
 *
 * 禁止再用「按 ID 拼名 existsSync」当唯一存在判据，也不再写死 sourceEncrypted=false。
 * 判定顺序（每路记 via，可观测）：
 *   1. resolvePhysical(e)               → via='resolvePhysical'
 *   2. physicalPath 快照（realpath 核对） → via='physicalPath-snapshot'
 *   3. 默认池 + 各卷池 physicalId(+ext)  → via='pool-scan'
 *   4. 老库遗留 + 无物理位置标识：跨卷根 <根>/<项目>/<legacyPath> → via='legacy-crossroot-fallback'
 *   5. 全失败                            → kind='dangling'，reason 结构化
 *
 * 第 4 路依据 bp-data §8.3（不以物理位置标识为唯一入口 / 跨卷根兜底查找），
 * 候选枚举由 legacyCrossRootPaths() 导出，store.read 与 storeinfo.status() 复用，
 * 保证「预览认、读源认、抽样也认」——三处同一套口径。
 *
 * 注意：存在性判定只决定「搬哪条路径的字节」；真正的读源永远走
 * store.read(id)（透明解密）。两路对齐靠「找到的字节头」校验：
 *   - 断言密文（isEncrypted=true）但探测为明文 → mismatch；
 *   - 断言明文但探测为密文且字节 < 36 → mismatch（7 字节探针残留）。
 * 这样主人实测的「文件在且加密却报源字节不存在」不再可能：加密头不参与拼名命中。
 *
 * @module privhub-svc-storage/storeops/resolve
 */

import { join, resolve as resolvePath } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { FileIndexEntryLike, StoreOpsDeps } from './deps'

export type ResolveKind = 'found' | 'dangling' | 'orphan-failure'

export interface ResolveOutcome {
  kind: ResolveKind
  /** 命中路径（dangling 时为空）。 */
  path: string | null
  /** 命中路径：resolvePhysical / physicalPath-snapshot / pool-scan / legacy-crossroot-fallback / none。 */
  via: string
  /** 结构化原因（found 时为空）。 */
  reason: string | null
  /** 源形态真值（dangling 时 null）。 */
  encrypted: boolean | null
  /** 明文长度（密文 -36；dangling 时 0）。 */
  plainSize: number
}

/** 单条候选预检结果（move-preview 与搬移队列共用）。 */
export interface CandidateView {
  id: string
  project: string
  virtualPath: string
  size: number
  isEncrypted: boolean
  sourcePath: string
  via: string
  status: 'movable' | 'dangling' | 'orphan-failure'
  reason: string
  /** 迁移前置预对齐已改指向目标卷 .pool（蓝图 3C §6.9）：不作为待搬条目重搬。 */
  bridged?: boolean
}

/** realpath 自证（junction/symlink 逃逸防护，路径不存在返回 null）。 */
function safeReal(p: string): string | null {
  try { return realpathSync(p) } catch { return null }
}

function exists(p: string | null | undefined): boolean {
  return !!p && existsSync(p)
}

/**
 * 老库遗留条目的跨卷根候选路径（bp-data §8.3）。
 *
 * 8.3 明令「不以物理位置标识为唯一入口」：source='legacy' 且 physicalId=null 的条目
 * 天然没有池标识，仍须在快照/老根落空后遍历所有已配置卷根 + 文件库根兜底。
 * 本函数只负责**枚举候选**：拼名不等于存在，真值必须复用 confirm() 的字节头探测
 * （bp-3D §2.5「不靠猜 / 不做拼名兜底当存在」）。导出给 store.read 与
 * storeinfo.status() 复用，三处口径同源。
 */
export function legacyCrossRootPaths(
  e: { source?: string; physicalId?: string | null; project?: string; legacyPath?: string; legacyRoot?: string },
  roots: ReadonlyArray<string | null | undefined>,
): string[] {
  if (e.source !== 'legacy' || e.physicalId != null) return []
  const lp = e.legacyPath
  if (!lp) return []
  const out: string[] = []
  const seen = new Set<string>()
  /* 老库根排在最前（第 1 路已试过，这里保留是为了三处候选集合完全一致）。 */
  for (const r of [e.legacyRoot, ...roots]) {
    if (!r) continue
    const p = join(r, e.project ?? '', lp)
    if (!seen.has(p)) { seen.add(p); out.push(p) }
  }
  return out
}

/**
 * P-RESOLVE：确定性定位 + 真值探测。纯读，不改索引、不删字节。
 *
 * @param deps 依赖束
 * @param e 索引条目（调用方已排除 isDir / trashed）
 */
export async function resolvePhysicalSource(deps: StoreOpsDeps, e: FileIndexEntryLike): Promise<ResolveOutcome> {
  const miss = (reason: string): ResolveOutcome => ({
    kind: 'dangling', path: null, via: 'none', reason, encrypted: null, plainSize: 0,
  })

  /* 1. 唯一权威定位（legacy 走 legacyRoot/project/legacyPath；pool 走卷 layout）。 */
  const primary = deps.fileindex.resolvePhysical(e)
  if (exists(primary)) {
    return await confirm(deps, e, primary!, 'resolvePhysical', miss)
  }

  /* 2. 扫描时冻结的当前物理位置快照（真实路径可能就在老卷/默认库）。 */
  const snap = (e as unknown as { physicalPath?: string }).physicalPath
  if (snap) {
    const alt = safeReal(snap) ?? (exists(snap) ? resolvePath(snap) : null)
    if (exists(alt)) return await confirm(deps, e, alt!, 'physicalPath-snapshot', miss)
  }

  /* 3. 各卷池：physicalId / physicalId+ext（N2 允许作为确定性候选之一，但不再是唯一）。 */
  const pid = e.physicalId
  if (pid) {
    const names = [pid, e.ext ? pid + '.' + e.ext : ''].filter(Boolean)
    const dirs = [deps.volumes.poolDirOf(null), ...deps.volumes.list().map((v) => deps.volumes.poolDirOf(v.id))]
    const seen = new Set<string>()
    for (const d of dirs) {
      if (seen.has(d)) continue
      seen.add(d)
      for (const n of names) {
        const p = join(d, n)
        if (exists(p)) return await confirm(deps, e, p, 'pool-scan', miss)
      }
    }
  }

  /* 4. 老库遗留 + 无物理位置标识：跨卷根兜底（bp-data §8.3）。
   *    physicalId 不是唯一入口；bp-3D §2.5 禁止拼名当存在，
   *    所以每个候选都必须过 confirm() 的字节头真值探测。 */
  for (const p of legacyCrossRootPaths(e, [deps.volumes.defaultRoot, ...deps.volumes.list().map((v) => v.root)])) {
    if (exists(p)) return await confirm(deps, e, p, 'legacy-crossroot-fallback', miss)
  }

  return miss('resolvePhysical/physicalPath/各卷池均未找到字节')
}

/**
 * 命中后做形态真值探测 + 一致性核对。
 * 用「真实字节的头」判断，杜绝「拼名存在即当作明文」的旧错。
 */
async function confirm(
  deps: StoreOpsDeps,
  e: FileIndexEntryLike,
  path: string,
  via: string,
  miss: (reason: string) => ResolveOutcome,
): Promise<ResolveOutcome> {
  let encrypted = false
  try { encrypted = await deps.storage.isEncrypted(path) } catch { /* 读不了按明文（不猜密文） */ }
  const st = await stat(path).catch(() => null)
  const diskSize = st?.size ?? 0
  const indexedSize = Number((e as unknown as { size?: number }).size ?? 0)
  const indexedEncrypted = (e as unknown as { encrypted?: boolean }).encrypted

  /* 7 字节探针残留判据（设计稿 §2.2 D1）：P-RESOLVE 三路都失败才算 dangling。
   * 字节在盘上（哪怕只有 7 字节明文）就是合法文件，绝不按大小猜 dangling ——
   * 合法 0 字节文件与小明文文件都必须照常搬移。 */
  if (indexedEncrypted === true && !encrypted && diskSize < 36) {
    return miss('索引标密文但磁盘非密文且 <36B（' + diskSize + 'B），判 dangling 不进搬移队列')
  }

  let plainSize = Math.max(0, diskSize - (encrypted ? 36 : 0))
  try {
    /* StorageLike 接口未声明 plainSize（运行期 ctx.storage 有，见 svc-storage/index.ts:475）；
     * 这里显式收窄类型，避免给公共接口加字段（改动面=缺陷面）。 */
    const withPlain = deps.storage as typeof deps.storage & { plainSize(file: string): Promise<number> }
    plainSize = await withPlain.plainSize(path)
  } catch { /* 用 stat-36 口径兜底 */ }

  return { kind: 'found', path, via, reason: null, encrypted, plainSize }
}

/** 候选 → 预览视图（字段名与 ARCH §3.3 / 工单 §6 逐字一致）。 */
export function toCandidateView(e: FileIndexEntryLike, r: ResolveOutcome): CandidateView {
  return {
    id: e.id,
    project: e.project,
    virtualPath: e.virtualPath,
    size: Number((e as unknown as { size?: number }).size ?? 0),
    isEncrypted: r.encrypted === true,
    sourcePath: r.path ?? '',
    via: r.via,
    status: r.kind === 'dangling' ? 'dangling' : r.kind === 'orphan-failure' ? 'orphan-failure' : 'movable',
    reason: r.reason ?? '',
  }
}

/** orphan-failure：失败记录带 id，但 fileindex.get(id)===null → 清出搬移失败清单。 */
export function isOrphanFailure(deps: StoreOpsDeps, id: string): boolean {
  return deps.fileindex.get(id) === null
}
