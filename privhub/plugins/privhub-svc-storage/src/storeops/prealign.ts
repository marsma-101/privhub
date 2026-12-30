/**
 * 目标盘预对齐（issue#14 · 蓝图 bp-3C §6.9 / bp-data 三、八 8.2）
 *
 * ## 它解决什么
 * 文件已被手工搬到目标卷扁平池（`.pool`）、改成 M 编号并解密，但迁移记录与索引
 * 对应关系丢失：老库条目停在 `source='legacy', physicalId=null`，`.pool` 里的字节
 * 被另登记成一套新条目。常规扫库跳过 `.pool`，导致迁移把已搬文件当待搬全量重搬。
 *
 * ## 口径（唯一真相源 bp-3C §6.9）
 * - 系统管理员手动发起，先只读预览清单，确认后才动手；
 * - 双侧只读扫：老库待搬条目（PHENC1 密文用老密钥**解密到内存**算明文 sha256，
 *   无头明文透传）vs 目标卷 `.pool`（校验 M 编号文件名，直接算明文 sha256）；
 * - 匹配判据：**明文 sha256 相同 + 扩展名相同 + 一对一**；多对一/一对多/跨扩展名
 *   全部进「歧义清单」，不自动判定；
 * - 命中后以老库条目为主（逻辑层不变），只改物理定位字段并写 `volumeId`、
 *   `source='pool'`；新库重复索引条目**先记流水再摘除索引，严禁删字节**；
 * - 幂等键 `(oldEntryId, newPhysicalId, volumeId, contentHash)`，前置
 *   `source='legacy' && !physicalId`，改前快照、逐条原子落盘、失败回滚；
 * - 个人空间不参与（6.8）；`.pool` 不进常规扫描（7.2/7.3），本模块是独立只读盘扫入口。
 *
 * ## 纪律
 * 零跨插件相对 import；所有服务经 StoreOpsDeps 显式注入；**全文件不存在任何
 * unlink / releasePhysical / store.delete 调用**。
 *
 * @module privhub-svc-storage/storeops/prealign
 */

import { createHash, createDecipheriv, randomBytes } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { StoreOpsDeps, FileIndexEntryLike } from './deps'

/* 与 privhub-svc-fileindex/src/core.ts:540 逐字同步（零跨插件 import 纪律）。 */
export const PHYSICAL_ID_RE = /^(M[0-9]{8}[0-9a-z]{6}|M[0-9]{8}[0-9a-f]{3}|[0-9a-f]{32})$/

/** PHENC1 头：magic[8] + IV[12] = 20；GCM tag 尾 16 字节；无头按明文透传。 */
export const PHENC1_MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
const HEADER_LEN = 20
const TAG_LEN = 16

export interface PrealignOptions {
  /** 限定目标卷（空/null = 全部已启用卷 + 默认库根 .pool）。 */
  targetVolumeId?: string | null
  /** 限定项目（空 = 全部项目，排除个人空间）。 */
  project?: string
  /** 老密钥：32 字节文件路径或字符串；字符串由 I6 sha256 派生。 */
  oldKey?: string
  oldKeys?: string[]
  /** 必须显式确认为 true 才改索引；缺省/false 只出只读预览。 */
  confirm?: boolean
  actor?: string
  /** 触发来源：manual=③手动；migration-preflight=②迁移前置自动触发（bp-3C §6.9）。 */
  trigger?: 'manual' | 'migration-preflight'
}

export interface LegacyCandidate {
  id: string
  project: string
  virtualPath: string
  name: string
  ext: string
  sourcePath: string
  legacyPath?: string
  legacyRoot?: string
  size: number
  sha256: string
  encrypted: boolean
  reason?: string
  suggestedAction?: string
}

export interface PoolFile {
  physicalId: string
  physicalName: string
  ext: string
  volumeId: string | null
  physicalPath: string
  size: number
  sha256: string
  reason?: string
  suggestedAction?: string
}

export interface MatchPair {
  key: string
  legacy: LegacyCandidate
  pool: PoolFile
}

export interface Ambiguity {
  sha256: string
  reason: 'many-to-one' | 'one-to-many' | 'many-to-many' | 'cross-ext'
  legacy: LegacyCandidate[]
  pool: PoolFile[]
}

export interface PrealignPreview {
  targetVolumeId: string | null
  project: string | null
  scannedVolumes: Array<{ volumeId: string | null; poolDir: string; dirs: string[] }>
  legacyCount: number
  poolCount: number
  matches: MatchPair[]
  ambiguous: Ambiguity[]
  unmatchedLegacy: LegacyCandidate[]
  unmatchedPool: PoolFile[]
  skippedPersonal: number
  keyWarning: string | null
  /** 目标卷池文件清单指纹（只读 readdir 名称/路径，不含哈希）：用于②迁移前置检测 .pool 新增/改动后重扫。 */
  poolFingerprint: string
}

export interface AppliedItem {
  key: string
  oldEntryId: string
  dupEntryId: string | null
  physicalId: string
  volumeId: string | null
  contentHash: string
  logicalUnchanged: boolean
}

export interface FailedItem {
  key: string
  oldEntryId: string
  reason: string
}

export interface PrealignResult {
  jobId: string
  targetVolumeId: string | null
  total: number
  bridged: number
  droppedIndex: number
  skipped: number
  failed: number
  ambiguous: number
  unmatchedLegacy: number
  unmatchedPool: number
  applied: AppliedItem[]
  failures: FailedItem[]
  ambiguousList: Ambiguity[]
  unmatchedPoolList: PoolFile[]
  unmatchedLegacyList: LegacyCandidate[]
  finishedAt: number
  error?: string
}

