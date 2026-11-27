/**
 * I3 四表的**持久化层**（name_seq / change_log / meta-tags / volumes 快照）。
 *
 * 落盘走 ctx.storage（加密 JSON，D9：不能用明文 SQLite）。三份侧车表与
 * fileindex.json 主表分开存，互不阻塞：任一侧车损坏都只影响自己，
 * 主索引照常工作（蓝图的「派生数据宽容读取」纪律）。
 *
 * @module privhub-svc-fileindex/store
 */

import { join } from 'node:path'
import { readJsonStoreLenient, assertStoreWritable, msgOf, type JsonReadable } from './json-store'
import type { ChangeLogRow, NameSeqRow, VolumeRow } from './core'

/** 侧车文件名（相对 dataRoot/data）。 */
export const NAME_SEQ_FILE = 'i3-name-seq.json'
export const CHANGE_LOG_FILE = 'i3-change-log.json'
export const VOLUMES_FILE = 'i3-volumes.json'
export const TAGS_FILE = 'i3-tags.json'

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const dataDir = join(dataRootDir, 'data')

interface SeqStore { version: number; rows: NameSeqRow[] }
interface LogStore { version: number; rows: ChangeLogRow[] }
interface VolStore { version: number; rows: VolumeRow[] }
interface TagStore {
  version: number
  /** snowflake_id → tags（标签并入 files 元数据，key 用稳定 ID 而非路径，改名不丢）。 */
  byId: Record<string, string[]>
}

interface StoreLike {
  readText(file: string): Promise<string>
  writeText(file: string, text: string): Promise<void>
}

const seqShape = (v: unknown): boolean => !!v && typeof v === 'object' && Array.isArray((v as SeqStore).rows)
const logShape = (v: unknown): boolean => !!v && typeof v === 'object' && Array.isArray((v as LogStore).rows)
const volShape = (v: unknown): boolean => !!v && typeof v === 'object' && Array.isArray((v as VolStore).rows)
const tagShape = (v: unknown): boolean => !!v && typeof v === 'object' && !!(v as TagStore).byId
  && typeof (v as TagStore).byId === 'object'

/**
 * name_seq / change_log / volumes / tags 四份侧车的内存态 + 节流落盘。
 * 每张表独立 dirty 标志，损坏时只拒绝写自己（不牵连主索引）。
 */
export class I3Tables {
  readonly seqFile: string
  readonly logFile: string
  readonly volFile: string
  readonly tagFile: string

  private seq: SeqStore = { version: 1, rows: [] }
  private log: LogStore = { version: 1, rows: [] }
  private vols: VolStore = { version: 1, rows: [] }
  private tags: TagStore = { version: 1, byId: {} }

