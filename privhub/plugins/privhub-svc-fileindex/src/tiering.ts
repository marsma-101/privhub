/**
 * 分层搬移的编排（hot → cold）
 *
 * ## 为什么单独一个文件
 *
 * 搬移需要同时知道「索引条目」和「卷容量」—— 也就是 fileindex 和 volumes
 * 两个服务的知识。把它们塞进任一方都会制造反向依赖：
 *   · 塞进 volumes → 卷服务依赖索引（单卷部署也要加载索引，耦合没必要）；
 *   · 塞进 fileindex → 索引依赖卷（读路径核心不该因为卷配置坏掉而受影响）。
 *
 * 所以编排放在这一层：**两个服务都通过 reflect 惰性取**，任一缺失就整体不启动。
 *
 * ## 触发时机
 *
 * 1. 定时（默认 5 分钟一轮）：用户上传完就去干别的，搬移在后台悄悄完成。
 * 2. 手动（管理台按钮）：需要立刻腾出热卷空间时。
 * 3. 热卷水位告急时：`pickForWrite` 会失败，此时应先搬一轮再重试写入。
 * 4. 空闲信号（2026-12-10）：在途写归零 + 无活跃上传 + 内存正常持续一段时间后，
 *    立刻搬一轮（不必等 5 分钟定时）—— 让热盘在用户离开后尽快腾空。
 *
 * 一轮搬多少：默认最多 20 个文件，每个之间让出事件循环 ——
 * 一次搬几百个会让磁盘持续跑满，用户体验反而变差（读文件也变慢）。
 *
 * @module privhub-svc-fileindex/tiering
 */

import { existsSync } from 'node:fs'
import { msgOf } from './json-store'
import type { FileEntry } from './core'

/** 卷服务的最小形状（避免 import 具体类）。 */
interface VolumesLike {
  ready?: Promise<void>
  tieringEnabled?: boolean
  busy?: boolean
  /** 归属卷 id（2026-12-10）：下沉目标优先它；未配时回退旧角色选择。 */
  homeVolumeId?: string | null
  stats?: (maxAgeMs?: number) => Map<string, unknown>
  list?: () => Array<{ id: string; role: string; root: string; enabled: boolean; purpose?: string }>
  runTiering?: (
    candidates: ReadonlyArray<{ id: string; volumeId: string | null; size: number; physicalId: string; ext: string }>,
    resolveSrc: (c: { id: string; physicalId: string }) => string | null,
    commit: (id: string, newVolumeId: string) => boolean | Promise<boolean>,
  ) => Promise<{ moved: number; skipped: number; failed: Array<{ id: string; error: string }> }>
  statOf?: (v: unknown) => unknown
  get?: (id: string) => unknown
}

/** 索引服务的最小形状。 */
interface IndexLike {
  ready?: Promise<void>
  all?: () => readonly FileEntry[]
  resolvePhysical?: (e: FileEntry) => string | null
  setVolume?: (id: string, volumeId: string | null) => boolean
  commit?: () => Promise<void>
}

export interface TieringStats {
  moved: number
  skipped: number
  failed: Array<{ id: string; error: string }>
  /**
   * 本轮是否因「蓝绿待命槽」被整体跳过（ARCH-20261204-02 §1.2 附加字段）。
   *
   * 只在短路路径出现；正常轮次不写这个字段（缺省 = false），
   * 既有消费方读 `moved/skipped/failed` 不受影响。
   */
  standby?: boolean
}

export interface TieringRunner {
  /** 跑一轮。并发调用会合并（第二调用直接返回上一轮结果）。 */
  runOnce: (limit?: number) => Promise<TieringStats>
  /** 启动定时器（幂等）。 */
  start: (intervalMs?: number) => void
  /** 停止定时器。 */
  stop: () => void
  /** 最近一次结果（管理台展示）。 */
  lastResult: () => TieringStats & { at: number }
}

/**
 * 造一个搬移编排器。
 *
 * @param getIndex    取索引服务（可能还没挂载好）
 * @param getVolumes  取卷服务（单卷部署时可能不存在）
 * @param getStandby  取「当前进程是否待命槽」的惰性闭包（ARCH-20261204-02 §1.1）。
 *                    每次 `runOnce` 都重新求值 —— 待命 → 激活是运行期状态翻转，
 *                    不能在构造期快照。**闭包内部**取不到 core（privhub 未就绪）
 *                    时必须返回 true：宁可少搬一轮，不可双槽并发搬移
 *                    （两个进程的单飞保护互相不可见）。
 *                    不传该参数 = 保持旧行为（视为在线），供既有直调方/自检零改动。
  * @param getIdle     空闲信号（2026-12-10，可选）：true = 在途写归零 + 无上传 + 内存正常。
  *                    start() 会在空闲持续 `idleQuietMs` 后触发一轮；不传 = 不启用空闲触发
  *                    （既有调用方/自检零改动）。
 */
