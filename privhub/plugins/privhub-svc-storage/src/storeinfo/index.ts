/**
 * 存储信息收集服务（privhub-svc-storeinfo）—— 存储搬迁重构 §二（v2 修订）
 *
 * 职责一句话：**只读索引 + 登记进 fileindex，不搬任何字节** —— 与执行块
 * （privhub-storeops，阶段 2）解耦。
 *
 * ## 它解决什么
 *
 * `scanLegacyRoot` 语义绑定老库迁移（「老库根」）；这里需要一个通用入口：
 * 对**任意已注册卷**（或默认库根）递归扫描所有实际存在的文件（v2：**含个人空间**，
 * 不分归属），按「项目名=卷根下第一层目录名」登记进 fileindex —— 与
 * scanLegacyRoot 完全相同的路径→project/virtualPath 语义（现在两者都走
 * FileIndexService.scanRoot，一份实现，不会漂移）。
 *
 * ## v2 修订要点（主人 2026-11-20 三条反馈）
 *
 * 1. 每条登记写 `physicalPath` 快照（绝对路径）；volumeId+池 ID 仍是权威判定。
 * 2. 全量扫描含个人空间 → 本功能定位为**超级管理员专属**的全库备份/加解密工具，
 *    所有路由 `roleAtLeast(u.role,'system_admin')`，普通管理员也 403。
 * 3. `access` 初始值自动填充（owner/visibility），`personal` 标记个人空间条目。
 *    这两个字段本轮**只存/显示，不做任何控制逻辑**；用户侧 files/查重/图谱
 *    链路照旧排除个人空间 —— 隐私边界不变（设计稿 §六）。
 *
 * ## 蓝绿
 *
 * 待命槽不跑后台扫描（`ctx.privhub.standby` 闸门，与 migrate.ts 同口径）：
 * 待命槽里跑后台写 = 与在线槽并发写同一数据根。
 *
 * @module privhub-svc-storeinfo
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { realpath, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve as resolvePath, sep as pathSep } from 'node:path'
import { json, readBody, roleAtLeast } from '../../../privhub-core/src/index'
import { msgOf } from '../../../privhub-core/src/json-store'
import type { FileIndexService, BatchResult } from '../../../privhub-svc-fileindex/src/index'
import type { FileEntry } from '../../../privhub-svc-fileindex/src/core'
/* bp-data §8.3：抽样口径与 P-RESOLVE / store.read 共用同一套老库跨卷根候选。 */
import { legacyCrossRootPaths } from '../storeops/resolve'
/* bp-3C §6.9：卷级统计须计入 .pool 物理文件（只读盘扫，不改动字节）。 */
import { physicalCountersOf } from '../volumes/physical-stats'

export const name = 'privhub-svc-storeinfo'
/* privhub：路由注册（svc.route）与 requireUser / standby 闸门。
 * storage：密文明文长度换算（plainSizeOf）与 status 的抽样 isEncrypted。
 *
 * fileindex / volumes **不进 inject**，运行期 reflect 探测（见 fileindexOf 注释）：
 * 老部署没装 fileindex 时扫描端点降级 503，不影响插件挂载。 */
export const inject = ['privhub', 'audit', 'storage']

declare module '@deepseek-ai/cordis' {
  interface Context {
    storeinfo: StoreInfoService
  }
}

/* 与 migrate.ts 的 fileindexOf 同一套模式（照抄）：cordis 的 Context 是 Proxy，
 * 访问未 inject 的服务名会抛，而不是返回 undefined；reflect.get(name, false)
 * 是框架给的非严格查找 —— 正是这里要的语义。 */
function fileindexOf(ctx: Context): FileIndexService | null {
  try {
    const fi = (ctx as unknown as { reflect?: { get: (n: string, strict?: boolean) => unknown } })
      .reflect?.get('fileindex', false) as FileIndexService | undefined
    return fi && typeof fi.get === 'function' ? fi : null
  } catch {
    return null
  }
}

