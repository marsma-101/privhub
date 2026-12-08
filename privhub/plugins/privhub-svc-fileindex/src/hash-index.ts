/**
 * 哈希倒排表的**持久化层**（蓝图 3-D §3.2）。
 *
 * 倒排表本体在内存里是 `FileIndexService.byContentHash`（哈希 → 条目 id 列表），
 * 随条目增删/搬移同步维护。这里落盘的是它的**派生快照**：
 * `data/i3-hash-index.json`，形状 `{ version, builtAt, hashes: { <sha256>: [id...] } }`。
 *
 * ## 为什么还要落盘
 *
 * 重建倒排表要**逐文件重算内容哈希**（读全库字节），几十 GB 的库是分钟级 IO。
 * 重启后若能从落盘快照恢复，就只需校验条目仍在（不重算哈希）。快照里同时记录
 * `builtAt`，管理台据此展示「倒排表建于何时」。
 *
 * ## 派生数据纪律
 *
 * 丢了能重建（`POST /index/hash/build`），所以**宽容读取**：损坏只记日志、不阻断启动，
 * 下次建表会覆盖。落盘走 `ctx.storage`（加密，与其它系统 JSON 同口径）。
 *
 * @module privhub-svc-fileindex/hash-index
 */

import { join } from 'node:path'
import { readJsonStoreLenient, assertStoreWritable, msgOf, type JsonReadable } from './json-store'

/** 侧车文件名（相对 `<dataRoot>/data`）。 */
export const HASH_INDEX_FILE = 'i3-hash-index.json'

export interface HashIndexSnapshot {
  version: number
  /** 快照生成时间（epoch 毫秒）。 */
  builtAt: number
  /** 内容哈希 → 持有该内容的条目 id 列表。 */
  hashes: Record<string, string[]>
}

interface StoreLike {
  readText(file: string): Promise<string>
  writeText(file: string, text: string): Promise<void>
}

const shapeOk = (v: unknown): boolean => {
  if (!v || typeof v !== 'object') return false
  const o = v as HashIndexSnapshot
  return !!o.hashes && typeof o.hashes === 'object'
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const dataDir = join(dataRootDir, 'data')

/**
 * 倒排表侧车的内存态 + 落盘。
 *
 * 与 `I3Tables`（name_seq/change_log/volumes/tags）同构：独立文件、独立损坏标志、
 * 节流落盘。主索引 `adopt/unadopt` 时调 `note()`/`drop()` 维护，`flush()` 落盘。
 */
export class HashIndex {
  readonly file: string
  private snapshot: HashIndexSnapshot = { version: 1, builtAt: 0, hashes: {} }
  private dirty = false
  private corrupt = false
  private timer: ReturnType<typeof setTimeout> | null = null
  /** 是否已从盘载入（区分「未载入」与「载入了空表」）。 */
  private loaded = false

  constructor(private readonly st: StoreLike, file?: string) {
    this.file = file ?? join(dataDir, HASH_INDEX_FILE)
  }

  /** 启动载入（宽容：损坏 → 空表 + 拒写，下次建表覆盖）。 */
  async load(): Promise<void> {
    this.loaded = true
    try {
      const raw = await readJsonStoreLenient<unknown>(this.st as JsonReadable, this.file, null)
      if (raw === null) return
      if (shapeOk(raw)) {
        const s = raw as HashIndexSnapshot
        const hashes: Record<string, string[]> = {}
        for (const [h, ids] of Object.entries(s.hashes)) {
          if (!/^[0-9a-f]{64}$/.test(h) || !Array.isArray(ids)) continue
          const clean = ids.filter((x): x is string => typeof x === 'string' && x !== '')
          if (clean.length > 0) hashes[h] = clean
        }
        this.snapshot = { version: 1, builtAt: Number(s.builtAt) || 0, hashes }
      }
    } catch (e) {
      this.corrupt = true
      console.error('[i3] 哈希倒排表读取失败（写入已拒绝，可重建）：' + msgOf(e))
    }
  }

  /** 是否已载入。 */
  get isLoaded(): boolean { return this.loaded }

  /** 快照摘要（管理台诊断用）。 */
  info(): { builtAt: number; totalHashes: number; loaded: boolean; corrupt: boolean } {
    return {
      builtAt: this.snapshot.builtAt,
      totalHashes: Object.keys(this.snapshot.hashes).length,
      loaded: this.loaded,
      corrupt: this.corrupt,
    }
  }

  /** 用一份完整快照整体替换（建表任务完成后调用）。 */
  replaceAll(hashes: Record<string, string[]>, builtAt = Date.now()): void {
    this.snapshot = { version: 1, builtAt, hashes }
    this.dirty = true
    this.schedule()
  }

  /**
   * 与内存态对齐：内容相同则不动（不产生无谓写盘，蓝绿待命槽也不会因此被写脏）。
   * 启动自愈与建表收尾都用它。
   */
  syncFrom(hashes: Record<string, string[]>, builtAt?: number): void {
    if (sameHashes(this.snapshot.hashes, hashes)) return
    this.replaceAll(hashes, builtAt ?? (this.snapshot.builtAt || Date.now()))
  }

  /** 登记一条：哈希 → id（幂等）。 */
  note(hash: string, id: string): void {
    const h = String(hash ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(h) || !id) return
    const arr = this.snapshot.hashes[h] ?? (this.snapshot.hashes[h] = [])
    if (!arr.includes(id)) { arr.push(id); this.dirty = true; this.schedule() }
  }

  /** 摘除一条：哈希 → id（幂等）。列表空则删桶。 */
  drop(hash: string, id: string): void {
    const h = String(hash ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(h)) return
    const arr = this.snapshot.hashes[h]
    if (!arr) return
    const i = arr.indexOf(id)
    if (i < 0) return
    arr.splice(i, 1)
    if (arr.length === 0) delete this.snapshot.hashes[h]
    this.dirty = true
    this.schedule()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush().catch((e) => console.error('[i3] 哈希倒排表落盘失败：' + msgOf(e)))
    }, 800)
    this.timer.unref?.()
  }

  /** 立即落盘。 */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (!this.dirty) return
    assertStoreWritable(!this.corrupt, this.file)
    await this.st.writeText(this.file, JSON.stringify(this.snapshot))
    this.dirty = false
  }
}

/** 两份倒排表内容是否逐项相同（键集 + 每键的 id 列表）。 */
function sameHashes(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    const x = a[k]
    const y = b[k]
    if (!y || x.length !== y.length) return false
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false
  }
  return true
}
