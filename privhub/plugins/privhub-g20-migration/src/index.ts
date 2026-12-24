/**
 * privhub-g20-migration —— G20 闲时渐进迁移 · 第一步：只读 dry-run 扫描。
 *
 * ## 本单是什么 / 不是什么
 *
 * 本文件保留 G20-A 的只读 dry-run 扫描（§7.2 三条规则挑候选，先出清单给人看）；
 * G20-B（单文件收编原子）+ G20-C（闲时调度 + 背压）由 ./migration.ts 扩展实现，
 * 在本文件 apply() 末尾接同一套 guard 挂路由。A 的扫描判定逻辑一行未改。
 *
 * ## 为什么"复用孤儿判定"不是直接调 `reconcile()`
 *
 * 工单 A-06 要求复用 I3.reconcile 的 orphan 口径（`index-api.ts:424-429`）：
 * 盘上一个物理名，索引里没有条目引用它 → orphan。判据是**物理名集合的差集**。
 * 但 `reconcile()` 本体在 `index-api.ts:388-437` 里会调 `ledger.jobOpen/jobAtom/jobClose`
 * 和 `this.emit('job:closed')` —— 那是写 I4 账本，违反本单"一字节都不动"的硬约束。
 * 因此这里**照抄判据**（同一份 `fi.all()` 取物理名集合，同样的 `physical_name ?? physicalId`
 * 口径），不调 reconcile 本体。口径一致，副作用为零。
 *
 * ## 候选三类（§7.2；一个文件可同时命中多类）
 *
 * 1. `legacy-unindexed`：物理名是老格式（32 位 hex / 旧 3 位 hex M 名）且不在 I3 索引 → 未入库孤儿
 * 2. `encrypted`：`PHENC1\0\x01` 头 → 需经 I6 解密后重入
 * 3. `nested-path`：不在池根第一层（tiered 子目录 / 项目子目录）→ 需平铺到 .pool
 *
 * ## 契约（G20-A 派单 §6）
 *
 * - 服务一律走 `ctx.reflect.get`（L3 自动发现的插件在 core 之后挂载，但仍不静默依赖 inject）
 * - 路由：`ctx.privhub.route(path, handler, label)`（core·PrivHubStore.route，含冻结闸与 label 账目）
 * - 鉴权：`privhub.requireUser(req,res)` + `roleAtLeast(u.role,'system_admin')`（core 里角色名是 system_admin，
 *   工单里的 sys_admin 是简写）
 * - 返回：`{ ok, ... }` JSON，与现有插件同款
 *
 *
 * 路由一览（全部系统管理员）：
 *   A（只读）：GET /scan  /status  /candidates
 *   B+C（写）：POST /prepare（灌入 A 的候选）/execute（单个或批量）/retry
 *             POST /start  /pause  /resume  /tick（受控回调钩子）
 *             GET|POST /state  /config（GET 读，POST 改策略）
 *
 * ## 系统边界（6.1 / issue#13 · 2026-12-21，蓝图 bp-3D §6.1）
 *
 * 本 G20 后端与 G7 storeops（`privhub-svc-storage/src/storeops`）历史上并存、同写 I4 账本。
 * 职责边界以此为准，避免两套逻辑对同一批文件口径不一：
 *   · **权威搬移入口 = G7 storeops**（`/api/storeops/*` + `/api/storeinfo/*`），配合唯一前端面板
 *     `privhub-store-ops`（slot `admin-storeops`）。用户/运维发起的扫描与搬移一律走 G7。
 *   · **G20 定位 = 遗留内部调度**（`/api/migration/*`）：无活跃前端面板（本插件无 `client/` 目录）。
 *     保留其只读 A 路（scan/status/candidates）供老库盘点；B/C 写路由为历史兼容保留，
 *     新流程不得再经 G20 发起搬移。两者若同时作用于同一批文件，以 G7 结果为准。
 *   · 两者共享 I4 账本口径（jobOpen/Atom/Close），jobId 只是关联键，不跨系统复用。
 *   本轮（issue#13）只澄清边界 + 修 jobClose 收口，不删 G20 路由（详见交付报告「未修项」）。
 *
 * @module privhub-g20-migration
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { open as fsOpen, readdir as fsReaddir, stat as fsStat } from 'node:fs/promises'
import { join, resolve as resolvePath, relative } from 'node:path'
import { json, roleAtLeast } from '../../privhub-core/src/index'
import { msgOf } from '../../privhub-core/src/json-store'
import { MigrationEngine, parseScanRootsEnv } from './migration'

export const name = 'privhub-g20-migration'
/* 不 inject 具体服务：L3 自动发现装配期就能挂载；依赖全部运行期 reflect 探测，
 * 缺失时路由给出明确 503，而不是装配失败拖垮整个进程。 */