export interface PrealignStatus {
  running: boolean
  phase: 'idle' | 'preview' | 'apply'
  jobId: string | null
  done: number
  total: number
  /** 已桥接成功数；**不得命名 ok**（ok 是全局响应信封布尔值，展开会覆盖 ok:true）。 */
  bridged: number
  failed: number
  skipped: number
  /** 只读盘扫实时进度（蓝图 bp-3C §6.9 大卷异步）：已扫文件数 / 预计总数 / 预计剩余毫秒。 */
  scanned: number
  scanTotal: number
  etaMs: number | null
  /** 当前正在处理的文件名/路径（bp-fe §3.13.1 四进度区必备项）。 */
  currentPath: string
  /** 扫描期实时呈现的未匹配清单摘要（完成态由 preview / lastResult 给全量）。 */
  unmatchedPoolCount: number
  unmatchedLegacyCount: number
  unmatchedPoolRecent: Array<{ physicalPath: string; size: number; reason?: string }>
  unmatchedLegacyRecent: Array<{ id: string; virtualPath: string; size: number; reason?: string }>
  /** 异步预览完成后附着的结果，供 GET prealign-status 刷新恢复（蓝图 §8.1）。 */
  preview: PrealignPreview | null
  targetVolumeId: string | null
  /** 触发来源（面板据此区分「②迁移前置自动扫描」与「③手动预对齐」）。 */
  trigger: 'manual' | 'migration-preflight'
  startedAt: number | null
  finishedAt: number | null
  lastError: string | null
  lastResult: PrealignResult | null
}

/* ---------------- 纯工具 ---------------- */

export const isPhenc1 = (b: Buffer): boolean =>
  b.length >= PHENC1_MAGIC.length && b.subarray(0, PHENC1_MAGIC.length).equals(PHENC1_MAGIC)

export const extKey = (v: unknown): string => String(v ?? '').toLowerCase().replace(/^\./, '')
/** 老密文文件扩展名按明文口径去掉 .enc（bp-3A 三：迁移解密时连同后缀一起去掉）。 */
export const plainExtKey = (name: string, ext: unknown): string => {
  let n = String(name ?? '')
  if (/\.enc$/i.test(n)) n = n.slice(0, -4)
  const raw = String(ext ?? '')
  if (/\.enc$/i.test(raw)) return extKey(raw.slice(0, -4))
  return extKey(extname(n).slice(1) || raw)
}

/** 幂等键（蓝图 6.9）：(oldEntryId, newPhysicalId, volumeId, contentHash)。 */
export const idempotencyKey = (oldEntryId: string, physicalId: string, volumeId: string | null, sha256: string): string =>
  [oldEntryId, physicalId, volumeId ?? '', sha256].join('|')

/** 解析 `<physicalId>.<ext>` 文件名；非法或 .enc 返回 null（后者记未匹配原因）。 */
export function parsePoolFileName(name: string): { physicalId: string; ext: string; physicalName: string } | null {
  if (!name || name.startsWith('.')) return null
  if (/\.enc$/i.test(name)) return null
  const ext = extname(name).slice(1).toLowerCase()
  if (!ext) return null
  const physicalId = basename(name, extname(name))
  if (!PHYSICAL_ID_RE.test(physicalId)) return null
  return { physicalId, ext, physicalName: name }
}

/** 把老密钥配置值解析成 I6 可接受的 key（32B 文件按原始字节；否则按字符串 sha256）。 */
export function keySpecToKey(spec: string): Buffer | string {
  const t = String(spec ?? '').trim()
  /* 浏览器文件选择器只能读字节、不能传服务端路径：b64:<32B base64> 等价于 32 字节密钥文件。 */
  if (t.startsWith('b64:')) {
    const b = Buffer.from(t.slice(4), 'base64')
    if (b.length !== 32) throw new Error('老密钥文件长度不是 32 字节（b64 解码后 ' + b.length + ' 字节）')
    return b
  }
  try {
    if (existsSync(t) && statSync(t).isFile()) {
      const b = readFileSync(t)
      if (b.length === 32) return b
      if (b.length !== 32) throw new Error('老密钥文件长度不是 32 字节：' + t)
    }
  } catch (e) {
    if (e instanceof Error && /长度不是/.test(e.message)) throw e
  }
  return t
}

/** 兼容 G20 既有环境变量口径（bp-3C §6.7 / G20 migration.ts:197-206）。 */
export function legacyKeySpecs(opts: Pick<PrealignOptions, 'oldKey' | 'oldKeys'> = {}): Array<Buffer | string | undefined> {
  const out: Array<Buffer | string | undefined> = []
  const seen = new Set<string>()
  const push = (k: Buffer | string | undefined): void => {
    if (k === undefined) return
    const tag = Buffer.isBuffer(k) ? 'b:' + k.toString('hex') : 's:' + k
    if (seen.has(tag)) return
    seen.add(tag)
    out.push(k)
  }
  const pushSpec = (s: unknown): void => {
    if (typeof s !== 'string' || s.trim() === '') return
    push(keySpecToKey(s))
  }
  pushSpec(opts.oldKey)
  for (const s of opts.oldKeys ?? []) pushSpec(s)
  pushSpec(process.env.PRIVHUB_G20_LEGACY_KEY)
  for (const s of String(process.env.PRIVHUB_G20_LEGACY_KEYS ?? '').split(/[,;]/)) pushSpec(s)
  /* 未配置老密钥时用 I6 当前密钥试解（单密钥部署与测试常见形态）。 */
  if (out.length === 0) out.push(undefined)
  return out
}

