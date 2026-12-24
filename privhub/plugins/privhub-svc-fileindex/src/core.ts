/**
 * 文件主索引的**纯逻辑**（不认识 ctx，可复用/可测）—— v6 方案 §3.2
 *
 * ## 这个模块要解决什么
 *
 * 改造前「用户看到什么」和「磁盘上有什么」是同一件事：`/api/list` 每次
 * `readdir` + 逐条 `stat` + 逐文件读 8 字节判密文（实测 5000 文件 P50≈287ms，
 * 外推 10 万文件≈5.8s）。而「这条侧车状态属于哪个文件」的答案，散落在
 * meta / comments / versions / favorites / recent / links / dup / fulltext /
 * rag / kg 十来个插件里，全部用 `project + 路径` 当键 —— 于是**改一次名，
 * 大部分插件的关联就断了**（只有 links/dup 手写了 `renamed` 搬迁逻辑）。
 *
 * 本模块引入三层分离：
 *
 * ```
 *   虚拟路径（分层，用户可见）   项目A/子目录/报告.md
 *        ↕  主索引（本模块）
 *   物理 ID（扁平，磁盘真相）    .pool/7f3a…c2.md
 * ```
 *
 * 改名字只改索引里的 `name`，**物理 ID 不动**，因此：
 *   - 所有按 `fileId` 关联的侧车状态天然不受影响（不需要每个插件各写一套搬迁逻辑）；
 *   - URL 只含 ID，改名不换链接；
 *   - 磁盘是扁平池，无子目录、无用户可控路径 → 直读的穿越面大幅收窄。
 *
 * ## 三条设计约定（与 svc-links 同口径，改之前先读）
 *
 * 1. **派生数据。** 索引丢了能全量重建（扫一遍磁盘），所以读取用宽容口径、
 *    条目损坏就丢弃、**绝不因为索引出问题而挡住任何文件操作**。
 * 2. **物理池文件名 = ID，不是原名。** 原名只活在索引里。这样磁盘上永远不会有
 *    「用户可控路径」参与拼接，也就没有 `%2e%2e` / 反斜杠 / junction 那一类问题。
 * 3. **目录也进索引**（`isDir=true` 且无 `physicalId`）。文件夹是**纯虚拟**的：
 *    磁盘上没有对应的目录，只有一条索引行。这样目录树/面包屑/mkdir/移动全部
 *    仍按虚拟路径工作，而物理层保持扁平。
 *
 * @module privhub-svc-fileindex/core
 */

import { randomUUID } from 'node:crypto'

/* ============================================================================
 * I3 四表数据模型（蓝图分册-3A §三 / 数据与索引篇 §二）
 *
 * 本文件既有 FileEntry 是「虚拟路径 ↔ 物理 ID」的派生索引，全部消费方靠它工作。
 * I3 改造在其上叠加蓝图四表的**逻辑形状**：files（主表，兼容既有条目 + 新增字段）、
 * volumes / name_seq / change_log。落盘仍走 ctx.storage 的加密 JSON（D9 教训：
 * 不能用明文 SQLite），四表以独立 store 持久化，By-id 内存索引不变。
 * ==========================================================================*/

/** change_log.action 值域（P2-19 统一 repoint；数据与索引篇表4 对齐）。 */
export type ChangeAction = 'register' | 'repoint' | 'move' | 'rename'
  | 'soft-delete' | 'restore' | 'hard-delete'

/** 文件生命周期状态（3A §三 / 数据与索引篇 §三）。 */
export type FileStatus = 'normal' | 'deleted-pending' | 'dangling' | 'orphan'

/**
 * change_log 一行：每次索引变更追加，与 I4 日志互为印证
 * （I4 记「操作」，change_log 记「数据变化」）。
 */
export interface ChangeLogRow {
  id: string
  snowflake_id: string
  action: ChangeAction
  /** 前值→后值的 JSON 字符串。 */
  detail: string
  occurred_at: number
}

/** name_seq 一行：date(PK) + last_seq（10 进制存；旧格式为 3 位 hex 序号，新格式下仅作审计水位，不再驱动分配）。 */
export interface NameSeqRow {
  date: string
  last_seq: number
}

/** volumes 一行（卷表：挂载时建行，水位定时刷新）。 */
export interface VolumeRow {
  volume_id: string
  root_path: string
  layout: 'flat' | 'tiered'
  total: number
  used: number
  status: 'mounted' | 'unmounted'
}

/** files 主表行：在既有 FileEntry 之上补齐蓝图字段（都是可选，老数据零迁移）。 */
export interface FileRecordExtras {
  /** 全局唯一逻辑身份（雪花 ID）；登记成功时发放。 */
  snowflake_id?: string
  /** 阶段一领候选物理名时同源领出的雪花 ID；登记成功即转正为 snowflake_id 并清除本字段。 */
  candidate_snowflake?: string
  /** 完整物理路径（来自 J1 落盘结果）。 */
  physical_path?: string
  /** 类型三件套里的 file_type（doc/sheet/slide/md/image/...）。 */
  file_type?: string
  /** MIME。 */
  mime_type?: string
  /** 内容指纹 md5（幂等查重键）。 */
  md5?: string
  /** 权限边界（蓝图字段，等同既有 project）。 */
  project_id?: string
  /** 生命周期状态（默认 normal）。 */
  status?: FileStatus
  /** 软删时间（P0-6）；恢复时清空。 */
  deleted_at?: number
  /** 标签数据（meta 的标签部分并入 files 元数据）。 */
  tags?: string[]
}