export const inject: string[] = []

/* ---------------- 最小服务形状（只声明本单用到的只读方法） ---------------- */

interface IndexEntryLike {
  physical_name?: unknown
  physicalId?: unknown
  isDir?: unknown
  trashed?: unknown
}

interface FileIndexLike {
  all(): readonly IndexEntryLike[]
  getByPath?(project: string, virtualPath: string): unknown
  /** 池目录（默认卷）。卷服务可用时由 volumes.poolDirOf 补齐其它卷。 */
  poolDir?: string
  /** 文件库根（项目顶层目录所在）。 */
  dataFiles?: string
}

interface VolumesLike {
  roots?(): string[]
  defaultRoot?: string
  poolDirOf?(volumeId: string | null | undefined): string
  list?(): Array<{ id: string; root: string }>
}

interface PrivhubLike {
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  requireUser(req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null
}

function svcOf<T>(ctx: Context, key: string): T | null {
  try {
    const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
    return (r?.get?.(key, false) as T | undefined) ?? null
  } catch {
    return null
  }
}

/* ---------------- 候选项与统计 ---------------- */

export type CandidateClass = 'legacy-unindexed' | 'encrypted' | 'nested-path'

export interface Candidate {
  /** 盘上绝对路径（系统管理员可见；是清单的核心信息）。 */
  path: string
  /** 物理名（basename）。 */
  name: string
  /** 命中的类别，可多个（§7.2：一个文件可命中多类，都要标出来）。 */
  classes: CandidateClass[]
  /** 该文件属于哪个扫描根（卷根或默认库根）。 */
  root: string
  /** 是否在 .pool 池内。 */
  inPool: boolean
  /** 文件大小（字节）。 */
  size: number
  /** 扫不出来时的原因（如读头失败），有值则仅作提示，不影响其它类判定。 */
  note?: string
  /** 老库只读盘点的回收站登记口径（3-C §7.2 / §6.2）：仅额外老库根 .trash 内文件带此字段。 */
  trash?: {
    /** 固定「回收站中」。 */
    status: '回收站中'
    /** 归属项目（按 6.4 从 .trash 下顶层目录推导）。 */
    project: string
    /** 原地址（相对老库根的回收站前路径）。 */
    originalPath: string
    /** 软删时间（缺失时按盘点时间起算并告警）。 */
    deletedAt: number
    /** 剩余保留天数（默认 30，按 ttlMs 计算）。 */
    remainingDays: number
    /** 缺失删除时间时的告警。 */
    warning?: string
  }
  /** 回收站中条目不参与项目空间哈希去重、不二次移入回收站。 */
  noDedup?: boolean
  noRetrash?: boolean
}

export interface ScanCounts {
  legacyUnindexed: number
  encrypted: number
  nestedPath: number
  /** 至少命中一类的文件数（去重）。 */
  candidatesTotal: number
  /** 实际扫过的文件数（含非候选）。 */
  scanned: number
  /** 读失败（权限/竞态删除等）的文件数。 */
  errors: number
}

export interface ScanReport {
  ok: boolean
  startedAt: number
  finishedAt: number
  roots: string[]
  counts: ScanCounts
  candidates: Candidate[]
}

/** 规整空报告（status API 在未扫描过时返回）。 */
function emptyReport(): ScanReport {
  return {
    ok: true, startedAt: 0, finishedAt: 0, roots: [],
    counts: { legacyUnindexed: 0, encrypted: 0, nestedPath: 0, candidatesTotal: 0, scanned: 0, errors: 0 },
    candidates: [],
  }
}

/* ---------------- 判定规则（§7.2） ---------------- */

/** §7.2 第 1 条要的"老格式"：32hex 或 M+3hex（新名 M+6base36 不算）。
 * 与 core.ts / core/index.ts 的 PHYSICAL_ID_RE 三形状口径对应，这里只取老形状那一支。 */
const LEGACY_NAME_RE = /^(M[0-9]{8}[0-9a-f]{3}|[0-9a-f]{32})$/
/** PHENC1 头：magic 8 字节 = "PHENC1\0\x01"。 */
const PHENC1_MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])

/** 只读前 8 字节判 PHENC1；绝不整读文件（大卷保护）。 */
async function hasPhenc1Header(abs: string): Promise<boolean> {
  const fh = await fsOpen(abs, 'r')
  try {
    const head = Buffer.alloc(PHENC1_MAGIC.length)
    const { bytesRead } = await fh.read(head, 0, head.length, 0)
    return bytesRead >= PHENC1_MAGIC.length && head.equals(PHENC1_MAGIC)
  } finally {
    await fh.close()
  }
}

