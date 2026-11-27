/**
 * 物理迁移器（privhub-svc-migrator）—— PrivHub 重构 F 项
 *
 * ## 主人的真实痛点
 *
 * 老磁盘有坏道、寿命将尽，需要把文件数据**真正物理搬迁**到新卷。
 * 旧 relocate/migrate 只改映射不搬字节（A 项已退役）；storeops 的 /move 虽然真搬，
 * 但它的删除策略是「deleteSource=true 才删、false 就永久双份」——没有
 * 「复制→校验→切换→观察期→确认删」这条安全链。本插件补的就是这条链。
 *
 * ## 五步流程（验收规格）
 *
 * ```
 *   选择源卷和目标卷
 *     → 复制文件到目标卷（keep 形态；密文跟着字节走，不碰加密逻辑）
 *     → 字节级校验（源/目标 sha256 对比，全部通过才继续）
 *     → 原子切换索引行 volumeId（单文件粒度，切完一个是一个）
 *     → 旧卷文件标「待清理」，观察期 7 天，运维确认后删除
 * ```
 *
 * ## 与 storeops 的分工（为什么是独立插件而不是并进去）
 *
 *   · storeops /move：**就地换卷 + 可换形态**（decrypt/encrypt/keep），删除策略
 *     「删 / 不删」二值；面向「收敛进池布局」和形态整治。
 *   · migrator /migrate：**跨盘逃生通道**，固定 keep 形态（老盘坏道上的字节严禁
 *     中途解密重加密——任何形态变换都是对坏道数据的额外读写冒险），删除策略
 *     「永不自动删 + 观察期账本」；面向「整卷撤离」。
 *   · 两者不共享可变状态（各自单飞闸门）；镜像助手**直接 import 复用**
 *     storeops 的 mirror.ts（同一份代码，不拷贝不漂移）。
 *
 * ## 权威布局 vs 可见布局（一句关键口径）
 *
 *   权威字节：<目标卷根>/.pool/<物理ID>.<ext>   ← 索引 volumeId 指向它，读路径认它
 *   可见入口：<目标卷根>/.library-view/<项目>/<YYYY-MM>/<物理ID>.<ext>（硬链接）
 *
 * 规格原文「目标卷目录布局 = 卷根/项目名/年月/物理ID」落在 .library-view 的
 * 归档镜像上（硬链接同卷同 inode，零额外空间）。扁平池布局是 fileindex 读路径的
 * 硬契约（resolvePhysical 只认 .pool/<ID>），红线明确「索引表、扁平池骨架不动」，
 * 故权威层不变、规格布局以镜像层兑现。
 *
 * ## 安全约束（与 storeops 同源，逐条遵守）
 *   1. 默认不删源：校验失败/切换失败时源字节原地不动，只记失败清单。
 *   2. 原子落位：tmp + rename；索引在 rename 之后才改；改完立即 commit 落盘。
 *   3. 待命槽不跑：蓝绿待命进程拒绝（避免双写同一数据根）。
 *   4. 单飞：一个进程同时只允许一个迁移（busy）。
 *   5. 形态固定 keep：盘上字节原样复制（fs 流直通），校验=源目标哈希全等。
 *   6. 源卷只读闸门：迁移期间包装卷实例的 pickForWrite（命中保护卷 → 返回 null，
 *      写入明确失败）并暂停分层（runTiering 空转）；finally 恢复原方法——
 *      卷服务源码零改动，闸门生命周期完全在本插件内。
 *
 * ## 守卫
 * 全部路由 `roleAtLeast(u.role,'system_admin')`（照 storeops 的 guard 逐字口径）。
 *
 * @module privhub-svc-migrator
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { join, resolve, dirname } from 'node:path'
import { existsSync, createReadStream, createWriteStream } from 'node:fs'
import { mkdir, stat, rename, unlink, rm } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { createHash } from 'node:crypto'
import { json, readJsonBody, roleAtLeast } from '../../privhub-core/src/index'
import type { FileMovedPayload } from '../../privhub-core/src/events'
import type { FileIndexService } from '../../privhub-svc-fileindex/src/index'
import type { FileEntry } from '../../privhub-svc-fileindex/src/core'
import { newPhysicalName } from '../../privhub-svc-fileindex/src/core'
import type { Readable } from 'node:stream'
import type { Writable } from 'node:stream'
import {
  STORE_FILE, STORE_VERSION, DEFAULT_OBSERVE_MS, MAX_PENDING,
  newRunId, normalizeStore, isExpired, resumableRun,
  type MigrateItem, type MigrateRun, type PendingDeletion, type MigratorStore,
} from './core'
/* 镜像助手：直接复用 storeops 的同一份实现（A 项交付；硬链接优先/软链接回退/
 * 失败不阻断），不拷贝——拷贝必然漂移。 */
import { linkIntoMirror, resetMirror, MIRROR_DIRNAME } from '../../privhub-svc-storage/src/storeops/mirror'

export const name = 'privhub-svc-migrator'
/* privhub：路由注册（svc.route）与 requireUser / standby / onActivate 闸门。
 * audit：审计埋点。storage：isEncrypted（待清理账本形态快照）+ 账本加密落盘。
 *
 * fileindex / volumes / storeinfo / eventBus **不进 inject**，运行期 reflect 探测
 * （与 storeops 同一套模式）：服务不在时端点降级 503，不影响挂载。 */
export const inject = ['privhub', 'audit', 'storage']

declare module '@deepseek-ai/cordis' {
  interface Context {
    migrator: MigratorService
  }
}

/** 迁移形态（规格书 v2 §二）。 */
type MigrateMode = 'keep' | 'decrypt' | 'encrypt'

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const sleepMs = (ms: number): Promise<void> => new Promise((r) => { const t = setTimeout(r, ms); if (typeof t.unref === 'function') t.unref() })

/* ================= 运行期探测（照 storeops 的 reflect 模式） ================= */

function fileindexOf(ctx: Context): FileIndexService | null {
  try {
    const fi = (ctx as unknown as { reflect?: { get: (n: string, s?: boolean) => unknown } })
      .reflect?.get('fileindex', false) as FileIndexService | undefined
    return fi && typeof fi.all === 'function' ? fi : null
  } catch { return null }
}