/** 卷服务形状（只要本插件用到的那几个方法；运行期探测，可能不存在）。 */
interface VolumesLike {
  list?: () => Array<{ id: string; root: string; label: string; role: string }>
  defaultRoot?: string
  resolveDir?: (id: string | null | undefined) => { dir: string; online: boolean; volumeId: string | null }
}

function volumesOf(ctx: Context): VolumesLike | null {
  try {
    const v = (ctx as unknown as { reflect?: { get: (n: string, strict?: boolean) => unknown } })
      .reflect?.get('volumes', false) as VolumesLike | undefined
    return v ?? null
  } catch {
    return null
  }
}

/** 扫描要跳过的系统目录名（`.pool`/`.trash` 与一切 `.` 开头项在 scanRoot 里本来就跳）。 */
const SKIP_DIRS = ['.library-view']

export interface ScanOpts {
  onProgress?: (done: number, total: number, current: string) => void
  signal?: { aborted: boolean }
}

/** issue#19：扫描逐文件明细（常规扫描只看非隐藏目录；.pool 走预对齐）。 */
export interface ScanFileDetail {
  project: string
  virtualPath: string
  physicalPath: string
  kind: 'created' | 'updated'
  sha256: string
}

export interface ScanResult {
  scanned: number
  created: number
  updated: number
  failed: BatchResult['failed']
  /** issue#19：逐文件「扫到」明细（最多 500 条，避免大卷内存膨胀）；附加字段，原口径不变。 */
  files?: ScanFileDetail[]
}

export interface StatusResult {
  volumeId: string | null
  /** 该卷索引条目数（文件，非目录；不含未预对齐的 .pool 物理文件）。 */
  entries: number
  /** 该卷 `.pool` 中的物理文件数与字节数（只读盘扫，蓝图 3C §6.9）。 */
  poolFiles: number
  poolBytes: number
  /** 该卷物理文件总数与总字节数（索引条目 ∪ .pool 物理文件，按绝对路径去重）。 */
  physicalFiles: number
  physicalBytes: number
  /** physicalPath 快照与当前 resolvePhysical 不一致的条目数（快照漂移）。 */
  pathDrift: number
  /** 抽样密文数（≤200 条 isEncrypted，采样口径：设计稿 §三「不逐条入库」）。 */
  sampledEncrypted: number
  sampled: number
  /** 地址需校正的逐条明细（前端点开「地址需校正的文件 N 个」用；最多 200 条）。
   *  主人在生产端看到的「路径漂移 203」必须能点开核对：这是内部快照口径，
    * 界面只用人话标签呈现，字段本身不改名。 */
  driftRecent: Array<{
    id: string
    project: string
    virtualPath: string
    recordedPath: string
    resolvedPath: string
  }>
}