/** 让出事件循环：大卷分批扫描，不长期占用（为 G20-C 背压打基础，本单不实现背压）。 */
function yieldToLoop(): Promise<void> {
  return new Promise((r) => setImmediate(r))
}

/**
 * 取 I3 索引里全部物理名（**与 reconcile 的 `seen` 同一口径**：`physical_name ?? physicalId`）。
 * 这是 A-06「复用孤儿判定」的落点：差集判据照抄，但不调 reconcile 本体（它会写 I4 账本）。
 */
function indexedPhysicalNames(fi: FileIndexLike): Set<string> {
  const out = new Set<string>()
  for (const e of fi.all() ?? []) {
    if (e.isDir === true || e.trashed === true) continue
    const name = typeof e.physical_name === 'string' && e.physical_name !== ''
      ? e.physical_name
      : (typeof e.physicalId === 'string' ? e.physicalId : '')
    if (name !== '') out.add(name)
  }
  return out
}

/**
 * 扫描根集合：已配置卷根 + 文件库根 + 运维配置的额外根（bp-data §8.3 跨卷根兜底范式）。
 * 兼容式：老库在哪由生产侧配置（extraRoots），程序遍历全部已知根，不依赖主人先给具体路径。
 * 去重、存在性由 walk 内部兜底（不存在的根静默跳过，不影响其它根）。
 */
function scanRoots(fi: FileIndexLike | null, vols: VolumesLike | null, extraRoots: readonly string[] = []): string[] {
  const out: string[] = []
  const push = (p: unknown): void => {
    if (typeof p !== 'string' || p.trim() === '') return
    const abs = resolvePath(p)
    if (!out.includes(abs)) out.push(abs)
  }
  push(vols?.defaultRoot)
  push(fi?.dataFiles)
  if (vols && typeof vols.roots === 'function') {
    try { for (const r of vols.roots()) push(r) } catch { /* 卷服务故障不影响默认根扫描 */ }
  }
  for (const r of extraRoots) push(r) // 运维配置的额外根（老库挂载点），后于已配置卷根
  return out
}

/** 池目录集合（用于判定 inPool / nested-path）。 */
function poolDirs(fi: FileIndexLike | null, vols: VolumesLike | null, roots: string[]): string[] {
  const out: string[] = []
  const push = (p: unknown): void => {
    if (typeof p !== 'string' || p.trim() === '') return
    const abs = resolvePath(p)
    if (!out.includes(abs)) out.push(abs)
  }
  if (vols && typeof vols.poolDirOf === 'function') {
    try {
      push(vols.poolDirOf(null))
      for (const v of vols.list?.() ?? []) push(vols.poolDirOf(v.id))
    } catch { /* 回落到默认池 */ }
  }
  push(fi?.poolDir)
  for (const r of roots) push(join(r, '.pool'))
  return out
}

/** 该文件是否在某个池目录内（含 tiered 子目录）。 */
function poolOf(abs: string, pools: string[]): string | null {
  for (const p of pools) {
    const rel = relative(p, abs)
    /* rel === '' 表示目录本身就是池根（平层池），必须算在内。 */
    if ((rel !== '' && rel.startsWith('..')) || rel.includes('\0')) continue
    return p
  }
  return null
}

/* ---------------- 扫描主逻辑 ---------------- */

const BATCH = 64 // 每 64 个文件让出一次事件循环

interface ScanInternal {
  candidates: Candidate[]
  counts: ScanCounts
  roots: string[]
}

/**
 * 执行只读扫描。返回清单 + 三类统计；**不写任何文件/索引/账本**。
 *
 * 扫描范围：每个根的 `.pool`（递归，含 tiered 子目录）+ 根下项目目录（非 .pool/隐藏目录）。
 * 跳过：符号链接、隐藏目录、`.library-view`；系统库根的 `.trash` 跳过（那是本系统的回收站），
 * 但运维配置的【额外老库根】下的 `.trash` 要扫——蓝图 3-C §6.2"所有文件含回收站都在迁移范围"。
 *
 * extraRoots 未传时回落到 ENV（PRIVHUB_G20_SCAN_ROOTS），保证被直接 import 调用时也兼容式发现。
 */
