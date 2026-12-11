/**
 * 独立迁移通道（逻辑版，进程内 worker 线程池）—— 2026-12-10 第 3 批
 *
 * 把三条搬移线统一到一条通道：
 *   A. 热盘 → 归属卷（原 tiering hot→home）
 *   B. 归属卷 → 归属卷（卷间重平衡）
 *   C. g20 收编（老库文件解密 + 改 ID 名 + 平铺 + 登记；作为流水线分支）
 *
 * 核心约束（派工单）：
 *   1. 统一任务队列 `move-queue.jsonl`（磁盘追加，单写者清单）。
 *   2. **单写者清单**：搬运只搬字节，物理名由主服务预分配；主服务按 entry.at
 *      乐观校验后改索引。worker 绝不直接写索引。
 *   3. 只在空闲跑：复用第 2 批 getIdle（core.writesInFlight=0 + 无上传 + 内存正常）。
 *   4. 背压：writesInFlight / 上传在途 / heap 内存，任一超限暂停。
 *   5. 批间间隔：每批之间让出事件循环 + 可配 batchGapMs。
 *   6. 本批只做逻辑独立（进程内 worker 线程池），不做独立进程/钉核。
 *
 * 本模块不认识 ctx（纯逻辑，可单测），通过显式回调注入依赖：
 *   getIdle / readQueue / writeQueue / planPhysicalName / verifyAt /
 *   applyIndex / moveBytes / decryptLegacy / registerLegacy
 */
import type { FileEntry } from './core'

/* ---------------- 队列条目 ---------------- */

export type MigrationKind = 'hot-to-home' | 'home-to-home' | 'g20-reclaim'

export interface MoveTask {
  id: string
  kind: MigrationKind
  /** 源文件绝对路径（磁盘真相） */
  src: string
  /** 目标卷 id */
  targetVolumeId: string
  /** 逻辑条目 id（主索引的 F 编号；g20 收编时可能为空，登记后回填） */
  entryId?: string
  /** 乐观校验基准：主服务分配物理名时的 entry.at */
  expectedAt?: number
  /** 主服务预分配的物理名（worker 只搬字节，不改索引） */
  physicalName?: string
  /** g20 分支：老库文件路径 / 老密钥 ID */
  legacyPath?: string
  legacyKeyId?: string
  /** 队列状态 */
  status: 'pending' | 'running' | 'done' | 'failed'
  error?: string
  createdAt: number
  updatedAt: number
}

export interface ChannelDeps {
  /** 空闲信号（复用第 2 批 getIdle 闭环） */
  getIdle: () => boolean
  /** 背压信号：true = 暂停（writesInFlight / 上传在途 / 内存超限） */
  getBackpressure?: () => boolean
  /** 读队列（默认读 move-queue.jsonl） */
  readQueue: () => Promise<MoveTask[]>
  /** 整表重写队列（单写者：只有主服务调用，worker 不写） */
  writeQueue: (tasks: MoveTask[]) => Promise<void>
  /** 主服务预分配物理名（worker 只搬字节） */
  planPhysicalName: (task: MoveTask) => string
  /** 主服务按 entry.at 乐观校验：false = 条目被别人改过，本任务作废 */
  verifyAt: (task: MoveTask) => boolean
  /** 主服务改索引（单写者）；原子就地升级，不插新行 */
  applyIndex: (task: MoveTask, physicalName: string, targetVolumeId: string) => void
  /** 搬字节：src → 目标卷平铺池的 physicalName（worker 线程执行） */
  moveBytes: (task: MoveTask, physicalName: string) => Promise<void>
  /** g20 分支：解密 + 改 ID 名 + 平铺（返回解密后明文字节） */
  decryptLegacy?: (task: MoveTask) => Promise<Buffer>
  /** g20 分支：登记新条目（主服务调用，返回 entryId） */
  registerLegacy?: (task: MoveTask, plain: Buffer, physicalName: string) => string
  /** 批间间隔（毫秒），默认 50 */
  batchGapMs?: number
  /** 每批最多任务数，默认 20 */
  batchSize?: number
  /** worker 线程数，默认 2 */
  workerCount?: number
  /** 时钟注入（测试用） */
  now?: () => number
}

export interface ChannelStats {
  processed: number
  moved: number
  skipped: number
  failed: Array<{ id: string; error: string }>
  lastBatchAt: number
}