export class StoreInfoService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'storeinfo')
  }

  /**
   * 取 privhub 服务（core·L1）。
   * 家族合并后本类由 svc-storage 装配（svc-storage 不 inject privhub），Context 代理
   * 对未 inject 的服务是「取值即抛」—— 一律走 reflect 非严格查找（缺失返回 undefined）。
   */
  private phOf(): { dataRoot: string; standby: boolean; users: Map<string, { personalDir?: string; displayName?: string; username: string }> } | undefined {
    try {
      return (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('privhub', false) as never
    } catch { return undefined }
  }

  /**
   * I1 / N7：文件库根（data-files）——**永不取 volumes.defaultRoot**（那可能是 data 系统目录）。
   * 优先 PRIVHUB_DATA_FILES（env），其次 core 的 dataFiles（若暴露），最后 <dataRoot>/data-files。
   */
  private defaultRootOf(): string {
    const ph = this.phOf() as { dataRoot?: string; dataFiles?: string } | undefined
    return resolvePath(process.env.PRIVHUB_DATA_FILES?.trim() || ph?.dataFiles || join(ph?.dataRoot || process.env.PRIVHUB_DATA_ROOT?.trim() || process.cwd(), 'data-files'))
  }

  /**
   * 解析卷根：null/'' → data-files 文件库；有 id → volumes.list() 里找该卷 root。
   * realpath 自证：路径必须在允许的根集合内（data-files 或已注册卷根），否则拒绝。
   */
  private async rootOf(volumeId: string | null): Promise<string | null> {
    const root = volumeId === null || volumeId === '' ? this.defaultRootOf() : (() => {
      const vols = volumesOf(this.ctx)
      const v = vols?.list?.().find((x) => x.id === volumeId)
      return v ? resolvePath(v.root) : null
    })()
    if (!root) return null
    /* realpath 自证：junction/symlink 不能把扫描根escapes到别处（3-C §7 路径安全）。 */
    let real: string
    try { real = await realpath(root) } catch { return null }
    /* Windows 8.3 短路径（%TEMP%=C:\Users\ADMINI~1\...）与 realpath 长路径指向同一目录，
     * 但字符串不相等；白名单也必须过 realpath 并按平台归一化比较，否则显式配置库根 +
     * 短路径环境下「默认库根 / 任意已注册卷」全部误报 400「卷不存在」。 */
    const norm = (p: string): string => {
      const s = String(p || '').replace(/[\\/]+$/, '')
      return process.platform === 'win32' ? s.toLowerCase() : s
    }
    const candidates = [this.defaultRootOf(), ...(volumesOf(this.ctx)?.list?.().map((v) => v.root) ?? [])]
    const allowed = await Promise.all(candidates.map(async (c) => {
      try { return await realpath(resolvePath(c)) } catch { return resolvePath(c) }
    }))
    if (!allowed.some((a) => norm(real) === norm(a) || norm(real).startsWith(norm(a) + pathSep))) return null
    return real
  }

  /** 个人空间目录名 → 归属者**显示名**。找不到对应用户的目录（退休名）owner 记空串。 */
  private personalOwnerMap(): Map<string, string> {
    const ph = this.phOf()
    const map = new Map<string, string>()
    if (!ph || !ph.users) return map
    for (const u of ph.users.values()) {
      const d = String(u.personalDir ?? '').trim()
      if (d !== '') map.set(d, u.displayName || u.username)
    }
    return map
  }

  /**
   * 全量扫描一个卷根（含个人空间，不分归属），登记/更新进 fileindex。
   *
   * 单飞由路由层负责（busy 闸门）；本方法可重入、幂等：同一虚拟路径已登记
   * 则只刷新元数据。已有 pool 条目绝不被翻回（scanRoot 内既有语义）。
   */
  async scanVolume(volumeId: string | null, opts: ScanOpts = {}): Promise<ScanResult> {
    const root = await this.rootOf(volumeId)
    if (!root) throw new Error('卷不存在：' + volumeId)
    const fi = fileindexOf(this.ctx)
    if (!fi) throw new Error('主索引服务未就绪（ctx.fileindex 不可用）')
    const owners = this.personalOwnerMap()
    const volId = volumeId || null
    /* S4/I2：密文真值探测（isEncrypted/plainSize）。plainSizeOf 每文件先于 onEntry 调用，
     * 把真值记入 map，onEntry 落库时消费——禁止写死 isEncrypted=false。 */
    const shapeByPath = new Map<string, { encrypted: boolean; plainSize: number }>()
    /* issue#19：逐文件明细（上限 500，仅展示用；不改变 scanned/created/updated 口径）。 */
    const files: ScanFileDetail[] = []
    const res = await fi.scanRoot({
      root,
      source: 'scan',
      skipDirs: SKIP_DIRS,
      /* issue#19：常规扫描新录入/更新条目顺带算 sha256（fileindex 已有选项，此前全仓 0 处传 true）。
       * 不做全库事后补算、不碰 fileindex 默认行为；加密文件此处算的是磁盘密文哈希（见交付报告）。 */
      computeSha: true,
      signal: opts.signal,
      onProgress: opts.onProgress,
      /* 密文自动换算明文长度（plainSizeOf 口径，与 scanLegacyRoot 同一套）。 */
      plainSizeOf: async (absPath: string, diskSize: number): Promise<number> => {
        const st = await stat(absPath).catch(() => null)
        if (!st) return diskSize
        try {
          /* StorageLike 接口未声明 isEncrypted/plainSize（运行期 ctx.storage 有，
           * 见 svc-storage/index.ts:456/475）；显式收窄，不改公共接口。 */
          const probe = this.ctx.storage as typeof this.ctx.storage & {
            isEncrypted(file: string): Promise<boolean>
            plainSize(file: string): Promise<number>
          }
          const encrypted = await probe.isEncrypted(absPath)
          const plain = await probe.plainSize(absPath)
          shapeByPath.set(absPath, { encrypted, plainSize: plain })
          return plain
        } catch {
          shapeByPath.set(absPath, { encrypted: false, plainSize: diskSize })
          return diskSize
        }
      },
      /* 每条登记/更新后补 v2 新列。 */
      onEntry: (absPath: string, entry: FileEntry, kind?: 'created' | 'updated'): void => {
        /* issue#19：fileindex.scanRoot 只写老列 sha256；同步镜像到新列 contentHash，
         * 否则 /index/hash/build 见 sha256 即跳过，分片里永远没有 contentHash。 */
        const sha = String(entry.sha256 || entry.contentHash || '').trim().toLowerCase()
        if (/^[0-9a-f]{64}$/.test(sha)) {
          entry.sha256 = sha
          entry.contentHash = sha
        }
        /* issue#19：逐文件明细（sha256 有无一眼可见，供扫描面板展开核对）。 */
        if (files.length < 500) files.push({
          project: entry.project,
          virtualPath: entry.virtualPath,
          physicalPath: absPath,
          kind: kind === 'updated' ? 'updated' : 'created',
          sha256: sha,
        })
        /* physicalPath 快照：绝对路径，本功能/后续搬移展示「实际位置」用。 */
        entry.physicalPath = absPath
        /* S4：真值探测结果落库（encrypted 是附加字段，不删旧字段）。 */
        const shape = shapeByPath.get(absPath)
        if (shape) {
          ;(entry as unknown as { encrypted?: boolean }).encrypted = shape.encrypted
          entry.size = shape.plainSize
        }
        const owner = owners.get(entry.project)
        if (owner !== undefined) {
          /* 个人空间条目：owner=该目录归属用户的显示名 + personal 标记。 */
          entry.personal = true
          entry.access = { owner, visibility: 'personal' }
        } else {
          entry.personal = undefined
          entry.access = { visibility: 'project' }
        }
        /* 显式落卷 id（null 时不写字段，与 createFile 的「默认卷留空」口径一致）。 */
        if (volId) entry.volumeId = volId
        else entry.volumeId = undefined
      },
    })
    return { ...res, files }
  }

  /** 该卷的状态统计：条目数 / 快照漂移数 / 抽样密文数。 */
  async status(volumeId: string | null): Promise<StatusResult> {
    const fi = fileindexOf(this.ctx)
    if (!fi) throw new Error('主索引服务未就绪（ctx.fileindex 不可用）')
    const volId = volumeId || null
    const files = fi.all().filter((e) => !e.isDir && !e.trashed && (e.volumeId ?? null) === volId)
    let pathDrift = 0
    const driftRecent: NonNullable<StatusResult['driftRecent']> = []
    for (const e of files) {
      const cur = fi.resolvePhysical(e)
      if (e.physicalPath && cur && resolvePath(e.physicalPath) !== resolvePath(cur)) {
        pathDrift++
        /* 与计数同一次遍历顺带收集明细，不额外扫盘；上限 200 与抽样口径一致。 */
        if (driftRecent.length < 200) driftRecent.push({
          id: e.id,
          project: e.project,
          virtualPath: e.virtualPath,
          recordedPath: e.physicalPath,
          resolvedPath: cur,
        })
      }
    }
    /* 抽样 ≤200 条判密文：设计稿 §三 —— 落盘形态按需抽样，不逐条入库。 */
    const sample = files.slice(0, 200)
    let sampledEncrypted = 0
    for (const e of sample) {
      let p = fi.resolvePhysical(e) ?? ''
      /* bp-data §8.3：legacy + 无 physicalId 的条目在快照/老根漂移后，
       * 必须跨卷根兜底，否则界面恒报「抽样密文 0」，与搬移候选不一致。 */
      if (!existsSync(p)) {
        const vols = volumesOf(this.ctx)
        for (const c of legacyCrossRootPaths(e, [this.defaultRootOf(), ...(vols?.list?.().map((v) => v.root) ?? [])])) {
          if (existsSync(c)) { p = c; break }
        }
      }
      if (!p) continue
      try { if (await this.ctx.storage.isEncrypted(p)) sampledEncrypted++ } catch { /* 读不了就算明文 */ }
    }
    /* 蓝图 bp-3C §6.9：盘上有 .pool 物理文件时不得显示 0。只读盘扫，不改字节。 */
    const vols = volumesOf(this.ctx)?.list?.() ?? []
    const vol = volId ? vols.find((v) => v.id === volId) : null
    const poolDir = join(vol ? vol.root : this.defaultRootOf(), '.pool')
    const poolCounter = await physicalCountersOf([{ key: volId, poolDir }], [])
    const poolStat = poolCounter(volId)
    const physCounter = await physicalCountersOf(
      [{ key: volId, poolDir }],
      fi.all().filter((e) => !e.isDir && (e.volumeId ?? null) === volId),
    )
    const physStat = physCounter(volId)
    return {
      volumeId: volId,
      entries: files.length,
      poolFiles: poolStat.files,
      poolBytes: poolStat.bytes,
      physicalFiles: physStat.files,
      physicalBytes: physStat.bytes,
      pathDrift,
      driftRecent,
      sampledEncrypted,
      sampled: sample.length,
    }
  }
}