/** 卷服务形状（本插件用到的那几个方法 + 只读闸门要包装的两个写入口）。 */
interface VolumesLike {
  list?: () => Array<{ id: string; label?: string; root: string; enabled?: boolean; isSystemRoot?: boolean }>
  poolDirOf?: (id: string | null) => string
  /** 按卷 layout 解析某条目落盘目录（规格书 v2 §一.1：flat=池 / tiered=项目/年月）。 */
  writeDirOf?: (volumeId: string | null | undefined, project: string, mtime: number) => string
  /** 按卷 layout 解析完整物理路径（读取分派，fileindex.resolvePhysical 的出口）。 */
  resolveEntryPhysical?: (volumeId: string | null | undefined, e: { physicalId?: string | null; ext?: string; project?: string; mtime?: number }) => string | null
  layoutOf?: (volumeId: string | null | undefined) => string
  setDefault?: (id: string | null) => Promise<{ ok: true } | { ok: false; error: string }>
  defaultVolumeId?: string | null
  defaultRoot?: string
  /** 写入路由（core 上传链路调用）。包装它实现源卷只读。 */
  pickForWrite?: (needBytes?: number) => Promise<{ volume: { id: string } | null; dir: string } | null>
  /** 分层搬移（fileindex 定时器调用）。迁移期间暂停它。 */
  runTiering?: (candidates: never, resolveSrc: never, commit: never) => Promise<{ moved: number; skipped: number; failed: unknown[] }>
}

function volumesOf(ctx: Context): VolumesLike | null {
  try {
    const v = (ctx as unknown as { reflect?: { get: (n: string, s?: boolean) => unknown } })
      .reflect?.get('volumes', false) as VolumesLike | undefined
    return v ?? null
  } catch { return null }
}

interface StoreInfoLike {
  scanVolume?: (volumeId: string | null, opts?: { signal?: { aborted: boolean }; onProgress?: (done: number, total: number, current: string) => void }) => Promise<{ scanned: number; created: number; updated: number; failed: Array<{ path: string; error: string }> }>
}

function storeinfoOf(ctx: Context): StoreInfoLike | null {
  try {
    const s = (ctx as unknown as { reflect?: { get: (n: string, s?: boolean) => unknown } })
      .reflect?.get('storeinfo', false) as StoreInfoLike | undefined
    return s ?? null
  } catch { return null }
}

/* ================= 服务 ================= */

export class MigratorService extends Service {
  /** 账本（内存态 + 显式写回，全仓统一口径）。 */
  private store: MigratorStore = { version: STORE_VERSION, lastRun: null, pendingDeletions: [] }
  /** 账本落盘文件（绝对路径）。经 ctx.storage 加密落盘（与 fileindex 同口径）。 */
  readonly stateFile: string
  private dirty = false
  private flushTimer: NodeJS.Timeout | null = null
  /** 载入完成信号（main.ts 不等它——账本损坏只影响查询不影响迁移）。 */
  ready: Promise<void> = Promise.resolve()

  constructor(ctx: Context, config?: { stateFile?: string }) {
    super(ctx, 'migrator')
    const f = (config?.stateFile ?? '').trim()
    const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
    this.stateFile = f === '' ? join(dataRootDir, 'data', STORE_FILE) : resolve(f)
    this.ready = this.load()
  }

  /** 账本载入（宽容口径：损坏退回空账本，不挡迁移）。 */
  async load(): Promise<void> {
    try {
      if (!existsSync(this.stateFile)) return
      const raw = JSON.parse(await this.ctx.storage.readText(this.stateFile))
      this.store = normalizeStore(raw)
    } catch (e) {
      console.error('[migrator] 账本读取失败（按空账本继续，不阻断迁移）：' + msgOf(e))
      this.store = { version: STORE_VERSION, lastRun: null, pendingDeletions: [] }
    }
  }

  private markDirty(): void {
    this.dirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushNow().catch((e) => console.error('[migrator] 账本落盘失败：' + msgOf(e)))
    }, 800)
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref()
  }

  /** 立即落盘（逐文件切换后 / 运行终态时调——断电分析要求）。 */
  async flushNow(): Promise<void> {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
    if (!this.dirty) return
    try {
      await mkdir(dirname(this.stateFile), { recursive: true })
      await this.ctx.storage.writeText(this.stateFile, JSON.stringify(this.store))
      this.dirty = false
    } catch (e) {
      /* 账本落盘失败不阻断主流程（账本可重建），但必须吼出来。 */
      console.error('[migrator] 账本落盘失败（进度/待清理记录可能滞后）：' + msgOf(e))
    }
  }

  /* -------- 账本访问（路由层用） -------- */

  get lastRun(): MigrateRun | null { return this.store.lastRun }
  get pending(): PendingDeletion[] { return this.store.pendingDeletions }

  /** 开始一次新运行（覆盖 lastRun——完整历史走审计）。 */
  startRun(targetVolumeId: string | null, targetLabel: string, sourceVolumeId: string | null, mode: 'keep' | 'decrypt' | 'encrypt', items: MigrateItem[]): MigrateRun {
    const run: MigrateRun = {
      runId: newRunId(),
      targetVolumeId,
      targetLabel,
      sourceVolumeId,
      mode,
      total: items.length,
      phase: 'running',
      startedAt: Date.now(),
      finishedAt: 0,
      items,
      failedList: [],
    }
    this.store.lastRun = run
    this.markDirty()
    return run
  }

  /** 标记待清理（去重：同 id 旧行替换为最新）。 */
  markPending(row: PendingDeletion): void {
    const i = this.store.pendingDeletions.findIndex((r) => r.id === row.id)
    if (i >= 0) this.store.pendingDeletions[i] = row
    else this.store.pendingDeletions.push(row)
    /* 上限淘汰：按 markedAt 最旧（账本是可重建的运维数据，照索引淘汰口径）。 */
    if (this.store.pendingDeletions.length > MAX_PENDING) {
      this.store.pendingDeletions.sort((a, b) => a.markedAt - b.markedAt)
      this.store.pendingDeletions = this.store.pendingDeletions.slice(-MAX_PENDING)
    }
    this.markDirty()
  }

  /** 删除待清理行（已清理后）。 */
  dropPending(id: string): boolean {
    const i = this.store.pendingDeletions.findIndex((r) => r.id === id)
    if (i < 0) return false
    this.store.pendingDeletions.splice(i, 1)
    this.markDirty()
    return true
  }
}

/* ================= 路由 ================= */

export interface MigratorHooks {
  audit: (u: { username: string }, action: string, target: string, detail?: string) => Promise<void>
}