/** 无 crypto 服务时的 PHENC1 等价解密（与 privhub-svc-crypto/src/index.ts:162-178 逐字节一致）。 */
function decryptLocal(bytes: Buffer, key: Buffer | string | undefined): Buffer {
  if (!isPhenc1(bytes) || bytes.length < HEADER_LEN + TAG_LEN) return bytes
  const raw = key === undefined ? (() => {
    const f = process.env.PRIVHUB_SECRET_KEY_FILE?.trim() || join(process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd(), 'data', 'secret.key')
    return existsSync(f) ? readFileSync(f) : null
  })() : key
  if (typeof raw === 'string') {
    if (raw === '') throw new Error('老密钥不能为空')
    return decryptLocal(bytes, createHash('sha256').update(raw, 'utf8').digest())
  }
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new Error('老密钥必须是 32 字节 Buffer')
  const iv = bytes.subarray(PHENC1_MAGIC.length, HEADER_LEN)
  const body = bytes.subarray(HEADER_LEN, bytes.length - TAG_LEN)
  const tag = bytes.subarray(bytes.length - TAG_LEN)
  const d = createDecipheriv('aes-256-gcm', raw, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(body), d.final()])
}

/** 老密钥试解到内存（绝不写回老库、不落临时文件）；无 PHENC1 头直接明文透传。 */
export async function decryptToPlain(
  bytes: Buffer,
  keys: Array<Buffer | string | undefined>,
  deps: StoreOpsDeps,
): Promise<{ plain: Buffer; encrypted: boolean; keyUsed: number }> {
  if (!isPhenc1(bytes) || bytes.length < HEADER_LEN + TAG_LEN) return { plain: bytes, encrypted: false, keyUsed: -1 }
  let lastErr: unknown = null
  for (let i = 0; i < keys.length; i++) {
    try {
      const k = keys[i]
      const plain = typeof deps.crypto?.decrypt === 'function'
        ? await deps.crypto.decrypt(bytes, k)
        : decryptLocal(bytes, k)
      return { plain: Buffer.isBuffer(plain) ? plain : Buffer.from(plain), encrypted: true, keyUsed: i }
    } catch (e) { lastErr = e }
  }
  throw new Error('老密钥解密失败（已试 ' + keys.length + ' 把；请确认密钥文件/字符串形态）：' + (lastErr instanceof Error ? lastErr.message : String(lastErr)))
}

/** 明文流式 sha256（大文件不整文件进内存；蓝图 6.5 生产级约束）。 */
export function hashFileStreamed(abs: string): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    let size = 0
    const s = createReadStream(abs)
    s.on('data', (c: Buffer) => { size += c.length; h.update(c) })
    s.on('end', () => resolve({ sha256: h.digest('hex'), size }))
    s.on('error', reject)
  })
}

export function sha256Of(buf: Buffer): string { return createHash('sha256').update(buf).digest('hex') }

/** 个人空间排除（蓝图 6.8）：权威来自 privhub.isPersonalDir（含已退休旧名）+ 索引标记。 */
export function isPersonalProject(deps: StoreOpsDeps, project: string, entry?: FileIndexEntryLike): boolean {
  if (entry?.personal === true || (entry as { access?: { visibility?: string } } | undefined)?.access?.visibility === 'personal') return true
  if (typeof deps.privhub.isPersonalDir === 'function') {
    try { return deps.privhub.isPersonalDir(project) } catch { /* 判权抖动时保守排除 */ return true }
  }
  return false
}

/* ---------------- 双侧扫描与匹配 ---------------- */

/** 让出事件循环，保证大卷扫描期间 prealign-status 轮询仍能被及时处理。 */
const yieldTick = (): Promise<void> => new Promise((r) => setImmediate(r))

/** 只读扫老库待搬条目：`source='legacy' && !physicalId`，排除个人空间与回收站。 */
export async function scanLegacy(
  deps: StoreOpsDeps,
  opts: PrealignOptions,
  keys: Array<Buffer | string | undefined>,
  onProgress?: (done: number, total: number, current: string) => void,
): Promise<{ candidates: LegacyCandidate[]; skippedPersonal: number }> {
  const bases: LegacyCandidate[] = []
  let skippedPersonal = 0
  const all = deps.fileindex.all()
  for (const raw of all) {
    const e = raw as FileIndexEntryLike & { access?: { visibility?: string } }
    if (e.isDir || e.source !== 'legacy' || e.physicalId || e.trashed) continue
    if (String(e.project ?? '').startsWith('.')) continue
    if (isPersonalProject(deps, e.project, e)) { skippedPersonal++; continue }
    if (opts.project && e.project !== opts.project) continue
    bases.push({
      id: e.id, project: e.project, virtualPath: e.virtualPath, name: e.name,
      ext: plainExtKey(e.name, e.ext || extname(e.name).slice(1)),
      sourcePath: deps.fileindex.resolvePhysical(e) ?? '',
      legacyPath: e.legacyPath, legacyRoot: e.legacyRoot,
      size: Number(e.size) || 0, sha256: '', encrypted: false,
    })
  }
  const total = bases.length
  const candidates: LegacyCandidate[] = []
  const { open } = await import('node:fs/promises')
  for (let i = 0; i < total; i++) {
    const base = bases[i]!
    const sourcePath = base.sourcePath
    if (!sourcePath || !existsSync(sourcePath)) {
      candidates.push({ ...base, reason: '老库源文件不存在', suggestedAction: '人工核对老卷路径；不自动搬/删' })
    } else {
      try {
        /* 先只读前 8 字节判 PHENC1：明文走流式哈希（大文件不进内存），密文才整读解密到内存。 */
        const head = Buffer.alloc(8)
        const fh = await open(sourcePath, 'r')
        let nread = 0
        try { nread = (await fh.read(head, 0, 8, 0)).bytesRead } finally { await fh.close() }
        if (nread >= 8 && isPhenc1(head)) {
          const cipher = await readFile(sourcePath)
          const { plain, encrypted } = await decryptToPlain(cipher, keys, deps)
          candidates.push({ ...base, sha256: sha256Of(plain), size: plain.length, encrypted })
        } else {
          const { sha256, size } = await hashFileStreamed(sourcePath)
          candidates.push({ ...base, sha256, size, encrypted: false })
        }
      } catch (err) {
        candidates.push({
          ...base, encrypted: true,
          reason: err instanceof Error ? err.message : String(err),
          suggestedAction: '检查老密钥配置后重试；不自动搬/删',
        })
      }
    }
    if (onProgress) onProgress(i + 1, total, sourcePath || base.virtualPath)
    if ((i + 1) % 4 === 0) await yieldTick()
  }
  return { candidates, skippedPersonal }
}