/** 索引里的一条：一个文件（或虚拟目录）的元数据。 */
export interface FileEntry {
  /** 稳定 ID（`F` + 时间戳36进制 + 随机十六进制）。永不复用；URL 与侧车状态都用它。 */
  id: string
  /** 所属项目（顶层目录名；个人空间也用它的显示名）。 */
  project: string
  /**
   * 虚拟路径（项目内相对路径，正斜杠）。**权威展示位置**。
   * 目录条目指目录本身的路径；文件条目指文件的完整路径（含文件名）。
   */
  virtualPath: string
  /** 当前展示名（含扩展名）。改名只改这里。 */
  name: string
  /** 扩展名（小写，不含点；目录为空串）。 */
  ext: string
  /** 是否虚拟目录（磁盘上没有对应目录）。 */
  isDir: boolean
  /** 明文长度（字节）；目录为 0。 */
  size: number
  /** 最后修改时间（epoch 毫秒）。 */
  mtime: number
  /**
   * 物理 ID（= `.pool/` 里的文件名，不含扩展名）。
   * 目录为 null；文件必有值。
   * 老库迁移期间 `source='legacy'` 时它指向老库里的相对路径（见 `physicalPath`）。
   */
  physicalId: string | null
  /** 物理字节当前在哪：新扁平池 / 老库（尚未搬完）。 */
  source: 'pool' | 'legacy'
  /**
   * 物理字节所在的**卷** id（`volumes-core` 的 `VolumeRecord.id`）。
   *
   * `null` / 缺省 = 落在**默认卷**（即 `dataFiles/.pool`，单卷时代的唯一位置）。
   * 这是刻意的向后兼容：单卷部署升级后，所有既有条目都不带这个字段，
   * 它们仍然解析到老位置，不需要任何数据迁移。
   *
   * 多卷启用后，新写入的条目会带上具体的卷 id；搬移（hot→cold）只改这个字段，
   * **不动 `virtualPath`**，所以前端、URL、侧车状态全都不受影响。
   */
  volumeId?: string | null
  /**
   * 字节形态真值：true = 盘上是 `PHENC1` 密文。
   *
   * 由 storeinfo 扫描（`storeinfo/index.ts`）与 storeops 搬移阶段二
   * （`orchestrator.ts` 的 `bridgeMutate`）写入并随索引落盘；消费方见
   * `storeops/resolve.ts`（「索引标密文但磁盘非密文且 <36B」的 7 字节探针
   * 残留判据）与 `files-explorer-v3`（只读形态回显）。
   * 旧索引没有此列 → 缺省 undefined（按明文/现场探测），零迁移。
   */
  encrypted?: boolean
  /** 老库模式下的相对路径（`source='legacy'` 时有值）。 */
  legacyPath?: string
  /**
   * 老库**根目录**（绝对路径）。`source='legacy'` 且此字段有值时，
   * 物理路径 = `<legacyRoot>/<project>/<legacyPath>`；无值时回退到当前 `dataFiles`。
   *
   * 为什么需要它：用户的真实场景是「老库在 E 盘，新装 PrivHub 把数据位置设到 F 盘」。
   * 若永远按当前 dataFiles（F 盘）拼路径，就根本找不到 E 盘那份老数据 —— 迁移功能等于没做。
   * 搬完后这个字段会被清掉（字节已经进池，不再需要知道它从哪儿来）。
   */
  legacyRoot?: string
  /**
   * 完整路径快照（v2 修订 · 存储搬迁重构）。扫描登记/搬移成功时写入，
   * 供超管「存储运维」面板直接展示「实际位置」。volumeId+池 ID 仍是权威判定，
   * 卷根换盘由重新扫描刷正快照；旧索引文件没有此列 → 缺省 undefined，零迁移。
   */
  physicalPath?: string
  /**
   * 权限占位结构（v2 修订）。本轮**只存/显示，不做控制逻辑**：
   * 扫描按现状自动填初始值（个人空间→owner+personal，项目→project），
   * 为后续单文件精细权限预留。搬移/加解密不碰它；文件页不读它。
   */
  access?: { owner?: string; visibility?: 'project' | 'personal' | 'restricted'; readOnly?: boolean }
  /** 个人空间标记（v2 修订）：true = 该条目属于某用户的个人空间。仅 storeinfo 功能可见；用户侧链路照旧。 */
  personal?: boolean
  /** 回收站标记：true = 已删除但物理字节还在（虚拟回收站）。 */
  trashed?: boolean
  /** 进回收站的时间（epoch 毫秒）。 */
  trashedAt?: number
  /** 进回收站前的完整虚拟路径（恢复时用；也用于「新旧对比」）。 */
  trashedFrom?: string
  /** 操作者用户名（回收站审计用）。 */
  trashedBy?: string
  /** 退役过的旧文件名（改名后留在这里，供 `[[旧名]]` 之类的引用继续解析）。最近一次在前。 */
  aliases: string[]
  /** 创建时间（epoch 毫秒）。 */
  createdAt: number
  /** 最后一次触碰时间（用于条目上限淘汰与增量对账）。 */
  at: number
  /**
   * 内容指纹（sha256 原始哈希，十六进制）。历史列，语义等同 `contentHash`；
   * 保留是为了老索引零迁移（老扫描写的是这一列）。
   */
  sha256?: string
  /**
   * 内容哈希（蓝图 3-D §3.1）：SHA-256，按**文件字节**逐位计算。
   *
   * 供**查重**（判定"这是不是同一份文件"）；MD5 仍供**传输校验**（搬移写目标后
   * 读回比对），两者并存各管一件事。哈希随生命周期维护：首次入索引时计算一次；
   * 搬移与就地换形态只挪位置不改内容，**不重算**。
   *
   * 老索引没有此列 → undefined，零迁移；由哈希倒排表的建表任务补齐。
   */
  contentHash?: string
  /* ---- I3 四表字段（files 主表扩展；全部可选，老数据零迁移） ---- */
  /** 全局唯一逻辑身份：雪花 ID（41+10+12 bit）。登记成功时发放。 */
  snowflake_id?: string
  /** M 编号名（含扩展名与 .enc 后缀，蓝图 physical_name）。老条目缺省，回退 physicalId。 */
  physical_name?: string
  /** 完整物理路径（蓝图字段；v2 旧列叫 physicalPath，两者并存）。 */
  physical_path?: string
  /** 类型三件套：file_type（doc/sheet/slide/md/image/...）。 */
  file_type?: string
  /** MIME。 */
  mime_type?: string
  /** 内容指纹 md5（幂等查重键）。 */
  md5?: string
  /** 生命周期状态（默认 normal；回收站=deleted-pending）。 */
  status?: FileStatus
  /** 软删时间（P0-6）：软删写入，恢复清空。 */
  deleted_at?: number
  /** 标签（meta 插件的标签数据并入 files 元数据字段）。 */
  tags?: string[]
  /* 这里曾有 `refs?: number`（物理字节被多少条索引行引用）。
   *
   * 已**删除**：它是派生量，却被存成了实体字段，靠 `sharePhysical` 手动 +1
   * 维护，而 `releasePhysical` 根本不读它、是直接扫条目数决定的。结果就是
   * 同一个物理文件在两条索引上各记一个互相矛盾的计数（A 说 1、B 说 2），
   * 既不参与任何判断，又会让运维误以为要"对账"。
   *
   * 引用数现在**只由「有多少条 source='pool' 且 physicalId 相同」决定**，
   * 见 `refCountOf()`。派生量不落盘，就不可能不一致。 */
}