  private dirtySeq = false
  private dirtyLog = false
  private dirtyVol = false
  private dirtyTag = false
  private corruptSeq = false
  private corruptLog = false
  private corruptVol = false
  private corruptTag = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly st: StoreLike, files?: {
    seqFile?: string; logFile?: string; volFile?: string; tagFile?: string
  }) {
    this.seqFile = files?.seqFile ?? join(dataDir, NAME_SEQ_FILE)
    this.logFile = files?.logFile ?? join(dataDir, CHANGE_LOG_FILE)
    this.volFile = files?.volFile ?? join(dataDir, VOLUMES_FILE)
    this.tagFile = files?.tagFile ?? join(dataDir, TAGS_FILE)
  }

  /** 启动载入（宽容：损坏隔离 + 空表继续；写入会拒绝以防覆盖）。 */
  async load(): Promise<void> {
    await Promise.all([
      readJsonStoreLenient<SeqStore>(this.st as JsonReadable, this.seqFile, { version: 1, rows: [] })
        .then((v) => { this.seq = seqShape(v) ? v : { version: 1, rows: [] } })
        .catch((e) => { this.corruptSeq = true; console.error('[i3] name_seq 读取失败：' + msgOf(e)) }),
      readJsonStoreLenient<LogStore>(this.st as JsonReadable, this.logFile, { version: 1, rows: [] })
        .then((v) => { this.log = logShape(v) ? v : { version: 1, rows: [] } })
        .catch((e) => { this.corruptLog = true; console.error('[i3] change_log 读取失败：' + msgOf(e)) }),
      readJsonStoreLenient<VolStore>(this.st as JsonReadable, this.volFile, { version: 1, rows: [] })
        .then((v) => { this.vols = volShape(v) ? v : { version: 1, rows: [] } })
        .catch((e) => { this.corruptVol = true; console.error('[i3] volumes 读取失败：' + msgOf(e)) }),
      readJsonStoreLenient<TagStore>(this.st as JsonReadable, this.tagFile, { version: 1, byId: {} })
        .then((v) => { this.tags = tagShape(v) ? v : { version: 1, byId: {} } })
        .catch((e) => { this.corruptTag = true; console.error('[i3] tags 读取失败：' + msgOf(e)) }),
    ])
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush().catch((e) => console.error('[i3] 侧车落盘失败：' + msgOf(e)))
    }, 500)
    this.timer.unref?.()
  }

  /** 立即落盘（测试断言 / 切流前）。 */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    const jobs: Array<Promise<void>> = []
    if (this.dirtySeq) {
      jobs.push((async () => {
        assertStoreWritable(!this.corruptSeq, this.seqFile)
        await this.st.writeText(this.seqFile, JSON.stringify(this.seq))
        this.dirtySeq = false
      })())
    }
    if (this.dirtyLog) {
      jobs.push((async () => {
        assertStoreWritable(!this.corruptLog, this.logFile)
        await this.st.writeText(this.logFile, JSON.stringify(this.log))
        this.dirtyLog = false
      })())
    }
    if (this.dirtyVol) {
      jobs.push((async () => {
        assertStoreWritable(!this.corruptVol, this.volFile)
        await this.st.writeText(this.volFile, JSON.stringify(this.vols))
        this.dirtyVol = false
      })())
    }
    if (this.dirtyTag) {
      jobs.push((async () => {
        assertStoreWritable(!this.corruptTag, this.tagFile)
        await this.st.writeText(this.tagFile, JSON.stringify(this.tags))
        this.dirtyTag = false
      })())
    }
    await Promise.all(jobs)
  }

  /* ---------------- name_seq ---------------- */

  /** 取某日 last_seq（无行返回 0）。 */
  lastSeq(date: string): number {
    return this.seq.rows.find((r) => r.date === date)?.last_seq ?? 0
  }

  /**
   * 推进 last_seq 到 candidate（P2-35：登记成功才推进，失败留空洞由冲突检查兜底）。
   * 只接受 candidate > 当前值，保证单调。
   */
  advanceSeq(date: string, candidate: number): void {
    const row = this.seq.rows.find((r) => r.date === date)
    if (row) {
      if (candidate <= row.last_seq) return
      row.last_seq = candidate
    } else {
      this.seq.rows.push({ date, last_seq: candidate })
    }
    this.dirtySeq = true
    this.schedule()
  }

  /* ---------------- change_log ---------------- */

  /** 追加一条索引变更流水（append-only）。 */
  appendLog(row: ChangeLogRow): void {
    this.log.rows.push(row)
    this.dirtyLog = true
    this.schedule()
  }

  /** 查某雪花 ID 的变更流水（I4 印证 / 详情侧栏）。 */
  logsOf(snowflakeId: string): readonly ChangeLogRow[] {
    return this.log.rows.filter((r) => r.snowflake_id === snowflakeId)
  }

  /* ---------------- volumes ---------------- */

  upsertVolume(row: VolumeRow): void {
    const i = this.vols.rows.findIndex((v) => v.volume_id === row.volume_id)
    if (i >= 0) this.vols.rows[i] = row
    else this.vols.rows.push(row)
    this.dirtyVol = true
    this.schedule()
  }

  listVolumes(): readonly VolumeRow[] {
    return this.vols.rows
  }

  /* ---------------- tags（meta 标签并入 files 元数据） ---------------- */

  getTags(snowflakeId: string): string[] {
    return [...(this.tags.byId[snowflakeId] ?? [])]
  }

  setTags(snowflakeId: string, tags: string[]): void {
    const cleaned = [...new Set(tags.map((t) => String(t).trim()).filter((t) => t !== ''))]
    if (cleaned.length === 0) delete this.tags.byId[snowflakeId]
    else this.tags.byId[snowflakeId] = cleaned
    this.dirtyTag = true
    this.schedule()
  }

  allTags(): Record<string, string[]> {
    return { ...this.tags.byId }
  }
}