/**
 * 只读扫目标卷，校验 M 编号文件名并算明文 sha256。
 *
 * **兼容两种布局（中枢 2026-12-22 裁决，与 `volumes.resolveEntryPhysical` 探测顺序对称）**：
 *   - 具名 flat 卷：先扫 `<v.root>`（v2.1 M 名直接躺卷根），再扫 `<v.root>/.pool`（v2 存量）；
 *   - 默认卷（volumeId=null）：先扫 `<dataFiles>/.pool`（存量兼容口径），再扫 `<dataFiles>`；
 *   - 同一卷两个目录里同 physicalId+ext 的条目只取**探测顺序在前**的那个，避免同一物理文件
 *     被当成两份候选造成一对多歧义；桥接后 `resolvePhysical` 也按同一顺序解析到它。
 */
export interface PoolPlan {
  targets: Array<{ volumeId: string | null; poolDir: string; dirs: string[] }>
  plan: Array<{
    t: { volumeId: string | null; poolDir: string; dirs: string[] }
    abs: string; name: string; parsed: ReturnType<typeof parsePoolFileName>
  }>
}

/** 只读枚举目标卷候选文件（不哈希），用于在执行前得到准确 scanTotal 以实时上报进度。 */
export async function enumeratePoolPlan(deps: StoreOpsDeps, opts: PrealignOptions): Promise<PoolPlan> {
  const volumes = deps.volumes.list().filter((v) => v.enabled !== false)
  const targets: Array<{ volumeId: string | null; poolDir: string; dirs: string[] }> = []
  const seenDirs = new Set<string>()
  const pushTarget = (volumeId: string | null, dirs: string[]): void => {
    const poolDir = deps.volumes.poolDirOf(volumeId)
    /* 目录按真实路径去重（V-SYS 的 root 就是 dataFiles，不能让默认卷与它重复扫同一目录）。 */
    const uniqueDirs = dirs.filter((d) => {
      const key = d.replace(/\\/g, '/').toLowerCase()
      if (seenDirs.has(key)) return false
      seenDirs.add(key)
      return true
    })
    if (uniqueDirs.length === 0) return
    targets.push({ volumeId, poolDir, dirs: uniqueDirs })
  }
  if (opts.targetVolumeId) {
    const hit = volumes.find((v) => v.id === opts.targetVolumeId)
    if (!hit) throw new Error('目标卷不存在或已停用：' + opts.targetVolumeId)
    pushTarget(hit.id, [hit.root, deps.volumes.poolDirOf(hit.id)])
  } else {
    for (const v of volumes) pushTarget(v.id, [v.root, deps.volumes.poolDirOf(v.id)])
    pushTarget(null, [deps.volumes.poolDirOf(null), deps.volumes.defaultRoot])
  }
  const plan: Array<{
    t: (typeof targets)[number]; abs: string; name: string
    parsed: ReturnType<typeof parsePoolFileName>
  }> = []
  for (const t of targets) {
    for (const dir of t.dirs) {
      let ents
      try { ents = await readdir(dir, { withFileTypes: true }) } catch { continue }
      for (const d of ents) {
        if (!d.isFile() || d.isSymbolicLink()) continue
        plan.push({ t, abs: join(dir, d.name), name: d.name, parsed: parsePoolFileName(d.name) })
      }
    }
  }
  return { targets, plan }
}

export async function scanPool(
  deps: StoreOpsDeps,
  opts: PrealignOptions,
  onProgress?: (done: number, total: number, current: string) => void,
  precomputed?: PoolPlan,
): Promise<{
  scannedVolumes: Array<{ volumeId: string | null; poolDir: string; dirs: string[] }>
  files: PoolFile[]
}> {
  const { targets, plan } = precomputed ?? await enumeratePoolPlan(deps, opts)
  const files: PoolFile[] = []
  /* 同一卷内按 physicalId+ext 去重，保留探测顺序在前的路径（与 resolveEntryPhysical 对齐）。 */
  const seenPhysical = new Set<string>()
  const total = plan.length
  for (let i = 0; i < total; i++) {
    const { t, abs, name, parsed } = plan[i]!
    if (!parsed) {
      files.push({
        physicalId: '', physicalName: name, ext: extname(name).slice(1).toLowerCase(),
        volumeId: t.volumeId, physicalPath: abs, size: 0, sha256: '',
        reason: /\.enc$/i.test(name) ? '密文池文件不在明文预对齐范围' : '文件名不是合法 M 编号',
        suggestedAction: '人工核对；不自动搬/删/收编',
      })
    } else {
      const pidKey = [t.volumeId ?? '', parsed.physicalId, parsed.ext].join('|')
      if (!seenPhysical.has(pidKey)) {
        seenPhysical.add(pidKey)
        try {
          const { sha256, size } = await hashFileStreamed(abs)
          files.push({
            ...parsed, volumeId: t.volumeId, physicalPath: abs, size, sha256,
            suggestedAction: '未匹配到老库待搬条目，人工核对；不自动搬/删/收编',
          })
        } catch (e) {
          files.push({
            ...parsed, volumeId: t.volumeId, physicalPath: abs, size: 0, sha256: '',
            reason: '读取失败：' + (e instanceof Error ? e.message : String(e)),
            suggestedAction: '人工核对；不自动搬/删/收编',
          })
        }
      }
    }
    if (onProgress) onProgress(i + 1, total, abs)
    if ((i + 1) % 4 === 0) await yieldTick()
  }
  return { scannedVolumes: targets, files }
}

