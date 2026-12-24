/**
 * privhub-g20-migration —— G20 收编原子(B) + 闲时调度(C)。
 *
 * ## 边界
 *
 * 本文件是 G20-A（只读扫描）之后的扩展，**不改动 scanCandidates 的判定逻辑**。
 * 候选由 A 的 /scan 产出，经 /prepare 原样灌入本模块的状态表；本模块只做
 * "把一个候选变成一条新格式索引"的写侧原子 + 受控调度。
 *
 * ## 纪律（3-C §7.3/7.4 + 总蓝图 G20 调用清单）
 *
 * 1. **登记成功前绝不动源文件**：源删除/到期清理只发生在 I3.register 成功且
 *    状态落盘之后；默认策略是"保留"，删源必须显式配置。
 * 2. **幂等**：去重键 = md5(源原始字节) + 原路径；领到的 physicalName 在写盘前
 *    先落盘，重放复用同一名字 —— 否则崩溃重放会 allocName 两次、登记两条。
 * 3. **解密失败不中断**：单条记失败 + 原因，跳过，整批继续。旧密钥可配。
 * 4. **调度归底座纪律**：不写永不停止的 setInterval。本模块只提供"跑一批"
 *    回调（runBatch）与受控定时器链（start→tick→排下一个），每轮 1 文件、
 *    setImmediate 让出；没有待迁项即自停；pause 立即清定时器。
 * 5. **三重背压**：请求中（底座 writesInFlight + 本插件路由自记）、上传中
 *    （只读 chunk_sessions.json）、内存高（heapUsed/heapTotal，滞回）。
 * 6. **全可配**：默认 + PRIVHUB_G20_* 环境变量 + 运行时 /config（落盘）。
 *
 * @module privhub-g20-migration/migration
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, basename, extname, relative, resolve as resolvePath, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { json, readJsonBody } from '../../privhub-core/src/index'
import { msgOf } from '../../privhub-core/src/json-store'

/* ---------------- 服务最小形状（reflect 惰性探测，零 import 实现） ---------------- */

interface ApiResult<T> { ok: boolean; value?: T; error?: string; code?: string }

interface FileIndexApiLike {
  allocName(opts: { date?: string; ext?: string; isEncrypted?: boolean; diskExists?: (name: string) => boolean }): ApiResult<{ physicalName: string; candidate: number; date: string; snowflake_id: string }>
  register(input: {
    physical_name: string; volume_id: string; physical_path: string; original_name: string
    file_ext?: string; file_type?: string; mime_type?: string; size_bytes: number; md5: string
    is_encrypted?: boolean; project_id: string; logical_path: string; actor?: string
  }): ApiResult<{ snowflake_id: string }>
  resolve?(input: { physical_name?: string; snowflake_id?: string }): ApiResult<{ snowflake_id: string; physical_path: string | null; volume_id: string | null }>
  dedupCheck?(input: { md5: string; project_id: string }): ApiResult<Array<{ snowflake_id: string; logical_path: string; size_bytes: number }>>
}

interface FileIndexLike {
  api?: FileIndexApiLike
  all?(): ReadonlyArray<{ physical_name?: unknown; physicalId?: unknown; snowflake_id?: unknown; isDir?: unknown; trashed?: unknown }>
  getByPath?(project: string, virtualPath: string): unknown
  poolDir?: string
  dataFiles?: string
}

interface VolumesLike {
  roots?(): string[]
  defaultRoot?: string
  poolDirOf?(volumeId: string | null | undefined): string
  list?(): Array<{ id: string; root: string }>
}

interface CryptoLike {
  decryptAsync(bytes: Buffer, key?: Buffer | string): Promise<Buffer>
  decrypt(bytes: Buffer, key?: Buffer | string): Buffer
  isEncrypted?(bytes: Buffer): boolean
}

interface StorageLike {
  readBuffer(file: string): Promise<Buffer>
  writeBuffer(file: string, data: Buffer): Promise<void>
  isPlainPath?(file: string): boolean
}