/** 落盘形状。 */
export interface FileIndexStore {
  version: number
  entries: FileEntry[]
}

export const STORE_VERSION = 2
/** 条目上限：超出后按 `at` 淘汰最旧的（索引是**派生**数据，丢了能重建）。 */
export const MAX_ENTRIES = 200000
/** 单条最多保留多少个退役名。 */
export const MAX_ALIASES = 12
/** 侧车索引的落盘文件名（相对 `<dataRoot>/data`）。 */
export const STORE_FILE = 'fileindex.json'

/* ---------------- 路径与名字工具 ---------------- */

/** 统一路径写法：正斜杠、去前导 `./` 与 `/`、折叠多余斜杠、去尾部斜杠。 */
export function normalizePath(p: string): string {
  let t = String(p ?? '').replace(/\\/g, '/').trim()
  while (t.startsWith('./')) t = t.slice(2)
  t = t.replace(/\/{2,}/g, '/')
  t = t.replace(/^\/+/, '')
  // 去掉 `.` 段与 `..` 段（虚拟路径不允许越级；物理安全由调用方另做 realpath）
  const parts: string[] = []
  for (const seg of t.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { parts.pop(); continue }
    parts.push(seg)
  }
  return parts.join('/')
}

/** 取最后一段（文件名）。 */
export function nameOf(p: string): string {
  const t = normalizePath(p)
  return t.slice(t.lastIndexOf('/') + 1)
}

/** 取目录（不含尾斜杠；根目录为空串）。 */
export function dirOf(p: string): string {
  const t = normalizePath(p)
  const i = t.lastIndexOf('/')
  return i < 0 ? '' : t.slice(0, i)
}

/** 取扩展名（小写，不含点；无扩展名返回空串）。 */
export function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  if (i <= 0 || i === name.length - 1) return ''
  return name.slice(i + 1).toLowerCase()
}

/**
 * 拼一个子项的虚拟路径。
 * 单独抽出来是因为「根目录下」与「子目录下」的分隔符处理最容易写错。
 */