export interface MigrationChannel {
  /** 入队（主服务单写者调用） */
  enqueue: (task: MoveTask) => Promise<void>
  /** 跑一批（只有空闲 + 无背压时才动） */
  runBatch: () => Promise<ChannelStats>
  /** 启动空闲定时驱动（幂等） */
  start: (intervalMs?: number) => void
  /** 停止 */
  stop: () => void
  /** 最近一次结果 */
  lastStats: () => ChannelStats
}

const EMPTY = (): ChannelStats => ({ processed: 0, moved: 0, skipped: 0, failed: [], lastBatchAt: 0 })
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r))

/* ---------------- 三条线的统一入口（都汇到同一个 enqueue） ---------------- */

/** 基础任务形状（主服务入队前填好，worker 只搬字节）。 */
export function makeTask(
  kind: MigrationKind,
  src: string,
  targetVolumeId: string,
  now = Date.now(),
  extra: Partial<MoveTask> = {},
): MoveTask {
  return {
    id: kind + ':' + src + ':' + targetVolumeId,
    kind, src, targetVolumeId, status: 'pending', createdAt: now, updatedAt: now,
    ...extra,
  }
}

/**
 * 线 A：热盘 → 归属卷。把 tiering 的候选（id/physicalId/volumeId）转成通道任务。
 * 每个候选带 entryId + expectedAt，供主服务按 at 乐观校验。
 */
export function enqueueHotToHome(
  channel: MigrationChannel,
  candidates: ReadonlyArray<{ id: string; volumeId: string | null; physicalId: string; at: number }>,
  homeVolumeId: string,
  now = Date.now(),
): Promise<void>[] {
  return candidates.map((c) => channel.enqueue(makeTask(
    'hot-to-home', c.physicalId, homeVolumeId, now,
    { entryId: c.id, expectedAt: c.at },
  )))
}

/** 线 B：归属卷 → 归属卷（卷间重平衡）。目标卷与源卷不同。 */
export function enqueueHomeToHome(
  channel: MigrationChannel,
  candidates: ReadonlyArray<{ id: string; physicalId: string; at: number }>,
  fromVolumeId: string,
  toVolumeId: string,
  now = Date.now(),
): Promise<void>[] {
  return candidates.map((c) => channel.enqueue(makeTask(
    'home-to-home', c.physicalId, toVolumeId, now,
    { entryId: c.id, expectedAt: c.at, legacyPath: fromVolumeId },
  )))
}

/**
 * 线 C：g20 收编。老库文件多出的「解密 + 改 ID 名 + 平铺 + 登记」作为流水线分支
 * （processOne 里的 g20-reclaim 分支），不另起一条通道。
 */
export function enqueueG20Reclaim(
  channel: MigrationChannel,
  candidates: ReadonlyArray<{ legacyPath: string; legacyKeyId?: string }>,
  targetVolumeId: string,
  now = Date.now(),
): Promise<void>[] {
  return candidates.map((c) => channel.enqueue(makeTask(
    'g20-reclaim', c.legacyPath, targetVolumeId, now,
    { legacyPath: c.legacyPath, legacyKeyId: c.legacyKeyId },
  )))
}

/**
 * 造一条独立迁移通道。所有依赖显式注入，纯逻辑无 ctx —— 单测可零副作用驱动。
 */