interface LedgerLike {
  jobOpen(j: { actor?: string; action: string; target?: string; detail?: string }): Promise<string>
  jobAtom(jobId: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<unknown>
  jobClose(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
  /** 6.2（issue#13）：jobClose 失败时写一条告警流水（I4 entry），让僵尸任务可见。 */
  entry?(e: { actor?: string; action: string; target?: string; detail?: string }): Promise<unknown>
}

interface PrivhubLike {
  writesInFlight?: number
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  requireUser(req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null
}

type GuardFn = (req: IncomingMessage, res: ServerResponse) => { username: string; role: string } | null

function svcOf<T>(ctx: Context, key: string): T | null {
  try {
    const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
    return (r?.get?.(key, false) as T | undefined) ?? null
  } catch { return null }
}

/* ---------------- 配置（默认值 = 主人未逐项拍板时的"能测不丢数据"默认） ---------------- */

export type SourcePolicy = 'keep' | 'delete' | 'keepNDays'

export interface MigrationConfig {
  /** 老文件归属项目（扫描无法可靠还原项目 → 默认"公共"，可改）。 */
  defaultProject: string
  /** 源处置：默认保留；delete / keepNDays 需显式开启。 */
  sourcePolicy: SourcePolicy
  /** keepNDays 的保留天数（=migratedAt + N 天后再清源）。 */
  keepDays: number
  /** 老密文密钥字符串（I6 按 sha256 派生）；undefined/空 = 用项目当前密钥。 */
  legacyKey?: string
  /** F2-01：老库 secret.key【文件路径】——解密时读 32 字节原始二进制作 key（不 sha256）。
   *  与 legacyKey 互斥：本字段优先（蓝图 3-C §7.6）。存路径而非 Buffer，避免落盘 JSON 后
   *  Buffer 反序列化成普通对象导致重启后解不开。configFromEnv 与运行时 /config 都支持。 */
  legacyKeyFile?: string
  /** 兼容式（不依赖主人确认"是否同一把"）：多把老密钥，按顺序试解直到成功。
   *  每项可为 32 字节 secret.key 文件路径或字符串密钥；单把 legacyKeyFile / legacyKey 仍保留且优先。
   *  空数组 = 未配置老密钥 → 用 I6 当前密钥（无密钥场景）。ENV: PRIVHUB_G20_LEGACY_KEYS。 */
  legacyKeys?: string[]
  /** 兼容式（不依赖主人给老库根路径）：额外扫描根。老库可能在其它机器/未登记为卷的挂载点，
   *  运维在此列出即可；扫描时与"已配置卷根 + 文件库根"一起兜底遍历（同 bp-data §8.3 范式）。
   *  空数组 = 只扫已配置卷根 + 文件库根。ENV: PRIVHUB_G20_SCAN_ROOTS。 */
  extraRoots?: string[]
  /** 启动后是否自动进入闲时调度（默认手动 start）。 */
  autoStart: boolean
  /** 每批间隔（ms）。 */
  intervalMs: number
  /** 单文件明文上限（字节），超限记失败跳过（蓝图 64MB，超过分片迁）。 */
  maxFileBytes: number
  /** 内存高阈值（heapUsed/heapTotal）→ 暂停（蓝图 ≥80%，降至 ≤70% 恢复）。 */
  memHigh: number
  /** 内存恢复阈值（滞回，必须 <= memHigh）。 */
  memLow: number
  /** 前台 P95 较空闲基线升高比例（≥50% 触发）。 */
  p95RatioHigh: number
  /** 前台 P95 绝对阈值（>500ms 触发）。 */
  p95AbsHighMs: number
  /** 前台 P95 持续触发时长（10 秒）。 */
  p95SustainMs: number
  /** 恢复统一防抖（30 秒）。 */
  resumeDebounceMs: number
  /** chunk_sessions 中"活跃上传"的时间窗（ms）；超时会话不算活跃。 */
  uploadActiveMs: number
  /** 单条最大重试次数（失败清单可逐条重试，exec 自动重试不计入手动）。 */
  maxRetries: number
  /** execute all 的默认批量上限。 */
  batchLimit: number
}

const DEFAULT_CONFIG: MigrationConfig = {
  /* lead G20-BC 裁决①：默认项目 = privhub（不是"公共"）；PRIVHUB_G20_PROJECT 可改。 */
  defaultProject: 'privhub',
  sourcePolicy: 'keep',
  keepDays: 30,
  legacyKeys: [],
  extraRoots: [],
  autoStart: false,
  intervalMs: 200,
  maxFileBytes: 64 * 1024 * 1024,
  memHigh: 0.80,
  memLow: 0.70,
  p95RatioHigh: 0.5,
  p95AbsHighMs: 500,
  p95SustainMs: 10000,
  resumeDebounceMs: 30000,
  uploadActiveMs: 5 * 60 * 1000,
  maxRetries: 3,
  batchLimit: 1,
}

/**
 * 解析"可配置清单"环境变量：JSON 数组优先，否则按逗号/分号/换行分隔。
 * 运维在生产侧填多少个根/多少把密钥都行，程序不假设具体值、也不需要主人先给。
 */
function parseListEnv(raw?: string): string[] {
  if (!raw) return []
  const t = raw.trim()
  if (!t) return []
  if (t.startsWith('[')) {
    try {
      const parsed = JSON.parse(t)
      if (Array.isArray(parsed)) return parsed.map(String).map((s) => s.trim()).filter(Boolean)
    } catch { /* 不是合法 JSON 数组 → 回落分隔符解析 */ }
  }
  return t.split(/[,;\r\n]+/).map((s) => s.trim()).filter(Boolean)
}

/** 扫描侧独立取额外根（index.ts 的 scanCandidates 在未走 engine.config 时也能兼容式发现）。 */
export function parseScanRootsEnv(): string[] {
  return parseListEnv(process.env.PRIVHUB_G20_SCAN_ROOTS)
}

function configFromEnv(base: MigrationConfig): MigrationConfig {
  const c = { ...base }
  const s = (k: string): string | undefined => {
    const v = process.env[k]
    return v !== undefined && String(v).trim() !== '' ? String(v).trim() : undefined
  }
  const n = (k: string, d: number, min = 0): number => {
    const v = Number(s(k))
    return Number.isFinite(v) && v >= min ? v : d
  }
  const p = s('PRIVHUB_G20_SOURCE_POLICY')
  if (p === 'keep' || p === 'delete' || p === 'keepNDays') c.sourcePolicy = p
  /* lead 裁决①指定名 PRIVHUB_G20_PROJECT；旧名 PRIVHUB_G20_DEFAULT_PROJECT 兼容回退。 */
  const proj = s('PRIVHUB_G20_PROJECT') ?? s('PRIVHUB_G20_DEFAULT_PROJECT'); if (proj) c.defaultProject = proj
  /* F2-01：PRIVHUB_G20_LEGACY_KEY 支持「老库 secret.key 文件路径」——
   * 值指向存在的 32 字节二进制文件时记入 legacyKeyFile（解密时读原始字节，不 sha256，
   * 见蓝图 3-C §7.6）；否则按字符串密钥处理（I6 仍 sha256 派生）。 */
  const key = s('PRIVHUB_G20_LEGACY_KEY')
  if (key) {
    if (isLegacyKeyFile(key)) c.legacyKeyFile = key
    else c.legacyKey = key
  }
  /* 兼容式：多把老密钥 + 额外扫描根，生产侧自己配、程序逐个适配，无需主人给具体值。 */
  c.legacyKeys = parseListEnv(s('PRIVHUB_G20_LEGACY_KEYS'))
  c.extraRoots = parseListEnv(s('PRIVHUB_G20_SCAN_ROOTS'))
  c.keepDays = n('PRIVHUB_G20_KEEP_DAYS', c.keepDays, 1)
  c.autoStart = ['1', 'true', 'yes'].includes((s('PRIVHUB_G20_AUTO_START') ?? '').toLowerCase())
  c.intervalMs = n('PRIVHUB_G20_INTERVAL_MS', c.intervalMs, 1)
  c.maxFileBytes = n('PRIVHUB_G20_MAX_FILE_BYTES', c.maxFileBytes, 1)
  c.memHigh = n('PRIVHUB_G20_MEM_HIGH', c.memHigh, 0.01)
  c.memLow = n('PRIVHUB_G20_MEM_LOW', c.memLow, 0.01)
  if (c.memLow > c.memHigh) c.memLow = c.memHigh
  c.uploadActiveMs = n('PRIVHUB_G20_UPLOAD_ACTIVE_MS', c.uploadActiveMs, 1)
  c.maxRetries = n('PRIVHUB_G20_MAX_RETRIES', c.maxRetries, 0)
  c.batchLimit = n('PRIVHUB_G20_BATCH_LIMIT', c.batchLimit, 1)
  c.p95RatioHigh = n('PRIVHUB_G20_P95_RATIO_HIGH', c.p95RatioHigh, 0)
  c.p95AbsHighMs = n('PRIVHUB_G20_P95_ABS_HIGH_MS', c.p95AbsHighMs, 1)
  c.p95SustainMs = n('PRIVHUB_G20_P95_SUSTAIN_MS', c.p95SustainMs, 1)
  c.resumeDebounceMs = n('PRIVHUB_G20_RESUME_DEBOUNCE_MS', c.resumeDebounceMs, 0)
  return c
}

/* ---------------- 持久化 state ---------------- */

export type EntryStatus = 'pending' | 'prepared' | 'written' | 'done' | 'failed'

export interface MigrationEntry {
  /** 短序号（给人操作用）。 */
  seq: number
  /** 去重键 = md5(源原始字节) + '|' + 原路径（resolve 后）。 */
  key: string
  sourcePath: string
  sourceName: string
  classes: string[]
  size: number
  /** 源原始字节 md5（幂等键的一部分）。 */
  sourceMd5: string
  /** 解密后内容 md5（写 I3 用，用于内容查重）。 */
  contentMd5?: string
  project: string
  logicalPath: string
  /** 归属来源（G20-ATTACH-01 / 3-C §7.3.1）：project=系统项目 / personal=个人私有空间 / internal=内部目录兜底 / unknown=查不到归属走默认项目。 */
  attribution?: 'project' | 'personal' | 'internal' | 'unknown'
  /** personal 归属的账号（含退休映射）；其它类别为空。 */
  owner?: string
  /** unknown/internal 的告警原因（落入 state，供状态路由查看）。 */
  locationWarning?: string
  status: EntryStatus
  retries: number
  lastError?: string
  /** 领到的物理名 —— 写盘前先落盘，崩溃重放复用。 */
  physicalName?: string
  /** 阶段一与物理名同源领出的雪花 ID；阶段二登记成功才正式生效（3A §二）。 */
  candidateSnowflake?: string
  snowflakeId?: string
  jobId?: string
  /** 到期清源时间（keepNDays 用；仅在登记成功后才设置）。 */
  disposeAt?: number
  sourceDisposed?: boolean
  createdAt: number
  updatedAt: number
  migratedAt?: number
}

export interface MigrationState {
  version: 1
  nextSeq: number
  entries: MigrationEntry[]
  updatedAt: number
}

function emptyState(): MigrationState {
  return { version: 1, nextSeq: 1, entries: [], updatedAt: Date.now() }
}

/* ---------------- 工具 ---------------- */

const PHENC1_MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
function isPhenc1(b: Buffer): boolean {
  return b.length >= PHENC1_MAGIC.length && b.subarray(0, PHENC1_MAGIC.length).equals(PHENC1_MAGIC)
}
/** F2-01：判断老密钥配置值是否是「老库 secret.key 文件路径」——
 * 存在的 32 字节二进制文件（老库 secret.key 原始 32B，不 sha256，blueprint 3-C §7.6）。 */
function isLegacyKeyFile(v: string): boolean {
  try { return existsSync(v) && readFileSync(v).length === 32 } catch { return false }
}
/** 把一条老密钥配置值解析成 I6 可接受的 key 入参：
 * 指向存在的文件 → 读 32 字节原始 Buffer（不 sha256）；否则按字符串密钥（I6 sha256 派生）。 */
function keySpecToKey(spec: string): Buffer | string {
  if (existsSync(spec)) {
    const buf = readFileSync(spec)
    if (buf.length !== 32) throw new Error('老密钥文件长度不是 32 字节：' + spec)
    return buf
  }
  return spec
}

/** 兼容式：把当前配置的【所有】老密钥解析成 I6 可接受的 key 入参列表。
 * 顺序：单把 legacyKeyFile → legacyKey（保留原优先级）→ legacyKeys[]；去重。
 * 返回空数组 = 未配置老密钥 → 调用方回落到 I6 当前密钥（无密钥场景，明文/同密钥老密文照常迁）。
 * 生产侧有多少把就配多少把，程序逐个试解，不写死一把、也不要求主人确认"是否同一把"。 */
function legacyKeySpecsOf(cfg: MigrationConfig): Array<Buffer | string> {
  const out: Array<Buffer | string> = []
  const seen = new Set<string>()
  const push = (k: Buffer | string): void => {
    const id = Buffer.isBuffer(k) ? 'b:' + k.toString('hex') : 's:' + k
    if (seen.has(id)) return
    seen.add(id)
    out.push(k)
  }
  if (cfg.legacyKeyFile) {
    let buf: Buffer
    try { buf = readFileSync(cfg.legacyKeyFile) } catch (e) { throw new Error('读取老密钥文件失败：' + msgOf(e)) }
    if (buf.length !== 32) throw new Error('老密钥文件长度不是 32 字节：' + cfg.legacyKeyFile)
    push(buf)
  }
  if (cfg.legacyKey) push(cfg.legacyKey)
  for (const spec of cfg.legacyKeys ?? []) {
    if (typeof spec !== 'string') continue
    const t = spec.trim()
    if (t) push(keySpecToKey(t))
  }
  return out
}

function md5Of(b: Buffer): string { return createHash('md5').update(b).digest('hex') }
function yieldToLoop(): Promise<void> { return new Promise((r) => setImmediate(r)) }
function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : def
}

/** 归属判定所需的系统数据（3-C §7.3.1）：项目列表来自 core.allProjects()，
 * 个人文件夹来自 core.isPersonalDir/ownerOfPersonalDir（内部已含 retiredPersonalDirs），
 * 不靠文件夹名猜。取不到服务时 only-default + 告警，不擅自建项目/删文件夹。 */
interface LocationContext {
  projects: Set<string>
  isPersonalDir?: (name: string) => boolean
  ownerOfPersonalDir?: (name: string) => string | null
}

export interface DerivedLocation {
  project: string
  logicalPath: string
  attribution: 'project' | 'personal' | 'internal' | 'unknown'
  owner?: string
  warning?: string
}

/**
 * 候选 → 归属项目 / 项目内显示位置（3-C §7.3.1，2026-11-28 主人定案）。
 *
 * - 老布局 `data-files/<顶层文件夹>/<子目录>/<文件>`：顶层=归属，剩下整段=logical_path。
 * - 顶层是系统项目 → project=顶层；个人文件夹 → project=顶层（I3 用目录名标识私有空间，
 *   读侧靠 isPersonalDir/ownerOfPersonalDir 判归属，不能换成账号名）；
 * - 顶层是 `.pool` 等内部目录 → 可配默认项目 + 文件名（现状兜底，AT-07）；
 * - 顶层查不到归属 → 可配默认项目 + 告警；logical_path 保留完整相对路径（含顶层），
 *   避免不同顶层目录的文件在默认项目里路径撞车，也保留原始信息供人工判断（不建项目、不删目录）。
 */
function deriveLocation(
  candidateLike: { path: string; root: string; name: string },
  defaultProject: string,
  loc: LocationContext,
): DerivedLocation {
  const rel = relative(candidateLike.root, candidateLike.path).replace(/\\/g, '/')
  const parts = rel.split('/').filter((s) => s !== '' && s !== '.')
  const top = parts[0] ?? ''
  const rest = parts.slice(1)

  if (top === '' || top.startsWith('.')) {
    return {
      project: defaultProject,
      logicalPath: '/' + basename(candidateLike.name),
      attribution: 'internal',
      warning: top ? `内部目录「${top}」按默认项目「${defaultProject}」兜底` : `扫描根下的散文件按默认项目「${defaultProject}」兜底`,
    }
  }

  if (loc.isPersonalDir?.(top)) {
    return {
      project: top,
      logicalPath: '/' + rest.join('/'),
      attribution: 'personal',
      owner: loc.ownerOfPersonalDir?.(top) ?? undefined,
    }
  }

  if (loc.projects.has(top)) {
    return { project: top, logicalPath: '/' + rest.join('/'), attribution: 'project' }
  }

  return {
    project: defaultProject,
    logicalPath: '/' + parts.join('/'),
    attribution: 'unknown',
    warning: `顶层文件夹「${top}」在项目列表与个人空间登记中均无归属，按默认项目「${defaultProject}」收编；未建项目、未删目录`,
  }
}

/** 从 ctx.privhub（core 兼容层）取归属判定所需的系统数据，全程只读。 */
async function locationContextOf(ctx: Context): Promise<LocationContext> {
  const ph = svcOf<{
    allProjects?: () => Promise<string[]>
    isPersonalDir?: (name: string) => boolean
    ownerOfPersonalDir?: (name: string) => string | null
  }>(ctx, 'privhub')
  let projects: string[] = []
  try { projects = (await ph?.allProjects?.()) ?? [] } catch { projects = [] }
  return {
    projects: new Set(projects.map((p) => String(p).trim()).filter(Boolean)),
    isPersonalDir: typeof ph?.isPersonalDir === 'function' ? (n) => ph.isPersonalDir!(n) : undefined,
    ownerOfPersonalDir: typeof ph?.ownerOfPersonalDir === 'function' ? (n) => ph.ownerOfPersonalDir!(n) : undefined,
  }
}

/* ---------------- 引擎 ---------------- */

export interface MigrateResult {
  ok: boolean
  seq?: number
  key?: string
  idempotent?: boolean
  skipped?: boolean
  physicalName?: string
  snowflakeId?: string
  error?: string
  detail?: string
}

export interface BackpressureInfo {
  paused: boolean
  reasons: string[]
  metrics: {
    activeRequests: number
    activeUploads: number
    heapRatio: number
    memHysteresis: boolean
    frontP95Ms: number | null
    frontBaselineP95Ms: number
    p95High: boolean
    resumeDebounceMs: number
  }
}

export interface StatusSnapshot {
  ok: true
  scheduler: 'idle' | 'running' | 'paused' | 'backpressured'
  active: boolean
  paused: boolean
  pausedBy: 'manual' | 'backpressure' | ''
  backpressure: BackpressureInfo
  progress: { done: number; failed: number; pending: number; total: number }
  config: MigrationConfig
  persistence: 'file'
  stateFile: string
  initError: string | null
  lastTickAt: number
  migratedTotal: number
}

export class MigrationEngine {
  private readonly ctx: Context
  private readonly stateFile: string
  private readonly configFile: string
  private readonly chunkFile: string
  private cfg: MigrationConfig
  private state: MigrationState = emptyState()
  private writeChain: Promise<unknown> = Promise.resolve()

  /* 调度器状态 */
  private active = false
  private paused = false
  private pausedBy: 'manual' | 'backpressure' | '' = ''
  private running = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastTickAt = 0
  private migratedTotal = 0
  private memHysteresis = false
  private p95HighSince = 0
  private resumeReadyAt = 0
  /** 本插件迁移 API 活跃数（进入 +1 / 结束 -1），与底座 writesInFlight  together 判"请求中"。 */
  private apiInFlight = 0
  /** 装载错误（如状态文件损坏）：status/路由会显式回显，不静默当空数据。 */
  private initError: string | null = null
  /** 配置/状态装载完成信号：所有写路由先 await，避免装配期竞态读到空 state。 */
  readonly ready: Promise<void>

  constructor(ctx: Context) {
    this.ctx = ctx
    const dataRoot = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
    this.stateFile = join(dataRoot, 'data', 'migration-state.json')
    this.configFile = join(dataRoot, 'data', 'migration-config.json')
    this.chunkFile = join(dataRoot, 'data', 'chunk_sessions.json')
    this.cfg = configFromEnv(DEFAULT_CONFIG)
    this.ready = this.init().catch((e) => {
      this.initError = msgOf(e)
      console.error('[g20-migration] 状态装载失败：' + this.initError)
      /* 不 rethrow：避免无人 await 时变成 unhandled rejection 拖垮进程；错误经 status/路由回显。 */
    })
  }

  /** 启动载入配置与状态（系统 JSON 损坏 → 明确报错，不静默当空数据）。 */
  async init(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.configFile, 'utf8')) as Partial<MigrationConfig>
      this.cfg = { ...this.cfg, ...(raw && typeof raw === 'object' ? raw : {}) }
    } catch { /* 配置文件不存在 = 用默认值，不是损坏 */ }
    try {
      const raw = JSON.parse(await readFile(this.stateFile, 'utf8')) as MigrationState
      if (raw && raw.version === 1 && Array.isArray(raw.entries)) {
        this.state = { version: 1, nextSeq: Number(raw.nextSeq) || raw.entries.length + 1, entries: raw.entries, updatedAt: raw.updatedAt || Date.now() }
      }
    } catch {
      /* 状态文件损坏：绝不静默覆盖 —— 保留现场并抛错，由运维判断（与 D4 口径一致）。 */
      if (existsSync(this.stateFile)) throw new Error('G20 状态文件损坏，已停止装载以免覆盖可救回的数据：' + this.stateFile)
    }
    if (this.cfg.autoStart) this.start()
  }

  /* ---------- 配置 / 状态读取 ---------- */

  getConfig(): MigrationConfig { return { ...this.cfg } }

  async updateConfig(patch: Partial<MigrationConfig>): Promise<MigrationConfig> {
    const next: MigrationConfig = { ...this.cfg }
    for (const k of Object.keys(patch) as Array<keyof MigrationConfig>) {
      const v = patch[k]
      if (v === undefined) continue
      ;(next as unknown as Record<string, unknown>)[k] = v
    }
    if (next.memLow > next.memHigh) next.memLow = next.memHigh
    if (next.sourcePolicy !== 'keep' && next.sourcePolicy !== 'delete' && next.sourcePolicy !== 'keepNDays') next.sourcePolicy = this.cfg.sourcePolicy
    this.cfg = next
    await this.persistConfig()
    return this.getConfig()
  }

  getState(): MigrationState { return this.state }

  status(): StatusSnapshot {
    const bp = this.backpressure()
    const counts = { done: 0, failed: 0, pending: 0, total: this.state.entries.length }
    for (const e of this.state.entries) {
      if (e.status === 'done') counts.done++
      else if (e.status === 'failed') counts.failed++
      else counts.pending++
    }
    let mode: StatusSnapshot['scheduler'] = 'idle'
    if (this.paused) mode = 'paused'
    else if (bp.paused) mode = 'backpressured'
    else if (this.active) mode = 'running'
    return {
      ok: true,
      scheduler: mode,
      active: this.active && !this.paused,
      paused: this.paused,
      pausedBy: this.pausedBy,
      backpressure: bp,
      progress: counts,
      config: this.getConfig(),
      persistence: 'file',
      stateFile: this.stateFile,
      initError: this.initError,
      lastTickAt: this.lastTickAt,
      migratedTotal: this.migratedTotal,
    }
  }

  /* ---------- 候选灌入（复用 A 的扫描结果，不另造判定） ---------- */

  async ingestCandidates(list: Array<{ path: string; name: string; classes: string[]; root: string; size: number }>): Promise<{ added: number; duplicate: number; skipped: Array<{ path: string; reason: string }>; total: number; warnings: string[] }> {
    let added = 0, duplicate = 0
    const warnings: string[] = []
    const skipped: Array<{ path: string; reason: string }> = []
    const known = new Set(this.state.entries.map((e) => e.key))
    /* 归属判定用系统数据（项目列表 + 用户表），一次 ingest 取一次，不靠文件夹名猜。 */
    const locCtx = await locationContextOf(this.ctx)
    for (const c of list) {
      let sourceMd5 = ''
      /* G20-ATTACH-01 复核：读不到候选绝不静默跳过——回显原因（HTTP/日志），整批继续。 */
      try { sourceMd5 = md5Of(await readFile(c.path)) } catch (e) {
        /* PowerShell 5.1 的 Invoke-RestMethod 直接传字符串 body 会把中文写成 '?'（系统 ANSI 码页），
         * 路径中的 '?' 因此读不到。给出明确提示，别让人以为是文件丢了。 */
        const hint = String(c?.path ?? '').includes('?')
          ? '；路径含 ?，疑似客户端未用 UTF-8 发送 JSON（PowerShell 5.1 请用 -Body ([Text.Encoding]::UTF8.GetBytes($json))）'
          : ''
        const reason = '读取候选文件失败：' + msgOf(e) + hint
        skipped.push({ path: String(c?.path ?? ''), reason })
        warnings.push(reason)
        console.warn('[g20-migration] ' + reason + ' path=' + String(c?.path ?? ''))
        continue
      }
      const key = sourceMd5 + '|' + resolvePath(c.path)
      if (known.has(key)) { duplicate++; continue }
      const loc = deriveLocation(c, this.cfg.defaultProject, locCtx)
      if (loc.warning) warnings.push(loc.warning)
      this.state.entries.push({
        seq: this.state.nextSeq++, key,
        sourcePath: resolvePath(c.path), sourceName: c.name,
        classes: [...c.classes], size: c.size, sourceMd5,
        project: loc.project, logicalPath: loc.logicalPath,
        attribution: loc.attribution,
        ...(loc.owner ? { owner: loc.owner } : {}),
        ...(loc.warning ? { locationWarning: loc.warning } : {}),
        status: 'pending', retries: 0,
        createdAt: Date.now(), updatedAt: Date.now(),
      })
      known.add(key)
      added++
    }
    await this.persist()
    return { added, duplicate, skipped, total: this.state.entries.length, warnings }
  }

  /* ---------- 执行（B-01/B-02/B-03） ---------- */

  /** 手动执行：单个（seq/key/sourcePath）或批量（all）。 */
  async execute(input: { id?: number; key?: string; sourcePath?: string; all?: boolean; limit?: number; actor?: string }): Promise<{ ok: boolean; results: MigrateResult[]; error?: string; detail?: string; warning?: string }> {
    const actor = String(input.actor ?? 'system')
    const targets = this.resolveTargets(input)
    if (targets.length === 0) return { ok: true, results: [], detail: '没有待迁项（先 /scan → /prepare）' }
    /* F2-03 预检：本批有 PHENC1 候选时，先用老密钥试解一个文件头；
     * 失败则整批告警（HTTP 回显 warning + 服务端日志），但【不中断】——
     * 每条仍按既有 MigrateResult 失败跳过，不阻塞其它（明文/已解）条目。 */
    let preflightWarning: string | undefined
    try {
      for (const t of targets) {
        let bytes: Buffer
        try { bytes = readFileSync(t.sourcePath) } catch { continue }
        if (!isPhenc1(bytes)) continue
        const crypto = svcOf<CryptoLike>(this.ctx, 'crypto')
        if (!crypto || typeof crypto.decryptAsync !== 'function') {
          preflightWarning = '老密钥预检跳过：I6 解密服务未就绪，PHENC1 条目将逐条失败'
        } else {
          /* 用完整密文试解（GCM 需完整 tag，不能只喂头 64 字节）：逐把试，任一把成功即密钥可用。
           * 不写死一把、不要求主人确认"是否同一把"——未配置时回落 I6 当前密钥。 */
          const keys = legacyKeySpecsOf(this.cfg)
          let okKey = false
          for (const k of (keys.length ? keys : [undefined])) {
            try { await crypto.decryptAsync(bytes, k); okKey = true; break } catch { /* 试下一把 */ }
          }
          if (!okKey) {
            preflightWarning = '老密钥预检：已尝试 ' + keys.length + ' 把配置密钥'
              + (keys.length ? '' : '（未配置，用 I6 当前密钥）')
              + '均无法解开本批 PHENC1 密文；明文条目继续、密文条目逐条记失败。'
              + '可通过 /config 的 legacyKeys 增补密钥后对失败条目 retry，无需停机。'
          }
        }
        if (preflightWarning) console.warn('[g20-migration] ' + preflightWarning)
        break
      }
    } catch { /* 预检本身失败不影响主流程（主流程逐条记账） */ }
    const results: MigrateResult[] = []
    for (const e of targets) {
      const r = await this.migrateEntry(e, actor)
      results.push(r)
      /* 失败不中断整批（B-05）：继续下一个。 */
      await yieldToLoop()
    }
    await this.persist()
    return { ok: true, ...(preflightWarning ? { warning: preflightWarning } : {}), results }
  }

  /** 失败清单逐条重试（B-05）：保留 physicalName 以便重放复用，不产生第二条索引。 */
  async retry(input: { id?: number; key?: string; allFailed?: boolean; actor?: string }): Promise<{ ok: boolean; results: MigrateResult[] }> {
    const actor = String(input.actor ?? 'system')
    const targets = this.state.entries.filter((e) => {
      if (e.status !== 'failed') return false
      if (input.allFailed) return true
      if (input.id !== undefined && e.seq === Number(input.id)) return true
      if (input.key && e.key === input.key) return true
      return false
    })
    const results: MigrateResult[] = []
    for (const e of targets) {
      e.status = 'pending'
      e.retries++
      e.lastError = undefined
      /* 上一轮失败时 job 已 close(failed)；重开一条 I4 job，避免 jobAtom 打到终态任务被拒。 */
      e.jobId = undefined
      e.updatedAt = Date.now()
      results.push(await this.migrateEntry(e, actor))
      await yieldToLoop()
    }
    await this.persist()
    return { ok: true, results }
  }

  private resolveTargets(input: { id?: number; key?: string; sourcePath?: string; all?: boolean; limit?: number }): MigrationEntry[] {
    if (input.id !== undefined) {
      const e = this.state.entries.find((x) => x.seq === Number(input.id))
      return e ? [e] : []
    }
    if (input.key) {
      const e = this.state.entries.find((x) => x.key === input.key)
      return e ? [e] : []
    }
    if (input.sourcePath) {
      const abs = resolvePath(input.sourcePath)
      const e = this.state.entries.find((x) => x.sourcePath === abs)
      return e ? [e] : []
    }
    const limit = clampInt(input.limit, this.cfg.batchLimit, 1, 1000)
    return this.state.entries.filter((e) => e.status === 'pending' || e.status === 'prepared' || e.status === 'written').slice(0, input.all ? limit : 1)
  }

  /**
   * 单文件收编原子（B-01）。步骤：
   *   prep(allocName+落盘) → read+decrypt → write(J1) → register(I3) → persist → 源处置 → I4 jobClose
   * 登记成功前绝不动源文件；崩溃重放复用已落盘的 physicalName。
   */
  private async migrateEntry(e: MigrationEntry, actor: string): Promise<MigrateResult> {
    if (e.status === 'done') {
      return { ok: true, seq: e.seq, key: e.key, idempotent: true, physicalName: e.physicalName, snowflakeId: e.snowflakeId, detail: '已迁移，幂等跳过' }
    }

    const fi = svcOf<FileIndexLike>(this.ctx, 'fileindex')
    const api = fi?.api
    const storage = svcOf<StorageLike>(this.ctx, 'storage')
    const crypto = svcOf<CryptoLike>(this.ctx, 'crypto')
    const vols = svcOf<VolumesLike>(this.ctx, 'volumes')
    const ledger = svcOf<LedgerLike>(this.ctx, 'ledger') ?? svcOf<LedgerLike>(this.ctx, 'audit')

    if (!api || typeof api.allocName !== 'function' || typeof api.register !== 'function') {
      return this.fail(e, 'I3 索引服务未就绪（allocName/register 不可用）', undefined)
    }
    if (!storage || typeof storage.readBuffer !== 'function' || typeof storage.writeBuffer !== 'function') {
      return this.fail(e, 'J1 存储服务未就绪（readBuffer/writeBuffer 不可用）', undefined)
    }

    /* ① I4 开总记录（记账失败不阻断业务，与各插件口径一致）。 */
    if (!e.jobId && ledger?.jobOpen) {
      try { e.jobId = await ledger.jobOpen({ actor, action: 'g20:migrate', target: e.sourcePath }) }
      catch (err) {
        /* 6.2（issue#13）：jobOpen 失败不再无声置空——结构化日志 + I4 告警，避免留下无收口孤儿。 */
        e.jobId = undefined
        const detail = 'g20:jobOpen 失败（本条迁移无账本跟踪）: ' + e.sourcePath + ' → ' + msgOf(err)
        console.warn('[g20] ' + detail)
        try { await ledger.entry?.({ actor, action: 'g20:job-open-failed', target: e.sourcePath, detail }) } catch { /* 告警不可阻断业务 */ }
      }
    }
    const atom = async (action: string, target: string, status: 'ok' | 'fail' = 'ok', error?: string): Promise<void> => {
      if (!ledger?.jobAtom || !e.jobId) return
      try { await ledger.jobAtom(e.jobId, { action, target, status, ...(error ? { error } : {}) }) } catch { /* 记账不阻断 */ }
    }
    /* 6.2（issue#13）· 蓝图 §6.2：jobClose 失败不得静默吞掉。统一收口helper：
     * 结构化日志（console.warn）+ I4 entry() 告警，让运维能发现残留 running 任务。 */
    const closeJob = async (st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<void> => {
      if (!ledger?.jobClose || !e.jobId) return
      try {
        await ledger.jobClose(e.jobId, st)
      } catch (err) {
        const detail = 'g20:jobClose 失败（任务可能残留 running）: ' + e.jobId + ' ' + JSON.stringify(st) + ' → ' + msgOf(err)
        console.warn('[g20] ' + detail)
        try { await ledger.entry?.({ actor, action: 'g20:job-close-failed', target: e.jobId, detail }) } catch { /* 告警不可阻断业务 */ }
      }
    }

    try {
      /* ② 领名：先落盘再写盘（崩溃重放复用）。 */
      const poolDir = vols?.poolDirOf ? vols.poolDirOf(undefined) : (fi?.poolDir ?? join(process.env.PRIVHUB_DATA_FILES?.trim() || join(process.env.PRIVHUB_DATA_ROOT?.trim() || process.cwd(), 'data-files'), '.pool'))
      if (!e.physicalName) {
        const ext = extname(e.sourceName).replace(/^\.+/, '')
        const alloc = api.allocName({ ext, isEncrypted: false, diskExists: (name) => existsSync(join(poolDir, name)) })
        if (!alloc.ok || !alloc.value?.physicalName) throw new Error('I3.allocName 失败：' + (alloc.error ?? '未知'))
        e.physicalName = alloc.value.physicalName
        e.candidateSnowflake = alloc.value.snowflake_id
        e.status = 'prepared'
        e.updatedAt = Date.now()
        await this.persist() // 先落盘，再动任何字节
      }
      await atom('alloc-name', e.physicalName)

      /* ③ 崩溃重放守卫：仅当"目标物理字节确实在盘上"且"该物理名已登记"才收敛为 done。
       * 不能只凭索引里有同 md5 条目就认作已迁 —— 那样会把"曾经迁过但字节被清掉"的旧条目
       * 误判成已完成，跳过写盘，结果索引有条目而盘上无字节（悬空索引）。 */
      const targetExists = existsSync(join(poolDir, e.physicalName))
      const existing = targetExists ? this.findRegistered(e) : null
      if (existing && targetExists) {
        e.status = 'done'; e.snowflakeId = existing; e.migratedAt = Date.now(); e.updatedAt = Date.now()
        await atom('register-replay', existing)
        await closeJob({ status: 'done' }) // 6.2：收口失败写日志+告警，不再空吞
        await this.persist()
        this.migratedTotal++
        return { ok: true, seq: e.seq, key: e.key, idempotent: true, physicalName: e.physicalName, snowflakeId: existing }
      }

      /* ④ 读源（原始字节自己读：J1.readBuffer 会用当前密钥自动解密，旧密钥密文会直接抛，
       *    无法做到"记失败+跳过"；写侧仍走 J1.writeBuffer，见交付说明"没采用的方案"）。 */
      const raw = await readFile(e.sourcePath)
      if (raw.length > this.cfg.maxFileBytes) throw new Error('文件超过单文件上限 ' + this.cfg.maxFileBytes + ' 字节（实际 ' + raw.length + '）')
      await atom('read-source', e.sourcePath)

      /* ⑤ I6 解密（PHENC1 头才解；密钥不对 → 抛错 → 本条失败跳过，不中断整批）。 */
      let plain: Buffer = raw
      if (isPhenc1(raw)) {
        if (!crypto || typeof crypto.decryptAsync !== 'function') throw new Error('I6 解密服务未就绪，无法处理 PHENC1 密文')
        /* 兼容式：逐把试解；未配置任何老密钥时用 I6 当前密钥（无密钥场景）。
         * 无 PHENC1 头的数据在上面保持明文透传（兼容更老的数据，蓝图 3-C §6.7）。 */
        const keys = legacyKeySpecsOf(this.cfg)
        let decrypted: Buffer | null = null
        let lastErr: unknown
        for (const k of (keys.length ? keys : [undefined])) {
          try { decrypted = await crypto.decryptAsync(raw, k); break } catch (e) { lastErr = e }
        }
        if (!decrypted) {
          throw new Error('解密失败：已尝试 ' + keys.length + ' 把老密钥'
            + (keys.length ? '' : '（未配置，用 I6 当前密钥）') + '均不匹配'
            + (lastErr ? '：' + msgOf(lastErr) : ''))
        }
        plain = decrypted
      }
      e.contentMd5 = md5Of(plain)
      await atom('decrypt', e.sourcePath)

      /* ⑥ J1 落平铺池（写明文，池在明文前缀内 → nginx 可直读；加密模式由 J1 按路径策略决定）。 */
      const volId = ''
      const targetPath = join(poolDir, e.physicalName)
      if (!existsSync(targetPath)) {
        await storage.writeBuffer(targetPath, plain)
        e.status = 'written'
        e.updatedAt = Date.now()
        await this.persist()
      }
      await atom('write-pool', targetPath)

      /* ⑦ I3 登记（同 physicalName 幂等：返回已有 snowflake_id，不产生第二条）。 */
      const reg = api.register({
        physical_name: e.physicalName,
        volume_id: volId,
        physical_path: targetPath,
        original_name: e.sourceName,
        file_ext: extname(e.sourceName).replace(/^\.+/, ''),
        size_bytes: plain.length,
        md5: e.contentMd5,
        is_encrypted: false,
        project_id: e.project,
        logical_path: e.logicalPath,
        actor,
        ...(e.candidateSnowflake ? { snowflake_id: e.candidateSnowflake } : {}),
      })
      if (!reg.ok || !reg.value?.snowflake_id) throw new Error('I3.register 失败：' + (reg.error ?? '未知'))
      e.snowflakeId = reg.value.snowflake_id
      e.status = 'done'
      e.migratedAt = Date.now()
      e.updatedAt = Date.now()
      await atom('register', e.snowflakeId)
      /* 登记成功才允许处置源 —— 先落盘 done，再做任何源操作。 */
      await this.persist()
      this.migratedTotal++

      /* ⑧ 源处置（默认保留；删/留N天需显式配置，且只在登记成功后）。 */
      await this.disposeSource(e, actor, atom)

      await closeJob({ status: 'done' }) // 6.2：收口失败写日志+告警，不再空吞
      return { ok: true, seq: e.seq, key: e.key, physicalName: e.physicalName, snowflakeId: e.snowflakeId }
    } catch (err) {
      const reason = msgOf(err)
      await atom('migrate', e.sourcePath, 'fail', reason)
      await closeJob({ status: 'failed', error: reason }) // 6.2：收口失败写日志+告警，不再空吞
      return this.fail(e, reason, e.jobId ?? undefined)
    }
  }

  /** 登记成功后才可执行；保留=什么都不做，delete=立即删，keepNDays=记到期时间由 sweep 清。 */
  private async disposeSource(e: MigrationEntry, actor: string, atom: (a: string, t: string, s?: 'ok' | 'fail', err?: string) => Promise<void>): Promise<void> {
    if (this.cfg.sourcePolicy === 'keep' || e.sourceDisposed) return
    if (this.cfg.sourcePolicy === 'keepNDays') {
      e.disposeAt = (e.migratedAt ?? Date.now()) + Math.max(1, this.cfg.keepDays) * 24 * 3600 * 1000
      await this.persist()
      await atom('source-dispose-scheduled', e.sourcePath)
      return
    }
    try {
      await unlink(e.sourcePath)
      e.sourceDisposed = true
      e.updatedAt = Date.now()
      await this.persist()
      await atom('source-deleted', e.sourcePath)
      void actor
    } catch (err) {
      await atom('source-delete', e.sourcePath, 'fail', msgOf(err))
      /* 删源失败不回滚登记：源仍在，状态仍 done；记 atom 供人工处理。 */
    }
  }

  /** keepNDays 到期清理（每次 tick / execute 后调用；只删已登记且到期的源）。 */
  private async sweepDisposal(): Promise<void> {
    if (this.cfg.sourcePolicy !== 'keepNDays') return
    const now = Date.now()
    for (const e of this.state.entries) {
      if (e.status !== 'done' || e.sourceDisposed || !e.disposeAt || e.disposeAt > now) continue
      try { await unlink(e.sourcePath); e.sourceDisposed = true; e.updatedAt = now } catch { /* 留待下次 */ }
    }
    await this.persist()
  }

  /** 判定该 physicalName 是否已被登记（崩溃重放用；同时查 md5+logicalPath）。 */
  private findRegistered(e: MigrationEntry): string | null {
    const fi = svcOf<FileIndexLike>(this.ctx, 'fileindex')
    const list = fi?.all?.() ?? []
    for (const row of list) {
      if (row.isDir === true || row.trashed === true) continue
      const pn = typeof row.physical_name === 'string' ? row.physical_name : (typeof row.physicalId === 'string' ? row.physicalId : '')
      if (e.physicalName && pn === e.physicalName) return typeof row.snowflake_id === 'string' ? row.snowflake_id : (typeof (row as { id?: unknown }).id === 'string' ? String((row as { id?: unknown }).id) : null)
    }
    const dup = fi?.api?.dedupCheck?.({ md5: e.contentMd5 ?? e.sourceMd5, project_id: e.project })
    if (dup?.ok && Array.isArray(dup.value)) {
      const hit = dup.value.find((x) => x.logical_path === e.logicalPath) ?? dup.value[0]
      if (hit) return hit.snowflake_id
    }
    return null
  }

  private async fail(e: MigrationEntry, reason: string, jobId?: string): Promise<MigrateResult> {
    e.status = 'failed'
    e.lastError = reason
    e.updatedAt = Date.now()
    void jobId
    return { ok: false, seq: e.seq, key: e.key, error: reason, detail: '本条失败已跳过，整批继续' }
  }

  /* ---------- 调度（C-01/C-02/C-03） ---------- */

  /** 跑一批：只迁 1 个文件，让出事件循环。供底座钩子/管理员外部触发。 */
  async runBatch(actor = 'scheduler'): Promise<MigrateResult | null> {
    const target = this.state.entries.find((x) => x.status === 'pending' || x.status === 'prepared' || x.status === 'written')
    if (!target) { await this.sweepDisposal(); return null }
    const result = await this.migrateEntry(target, actor)
    await this.persist()
    await this.sweepDisposal()
    await yieldToLoop()
    return result
  }

  /** 手动启动：受控定时器链（每轮 1 文件、间隔可配、无待迁即自停）。 */
  start(): void {
    if (this.paused) { this.paused = false; this.pausedBy = '' }
    this.active = true
    const ph = svcOf<PrivhubLike>(this.ctx, 'privhub') as (PrivhubLike & { setBackgroundMigrationActive?: (v: boolean) => void }) | null
    ph?.setBackgroundMigrationActive?.(true)
    this.scheduleNext()
  }

  /** pause 立即停止：清定时器 + 中断后续轮次；正在跑的本轮完成后不再续。 */
  pause(reason: 'manual' | 'backpressure' = 'manual'): void {
    this.paused = true
    this.pausedBy = reason
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
  }

  resume(): void { this.start() }

  private scheduleNext(): void {
    if (!this.active || this.paused || this.running || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick()
    }, Math.max(1, this.cfg.intervalMs))
  }

  private async tick(): Promise<void> {
    this.lastTickAt = Date.now()
    if (!this.active || this.paused || this.running) return
    const bp = this.backpressure()
    if (bp.paused) {
      /* 背压是软暂停：本轮不迁，下个 tick 再探；manual pause 才是硬停。 */
      if (!this.pausedBy) this.pausedBy = 'backpressure'
      this.scheduleNext()
      return
    }
    if (this.pausedBy === 'backpressure') { this.pausedBy = ''; this.paused = false }
    this.running = true
    try {
      const r = await this.runBatch('scheduler')
      if (!r) {
        this.active = false
        const ph = svcOf<PrivhubLike>(this.ctx, 'privhub') as (PrivhubLike & { setBackgroundMigrationActive?: (v: boolean) => void }) | null
        ph?.setBackgroundMigrationActive?.(false)
        return // 没有待迁项 → 自停，不留空转定时器
      }
    } finally {
      this.running = false
    }
    if (this.active && !this.paused) this.scheduleNext()
  }

  /** 四道暂停闸门（bp-3C §6.5 P1-08）：请求 / 上传 / 内存滞回 80%→70% / 前台 P95 延迟；
   *  恢复统一防抖 30 秒；每轮只迁 1 个文件、默认批间隔 200ms、单文件上限 64MB。 */
  backpressure(): BackpressureInfo {
    const now = Date.now()
    const reasons: string[] = []
    const ph = svcOf<PrivhubLike>(this.ctx, 'privhub') as (PrivhubLike & {
      frontLatencyStats?: () => { p95Ms: number | null; baselineP95Ms: number; samples: number }
    }) | null
    const activeRequests = (ph?.writesInFlight ?? 0) + this.apiInFlight
    if (activeRequests > 0) reasons.push('请求处理中（writesInFlight=' + (ph?.writesInFlight ?? 0) + ', api=' + this.apiInFlight + '）')

    const activeUploads = this.activeUploads()
    if (activeUploads > 0) reasons.push('上传进行中（chunk_sessions 活跃会话=' + activeUploads + '）')

    const m = process.memoryUsage()
    const heapRatio = m.heapTotal > 0 ? m.heapUsed / m.heapTotal : 0
    if (heapRatio >= this.cfg.memHigh) this.memHysteresis = true
    else if (heapRatio <= this.cfg.memLow) this.memHysteresis = false
    if (this.memHysteresis) reasons.push('内存高（heapUsed/heapTotal=' + heapRatio.toFixed(3) + '）')

    const lat = ph?.frontLatencyStats?.() ?? { p95Ms: null, baselineP95Ms: 100, samples: 0 }
    const p95HighNow = lat.p95Ms !== null
      && (lat.p95Ms >= lat.baselineP95Ms * (1 + this.cfg.p95RatioHigh) || lat.p95Ms > this.cfg.p95AbsHighMs)
    if (p95HighNow) {
      if (this.p95HighSince === 0) this.p95HighSince = now
    } else this.p95HighSince = 0
    const p95High = this.p95HighSince > 0 && now - this.p95HighSince >= this.cfg.p95SustainMs
    if (p95High) reasons.push('前台 P95 延迟升高（p95=' + lat.p95Ms + 'ms，基线=' + lat.baselineP95Ms + 'ms，持续≥10s）')

    /* 恢复统一防抖 30 秒：任一闸门刚解除时设就绪时刻，未到点继续软暂停。 */
    if (reasons.length === 0) {
      if (this.resumeReadyAt === 0) this.resumeReadyAt = now + this.cfg.resumeDebounceMs
      if (now < this.resumeReadyAt) reasons.push('恢复防抖（30 秒后自动续跑）')
    } else this.resumeReadyAt = 0

    return {
      paused: reasons.length > 0, reasons,
      metrics: {
        activeRequests, activeUploads, heapRatio, memHysteresis: this.memHysteresis,
        frontP95Ms: lat.p95Ms, frontBaselineP95Ms: lat.baselineP95Ms,
        p95High, resumeDebounceMs: this.cfg.resumeDebounceMs,
      },
    }
  }

  /** 只读 chunk_sessions.json，统计近 uploadActiveMs 内更新过的会话；绝不写该文件。 */
  private activeUploads(): number {
    try {
      const raw = JSON.parse(requireReadFileSync(this.chunkFile)) as { sessions?: Array<{ updatedAt?: number }> }
      const list = Array.isArray(raw?.sessions) ? raw.sessions : []
      const cutoff = Date.now() - this.cfg.uploadActiveMs
      return list.filter((s) => typeof s.updatedAt === 'number' && s.updatedAt >= cutoff).length
    } catch { return 0 }
  }

  /* ---------- 持久化 ---------- */

  private persist(): Promise<void> {
    this.state.updatedAt = Date.now()
    const task = this.writeChain.then(async () => {
      await mkdir(dirname(this.stateFile), { recursive: true })
      const tmp = `${this.stateFile}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(this.state), 'utf8')
      await rename(tmp, this.stateFile)
    })
    this.writeChain = task.catch(() => { /* 让后续写仍可继续 */ })
    return task
  }

  private async persistConfig(): Promise<void> {
    await mkdir(dirname(this.configFile), { recursive: true })
    const tmp = `${this.configFile}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(this.cfg, null, 2), 'utf8')
    await rename(tmp, this.configFile)
  }

  /* ---------- 路由 ---------- */

  registerRoutes(ph: PrivhubLike, guard: GuardFn): void {
    /* 本插件迁移 API 活跃数：进入 +1 / 结束 -1（背压"请求中"信号之一，最小改法，不改 web-server）。
     * 同时 await ready：状态未装载完成/装载损坏时明确回 503，不拿空 state 冒充"没有待迁项"。 */
    const wrap = (h: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) =>
      async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        this.apiInFlight++
        try {
          await this.ready
          if (this.initError) return json(res, 503, { ok: false, error: 'G20 状态未就绪：' + this.initError })
          await h(req, res)
        } finally { this.apiInFlight-- }
      }

    /** 把 A 的扫描候选灌入持久化 state（复用判定，不另造）。 */
    ph.route('/privhub/api/migration/prepare', wrap(async (req, res) => {
      if (!guard(req, res)) return
      const body = await readJsonBody<{ candidates?: Array<{ path: string; name: string; classes: string[]; root: string; size: number }> }>(req, res)
      if (!body) return
      if (!Array.isArray(body.candidates)) return json(res, 400, { ok: false, error: 'candidates 必须是数组（先 GET /scan，把报告里的 candidates 传回来）' })
      try {
        const r = await this.ingestCandidates(body.candidates)
        /* AT-04：查不到归属不阻断迁移，但必须告警（HTTP 回显 + 日志 + state 持久化）。 */
        for (const w of r.warnings) console.warn('[g20-migration] 归属告警：' + w)
        json(res, 200, { ok: true, ...r })
      } catch (e) { json(res, 500, { ok: false, error: msgOf(e) }) }
    }), 'g20-migration-prepare')

    /** 手动执行：单文件 / 批量。 */
    ph.route('/privhub/api/migration/execute', wrap(async (req, res) => {
      const u = guard(req, res); if (!u) return
      const body = await readJsonBody<{ id?: number; key?: string; sourcePath?: string; all?: boolean; limit?: number }>(req, res)
      if (!body) return
      try {
        const r = await this.execute({ ...body, actor: u.username })
        json(res, 200, r)
      } catch (e) { json(res, 500, { ok: false, error: msgOf(e) }) }
    }), 'g20-migration-execute')

    /** 失败逐条重试。 */
    ph.route('/privhub/api/migration/retry', wrap(async (req, res) => {
      const u = guard(req, res); if (!u) return
      const body = await readJsonBody<{ id?: number; key?: string; allFailed?: boolean }>(req, res)
      if (!body) return
      try { json(res, 200, await this.retry({ ...body, actor: u.username })) }
      catch (e) { json(res, 500, { ok: false, error: msgOf(e) }) }
    }), 'g20-migration-retry')

    /** 调度控制：start / pause / resume（POST，无 body）。 */
    ph.route('/privhub/api/migration/start', wrap(async (req, res) => {
      if (!guard(req, res)) return
      this.start()
      json(res, 200, this.status())
    }), 'g20-migration-start')
    ph.route('/privhub/api/migration/pause', wrap(async (req, res) => {
      if (!guard(req, res)) return
      this.pause('manual')
      json(res, 200, this.status())
    }), 'g20-migration-pause')
    ph.route('/privhub/api/migration/resume', wrap(async (req, res) => {
      if (!guard(req, res)) return
      this.resume()
      json(res, 200, this.status())
    }), 'g20-migration-resume')

    /** 受控回调钩子（供底座调度器触发；每轮 1 文件，不自建僵死循环）。 */
    ph.route('/privhub/api/migration/tick', wrap(async (req, res) => {
      if (!guard(req, res)) return
      try { json(res, 200, { ok: true, result: await this.runBatch('scheduler-tick') }) }
      catch (e) { json(res, 500, { ok: false, error: msgOf(e) }) }
    }), 'g20-migration-tick')

    /** 持久化状态明细（可按 status 过滤、limit）。 */
    ph.route('/privhub/api/migration/state', wrap(async (req, res) => {
      if (!guard(req, res)) return
      const url = new URL(req.url ?? '/', 'http://localhost')
      const st = url.searchParams.get('status')
      const limitRaw = url.searchParams.get('limit')
      const limit = limitRaw === null ? 500 : clampInt(limitRaw, 500, 1, 5000)
      let list = this.state.entries
      if (st && ['pending', 'prepared', 'written', 'done', 'failed'].includes(st)) list = list.filter((e) => e.status === st)
      json(res, 200, { ok: true, total: list.length, truncated: list.length > limit, entries: list.slice(0, limit) })
    }), 'g20-migration-state')

    /** 策略配置：GET 读当前；POST 改（落盘，系统管理员）。 */
    ph.route('/privhub/api/migration/config', wrap(async (req, res) => {
      if (!guard(req, res)) return
      if ((req.method ?? 'GET').toUpperCase() === 'GET') return json(res, 200, { ok: true, config: this.getConfig() })
      const body = await readJsonBody<Partial<MigrationConfig>>(req, res)
      if (!body) return
      try { json(res, 200, { ok: true, config: await this.updateConfig(body) }) }
      catch (e) { json(res, 500, { ok: false, error: msgOf(e) }) }
    }), 'g20-migration-config')
  }
}

/** 同步读（chunk_sessions 只做只读探测；不把 tick 变成异步 I/O 链）。 */
function requireReadFileSync(p: string): string { return readFileSync(p, 'utf8') }