export function createTieringRunner(
  getIndex: () => IndexLike | null,
  getVolumes: () => VolumesLike | null,
  getStandby?: () => boolean,
  getIdle?: () => boolean,
): TieringRunner {
  let timer: NodeJS.Timeout | null = null
  let idleTimer: NodeJS.Timeout | null = null
  /** 空闲信号连续为 true 的起始时刻（0 = 当前不空闲）。 */
  let idleSince = 0
  let running: Promise<TieringStats> | null = null
  let last: TieringStats & { at: number } = { moved: 0, skipped: 0, failed: [], at: 0 }

  const empty = (): TieringStats => ({ moved: 0, skipped: 0, failed: [] })

  const runOnce = async (limit = 20): Promise<TieringStats> => {
    /* 蓝绿待命闸门（ARCH-20261204-02 §1.1 编排层）：
     * 定时 / 手动按钮 / 水位重试三个入口全部汇到 runOnce，因此单点短路即可全覆盖。
     * 短路必须在 `running` 合并之前：待命槽不该占住单飞位，也不该返回上一轮的真实结果
     * （那会让管理台误以为「刚刚搬了 0 个」而不是「本槽不可用」）。 */
    if (getStandby) {
      let standby = true
      try { standby = getStandby() !== false } catch { standby = true }
      if (standby) {
        last = { ...empty(), at: Date.now(), standby: true }
        return last
      }
    }
    /* 并发保护：定时器和手动按钮可能同时触发。
     * 两个搬移任务同时改同一批条目会让「复制→改索引→删源」的交错变得不可推理。 */
    if (running) return running
    running = (async (): Promise<TieringStats> => {
      const fi = getIndex()
      const vols = getVolumes()
      /* 任一不可用 → 什么都不做（单卷部署的正常路径）。 */
      if (!fi || !vols) return empty()
      if (vols.tieringEnabled === false) return empty()
      if (typeof fi.all !== 'function') return empty()
      if (typeof vols.runTiering !== 'function') return empty()
      if (typeof fi.resolvePhysical !== 'function') return empty()
      if (typeof fi.setVolume !== 'function') return empty()

      try { await vols.ready } catch { /* 卷列表坏了 → 下面自然没有可搬的 */ }
      try { await fi.ready } catch { /* 索引坏了 → all() 会是空表 */ }

      /* 候选：池内、非目录、有物理 ID、大小过门槛。
       * 2026-12-10 三层卷：回收站文件**也搬**（此前 `trashed !== true` 把它排除，
       * 导致热盘上被删进回收站的文件占着空间搬不走，热盘永远腾不空 —— Q5 定「回收站也搬」）。
       * 搬移只改 volumeId，不改 trashed 状态，恢复时物理位置照常解析。 */
      let entries: readonly FileEntry[]
      try {
        entries = fi.all()
      } catch (e) {
        console.error('[tiering] 读取索引失败：' + msgOf(e))
        return empty()
      }

      const files = entries
        .filter((e) => !e.isDir && e.source === 'pool'
          && typeof e.physicalId === 'string' && e.physicalId !== '')
        .map((e) => ({
          id: e.id,
          volumeId: e.volumeId ?? null,
          size: Number(e.size) || 0,
          physicalId: e.physicalId as string,
          ext: e.ext ?? '',
        }))

      /* 让卷服务决定搬谁（它知道冷热角色与容量）。 */
      const candidates = await pickCandidates(vols, files, limit)
      if (candidates.length === 0) return empty()

      const out = await vols.runTiering(
        candidates,
        (c) => {
          const e = entries.find((x) => x.id === c.id)
          if (!e) return null
          try {
            return fi.resolvePhysical?.(e) ?? null
          } catch {
            return null
          }
        },
        async (id, newVolumeId) => {
          const changed = fi.setVolume?.(id, newVolumeId) ?? false
          if (!changed) return false
          /* **必须落盘**才能删源：否则进程崩在落盘前，索引会指回已删的源。 */
          if (typeof fi.commit === 'function') await fi.commit()
          return true
        },
      )

      last = { ...out, at: Date.now() }
      if (out.moved > 0 || out.failed.length > 0) {
        console.log('[tiering] 本轮搬移：成功 ' + out.moved + '，跳过 ' + out.skipped
          + '，失败 ' + out.failed.length
          + (out.failed.length > 0 ? '（首个原因：' + out.failed[0]!.error + '）' : ''))
      }
      return out
    })()
    try {
      return await running
    } finally {
      running = null
    }
  }

  /* 空闲触发参数（写死常量，避免又造一套配置）：每 10s 采样一次空闲信号，
   * 连续空闲 30s 才触发，且两轮空闲搬移至少间隔 60s —— 防止「搬完又立刻判空→再搬」
   * 的空转，也避免和 5 分钟定时器叠成高频写。 */
  const IDLE_POLL_MS = 10_000
  const IDLE_QUIET_MS = 30_000
  const IDLE_COOLDOWN_MS = 60_000
  let lastIdleRunAt = 0

  const start = (intervalMs = 5 * 60 * 1000): void => {
    if (timer) return
    /* 首轮延后 90 秒：让启动期的索引载入、自检、前端首屏先跑完。
     * 一上来就搬移会和启动 IO 抢带宽，表现为「刚启动时界面很卡」。 */
    setTimeout(() => {
      void runOnce().catch(() => { /* 已在内部记录 */ })
    }, 90_000).unref?.()
    timer = setInterval(() => {
      void runOnce().catch(() => { /* 已在内部记录 */ })
    }, intervalMs)
    timer.unref?.()

    /* 空闲信号触发：仅在提供了 getIdle 时启用。采样是真值即累计空闲时长，
     * 达到静默时长且过了冷却窗口就搬一轮；任一采样为假立即重置计时。
     * 并发由 runOnce 内部的 `running` 单飞合并，所以和定时器/手动撞车也安全。 */
    if (getIdle) {
      idleTimer = setInterval(() => {
        let idle = false
        try { idle = getIdle() === true } catch { idle = false }
        const now = Date.now()
        if (!idle) { idleSince = 0; return }
        if (idleSince === 0) { idleSince = now; return }
        if (now - idleSince < IDLE_QUIET_MS) return
        if (now - lastIdleRunAt < IDLE_COOLDOWN_MS) return
        lastIdleRunAt = now
        void runOnce().catch(() => { /* 已在内部记录 */ })
      }, IDLE_POLL_MS)
      idleTimer.unref?.()
    }
  }

  const stop = (): void => {
    if (timer) { clearInterval(timer); timer = null }
    if (idleTimer) { clearInterval(idleTimer); idleTimer = null }
    idleSince = 0
  }

  return { runOnce, start, stop, lastResult: () => ({ ...last }) }
}