/** 明文 sha256 + 扩展名 + 一对一匹配；歧义绝不自动判定。 */
export function matchSides(legacy: LegacyCandidate[], pool: PoolFile[]): {
  matches: MatchPair[]
  ambiguous: Ambiguity[]
  unmatchedLegacy: LegacyCandidate[]
  unmatchedPool: PoolFile[]
} {
  const lg = new Map<string, LegacyCandidate[]>()
  const pg = new Map<string, PoolFile[]>()
  for (const l of legacy) {
    if (!/^[0-9a-f]{64}$/.test(l.sha256)) continue
    const a = lg.get(l.sha256) ?? []
    a.push(l); lg.set(l.sha256, a)
  }
  for (const p of pool) {
    if (!/^[0-9a-f]{64}$/.test(p.sha256)) continue
    const a = pg.get(p.sha256) ?? []
    a.push(p); pg.set(p.sha256, a)
  }
  const matchedLegacyIds = new Set<string>()
  const matchedPoolPaths = new Set<string>()
  const ambiguousLegacyIds = new Set<string>()
  const ambiguousPoolPaths = new Set<string>()
  const matches: MatchPair[] = []
  const ambiguous: Ambiguity[] = []
  const hashes = new Set([...lg.keys(), ...pg.keys()])
  for (const h of hashes) {
    const ls = lg.get(h) ?? []
    const ps = pg.get(h) ?? []
    if (ls.length === 1 && ps.length === 1) {
      if (extKey(ls[0]!.ext) === extKey(ps[0]!.ext)) {
        const l = ls[0]!, p = ps[0]!
        matches.push({ key: idempotencyKey(l.id, p.physicalId, p.volumeId, h), legacy: l, pool: p })
        matchedLegacyIds.add(l.id)
        matchedPoolPaths.add(p.physicalPath)
      } else {
        ambiguous.push({ sha256: h, reason: 'cross-ext', legacy: ls, pool: ps })
        ambiguousLegacyIds.add(ls[0]!.id)
        ambiguousPoolPaths.add(ps[0]!.physicalPath)
      }
      continue
    }
    if (ls.length === 0 || ps.length === 0) continue
    const reason: Ambiguity['reason'] = ls.length > 1 && ps.length > 1
      ? 'many-to-many' : ls.length > 1 ? 'many-to-one' : 'one-to-many'
    ambiguous.push({ sha256: h, reason, legacy: ls, pool: ps })
    for (const l of ls) ambiguousLegacyIds.add(l.id)
    for (const p of ps) ambiguousPoolPaths.add(p.physicalPath)
  }
  return {
    matches, ambiguous,
    unmatchedLegacy: legacy.filter((l) => !matchedLegacyIds.has(l.id)).map((l) => ({
      ...l,
      reason: l.reason ?? (ambiguousLegacyIds.has(l.id) ? '歧义清单：不自动判定' : '目标卷 .pool 未找到同明文哈希同扩展名文件'),
      suggestedAction: l.suggestedAction ?? '人工核对；不自动搬/删/收编',
    })),
    unmatchedPool: pool.filter((p) => !matchedPoolPaths.has(p.physicalPath)).map((p) => ({
      ...p,
      reason: p.reason ?? (ambiguousPoolPaths.has(p.physicalPath) ? '歧义清单：不自动判定' : '老库待搬条目未找到同明文哈希同扩展名匹配'),
      suggestedAction: p.suggestedAction ?? '人工核对；不自动搬/删/收编',
    })),
  }
}

/* ---------------- 引擎（只读预览 + 确认后改索引） ---------------- */

function emptyStatus(): PrealignStatus {
  return {
    running: false, phase: 'idle', jobId: null, done: 0, total: 0, bridged: 0, failed: 0, skipped: 0,
    scanned: 0, scanTotal: 0, etaMs: null, currentPath: '',
    unmatchedPoolCount: 0, unmatchedLegacyCount: 0,
    unmatchedPoolRecent: [], unmatchedLegacyRecent: [], preview: null,
    targetVolumeId: null, trigger: 'manual', startedAt: null, finishedAt: null, lastError: null, lastResult: null,
  }
}

const recentUnmatchedPool = (list: PoolFile[]): PrealignStatus['unmatchedPoolRecent'] =>
  list.slice(0, 50).map((u) => ({ physicalPath: u.physicalPath, size: u.size, reason: u.reason }))
const recentUnmatchedLegacy = (list: LegacyCandidate[]): PrealignStatus['unmatchedLegacyRecent'] =>
  list.slice(0, 50).map((u) => ({ id: u.id, virtualPath: u.virtualPath, size: u.size, reason: u.reason }))

export class PrealignEngine {
  private status: PrealignStatus = emptyStatus()
  private appliedKeys = new Set<string>()
  /** 已桥接老库条目 id（跨只读预览任务保留，供②迁移跳过已改指向条目，绝不重搬）。 */
  private bridgedEntryIds = new Set<string>()

  getStatus(): PrealignStatus { return { ...this.status } }
  getBridgedEntryIds(): Set<string> { return new Set(this.bridgedEntryIds) }