export async function scanCandidates(ctx: Context, extraRoots?: readonly string[]): Promise<ScanReport> {
  const startedAt = Date.now()
  const fi = svcOf<FileIndexLike>(ctx, 'fileindex')
  const vols = svcOf<VolumesLike>(ctx, 'volumes')
  const extra = extraRoots ?? parseScanRootsEnv()
  const roots = scanRoots(fi, vols, extra)
  const oldRoots = new Set(extra.map((r) => resolvePath(r)))
  const pools = poolDirs(fi, vols, roots)
  const indexed = fi ? indexedPhysicalNames(fi) : new Set<string>()
  const report: ScanInternal = {
    candidates: [],
    counts: { legacyUnindexed: 0, encrypted: 0, nestedPath: 0, candidatesTotal: 0, scanned: 0, errors: 0 },
    roots,
  }

  let sinceYield = 0
  /** 扫一个目录（递归）。depth 用于判 nested-path；池根第一层是平层，更深是 tiered。
   *  trashBase 非 null 表示当前正处于「额外老库根 .trash」内，按 3-C §7.2 登记回收站口径。 */
  const walk = async (dir: string, root: string, poolRoot: string | null, depth: number, allowTrash: boolean, trashBase: string | null = null): Promise<void> => {
    let ents
    try {
      ents = await fsReaddir(dir, { withFileTypes: true })
    } catch {
      return // 目录不存在/无权限：跳过（只读扫描绝不因此报错中断）
    }
    for (const ent of ents) {
      if (ent.name.startsWith('.')) {
        /* 额外老库根的 .trash 纳入扫描（蓝图 3-C §6.2：回收站文件也在迁移范围）；
         * 系统库根自身的 .trash 跳过，避免把本系统已入回收站的条目当孤儿重复收编。 */
        if (!(ent.name === '.trash' && allowTrash && trashBase === null)) continue
      }
      if (ent.name === '.library-view') continue
      const abs = join(dir, ent.name)
      if (ent.isSymbolicLink()) continue // 不跟随链接，防止扫出卷根
      if (ent.isDirectory()) {
        await walk(abs, root, poolRoot, depth + 1, allowTrash,
          trashBase ?? (ent.name === '.trash' && allowTrash ? abs : null))
        continue
      }
      if (!ent.isFile()) continue

      report.counts.scanned++
      const c: Candidate = {
        path: abs,
        name: ent.name,
        classes: [],
        root,
        inPool: poolRoot !== null,
        size: 0,
      }

      /* 类 1：老命名 + 不在索引（复用 reconcile 的 orphan 差集口径）。
       * 只有物理名形状像老格式且索引里找不到它时才算；新格式名即使不在索引也不在此类
       * （§7.2 原文限定"老格式"）。 */
      if (LEGACY_NAME_RE.test(ent.name) && !indexed.has(ent.name)) {
        c.classes.push('legacy-unindexed')
      }

      /* 类 2：PHENC1 头（只读前 8 字节） */
      try {
        if (await hasPhenc1Header(abs)) c.classes.push('encrypted')
      } catch (e) {
        c.note = '读文件头失败：' + msgOf(e)
      }

      /* 类 3：非平层路径。池内只有第一层（depth=0）算平层；tiered 子目录、项目子目录算非平层。 */
      if (depth > 0) c.classes.push('nested-path')

      let deletedAt = 0
      try {
        const st = await fsStat(abs)
        c.size = st.size
        deletedAt = st.mtimeMs
      } catch (e) {
        c.note = c.note ?? ('取文件大小失败：' + msgOf(e))
      }

      /* 3-C §7.2 回收站登记口径：额外老库根 .trash 内的文件按 6.4 推导归属、
       * 状态登记「回收站中」、保留原地址与剩余天数；不参与哈希去重、不二次移入回收站。 */
      if (trashBase !== null) {
        const rel = relative(trashBase, abs).replace(/\\/g, '/')
        const parts = rel.split('/')
        const project = parts.length > 1 ? parts[0] : ''
        const retentionDays = 30
        const at = deletedAt > 0 ? deletedAt : report.startedAt
        const remainingDays = Math.max(0, Math.ceil(retentionDays - (Date.now() - at) / 86400000))
        c.trash = {
          status: '回收站中',
          project,
          originalPath: project ? rel.slice(project.length + 1) : rel,
          deletedAt: at,
          remainingDays,
          ...(deletedAt === 0 ? { warning: '缺失删除时间，按盘点时间起算' } : {}),
        }
        c.noDedup = true
        c.noRetrash = true
      }

      if (c.classes.length > 0 || c.trash) {
        report.candidates.push(c)
        if (c.classes.includes('legacy-unindexed')) report.counts.legacyUnindexed++
        if (c.classes.includes('encrypted')) report.counts.encrypted++
        if (c.classes.includes('nested-path')) report.counts.nestedPath++
        report.counts.candidatesTotal++
      }
      if (c.note) report.counts.errors++

      if (++sinceYield >= BATCH) {
        sinceYield = 0
        await yieldToLoop()
      }
    }
  }

  for (const root of roots) {
    /* 项目目录：根下第一层非隐藏目录（项目名），排除 .pool/.trash 由 walk 的 startsWith('.') 处理。
     * 这里直接扫根本身：根下的普通文件（理论上没有）也会被看见；项目目录递归 depth 从 0 起，
     * 即项目根下的文件算平层（与 legacy 平层布局一致）。 */
    await walk(root, root, null, 0, oldRoots.has(root))

    /* 池目录：递归扫，池根第一层 depth=0（平层），子目录 depth>=1（tiered → 非平层候选）。 */
    const pr = poolOf(join(root, '.pool'), pools) !== null ? join(root, '.pool') : null
    if (pr) await walk(pr, root, pr, 0, oldRoots.has(root))
  }

  return {
    ok: true,
    startedAt,
    finishedAt: Date.now(),
    roots,
    counts: report.counts,
    candidates: report.candidates,
  }
}