/* ================= 路由 ================= */

export interface StoreInfoHooks {
  /** 审计埋点（照 privhub-admin 的 audit 注入写法；失败静默不影响主流程）。 */
  audit: (u: { username: string }, action: string, target: string, detail?: string) => Promise<void>
}

export function registerRoutes(ctx: Context, svc: StoreInfoService, hooks: StoreInfoHooks): void {
  /* 家族合并后本函数由 svc-storage 的 apply 在「privhub 就绪后」的延迟回调里调用
   * （svc-storage 自身不 inject privhub，Context 代理直接取会抛）—— 改走 reflect。 */
  const ph = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
    .reflect?.get?.('privhub', false) as typeof ctx.privhub

  /** 守卫：登录 + **system_admin**（v2：本功能是超管专属，普通管理员也 403）+ 方法检查。 */
  const guard = (
    req: Parameters<typeof ph.requireUser>[0],
    res: Parameters<typeof json>[0],
    method: 'GET' | 'POST',
  ): { username: string } | null => {
    const u = ph.requireUser(req, res)
    if (!u) return null
    if (!roleAtLeast(u.role, 'system_admin')) {
      json(res, 403, { ok: false, error: '仅系统管理员可使用存储信息功能' })
      return null
    }
    if ((req.method ?? 'GET').toUpperCase() !== method) {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return null
    }
    return { username: u.username }
  }

  /* ---------------- 运行态（202 后台 + 单飞 + cancel，沿用 migrate.ts 口径） ---------------- */

  let running = false
  let busy: Promise<void> | null = null
  let cancelRequested = false
  let lastError = ''
  let lastResult: ScanResult | null = null
  let lastVolumeId: string | null = null
  /** issue#19：按卷累加扫描结果（key = volumeId ?? ''），切卷不再覆盖旧卷结果。
   *  lastResult/lastVolumeId/result 原字段一字不变，仅追加 resultsByVolume 附加字段。 */
  const resultsByVolume = new Map<string, ScanResult & { volumeId: string | null; finishedAt: number }>()
  /** 上次扫描结束时刻（前端「上次扫描：今天 HH:MM」用；此前界面恒传 0 显示「—」）。 */
  let lastFinishedAt = 0
  /* ①常规扫描归库实时进度（bp-fe §3.13.1 四：不只回 running 布尔值）。 */
  let scanStartedAt = 0
  let scanPhase: 'idle' | 'scanning' = 'idle'
  let scanScanned = 0
  let scanTotal = 0
  let scanEtaMs: number | null = null
  let scanCurrentPath = ''

  /** 只读快速枚举活动文件数（不哈希、不搬字节），给扫描进度一个稳定分母。 */
  const countActiveFiles = async (root: string): Promise<number> => {
    let n = 0
    const walk = async (dir: string): Promise<void> => {
      let ents
      try { ents = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const d of ents) {
        if (d.name.startsWith('.') || d.isSymbolicLink()) continue
        const p = join(dir, d.name)
        if (d.isDirectory()) await walk(p)
        else if (d.isFile()) n++
      }
    }
    await walk(root)
    return n
  }

  const runState = () => ({
    running,
    cancelRequested,
    lastError,
    lastResult,
    lastVolumeId,
    lastFinishedAt,
    resultsByVolume: Object.fromEntries(resultsByVolume),
    phase: scanPhase,
    scanned: scanScanned,
    scanTotal,
    etaMs: scanEtaMs,
    currentPath: scanCurrentPath,
    result: lastResult
      ? { scanned: lastResult.scanned, created: lastResult.created, updated: lastResult.updated, failed: lastResult.failed.length }
      : null,
  })

  ph.route('/privhub/api/storeinfo/scan', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    if (ph.standby) {
      json(res, 503, { ok: false, error: '当前进程处于蓝绿待命槽，后台扫描不可用；请在在线槽执行' })
      return
    }
    let body: { volumeId?: unknown } = {}
    try { body = JSON.parse(await readBody(req)) } catch { /* 空 body = 默认卷 */ }
    const raw = body.volumeId
    const volumeId = raw === undefined || raw === null || raw === '' ? null : String(raw)
    if (running) {
      json(res, 409, { ok: false, error: '已有扫描在进行中（单飞），请等待完成或先取消' })
      return
    }
    const fi = fileindexOf(ctx)
    if (!fi) {
      json(res, 503, { ok: false, error: '主索引服务未就绪（ctx.fileindex 不可用），扫描暂不可用' })
      return
    }
    /* 卷存在性在受理前先验一次（后台跑完才报「卷不存在」会让人白等）。 */
    try {
      await svc.scanVolume(volumeId, { signal: { aborted: true } })
    } catch (e) {
      json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) })
      return
    }
    /* 受理 + 后台执行（202）。单飞：busy 非空即拒绝。 */
    cancelRequested = false
    lastError = ''
    lastResult = null
    lastVolumeId = volumeId
    scanStartedAt = Date.now()
    scanPhase = 'scanning'
    scanScanned = 0
    scanEtaMs = null
    scanCurrentPath = ''
    const scanRoot = volumeId === null
      ? svc.defaultRootOf()
      : (volumesOf(ctx)?.list?.().find((v) => v.id === volumeId)?.root ?? null)
    scanTotal = scanRoot ? await countActiveFiles(scanRoot) : 0
    running = true
    busy = (async () => {
      try {
        const res = await svc.scanVolume(volumeId, {
          signal: { get aborted() { return cancelRequested } },
          onProgress: (done, total, current) => {
            scanScanned = done
            if (total > 0) scanTotal = total
            scanCurrentPath = current
            const elapsed = Date.now() - scanStartedAt
            scanEtaMs = done > 0 && scanTotal > done ? Math.round((elapsed / done) * (scanTotal - done)) : 0
          },
        })
        lastResult = res
        /* issue#19：按卷累加（同卷重扫覆盖该卷，不覆盖其它卷）。 */
        resultsByVolume.set(volumeId ?? '', { ...res, volumeId, finishedAt: Date.now() })
        scanScanned = lastResult.scanned
        scanCurrentPath = ''
        scanEtaMs = 0
        await hooks.audit(u, 'storeinfo-scan', volumeId ?? '默认库根',
          `scanned=${lastResult.scanned} created=${lastResult.created} updated=${lastResult.updated} failed=${lastResult.failed.length}`)
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      } finally {
        running = false
        busy = null
        scanPhase = 'idle'
        lastFinishedAt = Date.now()
      }
    })()
    json(res, 202, { ok: true, started: true, ...runState() })
  }, 'storeinfo-scan')

  ph.route('/privhub/api/storeinfo/status', async (req, res) => {
    const u = guard(req, res, 'GET')
    if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const raw = url.searchParams.get('volumeId')
    const volumeId = raw === null || raw === '' ? null : raw
    try {
      const st = await svc.status(volumeId)
      json(res, 200, { ok: true, ...st, run: runState() })
    } catch (e) {
      json(res, 500, { ok: false, error: msgOf(e) })
    }
  }, 'storeinfo-status')

  /* ---------------- 条目清单（只读分页；收尾任务 1） ----------------
   * GET /privhub/api/storeinfo/entries?volumeId=&project=&limit=&offset=
   * 返回该卷（volumeId 省略 = 全部卷，按 (e.volumeId ?? null) === null 匹配默认卷）
   * 的文件条目分页清单。口径（设计稿 §三）：排除 trashed 与目录行；
   * 排序按 project + virtualPath；encrypted 只对 limit 内的条目逐条
   * isEncrypted 判定（清单页本来就要展示，量可控，默认 limit=100、最大 500）。 */
  ph.route('/privhub/api/storeinfo/entries', async (req, res) => {
    const u = guard(req, res, 'GET')
    if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const rawVol = url.searchParams.get('volumeId')
    const volumeId = rawVol === null || rawVol === '' ? null : rawVol
    const project = url.searchParams.get('project') ?? ''
    let limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
    if (!Number.isFinite(limit) || limit <= 0) limit = 100
    if (limit > 500) limit = 500
    let offset = Number.parseInt(url.searchParams.get('offset') ?? '', 10)
    if (!Number.isFinite(offset) || offset < 0) offset = 0
    const fi = fileindexOf(ctx)
    if (!fi) {
      json(res, 503, { ok: false, error: '主索引服务未就绪（ctx.fileindex 不可用），清单暂不可用' })
      return
    }
    const all = fi.all().filter((e) =>
      !e.isDir && !e.trashed
      && (e.volumeId ?? null) === volumeId
      && (project === '' || e.project === project))
    all.sort((a, b) => {
      if (a.project !== b.project) return a.project < b.project ? -1 : 1
      if (a.virtualPath !== b.virtualPath) return a.virtualPath < b.virtualPath ? -1 : 1
      return a.id < b.id ? -1 : 1
    })
    const page = all.slice(offset, offset + limit)
    const entries: Array<Record<string, unknown>> = []
    for (const e of page) {
      const phys = e.physicalPath || fi.resolvePhysical(e) || ''
      let encrypted: boolean | undefined
      if (phys) {
        try { encrypted = await ctx.storage.isEncrypted(phys) } catch { encrypted = undefined }
      }
      entries.push({
        id: e.id,
        project: e.project,
        virtualPath: e.virtualPath,
        ext: e.ext,
        size: e.size,
        physicalPath: phys,
        volumeId: e.volumeId ?? null,
        personal: e.personal === true,
        access: e.access ?? { visibility: 'project' },
        encrypted,
        /* issue#19：回传内容指纹（与 storeinfo/duplicates 同源：contentHash ?? sha256；无则空串）。 */
        sha256: String(e.contentHash ?? e.sha256 ?? ''),
      })
    }
    json(res, 200, { ok: true, total: all.length, offset, limit, entries })
  }, 'storeinfo-entries')

  /* ---------------- 重复文件清单（迁移前检查；只读、不依赖 RAG） ----------------
   * GET /privhub/api/storeinfo/duplicates
   *
   * 口径：内容指纹（SHA-256，透明解密后的明文）相同的**非个人空间、未删除**文件算一组。
   * · 个人空间条目排除 —— 隐私边界：连管理员也不从这条全库探测口看到私人文件。
   * · 只用索引里已有的指纹，不读字节、不建表、不搬文件；建表前如实报「未算指纹 N 个」。
   * · 与 move-preview 的 dedupSkip 同源（同一内容哈希），但这里给的是「哪些位置/几组/每组几份」。
   * · 路由自带 method→auth→authz（system_admin），不碰项目内文件字节，不进 admin-acl GUARD_PATHS。 */
  ph.route('/privhub/api/storeinfo/duplicates', async (req, res) => {
    const u = guard(req, res, 'GET')
    if (!u) return
    const fi = fileindexOf(ctx)
    if (!fi) {
      json(res, 503, { ok: false, error: '主索引服务未就绪（ctx.fileindex 不可用），重复清单暂不可用' })
      return
    }
    type DupEntry = {
      id: string; project: string; virtualPath: string; size: number; ext: string
      volumeId: string | null; source: string; physicalPath: string
    }
    type DupGroup = { hash: string; count: number; size: number; ext: string; entries: DupEntry[] }
    const byHash = new Map<string, DupEntry[]>()
    let hashedFiles = 0
    let unhashedFiles = 0
    let personalSkipped = 0
    for (const e of fi.all()) {
      if (e.isDir || e.trashed) continue
      if (e.personal === true || e.access?.visibility === 'personal') { personalSkipped++; continue }
      const extras = e as unknown as { contentHash?: string; sha256?: string }
      const h = String(extras.contentHash ?? extras.sha256 ?? '').trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(h)) { unhashedFiles++; continue }
      hashedFiles++
      const arr = byHash.get(h) ?? []
      arr.push({
        id: e.id, project: e.project, virtualPath: e.virtualPath,
        size: Number(e.size) || 0, ext: e.ext || '', volumeId: e.volumeId ?? null,
        source: e.source || '', physicalPath: e.physicalPath || fi.resolvePhysical(e) || '',
      })
      byHash.set(h, arr)
    }
    const groups: DupGroup[] = []
    for (const [hash, entries] of byHash) {
      if (entries.length < 2) continue
      entries.sort((a, b) => a.project.localeCompare(b.project) || a.virtualPath.localeCompare(b.virtualPath))
      groups.push({ hash: hash.slice(0, 12), count: entries.length, size: entries[0].size, ext: entries[0].ext, entries })
    }
    groups.sort((a, b) => b.count - a.count || a.entries[0].virtualPath.localeCompare(b.entries[0].virtualPath))
    json(res, 200, {
      ok: true,
      groups,
      groupCount: groups.length,
      fileCount: groups.reduce((n, g) => n + g.count, 0),
      hashedFiles,
      unhashedFiles,
      personalSkipped,
      rule: '内容指纹相同算重复（按文件内容算，不看文件名；改了名、换了位置也认得出来）',
      note: unhashedFiles > 0
        ? '还有 ' + unhashedFiles + ' 个文件没算指纹：到「索引运维」建一次指纹表，才能把这些也纳入查重。'
        : '',
    })
  }, 'storeinfo-duplicates')

  ph.route('/privhub/api/storeinfo/cancel', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    if (!running) {
      json(res, 200, { ok: true, cancelled: false, error: '当前没有扫描在跑' })
      return
    }
    cancelRequested = true
    await busy?.catch(() => null)
    json(res, 200, { ok: true, cancelled: true, ...runState() })
  }, 'storeinfo-cancel')
}

export function apply(ctx: Context): void {
  const svc = new StoreInfoService(ctx)
  ;(ctx as unknown as Record<string, unknown>).storeinfo = svc

  /* 审计埋点（照 privhub-admin 的写法）：成功后写审计并广播；失败静默不影响主流程。 */
  const audit = async (u: { username: string }, action: string, target: string, detail?: string): Promise<void> => {
    const rec = await ctx.audit.log({ user: u.username, action, target, detail }).catch(() => null)
    if (rec) ctx.emit('audit:logged', rec)
  }

  /* 路由要 ctx.privhub / ctx.audit（core·L1 在本插件挂载时已就绪：inject 含 privhub）。
   * audit 来自 svc-audit（L2，更早）。 */
  registerRoutes(ctx, svc, { audit })
  console.log('[storeinfo] 存储信息收集服务就绪（system_admin 专属）')
}