  /** 双侧只读扫描与匹配核心（供 preview / startPreview 复用；绝不改索引或磁盘字节）。 */
  private async scanAndMatch(
    deps: StoreOpsDeps,
    opts: PrealignOptions,
    onProgress?: (done: number, total: number, current: string) => void,
    precomputed?: PoolPlan,
  ): Promise<PrealignPreview> {
    const keys = legacyKeySpecs(opts)
    /* 先只读枚举池文件清单（不哈希），让进度从一开始就有准确的 scanTotal，
     * 而不是「0/0」占位；两侧总数 = 老库候选数 + 池候选数。 */
    const poolPlan = precomputed ?? await enumeratePoolPlan(deps, opts)
    let legacyDone = 0
    let legacyTotal = 0
    let poolDone = 0
    const poolTotal = poolPlan.plan.length
    const emit = (current: string): void => {
      if (!onProgress) return
      const scanned = legacyDone + poolDone
      const total = Math.max(legacyTotal + poolTotal, scanned)
      onProgress(scanned, total, current)
    }
    emit('')
    /* 阶段一：老库侧哈希。 */
    const lg = await scanLegacy(deps, opts, keys, (d, t, cur) => {
      legacyDone = d
      legacyTotal = t
      emit(cur)
    })
    /* 阶段二：目标卷 .pool 侧哈希（已知候选总数，逐文件流式 sha256 + 让出事件循环）。 */
    const pl = await scanPool(deps, opts, (d, _t, cur) => { poolDone = d; emit(cur) }, poolPlan)
    emit('')
    const m = matchSides(lg.candidates, pl.files)
    /* 已桥接池文件不再计入「未匹配清单」：确认后重新预览时，老库主条目已改
     * source='pool' 并指向这些 .pool 字节，它们不是未匹配文件（蓝图 6.9 未匹配清单口径）。
     * 判据必须结合「存在对应 legacy 候选」——预对齐前的新库重复索引条目仍须正常参与匹配。 */
    const claimed = new Set<string>()
    for (const e of deps.fileindex.all()) {
      if (e.isDir || e.trashed || e.source !== 'pool' || !e.physicalId) continue
      claimed.add([e.volumeId ?? '', e.physicalId, extKey(e.ext || extname(e.name || '').slice(1))].join('|'))
    }
    const unmatchedPool = m.unmatchedPool.filter((u) => !u.physicalId
      || !claimed.has([u.volumeId ?? '', u.physicalId, extKey(u.ext)].join('|')))
    /* 6.7 试解预检：有 PHENC1 文件且全部试解失败时整批告警（不中断明文条目）。 */
    const cipherCount = lg.candidates.filter((c) => c.encrypted).length
    const decryptFailed = lg.candidates.filter((c) => /老密钥解密失败/.test(c.reason ?? '')).length
    const keyWarning = cipherCount > 0 && decryptFailed === cipherCount
      ? '老密钥预检：本批 ' + cipherCount + ' 个 PHENC1 密文全部试解失败；请检查 PRIVHUB_G20_LEGACY_KEY / oldKey 配置'
      : null
    if (keyWarning) console.warn('[prealign] ' + keyWarning)
    return {
      targetVolumeId: opts.targetVolumeId ?? null,
      project: opts.project || null,
      scannedVolumes: pl.scannedVolumes,
      poolFingerprint: poolPlan.targets.map((t) => t.dirs.join(',')).join(';')
        + '#' + poolPlan.plan.map((x) => x.name + ':' + x.abs).sort().join('|'),
      legacyCount: lg.candidates.length,
      poolCount: pl.files.length,
      ...m,
      unmatchedPool,
      skippedPersonal: lg.skippedPersonal,
      keyWarning,
    }
  }

  /** 进程内直调只读预览（单测入口）；HTTP 请求一律走 startPreview 异步轮询。 */
  async preview(deps: StoreOpsDeps, opts: PrealignOptions): Promise<PrealignPreview> {
    this.status = { ...emptyStatus(), phase: 'preview', targetVolumeId: opts.targetVolumeId ?? null, startedAt: Date.now() }
    try {
      const out = await this.scanAndMatch(deps, opts)
      this.status = { ...this.status, running: false, phase: 'idle', finishedAt: Date.now(), preview: out }
      return out
    } catch (e) {
      this.status = { ...this.status, running: false, phase: 'idle', lastError: e instanceof Error ? e.message : String(e), finishedAt: Date.now() }
      throw e
    }
  }

  /**
   * HTTP 异步只读预览任务（蓝图 bp-3C §6.9 大卷异步）：
   * 受理即返回，逐文件流式哈希时实时更新已扫数/总数/预计耗时与未匹配清单；
   * 刷新页面可由 GET prealign-status 回读 preview 与进度。
   */
  async startPreview(
    deps: StoreOpsDeps,
    opts: PrealignOptions,
    jobId: string,
    precomputed?: PoolPlan,
  ): Promise<PrealignPreview> {
    const started = Date.now()
    this.status = {
      ...emptyStatus(), running: true, phase: 'preview', jobId,
      scanTotal: precomputed?.plan.length ?? 0, total: precomputed?.plan.length ?? 0,
      targetVolumeId: opts.targetVolumeId ?? null, trigger: opts.trigger ?? 'manual', startedAt: started,
    }
    try {
      const onProgress = (scanned: number, total: number, current = ''): void => {
        const elapsed = Date.now() - started
        const etaMs = scanned > 0 && total > scanned ? Math.round((elapsed / scanned) * (total - scanned)) : 0
        this.status = { ...this.status, scanned, scanTotal: total, done: scanned, total, etaMs, currentPath: current }
      }
      const out = await this.scanAndMatch(deps, opts, onProgress, precomputed)
      this.status = {
        ...this.status, running: false, phase: 'idle', finishedAt: Date.now(), etaMs: 0,
        preview: out,
        unmatchedPoolCount: out.unmatchedPool.length,
        unmatchedLegacyCount: out.unmatchedLegacy.length,
        unmatchedPoolRecent: recentUnmatchedPool(out.unmatchedPool),
        unmatchedLegacyRecent: recentUnmatchedLegacy(out.unmatchedLegacy),
      }
      return out
    } catch (e) {
      this.status = {
        ...this.status, running: false, phase: 'idle', finishedAt: Date.now(),
        lastError: e instanceof Error ? e.message : String(e),
      }
      throw e
    }
  }

