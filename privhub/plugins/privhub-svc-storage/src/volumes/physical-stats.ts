/**
 * 卷级物理统计（蓝图 bp-3C §6.9「大卷异步与统计口径」，2026-12-29 补）
 *
 * 口径：卷级水位/文件统计**计入该卷 `.pool` 中的物理文件**（按物理文件数与字节数），
 * 区别于「按索引条目数统计」。常规建库登记扫描排除 `.pool` 是设计如此（7.2/7.3），
 * 因此手工搬入 `.pool` 的字节在索引里不存在，旧版仅从 fileindex 取数的统计会显示
 * `files=0, bytes=0`。本模块做**只读盘扫**，把索引条目与 `.pool` 物理文件按
 * 归一化绝对路径并集去重，既不漏盘上物理文件，也不把已桥接的文件重复计两遍。
 *
 * 纪律：只读 `readdir`/`stat`，绝不写、改、删任何字节；单文件读取失败只跳过该文件。
 *
 * @module privhub-svc-storage/volumes/physical-stats
 */

import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export interface PhysicalCounter {
  files: number
  bytes: number
}

export interface PhysicalIndexEntry {
  isDir?: boolean
  volumeId?: string | null
  size?: number
  physicalPath?: string
  id?: string
}

/** 路径归一化（Windows 大小写/分隔符无关），用于索引条目与盘扫文件去重。 */
export function normPhysicalPath(p: string): string {
  const s = resolve(String(p || ''))
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/** 只读盘扫单个 `.pool` 目录（扁平池，跳过符号链接与子目录，不递归）。 */
export async function scanPoolDir(dir: string): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  let ents
  try { ents = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const d of ents) {
    if (!d.isFile() || d.isSymbolicLink()) continue
    const abs = join(dir, d.name)
    try {
      const st = await stat(abs)
      if (st.isFile()) out.set(normPhysicalPath(abs), st.size)
    } catch { /* 单个文件读不了不阻断整体统计 */ }
  }
  return out
}

/**
 * 为一组卷构造「物理文件数 + 字节数」取数函数。
 *
 * @param dirs 卷 id（null = 默认库根）→ `.pool` 绝对路径
 * @param entries 索引侧条目（用于并集，避免已登记在索引中的池文件被重复计数）
 * @param keyOf 把索引条目的 volumeId 归一到 dirs 的 key（系统卷统一归 null）
 */
export async function physicalCountersOf(
  dirs: Array<{ key: string | null; poolDir: string }>,
  entries: ReadonlyArray<PhysicalIndexEntry>,
  keyOf: (volumeId: string | null) => string | null = (v) => v,
): Promise<(volumeId: string | null) => PhysicalCounter> {
  const map = new Map<string | null, Map<string, number>>()
  const bucket = (key: string | null): Map<string, number> => {
    let m = map.get(key)
    if (!m) { m = new Map(); map.set(key, m) }
    return m
  }
  let anon = 0
  for (const e of entries) {
    if (e.isDir) continue
    const m = bucket(keyOf(e.volumeId ?? null))
    const size = Number(e.size) || 0
    if (e.physicalPath) m.set(normPhysicalPath(e.physicalPath), size)
    else m.set('\0idx:' + (e.id || String(anon++)), size)
  }
  const seen = new Set<string>()
  for (const d of dirs) {
    const dk = normPhysicalPath(d.poolDir)
    if (seen.has(dk)) continue
    seen.add(dk)
    const m = bucket(d.key)
    for (const [p, bytes] of await scanPoolDir(d.poolDir)) m.set(p, bytes)
  }
  return (volumeId) => {
    const m = map.get(keyOf(volumeId ?? null))
    if (!m) return { files: 0, bytes: 0 }
    let files = 0
    let bytes = 0
    for (const sz of m.values()) { files++; bytes += sz }
    return { files, bytes }
  }
}