/* ---------------- 装配 ---------------- */

export function apply(ctx: Context): void {
  let last: ScanReport = emptyReport()
  let running = false

  /* G20-B+C：收编原子 + 闲时调度引擎（状态载入失败经 status 路由回显，不拖垮装配）。 */
  const engine = new MigrationEngine(ctx)

  const ph = svcOf<PrivhubLike>(ctx, 'privhub')
  if (!ph || typeof ph.route !== 'function' || typeof ph.requireUser !== 'function') {
    console.error('[g20-migration] 未能拿到 privhub 路由/鉴权服务，G20-A 扫描接口不可用（装配顺序异常）')
    return
  }

  const guard = (req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null => {
    const u = ph.requireUser(req, res)
    if (!u) return null
    if (!roleAtLeast(u.role, 'system_admin')) {
      json(res, 403, { ok: false, error: '仅系统管理员可执行迁移扫描' })
      return null
    }
    return u
  }

  /** dry-run 扫描：GET 启动（只读，可用 GET；不写任何数据）。 */
  ph.route('/privhub/api/migration/scan', async (req, res) => {
    if (!guard(req, res)) return
    if (running) return json(res, 409, { ok: false, error: '已有扫描进行中' })
    running = true
    try {
      /* 等配置落盘读取完成，再用运行期 /config 配的 extraRoots（老库挂载点）兜底扫描。 */
      await engine.ready
      const report = await scanCandidates(ctx, engine.getConfig().extraRoots ?? [])
      last = report
      json(res, 200, report)
    } catch (e) {
      json(res, 500, { ok: false, error: '扫描失败：' + msgOf(e) })
    } finally {
      running = false
    }
  }, 'g20-migration-scan')

  /** 状态查询：A 扫描统计 + B/C 调度状态（迁移进度已落盘，重启不丢）。 */
  ph.route('/privhub/api/migration/status', async (req, res) => {
    if (!guard(req, res)) return
    await engine.ready
    const { startedAt, finishedAt, counts, roots } = last
    json(res, 200, {
      ok: true,
      running,
      hasScan: startedAt > 0,
      startedAt,
      finishedAt,
      roots,
      counts,
      /* A 段扫描仍是内存快照（重启需重新 scan）；B/C 的迁移 state 已落盘，见 migration 字段。 */
      scanPersistence: 'memory-only',
      migration: engine.status(),
    })
  }, 'g20-migration-status')

  /** 清单查询：返回最近一次扫描的候选（可按 class 过滤）。仍然是只读。 */
  ph.route('/privhub/api/migration/candidates', async (req, res) => {
    if (!guard(req, res)) return
    const url = new URL(req.url ?? '/', 'http://localhost')
    const cls = url.searchParams.get('class') as CandidateClass | null
    const limitRaw = Number(url.searchParams.get('limit') ?? '500')
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 5000) : 500
    let list = last.candidates
    if (cls === 'legacy-unindexed' || cls === 'encrypted' || cls === 'nested-path') {
      list = list.filter((c) => c.classes.includes(cls))
    }
    json(res, 200, { ok: true, total: list.length, truncated: list.length > limit, candidates: list.slice(0, limit) })
  }, 'g20-migration-candidates')

  /* G20-B+C 写侧路由（复用上面同一个 guard，权限门槛一致：系统管理员）。 */
  engine.registerRoutes(ph, guard)
}