  /**
   * 确认后执行桥接。jobId 由调用方（路由层）从 I4 jobOpen 取得并透传，
   * 保证与任务链、原子记录、完成广播同一标识。
   * cachedPreview 来自已完成的异步预览，避免确认阶段重复同步扫完整卷。
   */
  async apply(
    deps: StoreOpsDeps,
    opts: PrealignOptions,
    jobId: string,
    cachedPreview?: PrealignPreview | null,
  ): Promise<PrealignResult> {
    const preview = cachedPreview ?? await this.startPreview(deps, opts, 'prealign-preview-' + jobId)
    const actor = opts.actor || 'system'
    const job = async (action: string, target: string, status: 'ok' | 'fail', detail?: string, error?: string): Promise<void> => {
      if (!deps.ledger) return
      try { await deps.ledger.jobAtom(jobId, { action, target, status, ...(detail ? { detail } : {}), ...(error ? { error } : {}) }) }
      catch (e) { console.warn('[prealign] jobAtom 记账失败：' + action + ' — ' + (e instanceof Error ? e.message : String(e))) }
    }
    /* 歧义与未匹配全部入账本，可逐条核对（蓝图 8.2）。 */
    for (const a of preview.ambiguous) {
      await job('g7:prealign:ambiguous', a.sha256, 'fail', JSON.stringify({
        reason: a.reason, legacy: a.legacy.map((x) => x.id), pool: a.pool.map((x) => x.physicalPath),
      }), '歧义清单：不自动判定')
    }
    for (const u of preview.unmatchedPool) {
      await job('g7:prealign:unmatched-pool', u.physicalPath, 'fail', JSON.stringify({ reason: u.reason, sha256: u.sha256 }), u.reason ?? '未匹配')
    }
    for (const u of preview.unmatchedLegacy) {
      await job('g7:prealign:unmatched-legacy', u.id, 'fail', JSON.stringify({ reason: u.reason, sha256: u.sha256 }), u.reason ?? '未匹配')
    }

    this.status = {
      ...this.status, running: true, phase: 'apply', jobId, done: 0, total: preview.matches.length,
      bridged: 0, failed: 0, skipped: 0, targetVolumeId: opts.targetVolumeId ?? null,
      trigger: opts.trigger ?? this.status.trigger, startedAt: Date.now(),
      scanned: this.status.scanned, scanTotal: this.status.scanTotal, etaMs: 0,
      unmatchedPoolCount: preview.unmatchedPool.length,
      unmatchedLegacyCount: preview.unmatchedLegacy.length,
      unmatchedPoolRecent: recentUnmatchedPool(preview.unmatchedPool),
      unmatchedLegacyRecent: recentUnmatchedLegacy(preview.unmatchedLegacy),
      preview: null,
    }
    const applied: AppliedItem[] = []
    const failures: FailedItem[] = []
    let droppedIndex = 0
    let skipped = 0

    for (let idx = 0; idx < preview.matches.length; idx++) {
      const pair = preview.matches[idx]!
      const { legacy: l, pool: p, key } = pair
      const cur = deps.fileindex.get(l.id) as (FileIndexEntryLike & { snowflake_id?: string }) | null
      if (!cur) {
        skipped++
        await job('g7:prealign:skip', l.id, 'ok', JSON.stringify({ key, reason: '老库条目已不存在' }))
        this.status = { ...this.status, done: this.status.done + 1, skipped }
        continue
      }
      /* 幂等前置：已桥接（source!=='legacy' 或有 physicalId）或本轮已处理 → 跳过。 */
      if (this.appliedKeys.has(key) || cur.source !== 'legacy' || cur.physicalId) {
        skipped++
        await job('g7:prealign:skip', l.id, 'ok', JSON.stringify({ key, reason: '幂等键已处理或条目已非 legacy' }))
        this.status = { ...this.status, done: this.status.done + 1, skipped }
        continue
      }
      /* 找新库重复索引条目（同 physicalId + 同卷 + 同扩展名，排除自身/回收站/个人空间）。 */
      const dupCandidates = (typeof deps.fileindex.findByContentHash === 'function'
        ? deps.fileindex.findByContentHash(p.sha256) : deps.fileindex.all())
        .filter((x) => x.id !== cur.id && !x.isDir && x.source === 'pool' && x.physicalId === p.physicalId
          && extKey(x.ext) === extKey(p.ext)
          && (x.volumeId ?? null) === (p.volumeId ?? null)
          && !x.trashed && !isPersonalProject(deps, x.project, x))
      if (dupCandidates.length > 1) {
        failures.push({ key, oldEntryId: l.id, reason: '新库重复索引条目不唯一，进歧义清单不自动摘除' })
        this.status = { ...this.status, done: this.status.done + 1, failed: failures.length }
        await job('g7:prealign:ambiguous-dup', l.id, 'fail', JSON.stringify({ key, ids: dupCandidates.map((x) => x.id) }), '新库重复索引条目不唯一')
        continue
      }
      const dup = dupCandidates[0] ?? null
      const dupPrior = dup ? { ...dup } : null
      const prior = { ...cur }
      const after = {
        ...prior,
        physicalId: p.physicalId,
        physical_name: p.physicalName,
        physicalName: p.physicalName,
        volumeId: p.volumeId,
        source: 'pool' as const,
        physicalPath: p.physicalPath,
        physical_path: p.physicalPath,
        contentHash: p.sha256,
        sha256: p.sha256,
        size: p.size,
        ext: p.ext,
        encrypted: false,
      }
      delete (after as { legacyPath?: string }).legacyPath
      delete (after as { legacyRoot?: string }).legacyRoot

      try {
        /* ① 先记索引变更流水（改前快照 + 幂等键），再改指向。 */
        const log = (action: string, sf: string, detail: Record<string, unknown>): void => {
          deps.fileindex.api.tables?.appendLog({
            id: 'c' + Date.now().toString(36) + randomBytes(3).toString('hex'),
            snowflake_id: sf, action, detail: JSON.stringify(detail), occurred_at: Date.now(),
          })
        }
        log('repoint', cur.snowflake_id ?? cur.id, {
          kind: 'prealign-bridge', key, before: prior, after, actor, targetVolumeId: opts.targetVolumeId ?? null,
        })
        if (typeof deps.fileindex.bridgeMutate !== 'function') throw new Error('fileindex 不支持 bridgeMutate')
        deps.fileindex.bridgeMutate(cur.id, (x) => {
          x.physicalId = p.physicalId
          ;(x as FileIndexEntryLike & { physical_name?: string }).physical_name = p.physicalName
          x.volumeId = p.volumeId
          x.source = 'pool'
          x.physicalPath = p.physicalPath
          ;(x as FileIndexEntryLike & { physical_path?: string }).physical_path = p.physicalPath
          x.contentHash = p.sha256
          x.sha256 = p.sha256
          x.size = p.size
          x.ext = p.ext
          x.encrypted = false
          delete x.legacyPath
          delete x.legacyRoot
        })
        /* ② 一次原子落盘；失败回滚内存索引并记单条失败。 */
        await deps.fileindex.commit()
      } catch (e) {
        if (typeof deps.fileindex.bridgeMutate === 'function') {
          deps.fileindex.bridgeMutate(cur.id, (x) => { Object.assign(x, prior) })
          await deps.fileindex.commit().catch(() => { /* 已尽力回滚 */ })
        }
        const reason = '桥接改指向失败：' + (e instanceof Error ? e.message : String(e))
        failures.push({ key, oldEntryId: l.id, reason })
        this.status = { ...this.status, done: this.status.done + 1, failed: failures.length, lastError: reason }
        await job('g7:prealign:bridge', l.id, 'fail', JSON.stringify({ key }), reason)
        continue
      }

      /* ③ 桥接落盘成功后再处理新库重复索引条目：**先流水、再仅摘索引，严禁删字节**。 */
      let dupDropped = false
      if (dup) {
        try {
          deps.fileindex.api.tables?.appendLog({
            id: 'c' + Date.now().toString(36) + randomBytes(3).toString('hex'),
            snowflake_id: (dup as { snowflake_id?: string }).snowflake_id ?? dup.id,
            action: 'soft-delete',
            detail: JSON.stringify({
              kind: 'prealign-drop-index-only', key, before: dupPrior, after: null,
              neverDeleteBytes: true, physicalPath: dup.physicalPath,
              reason: '重复索引条目摘除；.pool 字节由老库主条目引用，严禁存储引擎删字节',
              actor,
            }),
            occurred_at: Date.now(),
          })
          if (typeof deps.fileindex.bridgeDrop !== 'function') throw new Error('fileindex 不支持 bridgeDrop（仅摘索引）')
          /* bridgeDrop → removeEntry：只从内存索引与分片摘除，零 unlink / 零 releasePhysical。 */
          dupDropped = deps.fileindex.bridgeDrop(dup.id)
          if (dupDropped) droppedIndex++
          await deps.fileindex.commit()
          await job('g7:prealign:drop-index', dup.id, 'ok', JSON.stringify({
            key, neverDeleteBytes: true, physicalPath: dup.physicalPath,
          }))
        } catch (e) {
          const reason = '摘除重复索引失败（桥接已落盘，重放凭幂等键收敛）：' + (e instanceof Error ? e.message : String(e))
          failures.push({ key, oldEntryId: l.id, reason })
          this.status = { ...this.status, done: this.status.done + 1, failed: failures.length, lastError: reason }
          await job('g7:prealign:drop-index', dup.id, 'fail', JSON.stringify({ key }), reason)
          this.appliedKeys.add(key)
          this.bridgedEntryIds.add(cur.id)
          applied.push({ key, oldEntryId: l.id, dupEntryId: dup.id, physicalId: p.physicalId, volumeId: p.volumeId, contentHash: p.sha256, logicalUnchanged: true })
          continue
        }
      }
      this.appliedKeys.add(key)
      this.bridgedEntryIds.add(cur.id)
      applied.push({
        key, oldEntryId: l.id, dupEntryId: dupDropped ? dup!.id : null,
        physicalId: p.physicalId, volumeId: p.volumeId, contentHash: p.sha256, logicalUnchanged: true,
      })
      await job('g7:prealign:bridge', l.id, 'ok', JSON.stringify({
        key, physicalId: p.physicalId, volumeId: p.volumeId, contentHash: p.sha256,
        logical: { id: cur.id, name: cur.name, project: cur.project, virtualPath: cur.virtualPath },
      }))
      this.status = { ...this.status, done: this.status.done + 1, bridged: applied.length }
      /* 大卷桥接（上万条目）期间让出事件循环，prealign-status 轮询不超时。 */
      if ((idx + 1) % 16 === 0) await yieldTick()
    }

    const result: PrealignResult = {
      jobId,
      targetVolumeId: opts.targetVolumeId ?? null,
      total: preview.matches.length,
      bridged: applied.length,
      droppedIndex,
      skipped,
      failed: failures.length,
      ambiguous: preview.ambiguous.length,
      unmatchedLegacy: preview.unmatchedLegacy.length,
      unmatchedPool: preview.unmatchedPool.length,
      applied,
      failures,
      ambiguousList: preview.ambiguous,
      unmatchedPoolList: preview.unmatchedPool,
      unmatchedLegacyList: preview.unmatchedLegacy,
      finishedAt: Date.now(),
    }
    this.status = {
      ...this.status, running: false, phase: 'idle', finishedAt: result.finishedAt,
      lastError: failures.length > 0 ? '失败 ' + failures.length + ' 条（见 failures）' : null,
      /* 桥接落盘后旧预览清单已失效：清掉，让②迁移前置自动预对齐重新只读扫目标库，
       * 确认「已桥接条目不再重搬」而不是拿改指向上的旧 matches 反复提示确认。 */
      preview: null,
      lastResult: result,
    }
    return result
  }
}