/**
 * 挑候选：先问卷服务要「该搬谁」，拿不到就自己按角色算。
 *
 * 为什么要有回退：卷服务可能是旧版本（没有 `selectCandidates` 导出），
 * 而搬移是**优化**不是正确性 —— 挑不出来就不搬，不该因此报错。
 */
async function pickCandidates(
  vols: VolumesLike,
  files: ReadonlyArray<{ id: string; volumeId: string | null; size: number; physicalId: string; ext: string }>,
  limit: number,
): Promise<Array<{ id: string; volumeId: string | null; size: number; physicalId: string; ext: string }>> {
  const list = typeof vols.list === 'function' ? vols.list() : []
  const hotIds = new Set(list.filter((v) => v.role === 'hot').map((v) => v.id))
  if (hotIds.size === 0) return []
  /* 没有下沉目标可写 → 搬了也没地方放。
   * 2026-12-10：目标优先归属卷（homeVolumeId）；未配时回退旧口径（非 hot 且启用）。
   * 备份专用（purpose='backup'）一律不算目标 —— 它平时不读写。 */
  const isTarget = (v: { id: string; role: string; enabled: boolean; purpose?: string }): boolean =>
    v.role !== 'hot' && v.enabled && v.purpose !== 'backup'
  const home = vols.homeVolumeId
    ? list.find((v) => v.id === vols.homeVolumeId && isTarget(v))
    : undefined
  const coldWritable = home ? true : list.some(isTarget)
  if (!coldWritable) return []

  const onHot = files.filter((f) => f.volumeId !== null && hotIds.has(f.volumeId))
  if (onHot.length === 0) return []
  /* 小的先搬：能更快腾出空间，界面上也能看到进度在推进。 */
  return [...onHot].sort((a, b) => a.size - b.size).slice(0, limit)
}