export function joinVirtual(parent: string, name: string): string {
  const p = normalizePath(parent)
  const n = String(name ?? '').replace(/\\/g, '/')
  return p === '' ? n : p + '/' + n
}

/**
 * 判断 `child` 是否是 `parent` 目录下的直接子项。
 * 用于「按目录列一页」——只比一层，不做递归。
 */
export function isDirectChild(parent: string, child: string): boolean {
  const p = normalizePath(parent)
  const c = normalizePath(child)
  if (c === '' || c === p) return false
  return dirOf(c) === p
}

/* ---------------- ID 生成 ---------------- */

/**
 * 新文件 ID：时间戳 + 进程内单调计数器（随机起点）。
 *
 * 与 svc-links 的 `newId()` 同策略、不同前缀（`F`）。为什么不能用纯随机：
 * 批量扫描时同一毫秒会连生成几百个，4 位 36 进制（≈168 万）在生日问题下
 * 撞号概率不可忽略；而 ID 撞了的后果是**静默串档**（两个文件共用一个 ID），
 * 比报错难查得多。计数器保证同毫秒内不重复，随机起点避免跨进程撞。
 */
let idSeq = Math.floor(Math.random() * 36 ** 4)
export function newFileId(): string {
  const t = Date.now().toString(36)
  const r = (idSeq++ % 36 ** 4).toString(36).padStart(4, '0')
  return 'F' + t + r
}

/**
 * 新物理文件名主体（3A §二 · NAMING-01）：`M<日期8位><编号6位base36>`。
 *
 * 主人批准方案 A：编号段扩到 6 位 base36（36⁶ = 21 亿/天），且**与雪花 ID 同源**
 * ——不再另起进程内计数器，编号直接由 `defaultSnowflake.next()` 的雪花位解出。
 * 日期段保留（人工排查/迁移用）；存量 `M<日期8><hex3>` 文件一律不改名，
 * 新旧靠编号段长度区分（3 位 vs 6 位）。
 *
 * ## 为什么不是「雪花 ID 直接取低 6 位 base36」
 * 分析文档字面写法 `id mod 36⁶` 有回绕陷阱：36⁶=2¹²·3¹²，雪花 ID 的
 * `ts<<22` 与它只共享 2¹²，故低 6 位每 531441ms（≈8.85 分钟）就重复一次，
 * 同一天隔 8.85 分钟分配的文件会撞名。改为从雪花 ID 解出时间戳与序列，
 * 以「当日 0 点为原点」换算：`candidate = (ts - 当日原点) * 25 + (seq % 25)`。
 * 一天最多 86400000×25=21.6 亿 < 36⁶（21.77 亿），不回绕、按毫秒严格递增、
 * 同毫秒内按 seq%25 分布（25 个/毫秒，已是 6 位容量下的数学上限）——
 * 仍只用雪花 ID 自身的位，不引入第二套计数器。
 * 毫秒内并发超过 25 时由 newPhysicalName/allocName 的「重复则再发一枚雪花」兜底。
 *
 * 与 fileId 分开是因为「一份物理字节可能被多条索引行共用」（查重合并），
 * 物理名的生命周期由引用计数决定，不跟某一条索引行绑死。
 */
export function dayStamp(d = new Date()): string {
  return String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0')
}

/** 编号段容量：6 位 base36（21 亿）；candidate 必须落在这个区间。 */
export const PHYS_SEQ_MOD = 36 ** 6
/** 每毫秒可用槽数：25 是 6 位 base36 的临界值（86400000×25=21.6亿 < 36^6=21.77亿）；
 *  改成 26 就会在当日末端回绕。需要更高并发请改 7 位 base36（36^7=780亿），不要直接改大。 */
const PER_MS_SLOTS = 25

/**
 * 从雪花 ID 解出用于当日编号段的候选值（与雪花 ID 同源，不另起计数器）。
 * `date` 是本地时区 YYYYMMDD，决定「当日 0 点」的原点；历史日期（迁移）返回
 * 接近 0 的候选值，唯一性仍由雪花 ID 保证。
 */