export function registerRoutes(ctx: Context, svc: MigratorService, hooks: MigratorHooks): void {
  /* mount 的 inject=['privhub',...] 保证 core 就绪后 apply —— 直取（storeops 因家族
   * 合并才改走 reflect；本插件是独立挂载点，没有那个时序问题）。 */
  const ph = ctx.privhub

  /* 激活闸门（照 storeops）：待命槽只登记不执行。 */
  let activated = false
  let openGate!: () => void
  const gate = new Promise<void>((r) => { openGate = r })
  const offActivate = ph.onActivate(() => { activated = true; openGate() })
  ctx.effect(() => () => offActivate())

  let busy = false
  let cancelRequested = false
  /** 本次运行的观察期（ms）——受理层设定，moveOne 登记待清理时用（单飞无竞争）。 */
  let runObserveMs = DEFAULT_OBSERVE_MS
  /** 本次运行的形态（规格书 v2 §二）：keep / decrypt / encrypt。单飞无竞争。 */
  let runMode: MigrateMode = 'keep'

  /** 守卫：登录 + system_admin + 方法检查（照 storeops 逐字口径）。 */
  const guard = (
    req: Parameters<typeof ph.requireUser>[0],
    res: Parameters<typeof json>[0],
    method: 'GET' | 'POST',
  ): { username: string } | null => {
    const u = ph.requireUser(req, res)
    if (!u) return null
    if (!roleAtLeast(u.role, 'system_admin')) {
      json(res, 403, { ok: false, error: '仅系统管理员可使用物理迁移器' })
      return null
    }
    if ((req.method ?? 'GET').toUpperCase() !== method) {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return null
    }
    return { username: u.username }
  }

  /** 公共前置：待命槽拒绝 + fileindex 就绪检查。 */
  const preflight = (res: any): FileIndexService | null => {
    if (ph.standby || !activated) {
      json(res, 503, { ok: false, error: '当前进程处于蓝绿待命槽，物理迁移不可用；请在在线槽执行' })
      return null
    }
    const fi = fileindexOf(ctx)
    if (!fi) { json(res, 503, { ok: false, error: '主索引服务未就绪，物理迁移暂不可用' }); return null }
    return fi
  }

  /* -------- 源卷只读闸门（包装实例方法，finally 恢复；卷服务源码零改动） -------- */

  type Wrapped = { restore: () => void }
  let gateWraps: Wrapped[] = []

  /**
   * 上闸门：
   *   · pickForWrite：原实现选中的卷命中保护集合（或 null 卷且默认卷受保护）→
   *     返回 null —— 写入方向上对「源卷只读」给出**明确失败**（调用方报
     *     「无可写卷」），绝不静默改写别的卷（静默换卷是 volumes 自己都不做的事）。
   *   · runTiering：迁移期间空转（分层也是写路径，且它的候选判定可能命中源卷）。
   */
  function armGate(vols: VolumesLike, protect: ReadonlySet<string | null>): void {
    gateWraps = []
    if (typeof vols.pickForWrite === 'function') {
      const orig = vols.pickForWrite.bind(vols) as VolumesLike['pickForWrite']
      const wrapped = async (needBytes?: number) => {
        const picked = await orig!(needBytes)
        if (!picked) return null
        const vid = picked.volume ? (picked.volume.id ?? null) : null
        if (protect.has(vid) || (picked.volume === null && protect.has(null))) return null
        return picked
      }
      ;(vols as Record<string, unknown>).pickForWrite = wrapped
      gateWraps.push({ restore: () => { (vols as Record<string, unknown>).pickForWrite = orig } })
    }
    if (typeof vols.runTiering === 'function') {
      const orig = vols.runTiering.bind(vols) as VolumesLike['runTiering']
      const wrapped = async () => ({ moved: 0, skipped: 0, failed: [] })
      ;(vols as Record<string, unknown>).runTiering = wrapped
      gateWraps.push({ restore: () => { (vols as Record<string, unknown>).runTiering = orig } })
    }
  }

  function disarmGate(): void {
    for (const w of gateWraps) { try { w.restore() } catch { /* 恢复失败只是闸门残留，下次上闸门重包 */ } }
    gateWraps = []
  }

  /** 收集一次运行要保护的卷集合（源卷；多来源时全保护——续跑场景）。 */
  function protectSetOf(items: ReadonlyArray<MigrateItem>): Set<string | null> {
    const s = new Set<string | null>()
    for (const i of items) s.add(i.fromVolume ?? null)
    return s
  }

  /** 候选口径：源卷上全部非目录、非回收站、非个人空间的 pool 条目。
   * legacy 条目不属于「卷」体系（字节在老库根），不进本流程——那是
   * storeops scan+build 的领地。 */
  const candidatesOf = (fi: FileIndexService, sourceVolumeId: string | null): FileEntry[] =>
    fi.all().filter((e) => !e.isDir && !e.trashed && e.personal !== true
      && e.source === 'pool' && (e.volumeId ?? null) === sourceVolumeId)

  /** sha256 流式计算。 */
  async function shaFile(p: string): Promise<string> {
    const h = createHash('sha256')
    await new Promise<void>((ok, fail) => {
      const s = createReadStream(p)
      s.on('data', (c) => h.update(c as Buffer))
      s.on('end', () => ok())
      s.on('error', fail)
    })
    return h.digest('hex')
  }

  /** 归档镜像段名：<YYYY-MM>（按条目 mtime）。 */
  function ymOf(e: FileEntry): string {
    const d = new Date(e.mtime || Date.now())
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
  }

  /** 盘上形态判定（storage 未就绪时按明文——待清理行只是展示快照）。 */
  async function isEncOnDisk(p: string): Promise<boolean> {
    try {
      const st = (ctx as unknown as { storage?: { isEncrypted?: (p: string) => Promise<boolean> } })
      return st.storage?.isEncrypted ? await st.storage.isEncrypted(p) : false
    } catch { return false }
  }

  /** ④⑤ 切换 + 待清理登记 + 事件（规格书 v2 流程 6~8）。 */
  const linkAndSwitch = async (
    fi: FileIndexService,
    e: FileEntry,
    item: MigrateItem,
    finalPath: string,
    targetPhysicalId: string,
    targetEncrypted: boolean,
    src: string,
    srcBytes: number,
  ): Promise<void> => {
    /* ④ 原子切换：sharePhysical 把索引行指到新物理名（v2.1 新名），setVolume 改
     * 卷归属 —— 单文件粒度，改完立即 commit 落盘（断电分析要求）。
     * targetEncrypted 只体现在目标盘上的 .enc 后缀（盘上事实>索引声明，
     * isEncrypted 读取时按头判定，后缀只是给人看的）。 */
    fi.sharePhysical(e.id, targetPhysicalId)
    const changed = fi.setVolume(e.id, item.toVolume)
    if (changed) await fi.commit()

    /* 切换成功 → 回滚窗口关闭。physicalPath 快照刷到新路径（展示用）。
     * v2 §一.1：tiered 卷不再需要 .library-view（权威字节本身分层）；
     * 镜像降级为可选增强，迁移流程不再自动建（mirror-rebuild 路由仍可手动开）。 */
    const cur = fi.get(e.id)
    if (cur) cur.physicalPath = finalPath

    /* ⑤ 待清理登记：旧卷源字节原地不动，账本记一行（观察期=本次运行设定）。 */
    svc.markPending({
      id: e.id,
      project: e.project,
      virtualPath: e.virtualPath,
      physicalPath: src,
      volumeId: item.fromVolume,
      markedAt: Date.now(),
      observeMs: runObserveMs,
      bytes: srcBytes,
      encrypted: await isEncOnDisk(src),
    })
    await svc.flushNow()

    item.state = 'switched'
    item.switchedAt = Date.now()

    /* 完成事件：发 file:moved（检索/图谱/webhook 自动跟上）。 */
    emitFileMoved({
      project: e.project,
      path: e.virtualPath,
      fileId: e.id,
      fromVolume: item.fromVolume,
      toVolume: item.toVolume,
    })
  }

  /** file:moved（D9 契约：payload 形状见 privhub-core/src/events.ts）。 */
  function emitFileMoved(payload: FileMovedPayload): void {
    try {
      const bus = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('eventBus', false) as { declareEmit?: (n: string, p: string, d?: string) => void } | undefined
      bus?.declareEmit?.('file:moved', 'privhub-svc-migrator', '物理迁移完成（卷归属切换 + 旧卷待清理）')
    } catch { /* 声明失败不影响事件本身 */ }
    ctx.emit('file:moved', payload)
  }

  /** storage 服务的最小面（mode 转换链用）。 */
  function storageOf(): {
    isEncrypted?: (p: string) => Promise<boolean>
    createReadStream?: (p: string) => Promise<Readable>
    createForcedWriteStream?: (p: string, encrypt: boolean) => Promise<{ stream: Writable; done: Promise<void> }>
    plainSize?: (p: string) => Promise<number>
  } | null {
    try {
      const s = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('storage', false) as never
      return s ?? null
    } catch { return null }
  }

  /** 一次逐文件搬移（runMove 的内层）——规格书 v2 §三 + v2.1 §五 完整形态。 */
  const moveOne = async (
    fi: FileIndexService,
    vols: VolumesLike,
    e: FileEntry,
    item: MigrateItem,
    mode: MigrateMode,
    destDirOf: (e: FileEntry) => string,
    volumeRoot: string,
  ): Promise<void> => {
    const src = fi.resolvePhysical(e)
    if (!src || !existsSync(src)) {
      item.state = 'skipped'
      item.error = '源字节不存在（索引悬空）'
      return
    }
    const st = await stat(src).catch(() => null)
    if (!st || !st.isFile()) {
      item.state = 'skipped'
      item.error = '源不是常规文件'
      return
    }

    /* 落位物理名（v2.1 §五：M日期+编号，肉眼可读；日期锚点=原文件 mtime——
     * 名字日期表达文件归属时间，搬运动作不让名字漂移，与 tiered 年月目录同源）。
     * pool 条目分配新名：源卷旧字节还要按原名活到观察期结束，新名避免同名冲突。 */
    const ext = e.ext ? '.' + e.ext : ''
    const dstDirs = [destDirOf(e)]
    const targetPhysicalId = fi.allocPhysicalName(e.ext, false, dstDirs, e.mtime)
    /* .enc 后缀按**目标盘上形态**定（v2.1：密文一眼可辨）。 */
    const willEncrypt = mode === 'encrypt' ? true
      : mode === 'decrypt' ? false
      : await isEncOnDisk(src)
    const finalName = targetPhysicalId + ext + (willEncrypt ? '.enc' : '')
    const finalPath = join(destDirOf(e), finalName)
    const tmpPath = finalPath + '.' + process.pid + '.migrate.tmp'

    /* 幂等续跑：copied 状态（复制完成未切换）→ 目标字节已在，只重算目标哈希
     * 与账本里的 verifySha 比对（不再回读源盘——老盘坏道，多读一次多一分风险），
     * 一致直接进切换段。 */
    if (item.state === 'copied' && item.verifySha && existsSync(finalPath)) {
      const reHash = await shaFile(finalPath).catch(() => '')
      if (reHash === item.verifySha) {
        await linkAndSwitch(fi, e, item, finalPath, targetPhysicalId, willEncrypt, src, st.size)
        return
      }
      /* 不一致 → 视为半截/损坏，走完整重复制（tmp 覆盖）。 */
    }

    await mkdir(dirname(finalPath), { recursive: true })
    /* ① 复制 + 形态转换（规格书 v2 §二：mode 参数）。
     *   keep    → 盘上字节原样流直通（密文跟着字节走）；
     *   decrypt → storage 解密读流 → **强制明文**写流（头+tag 由 storage 写出）；
     *   encrypt → storage 解密读流 → **强制密文**写流。
     * 转换失败（坏道致读失败 / GCM tag 校验失败）直接抛错 → 上层记失败清单，
     * 绝不静默降级成 keep（规格书 §二「坏道保护保留为建议不是强制」）。 */
    if (mode === 'keep') {
      await pipeline(createReadStream(src), createWriteStream(tmpPath))
    } else {
      const storage = storageOf()
      if (!storage?.createReadStream || !storage?.createForcedWriteStream) {
        throw new Error('storage 服务未就绪，无法执行形态转换（mode=' + mode + '）')
      }
      const rs = await storage.createReadStream(src) // 密文→明文（GCM tag 校验在流末），明文直通
      const wantCipher = mode === 'encrypt'
      const { stream, done } = await storage.createForcedWriteStream(tmpPath, wantCipher)
      await pipeline(rs, stream)
      await done // 等 GCM tag 写完 / 文件 close
    }

    /* ② 字节级校验（规格书 v2 §二：按**转换后的内容**口径——
     *   keep：源/目标盘上哈希全等；decrypt：明文口径——源 plainSize 与目标盘上
     *   长度相等且目标确为明文；encrypt：目标为密文且 plainSize 相等。 */
    if (mode === 'keep') {
      const [srcSha, dstSha] = await Promise.all([shaFile(src), shaFile(tmpPath)])
      if (srcSha !== dstSha) {
        await unlink(tmpPath).catch(() => {})
        throw new Error(`哈希校验不一致：源 ${srcSha.slice(0, 12)}… / 目标 ${dstSha.slice(0, 12)}…`)
      }
      /* 校验后、切换前再次确认源未变（对「只读闸门失效」情形的最后防线）。 */
      const srcSha2 = await shaFile(src).catch(() => '')
      if (srcSha2 !== srcSha) {
        await unlink(tmpPath).catch(() => {})
        throw new Error('校验后源字节发生变化（只读闸门失效），本次迁移已回滚')
      }
    } else {
      const storage = storageOf()
      const dstEnc = storage?.isEncrypted ? await storage.isEncrypted(tmpPath).catch(() => null) : null
      if (dstEnc === null || dstEnc !== (mode === 'encrypt')) {
        await unlink(tmpPath).catch(() => {})
        throw new Error(`形态校验失败：目标${dstEnc === null ? '形态未知' : (dstEnc ? '仍是密文' : '不是密文')}（mode=${mode}）`)
      }
      const [srcPlain, dstPlain] = await Promise.all([
        storage?.plainSize ? storage.plainSize(src).catch(() => -1) : Promise.resolve(-1),
        storage?.plainSize ? storage.plainSize(tmpPath).catch(() => -1) : Promise.resolve(-1),
      ])
      if (srcPlain < 0 || dstPlain < 0 || srcPlain !== dstPlain) {
        await unlink(tmpPath).catch(() => {})
        throw new Error(`明文长度校验不一致：源 ${srcPlain} / 目标 ${dstPlain}（mode=${mode}）`)
      }
    }
    /* ③ 原子落位。 */
    await rename(tmpPath, finalPath)

    item.state = 'copied'
    item.copiedAt = Date.now()
    item.verifySha = await shaFile(finalPath).catch(() => '')
    await svc.flushNow()

    /* ④⑤ 切换 + 待清理。 */
    await linkAndSwitch(fi, e, item, finalPath, targetPhysicalId, willEncrypt, src, st.size)
  }

  /** 目标卷根（审计/展示用）。 */
  function volRootOf(vols: VolumesLike, volumeId: string | null): string {
    return volumeId === null
      ? String(vols.defaultRoot ?? ph.dataRoot)
      : String((vols.list?.() ?? []).find((v) => v.id === volumeId)?.root ?? ph.dataRoot)
  }

  /** 整批搬移（后台跑；busy 闸门在受理层）。 */
  const runMove = async (
    fi: FileIndexService,
    vols: VolumesLike,
    queue: FileEntry[],
    items: MigrateItem[],
    run: MigrateRun,
    mode: MigrateMode,
  ): Promise<void> => {
    const targetVolumeId = run.targetVolumeId
    /* 落盘目录按**目标卷 layout** 分派（规格书 v2 §一.1）：
     *   flat   → `<卷根>/.pool`（存量口径）
     *   tiered → `<卷根>/<项目名>/<YYYY-MM>`（主人资源管理器直接可见）
     * 经卷服务的 writeDirOf 分派，路径规则一处维护；卷服务抖动回落池路径。 */
    const destDirOf = (e: FileEntry): string => {
      if (vols.writeDirOf) {
        try { return vols.writeDirOf(targetVolumeId, e.project, e.mtime) } catch { /* 抖动回落 */ }
      }
      return vols.poolDirOf
        ? vols.poolDirOf(targetVolumeId)
        : join(resolve(ph.dataRoot), '.pool')
    }
    try {
      if (queue.length > 0) await mkdir(destDirOf(queue[0]), { recursive: true })
      for (let i = 0; i < queue.length; i++) {
        if (cancelRequested) break
        const e = queue[i]
        const item = items[i]
        try {
          await moveOne(fi, vols, e, item, mode, destDirOf, volRootOf(vols, targetVolumeId))
          if (item.state === 'failed') run.failedList.push({ id: item.id, virtualPath: item.virtualPath, error: item.error ?? '' })
          else if (item.state === 'skipped') run.failedList.push({ id: item.id, virtualPath: item.virtualPath, error: item.error ?? '' })
        } catch (err) {
          item.state = 'failed'
          item.error = msgOf(err)
          run.failedList.push({ id: item.id, virtualPath: item.virtualPath, error: item.error })
          /* 失败回滚：索引未动、源文件原地不动（流程从不删源）；tmp 自行清掉。 */
          try {
            const dir = destDirOf(e)
            const ents = await (await import('node:fs/promises')).readdir(dir)
            for (const nm of ents) {
              if (nm.endsWith('.' + process.pid + '.migrate.tmp')) {
                await rm(join(dir, nm), { force: true }).catch(() => {})
              }
            }
          } catch { /* 尽力 */ }
        }
        await svc.flushNow()
        await sleepMs(0)
      }
    } finally {
      run.phase = 'done'
      if (cancelRequested) run.note = '（已取消：余下条目保持 pending，可用 resume 续跑）'
      run.finishedAt = Date.now()
      disarmGate()
      await svc.flushNow()
    }
  }

  /* ---------------- 路由：启动迁移（后台） ---------------- */

  ph.route('/privhub/api/migrator/migrate', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    const fi = preflight(res)
    if (!fi) return
    if (busy) { json(res, 409, { ok: false, error: '已有物理迁移在进行中，请稍后重试' }); return }

    const vols = volumesOf(ctx)
    if (!vols) { json(res, 503, { ok: false, error: '卷服务未就绪，无法迁移' }); return }

    const body = await readJsonBody<{
      sourceVolumeId?: string | null; targetVolumeId?: string | null
      project?: string; observeDays?: number; mode?: string
    }>(req, res)
    if (body === null) return

    /* 迁移形态（规格书 v2 §二）：keep=原样 / decrypt=解密成明文 / encrypt=加密成密文。
     * 缺省 keep（坏道保护的保守默认）；非法值 400 而不是静默改 keep——
     * 主人选了 decrypt 却被静默换成 keep 正是上次验收不合格的根源。 */
    const mode: MigrateMode = body.mode === 'decrypt' || body.mode === 'encrypt' || body.mode === 'keep'
      ? body.mode
      : (body.mode === undefined || body.mode === '' ? 'keep' : null as never)
    if (mode === null) {
      json(res, 400, { ok: false, error: 'mode 非法（只接受 keep / decrypt / encrypt）：' + String(body.mode) })
      return
    }

    /* 目标卷必须真实存在且启用；null = 默认卷。 */
    const targetVolumeId = typeof body.targetVolumeId === 'string' && body.targetVolumeId.trim() !== ''
      ? body.targetVolumeId.trim() : null
    let targetLabel = '默认卷'
    if (targetVolumeId !== null) {
      const hit = (vols.list?.() ?? []).find((v) => v.id === targetVolumeId)
      if (!hit) { json(res, 400, { ok: false, error: '目标卷不存在：' + targetVolumeId }); return }
      if (hit.enabled === false) { json(res, 400, { ok: false, error: '目标卷已停用，不能作为迁移目标' }); return }
      targetLabel = hit.label || hit.root
    }
    /* 源卷：null = 默认卷；必须存在。源=目标 → 拒绝（迁移是跨卷搬字节）。 */
    const sourceVolumeId = typeof body.sourceVolumeId === 'string' && body.sourceVolumeId.trim() !== ''
      ? body.sourceVolumeId.trim() : null
    if (sourceVolumeId !== null) {
      const hit = (vols.list?.() ?? []).find((v) => v.id === sourceVolumeId)
      if (!hit) { json(res, 400, { ok: false, error: '源卷不存在：' + sourceVolumeId }); return }
    }
    if ((sourceVolumeId ?? null) === (targetVolumeId ?? null)) {
      json(res, 400, { ok: false, error: '源卷与目标卷相同——物理迁移用于跨卷搬字节，同卷请用 storeops 的 /move' })
      return
    }

    const queue = candidatesOf(fi, sourceVolumeId)
      .filter((e) => body.project === undefined || body.project === '' || e.project === body.project)
    if (queue.length === 0) {
      json(res, 200, { ok: true, started: false, pending: 0, message: '源卷上没有可迁移的文件' })
      return
    }

    /* 观察期（天）可选覆盖：1~365；缺省 7（规格口径）。 */
    const od = Number(body.observeDays)
    const observeDays = Number.isFinite(od) && od >= 1 && od <= 365 ? Math.floor(od) : 7
    runObserveMs = observeDays * 24 * 60 * 60 * 1000

    /* 组装账本行（items 与 queue 同序）。 */
    const items: MigrateItem[] = queue.map((e) => ({
      id: e.id,
      virtualPath: e.virtualPath,
      project: e.project,
      state: 'pending',
      fromVolume: e.volumeId ?? null,
      toVolume: targetVolumeId,
    }))
    const run = svc.startRun(targetVolumeId, targetLabel, sourceVolumeId, mode, items)
    runMode = mode

    busy = true
    cancelRequested = false
    armGate(vols, protectSetOf(items))

    void (async () => {
      await gate
      try {
        await runMove(fi, vols, queue, items, run, mode)
      } finally {
        busy = false
        void hooks.audit(u, 'migrator-run', targetLabel,
          'source=' + (sourceVolumeId ?? '默认卷') + ' mode=' + mode
          + ' switched=' + items.filter((i) => i.state === 'switched').length
          + '/' + queue.length + ' failed=' + items.filter((i) => i.state === 'failed').length
          + ' skipped=' + items.filter((i) => i.state === 'skipped').length
          + ' observeDays=' + observeDays + (cancelRequested ? '（已取消）' : ''))
      }
    })()

    json(res, 202, {
      ok: true, started: true, runId: run.runId, queued: queue.length,
      sourceVolumeId, targetVolumeId, targetLabel, observeDays, mode,
      note: '源卷已置只读（迁移期间该卷拒绝新写入、分层暂停）；进度见 GET /privhub/api/migrator/status',
    })
  }, 'migrator-migrate')

  /* ---------------- 路由：进度（跨进程落盘账本，重启后可查） ---------------- */

  ph.route('/privhub/api/migrator/status', async (req, res) => {
    const u = guard(req, res, 'GET')
    if (!u) return
    const run = svc.lastRun
    json(res, 200, {
      ok: true,
      running: busy,
      resumable: resumableRun(run),
      lastRun: run ? {
        runId: run.runId,
        sourceVolumeId: run.sourceVolumeId,
        mode: run.mode,
        targetVolumeId: run.targetVolumeId,
        targetLabel: run.targetLabel,
        total: run.total,
        phase: run.phase,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        switched: run.items.filter((i) => i.state === 'switched').length,
        copied: run.items.filter((i) => i.state === 'copied').length,
        failed: run.items.filter((i) => i.state === 'failed').length,
        skipped: run.items.filter((i) => i.state === 'skipped').length,
        pending: run.items.filter((i) => i.state === 'pending').length,
        failedRecent: run.failedList.slice(-20),
        note: run.note ?? null,
      } : null,
      pendingDeletions: svc.pending.length,
      pendingExpired: svc.pending.filter((r) => isExpired(r)).length,
    })
  }, 'migrator-status')

  /* ---------------- 路由：逐文件明细（账本全文） ---------------- */

  ph.route('/privhub/api/migrator/items', async (req, res) => {
    const u = guard(req, res, 'GET')
    if (!u) return
    const run = svc.lastRun
    if (!run) { json(res, 200, { ok: true, runId: null, items: [] }); return }
    const url = new URL(req.url ?? '/', 'http://x')
    const state = url.searchParams.get('state')
    const items = state ? run.items.filter((i) => i.state === state) : run.items
    json(res, 200, { ok: true, runId: run.runId, items })
  }, 'migrator-items')

  /* ---------------- 路由：续跑（进程重启后从账本恢复） ----------------
   *
   * 断电/重启分析：
   *   · 死在复制中 → tmp 残留，账本行还是 pending → 续跑从头复制（tmp 覆盖）；
   *   · 死在校验后切换前 → 账本行是 copied + verifySha → 续跑只重算目标哈希
     *     （不回读源盘），一致直接切索引；
   *   · 死在切换后 → 行已 switched → 续跑跳过（单文件粒度的意义：切完一个是一个）。
   */

  ph.route('/privhub/api/migrator/resume', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    const fi = preflight(res)
    if (!fi) return
    if (busy) { json(res, 409, { ok: false, error: '已有物理迁移在进行中' }); return }
    const vols = volumesOf(ctx)
    if (!vols) { json(res, 503, { ok: false, error: '卷服务未就绪' }); return }
    const run = svc.lastRun
    if (!run || !resumableRun(run)) {
      json(res, 400, { ok: false, error: '没有可续跑的迁移（上次运行已完结或无账本）' })
      return
    }
    const run2 = run
    const queue: FileEntry[] = []
    const items: MigrateItem[] = []
    for (const it of run2.items) {
      if (it.state !== 'pending' && it.state !== 'copied') continue
      const e = fi.get(it.id)
      if (!e || e.isDir) { it.state = 'skipped'; it.error = '索引里已无此条目'; continue }
      queue.push(e)
      items.push(it)
    }
    if (queue.length === 0) {
      run2.phase = 'done'
      run2.finishedAt = Date.now()
      await svc.flushNow()
      json(res, 200, { ok: true, resumed: false, message: '没有待续跑的条目（运行标记为完结）' })
      return
    }
    busy = true
    cancelRequested = false
    runObserveMs = DEFAULT_OBSERVE_MS // 续跑按标准 7 天（首次受理的自定义期只对那一轮生效）
    /* 续跑形态沿用原运行的模式（账本行里没有 mode 字段——它是运行级参数；
     * runMode 模块变量在进程重启后回落 keep，但重启场景下账本行通常是 keep
     * 迁移的产物；decrypt/encrypt 的账本行 resume 时优先以首次运行时记录的
     * run.note 里的 mode 提示为准——见 core.ts 的 MigrateRun.mode）。 */
    const resumeMode: MigrateMode = run2.mode === 'decrypt' || run2.mode === 'encrypt' ? run2.mode : 'keep'
    runMode = resumeMode
    armGate(vols, protectSetOf(items))

    json(res, 202, { ok: true, resumed: true, runId: run2.runId, remaining: queue.length, mode: resumeMode })
    void (async () => {
      await gate
      try {
        await runMove(fi, vols, queue, items, run2, resumeMode)
      } finally {
        busy = false
        void hooks.audit(u, 'migrator-resume', run2.targetLabel || String(run2.targetVolumeId ?? '默认卷'),
          'resumed=' + queue.length + ' switched=' + items.filter((i) => i.state === 'switched').length
          + ' failed=' + items.filter((i) => i.state === 'failed').length
          + (cancelRequested ? '（已取消）' : ''))
      }
    })()
  }, 'migrator-resume')

  /* ---------------- 路由：取消（协作式） ---------------- */

  ph.route('/privhub/api/migrator/cancel', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    const wasRunning = busy
    cancelRequested = true
    void hooks.audit(u, 'migrator-cancel', 'migrator', wasRunning ? '已请求取消' : '当前无运行任务')
    json(res, 200, { ok: true, wasRunning, cancelRequested: true })
  }, 'migrator-cancel')

  /* ---------------- 路由：待清理清单 ---------------- */

  ph.route('/privhub/api/migrator/pending-deletion', async (req, res) => {
    const u = guard(req, res, 'GET')
    if (!u) return
    const url = new URL(req.url ?? '/', 'http://x')
    const onlyExpired = url.searchParams.get('expired') === '1'
    const now = Date.now()
    const rows = svc.pending.map((r) => ({
      ...r,
      expired: isExpired(r, now),
      expiresAt: r.markedAt + r.observeMs,
      exists: existsSync(r.physicalPath),
    }))
    json(res, 200, {
      ok: true,
      total: rows.length,
      rows: onlyExpired ? rows.filter((r) => r.expired) : rows,
    })
  }, 'migrator-pending')

  /* ---------------- 路由：确认清理（观察期满 + 显式确认才删） ---------------- */

  ph.route('/privhub/api/migrator/pending-deletion/purge', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    if (busy) { json(res, 409, { ok: false, error: '迁移进行中，暂不清理' }); return }
    const body = await readJsonBody<{ ids?: string[]; force?: boolean }>(req, res)
    if (body === null) return
    const ids = Array.isArray(body.ids) && body.ids.length > 0
      ? body.ids.map(String)
      : svc.pending.filter((r) => isExpired(r)).map((r) => r.id)
    if (ids.length === 0) { json(res, 200, { ok: true, deleted: 0, deletedIds: [], failed: [] }); return }
    const deleted: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    for (const id of ids) {
      const row = svc.pending.find((r) => r.id === id)
      if (!row) { failed.push({ id, error: '账本里没有这一行' }); continue }
      if (!isExpired(row) && body.force !== true) {
        failed.push({ id, error: '观察期未满（' + new Date(row.markedAt + row.observeMs).toISOString() + ' 到期），确认 force=true 可强制删' })
        continue
      }
      if (!existsSync(row.physicalPath)) {
        /* 字节已不在（人工删过/盘已拔）：账本行照样收掉——它已无对应物。 */
        svc.dropPending(id)
        deleted.push(id)
        continue
      }
      try {
        await rm(row.physicalPath, { force: true })
        svc.dropPending(id)
        deleted.push(id)
        void hooks.audit(u, 'migrator-purge', row.virtualPath, 'volume=' + (row.volumeId ?? '默认卷') + ' path=' + row.physicalPath)
      } catch (err) {
        failed.push({ id, error: msgOf(err) })
      }
    }
    await svc.flushNow()
    json(res, 200, { ok: true, deleted: deleted.length, deletedIds: deleted.slice(0, 100), failed })
  }, 'migrator-purge')

  /* ---------------- 缺口②：手动镜像重建路由 ----------------
   *
   * A 项移交：resetMirror/linkIntoMirror 助手已在 storeops/mirror.ts，但只有
   * 搬移循环内部调用，没有手动重建入口（搬移只对「本轮队列」建镜像；改名/删除/
   * 手动清理后的镜像漂移无路由可修）。这里补全量重建入口。 */

  ph.route('/privhub/api/migrator/mirror-rebuild', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    const fi = preflight(res)
    if (!fi) return
    if (busy) { json(res, 409, { ok: false, error: '迁移进行中，暂不重建镜像' }); return }
    const vols = volumesOf(ctx)
    if (!vols) { json(res, 503, { ok: false, error: '卷服务未就绪' }); return }
    const body = await readJsonBody<{ volumeId?: string | null }>(req, res)
    if (body === null) return
    const volumeId = typeof body.volumeId === 'string' && body.volumeId.trim() !== '' ? body.volumeId.trim() : null
    const volRoot = volumeId === null
      ? String(vols.defaultRoot ?? ph.dataRoot)
      : String((vols.list?.() ?? []).find((v) => v.id === volumeId)?.root ?? '')
    if (volRoot === '') { json(res, 400, { ok: false, error: '卷不存在：' + volumeId }); return }
    const mirrorRoot = join(resolve(volRoot), MIRROR_DIRNAME)
    await resetMirror(mirrorRoot)
    let linked = 0
    let skipped = 0
    const failed: Array<{ path: string; error: string }> = []
    for (const e of fi.all()) {
      if (e.isDir || e.trashed || e.source !== 'pool') { skipped++; continue }
      const physicalPath = fi.resolvePhysical(e)
      if (!physicalPath || !existsSync(physicalPath)) { skipped++; continue }
      /* 只建「本卷」条目的镜像：别的卷的字节硬链接不过来（跨卷走软链接会随
       * 源删除而断，违背镜像「跟卷走」的用途）。 */
      if ((e.volumeId ?? null) !== volumeId) { skipped++; continue }
      const r = await linkIntoMirror(mirrorRoot, {
        project: e.project,
        virtualPath: e.virtualPath,
        physicalPath,
      }).catch((err) => ({ ok: false, error: msgOf(err) }))
      if (r.ok) linked++
      else failed.push({ path: e.virtualPath, error: r.error ?? '链接失败' })
    }
    void hooks.audit(u, 'migrator-mirror-rebuild', volumeId ?? '默认卷', 'linked=' + linked + ' skipped=' + skipped + ' failed=' + failed.length)
    json(res, 200, { ok: true, mirrorRoot, linked, skipped, failed: failed.slice(0, 50), failedCount: failed.length })
  }, 'migrator-mirror-rebuild')

  /* ---------------- 缺口①：外部老库任意路径扫描入口 ----------------
   *
   * A 项移交：fileindex.scanLegacyRoot 薄壳仍在（能力未丢），但没有任何路由
   * 入口——外部老库（E 盘那种）的只读扫描只能在代码里调。给一个显式入口：
   * 幂等可重入（scanRoot 语义）、纯登记不搬字节、守卫 system_admin。
   * 搬进池走 storeops /move（候选口径含 legacy 条目）。 */

  let scanBusy = false
  let scanCancel = false
  let scanResult: { scanned?: number; created?: number; updated?: number; failedCount?: number; error?: string } | null = null

  ph.route('/privhub/api/migrator/scan-legacy', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    const fi = preflight(res)
    if (!fi) return
    if (scanBusy) { json(res, 409, { ok: false, error: '已有老库扫描在进行中' }); return }
    const body = await readJsonBody<{ oldRoot?: string; computeSha?: boolean }>(req, res)
    if (body === null) return
    const oldRoot = String(body.oldRoot ?? '').trim()
    if (oldRoot === '') { json(res, 400, { ok: false, error: 'oldRoot 必填（老库根绝对路径）' }); return }
    if (!existsSync(oldRoot)) { json(res, 400, { ok: false, error: '老库根不存在：' + oldRoot }); return }

    /* oldRoot 不得与当前库根/卷重叠（重叠会造成同一份字节双登记）。 */
    const vols = volumesOf(ctx)
    const roots: string[] = [resolve(ph.dataRoot)]
    for (const v of vols?.list?.() ?? []) roots.push(resolve(v.root))
    const target = resolve(oldRoot)
    for (const r of roots) {
      const rr = r.endsWith('\\') || r.endsWith('/') ? r : r + '\\'
      if (target === r || target.startsWith(rr)) {
        json(res, 400, { ok: false, error: 'oldRoot 与当前库根/卷重叠，不能作为外部老库扫描' })
        return
      }
    }

    scanBusy = true
    scanCancel = false
    json(res, 202, { ok: true, started: true, oldRoot: target, note: '扫描在后台执行（纯登记不搬字节）；进度看 GET /privhub/api/migrator/scan-legacy/status' })
    void (async () => {
      try {
        const result = await fi.scanLegacyRoot({
          oldRoot: target,
          computeSha: body.computeSha === true,
          signal: { get aborted() { return scanCancel } },
          plainSizeOf: async (absPath: string, diskSize: number): Promise<number> => {
            /* 密文自动换算明文长度（与 storeinfo 扫描同口径）。 */
            try {
              const st = ctx as unknown as { storage?: { plainSize?: (p: string) => Promise<number> } }
              if (st.storage?.plainSize) return await st.storage.plainSize(absPath)
            } catch { /* 换算失败用磁盘大小 */ }
            return diskSize
          },
        })
        void hooks.audit(u, 'migrator-scan-legacy', target,
          'scanned=' + result.scanned + ' created=' + result.created + ' updated=' + result.updated
          + ' failed=' + result.failed.length + (scanCancel ? '（已取消）' : ''))
        scanResult = { scanned: result.scanned, created: result.created, updated: result.updated, failedCount: result.failed.length }
      } catch (e) {
        scanResult = { error: msgOf(e) }
      } finally {
        scanBusy = false
      }
    })()
  }, 'migrator-scan-legacy')

  ph.route('/privhub/api/migrator/scan-legacy/status', async (req, res) => {
    const u = guard(req, res, 'GET')
    if (!u) return
    json(res, 200, { ok: true, running: scanBusy, result: scanResult })
  }, 'migrator-scan-legacy-status')

  ph.route('/privhub/api/migrator/scan-legacy/cancel', async (req, res) => {
    const u = guard(req, res, 'POST')
    if (!u) return
    const wasRunning = scanBusy
    scanCancel = true
    void hooks.audit(u, 'migrator-scan-legacy-cancel', 'migrator', wasRunning ? '已请求取消' : '当前无运行任务')
    json(res, 200, { ok: true, wasRunning, cancelRequested: true })
  }, 'migrator-scan-legacy-cancel')
}

/** 插件挂载：注册 MigratorService 并登记路由（main.ts 的 mount 调它）。
 * 注意：MigratorService 的构造器已把实例注册为 cordis 服务 `migrator`（基类行为，
 * 与 svc-events 同款）——这里**不要**再手动 ctx.migrator = svc，会撞
 * 「service already registered」导致整个插件挂载失败。 */
export function apply(ctx: Context, config?: { stateFile?: string }): void {
  const svc = new MigratorService(ctx, config)

  /* 审计埋点（照 storeops 的写法；失败静默不影响主流程）。 */
  const audit = async (u: { username: string }, action: string, target: string, detail?: string): Promise<void> => {
    const rec = await ctx.audit.log({ user: u.username, action, target, detail }).catch(() => null)
    if (rec) ctx.emit('audit:logged', rec)
  }

  registerRoutes(ctx, svc, { audit })
  console.log('[migrator] 物理迁移器就绪（system_admin 专属；账本 ' + svc.stateFile + '）')
}