export function createMigrationChannel(deps: ChannelDeps): MigrationChannel {
  const now = deps.now ?? Date.now
  const batchSize = deps.batchSize ?? 20
  const gapMs = deps.batchGapMs ?? 50
  const workerCount = Math.max(1, deps.workerCount ?? 2)
  let timer: NodeJS.Timeout | null = null
  let running: Promise<ChannelStats> | null = null
  let last = EMPTY()

  /** 入队：整表读写，保证只有一个写者（主服务）；worker 路径绝不调用。 */
  const enqueue = async (task: MoveTask): Promise<void> => {
    const tasks = await deps.readQueue()
    task.status = 'pending'
    task.createdAt = task.createdAt || now()
    task.updatedAt = now()
    tasks.push(task)
    await deps.writeQueue(tasks)
  }

  /** 跑一批：空闲 + 背压双闸门；单飞合并；批间让出事件循环。 */
  const runBatch = async (): Promise<ChannelStats> => {
    /* 闸门 1：空闲（复用 getIdle —— in-flight 归零 + 无上传 + 内存正常） */
    let idle = false
    try { idle = deps.getIdle() === true } catch { idle = false }
    if (!idle) return { ...EMPTY(), lastBatchAt: now() }
    /* 闸门 2：背压（writesInFlight / 上传在途 / 内存，任一为真暂停） */
    let back = false
    try { back = deps.getBackpressure?.() === true } catch { back = true }
    if (back) return { ...EMPTY(), lastBatchAt: now() }
    /* 单飞：定时与手动撞车合并 */
    if (running) return running

    running = (async (): Promise<ChannelStats> => {
      const stats = EMPTY()
      let tasks: MoveTask[]
      try { tasks = await deps.readQueue() } catch (e) {
        stats.failed.push({ id: '(queue)', error: '读队列失败：' + String(e) })
        return stats
      }
      const pending = tasks.filter((t) => t.status === 'pending' || t.status === 'failed').slice(0, batchSize)
      if (pending.length === 0) return stats

      /* 进程内 worker 线程池：把 pending 切成 workerCount 片，片内串行、片间并发。
       * 每处理完一个让出事件循环（批间间隔），保证不长期占满磁盘 IO。 */
      const slices: MoveTask[][] = Array.from({ length: Math.min(workerCount, pending.length) }, () => [])
      pending.forEach((t, i) => slices[i % slices.length]!.push(t))
      const results = await Promise.all(slices.map(async (slice) => {
        const out: Array<{ id: string; ok: boolean; moved: boolean; error?: string; physicalName?: string }> = []
        for (const t of slice) {
          const r = await processOne(t)
          out.push(r)
          await yieldToLoop()
          if (gapMs > 0) await new Promise<void>((r) => setTimeout(r, gapMs))
        }
        return out
      }))

      const byId = new Map<string, { ok: boolean; moved: boolean; error?: string; physicalName?: string }>()
      for (const r of results.flat()) byId.set(r.id, r)
      for (const t of tasks) {
        const r = byId.get(t.id)
        if (!r) continue
        stats.processed++
        if (r.moved) { stats.moved++; t.status = 'done'; t.updatedAt = now() }
        else if (r.ok) { stats.skipped++; t.status = 'done'; t.updatedAt = now() }
        else { stats.failed.push({ id: t.id, error: r.error ?? '未知错误' }); t.status = 'failed'; t.error = r.error; t.updatedAt = now() }
      }
      /* 单写者清单：只有这里整表回写队列（worker 路径不写）。 */
      try { await deps.writeQueue(tasks) } catch (e) {
        stats.failed.push({ id: '(queue-write)', error: '回写队列失败：' + String(e) })
      }
      stats.lastBatchAt = now()
      return stats
    })()
    try {
      last = await running
      return last
    } finally { running = null }
  }

  /** 单条流水线：g20 分支多出解密 + 改 ID 名 + 平铺 + 登记。 */
  async function processOne(t: MoveTask): Promise<{ id: string; ok: boolean; moved: boolean; error?: string }> {
    try {
      /* ① 主服务预分配物理名（worker 不自己领名） */
      const physicalName = deps.planPhysicalName(t)
      t.physicalName = physicalName
      /* ② 按 entry.at 乐观校验（条目被别人改过 → 作废，防并发覆盖） */
      if (deps.verifyAt(t) === false) return { id: t.id, ok: true, moved: false, error: 'at 校验失败（条目已变更）' }
      /* ③ g20 分支：解密 + 改 ID 名 + 平铺 + 登记（流水线内的分支，不是第二条通道） */
      let plain: Buffer | null = null
      if (t.kind === 'g20-reclaim' && deps.decryptLegacy) {
        plain = await deps.decryptLegacy(t)
        /* 改 ID 名：physicalName 由主服务按新雪花 ID 预分配，这里只负责把明文落到平铺池。 */
        await deps.moveBytes(t, physicalName)
        if (deps.registerLegacy) {
          const entryId = deps.registerLegacy(t, plain, physicalName)
          t.entryId = entryId
        }
      } else {
        /* ④ 普通分支：搬运只搬字节 */
        await deps.moveBytes(t, physicalName)
      }
      /* ⑤ 主服务按单写者清单改索引（就地升级，不插新行） */
      deps.applyIndex(t, physicalName, t.targetVolumeId)
      return { id: t.id, ok: true, moved: true }
    } catch (e) {
      return { id: t.id, ok: false, moved: false, error: String(e && (e as Error).message || e) }
    }
  }

  const start = (intervalMs = 60_000): void => {
    if (timer) return
    timer = setInterval(() => { void runBatch().catch(() => {}) }, intervalMs)
    timer.unref?.()
  }
  const stop = (): void => { if (timer) { clearInterval(timer); timer = null } }

  return { enqueue, runBatch, start, stop, lastStats: () => ({ ...last }) }
}