export function candidateFromSnowflake(snowflakeId: string | bigint, date: string): number {
  const id = BigInt(snowflakeId)
  const seq = Number(id & BigInt(MAX_SEQ))
  const ts = Number(id >> BigInt(MACHINE_BITS + SEQ_BITS))
  const dayStart = new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00`).getTime()
  const origin = Math.max(0, dayStart - SNOWFLAKE_EPOCH)
  const ms = Math.max(0, ts - origin)
  /* 一天 86400000 毫秒 ×25 = 21.6 亿 < 36⁶（21.77 亿），不会回绕；
   * 余量仅约 1% —— 见 PER_MS_SLOTS 注释，未来要更高并发请改 7 位。 */
  return (ms * PER_MS_SLOTS + (seq % PER_MS_SLOTS)) % PHYS_SEQ_MOD
}

/**
 * 进程内防撞账：雪花 ID 同一毫秒内 seq 从 0 重来，而每天每毫秒只有 25 个槽位，
 * 紧凑循环里连续两枚雪花可能落在同一槽（seq%25 相同）。这里记住**最近发出的候选值**
 * 做「撞了就再发一枚」的守卫——不是另一套计数器（编号仍然来自雪花 ID），
 * 只是把已经用掉的槽标记出来；跨进程唯一性仍由雪花 ID 的机器号保证。
 * 只保留最近若干毫秒的槽（按 candidate 桶），内存有界。
 */
const issuedSlots = new Map<string, Set<number>>()
/** 由 newPhysicalName / I3IndexApi.allocName 共用：占用该候选槽；已占返回 false。
 *  `date` 参与键，避免跨日同候选值被误判重复（迁移按历史日期领名时会出现）。 */
export function claimSlot(candidate: number, date: string): boolean {
  const msBucket = Math.floor(candidate / PER_MS_SLOTS)
  const bucket = date + ':' + msBucket
  /* 只保留最近 4096 个毫秒桶（≈4 秒），足够覆盖进程内紧凑分配；再早就落盘查重兜底。 */
  if (issuedSlots.size > 4096) {
    const cutoff = msBucket - 4096
    for (const [k, v] of issuedSlots) {
      const kMs = Number(k.slice(k.indexOf(':') + 1))
      if (kMs < cutoff) issuedSlots.delete(k)
    }
  }
  let slots = issuedSlots.get(bucket)
  if (!slots) { slots = new Set(); issuedSlots.set(bucket, slots) }
  const slot = candidate % PER_MS_SLOTS
  if (slots.has(slot)) return false
  slots.add(slot)
  return true
}

/** 领候选物理名及其同源雪花 ID（3A §二两阶段契约阶段一：不占水位、不构成正式编号）。 */
export function newPhysicalNameWithId(now = new Date()): {
  physicalName: string; candidate: number; snowflakeId: string; date: string
} {
  const date = dayStamp(now)
  for (let i = 0; i < 0x1000; i++) {
    const snowflakeId = defaultSnowflake.next()
    const candidate = candidateFromSnowflake(snowflakeId, date)
    /* 首次发出（或该槽尚未被本进程发出）→ 占用并返回；否则再发一枚雪花。 */
    if (claimSlot(candidate, date)) {
      return { physicalName: formatPhysicalName(date, candidate, '', false), candidate, snowflakeId, date }
    }
  }
  /* 理论不可达（4096 次重试 ≫ 25 槽/毫秒）。 */
  throw new Error('物理名分配失败：连续 4096 次撞到本进程已发槽位')
}

/** 新格式物理 ID 主体（不带扩展名）：`M<YYYYMMDD><base36 6位>`。 */
export function newPhysicalName(now = new Date()): string {
  return newPhysicalNameWithId(now).physicalName
}

/** 编号段编码：base36 6 位，左补 '0'；负数/超限回绕到合法区间（防御性）。 */
function seq36(candidate: number): string {
  const n = Number.isFinite(candidate) ? ((Math.trunc(candidate) % PHYS_SEQ_MOD) + PHYS_SEQ_MOD) % PHYS_SEQ_MOD : 0
  return n.toString(36).padStart(6, '0')
}

/**
 * M 编号名拼装（3A §二 · NAMING-01）：`M<YYYYMMDD><base36 6位>.<ext>`，密文追加 `.enc`。
 * 例：candidate=920900738 → base36 `f8a3k2` → M20261127f8a3k2.txt。
 * `candidate` 由 `candidateFromSnowflake()` 从雪花 ID 解出（allocName 保证唯一）。
 */
export function formatPhysicalName(date: string, candidate: number, ext: string, encrypted: boolean): string {
  const suffix = ext ? '.' + ext.replace(/^\.+/, '') : ''
  return 'M' + date + seq36(candidate) + suffix + (encrypted ? '.enc' : '')
}

/** 物理名解析结果（新旧格式统一）。 */
export interface ParsedPhysicalName {
  date: string
  /** 编号段的数值（旧 hex3 或新 base36 6）。 */
  candidate: number
  ext: string
  encrypted: boolean
  /** 编号段原始字符串。 */
  seq: string
  format: 'legacy-hex3' | 'base36-6'
}

/**
 * 解析 M 编号名，兼容两种格式：
 * · 新 `M<日期8><base36 6位>[.ext][.enc]`
 * · 存量 `M<日期8><hex3>[.ext][.enc]`（不改名，靠编号段长度区分）
 * 不匹配返回 null（调用方可按老 32hex 口径再试）。
 */
export function parsePhysicalName(name: string): ParsedPhysicalName | null {
  /* .enc 永远是最末后缀，先剥离再判扩展名——否则无扩展名的密文名 `M...k2.enc`
   * 会把 enc 误当成扩展名（对齐 formatPhysicalName(ext='', encrypted=true)）。 */
  const raw = String(name ?? '')
  const encrypted = raw.endsWith('.enc')
  const body = encrypted ? raw.slice(0, -4) : raw
  const m = /^M(\d{8})([0-9a-z]{3}|[0-9a-z]{6})(?:\.([^.]+))?$/.exec(body)
  if (!m) return null
  const seq = m[2]
  const legacyHex = /^[0-9a-f]{3}$/.test(seq) && seq.length === 3
  return {
    date: m[1],
    candidate: parseInt(seq, legacyHex ? 16 : 36),
    ext: m[3] ? m[3].toLowerCase() : '',
    encrypted,
    seq,
    format: legacyHex ? 'legacy-hex3' : 'base36-6',
  }
}

/* ---------------- 雪花 ID（41+10+12 bit） ---------------- */

/**
 * 雪花 ID（蓝图 3A §一）：`<时间戳41bit><机器号10bit><序列12bit>`。
 *
 * · 时间戳：毫秒，自定义纪元 2026-01-01（用掉约 69 年）；
 * · 机器号：单机固定 1，多机由 machineId 配置区分（防撞）；
 * · 序列：同一毫秒内自增，4096/毫秒，超限自旋等下一毫秒。
 *
 * 性质：全局唯一、按时间趋势递增 ⇒ 按 ID 排序 ≈ 按上传时间排序（文件列表默认序）。
 * 发放时机：登记成功时（先落盘后登记，落盘失败不浪费号段）。
 */
const SNOWFLAKE_EPOCH = Date.UTC(2026, 0, 1)
const SEQ_BITS = 12
const MACHINE_BITS = 10
const MAX_SEQ = (1 << SEQ_BITS) - 1

export class Snowflake {
  private lastMs = 0
  private seq = 0
  constructor(private readonly machineId = 1) {
    /* 10 bit 机器号值域裁剪（0..1023），非法值回落 1。 */
    const m = Number(machineId)
    this.machineId = Number.isInteger(m) && m >= 0 && m < (1 << MACHINE_BITS) ? m : 1
  }

  /** 生成一个 64 位整数范围内的雪花 ID（用字符串承载，避免 JS 精度丢失）。 */
  next(now = Date.now()): string {
    let ts = now - SNOWFLAKE_EPOCH
    if (ts < 0) ts = 0
    if (ts === this.lastMs) {
      this.seq++
      if (this.seq > MAX_SEQ) {
        /* 同一毫秒耗尽 4096 个：自旋等到下一毫秒（单调，不回退）。 */
        while (now - SNOWFLAKE_EPOCH <= this.lastMs) now = Date.now()
        ts = now - SNOWFLAKE_EPOCH
        this.lastMs = ts
        this.seq = 0
      }
    } else {
      this.lastMs = ts
      this.seq = 0
    }
    /* ts<<22 | machine<<12 | seq。ts 用 BigInt 保证 41bit 不丢精度。 */
    const id = (BigInt(ts) << BigInt(MACHINE_BITS + SEQ_BITS))
      | (BigInt(this.machineId) << BigInt(SEQ_BITS))
      | BigInt(this.seq)
    return id.toString()
  }
}

/** 默认雪花生成器（单机机器号 1）。 */
export const defaultSnowflake = new Snowflake(1)

/**
 * 物理 ID 的合法形状（nginx 侧与路由侧共用同一口径，避免两处正则漂移）。
 *
 * **三种形态并存**（NAMING-01 存量零影响）：
 *   · 新名 `M<8位日期><base36 6位>` —— M20261127f8a3k2（6 位，编号与雪花 ID 同源）
 *   · 旧名 `M<8位日期><3位hex>`   —— M20261124a3f（迁移不改名，靠长度区分）
 *   · 老名 32 位小写 hex          —— 存量数据在迁移脚本跑完前仍是这个形状
 * 正则同时接受三者：resolvePhysical / refCountOf / releasePhysical / sharePhysical /
 * rebuildFromDisk 对旧数据照常工作，新格式磁盘名也能被正确解析（N-09）。
 * 与 privhub-core/src/index.ts:482 的同名正则逐字同步——两处独立维护，改一处必须改另一处。
 */
export const PHYSICAL_ID_RE = /^(M[0-9]{8}[0-9a-z]{6}|M[0-9]{8}[0-9a-f]{3}|[0-9a-f]{32})$/

/* ---------------- 载入时的形状裁决 ---------------- */

/**
 * 索引读入时的形状裁决：非法条目一律丢弃（索引损坏不值得让服务起不来）。
 *
 * 与 svc-links 的 `normalizeStore` 同口径：**宽容读取**。理由：索引是派生数据，
 * 少几条顶多让「这次没列出某个文件」，而一旦因为索引坏了拒绝启动，用户连
 * 「文件还在不在」都查不了 —— 那才是真的坏。
 */
export function normalizeStore(raw: unknown): FileIndexStore {
  const src = (raw ?? {}) as { version?: unknown; entries?: unknown }
  if (!Array.isArray(src.entries)) return { version: STORE_VERSION, entries: [] }
  const entries: FileEntry[] = []
  const seenId = new Set<string>()
  for (const e of src.entries) {
    if (!e || typeof e !== 'object') continue
    const o = e as Record<string, unknown>
    if (typeof o.id !== 'string' || o.id === '') continue
    if (seenId.has(o.id)) continue
    if (typeof o.project !== 'string' || o.project === '') continue
    if (typeof o.virtualPath !== 'string' || o.virtualPath === '') continue
    const virtualPath = normalizePath(o.virtualPath)
    if (virtualPath === '') continue
    const isDir = o.isDir === true
    const name = typeof o.name === 'string' && o.name !== '' ? o.name : nameOf(virtualPath)
    const ext = typeof o.ext === 'string' ? o.ext : extOf(name)
    const physicalId = typeof o.physicalId === 'string' && o.physicalId !== '' ? o.physicalId : null
    /* 文件必须有物理 ID（除非是还没搬过来的老库条目）；目录必须没有。
     * 形状不对的条目直接丢 —— 留一条"没有物理 ID 的文件"出去，读的时候必然 500。 */
    const source: FileEntry['source'] = o.source === 'legacy' ? 'legacy' : 'pool'
    if (!isDir && physicalId === null && source === 'pool') continue
    const aliases = Array.isArray(o.aliases)
      ? o.aliases.filter((a): a is string => typeof a === 'string' && a !== '').slice(0, MAX_ALIASES)
      : []
    const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
    seenId.add(o.id)
    entries.push({
      id: o.id,
      project: o.project,
      virtualPath,
      name,
      ext,
      isDir,
      size: num(o.size, 0),
      mtime: num(o.mtime, 0),
      physicalId,
      source,
      /* 多卷归属：flush() 写盘时该列就在条目对象里，加载时若不拷回来，
       * 运行时索引全部回落到默认卷（volumeId 缺省 = 默认卷）。后果是
       * storeops 的「decrypt + 指定目标卷」续跑判据 `entry.volumeId === target`
       * 永假 —— 中断→重启→重跑会重搬已搬条目（issue #6 跨重启场景）。
       * 空串/null 不写：与 createFile 的「默认卷留空」口径一致，旧索引零迁移。 */
      ...(typeof o.volumeId === 'string' && o.volumeId !== '' ? { volumeId: o.volumeId } : {}),
      /* 形态真值（schema 对齐，非新功能）：flush() 会把 storeinfo/storeops 写入的
       * `encrypted` 一并落盘，加载时丢了它，resolve.ts 的 7 字节探针残留判据
       * 与 files-explorer 的形态回显就会在重启后退化为「按明文猜」。只在确为
       * 布尔时保留，非布尔形状丢弃该列而不是丢条目（宽容读取口径）。 */
      ...(typeof o.encrypted === 'boolean' ? { encrypted: o.encrypted } : {}),
      ...(typeof o.legacyPath === 'string' && o.legacyPath !== '' ? { legacyPath: o.legacyPath } : {}),
      ...(typeof o.legacyRoot === 'string' && o.legacyRoot !== '' ? { legacyRoot: o.legacyRoot } : {}),
      ...(o.trashed === true ? { trashed: true } : {}),
      ...(o.trashed === true ? { trashedAt: num(o.trashedAt, 0) } : {}),
      ...(typeof o.trashedFrom === 'string' ? { trashedFrom: o.trashedFrom } : {}),
      ...(typeof o.trashedBy === 'string' ? { trashedBy: o.trashedBy } : {}),
      aliases,
      createdAt: num(o.createdAt, 0),
      at: num(o.at, 0),
      ...(typeof o.sha256 === 'string' && o.sha256 !== '' ? { sha256: o.sha256 } : {}),
      ...(typeof o.contentHash === 'string' && /^[0-9a-f]{64}$/i.test(o.contentHash)
        ? { contentHash: o.contentHash.toLowerCase() } : {}),
      /* I3 四表字段：宽容读取，旧索引无这些列时缺省 undefined（零迁移）。 */
      ...(typeof o.snowflake_id === 'string' && o.snowflake_id !== '' ? { snowflake_id: o.snowflake_id } : {}),
      ...(typeof o.physical_name === 'string' && o.physical_name !== '' ? { physical_name: o.physical_name } : {}),
      ...(typeof o.physical_path === 'string' && o.physical_path !== '' ? { physical_path: o.physical_path } : {}),
      ...(typeof o.file_type === 'string' && o.file_type !== '' ? { file_type: o.file_type } : {}),
      ...(typeof o.mime_type === 'string' && o.mime_type !== '' ? { mime_type: o.mime_type } : {}),
      ...(typeof o.md5 === 'string' && o.md5 !== '' ? { md5: o.md5 } : {}),
      ...(typeof o.status === 'string' ? { status: o.status as FileStatus } : {}),
      ...(typeof o.deleted_at === 'number' && Number.isFinite(o.deleted_at) ? { deleted_at: o.deleted_at } : {}),
      ...(Array.isArray(o.tags) ? { tags: o.tags.filter((t): t is string => typeof t === 'string') } : {}),
      /* v2 新增可选列：宽容读取 —— 旧索引文件没有这三列时缺省 undefined，
       * 不写迁移代码强刷（下游插件零感知）。形状不对的值一律丢弃该列而不是丢条目。 */
      ...(typeof o.physicalPath === 'string' && o.physicalPath !== '' ? { physicalPath: o.physicalPath } : {}),
      ...(o.personal === true ? { personal: true } : {}),
      ...(((): { access?: FileEntry['access'] } => {
        const a = o.access as Record<string, unknown> | undefined
        if (!a || typeof a !== 'object') return {}
        const vis = a.visibility === 'personal' || a.visibility === 'restricted' ? a.visibility : 'project'
        const out: NonNullable<FileEntry['access']> = { visibility: vis }
        if (typeof a.owner === 'string' && a.owner !== '') out.owner = a.owner
        if (a.readOnly === true) out.readOnly = true
        return { access: out }
      })()),
    })
  }
  return { version: STORE_VERSION, entries }
}

/* ---------------- 排序与分页 ---------------- */

export interface ListItem {
  id: string
  name: string
  ext: string
  isDir: boolean
  size: number
  sizeText: string
  mtime: string
  type: string
  virtualPath: string
}

/** 体积人类可读化（与 privhub-core 的 fmtSize 同口径，避免两处格式不一致）。 */
export function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (i === 0 ? Math.round(v) : Math.round(v * 10) / 10) + ' ' + units[i]
}

/**
 * 目录优先、再按名称排序 —— 与改造前 `core.listFiles` 的排序**逐字一致**
 * （`a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1`）。
 * 界面已有「先文件夹后文件」的肌肉记忆，换了顺序会被当成 bug。
 */
export function compareListItems(a: Pick<FileEntry, 'isDir' | 'name'>, b: Pick<FileEntry, 'isDir' | 'name'>): number {
  if (a.isDir === b.isDir) return a.name.localeCompare(b.name)
  return a.isDir ? -1 : 1
}

/** 把索引条目投影成前端需要的形状（**不含物理路径** —— 见方案 §4 的接口契约）。 */
export function toListItem(e: FileEntry): ListItem {
  return {
    id: e.id,
    name: e.name,
    ext: e.ext,
    isDir: e.isDir,
    size: e.size,
    sizeText: e.isDir ? '—' : fmtSize(e.size),
    mtime: e.mtime ? new Date(e.mtime).toISOString() : '',
    type: e.isDir ? '文件夹' : (e.ext.toUpperCase() || '文件'),
    virtualPath: e.virtualPath,
  }
}

/* ---------------- 冲突与重名 ---------------- */

export interface NameConflict {
  /** 冲突类型：同名不同内容 / 同名同内容。 */
  kind: 'same-name' | 'same-name-same-content'
  /** 已存在的条目（供前端展示「换成谁 / 保留谁」）。 */
  existing: FileEntry
}

/**
 * 在一个目录里找同名条目（上传前拦截用）。
 *
 * 注意口径：**只在同一个虚拟目录内判重名**，与改造前 `/upload` 的行为一致
 * （不同目录可以同名共存）。扁平化之后磁盘上没有目录，但**虚拟目录仍然是
 * 重名判定的边界** —— 这一点很容易在实现时想当然地写成"全库判重"，
 * 那会让「两个项目各有一份 README.md」变成冲突。
 */
export function findSameName(entries: Iterable<FileEntry>, project: string, virtualPath: string): FileEntry | null {
  const p = normalizePath(virtualPath)
  for (const e of entries) {
    if (e.project !== project) continue
    if (e.trashed) continue
    if (normalizePath(e.virtualPath) === p) return e
  }
  return null
}

/**
 * 命名候选：`报告.md` → `报告 (2).md` → `报告 (3).md`…
 *
 * 用户选「自动选择」时用它保留两份（**不删任何一份**）。为什么不用 mtime
 * 自动留一个：实测上传是流式落盘、分片会话用 `Date.now()`，**根本没采集
 * 客户端的 `File.lastModified`**，拿服务端落盘时间当"谁更新"没有依据，
 * 会静默丢掉用户刚传的那份。
 */
export function suggestName(entries: Iterable<FileEntry>, project: string, virtualPath: string): string {
  const p = normalizePath(virtualPath)
  const dir = dirOf(p)
  const name = nameOf(p)
  const taken = new Set<string>()
  for (const e of entries) {
    if (e.project !== project || e.trashed) continue
    if (dirOf(normalizePath(e.virtualPath)) === dir) taken.add(e.name.toLowerCase())
  }
  if (!taken.has(name.toLowerCase())) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const suffix = dot > 0 ? name.slice(dot) : ''
  for (let i = 2; i < 10000; i++) {
    const candidate = stem + ' (' + i + ')' + suffix
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  /* 极端情况（同名 1 万个）：退回时间戳，保证一定有解。 */
  return stem + ' (' + Date.now() + ')' + suffix
}

/** 别名表推送：去重、把新别名放最前、截断到上限（与 svc-links 同口径）。 */
export function pushAlias(aliases: string[], name: string): string[] {
  if (name === '') return aliases
  return [name, ...aliases.filter((a) => a !== name)].slice(0, MAX_ALIASES)
}
