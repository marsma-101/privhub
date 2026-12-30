/**
 * G7 搬移编排器（批次5 重写）
 *
 * 职责：把 pipeline 的六个纯函数串成「批量任务 + I4 账本 + 断点续跑 + 事件消费」。
 * 这里是全仓唯一持有可变运行状态的地方；pipeline 保持纯净。
 *
 * ## 状态与账本
 *   · 每个批次 jobOpen 一次 → 每条文件六步各 jobAtom 一条 → jobClose 一次；
 *   · 失败文件不中断整批（skip），批次结果写进 jobClose.error，G13 直接可见；
 *   · 续跑：按 I4.progress(jobId).atoms 还原该文件已 ok 的原子，从下一原子继续；
 *   · 已写目标的用 MD5 比对跳过写盘（④⑤幂等，子篇 3-D §二）。
 *
 * ## 事件消费
 *   · g7:transform-request（G1 发）：就地换形态，复用六原子链（②③④⑤⑥）。
 *   · job:retry-requested（G13 发）：按 jobId 逐任务重试失败文件。
 *     两条路径都订阅：eventBus.subscribe（I5 总线）+ ctx.on（G13 现走 cordis emit）。
 *
 * @module privhub-svc-storage/storeops/orchestrator
 */

import { join, resolve as resolvePath } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { readdir, writeFile, rename, unlink } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { EventBusLike, FileIndexEntryLike, StoreOpsDeps, TransformMode, UserLike } from './deps'
import type { SourceSnapshot } from './types'
import { ATOMS, ATOM_ORDER } from './types'
import {
  resolveSource, readSource, transform, allocateTarget, writeTarget,
  verifyTarget, deleteSource, repoint, cleanupTmp,
  type MoveSpec, type Allocated, type Transformed,
} from './pipeline'
import { linkIntoMirror, MIRROR_DIRNAME, type MirrorItem } from './mirror'
import { resolvePhysicalSource, toCandidateView, isOrphanFailure, type CandidateView } from './resolve'

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const sleep = (ms: number): Promise<void> => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })
/** 阶段二补偿日志（结构化前缀，便于对账检索）。 */
const selfLog = (s: string): void => { console.warn('[g7-compensate] ' + s) }

/** 系统数据根（写 G7 任务规格 sidecar 用；与 I4 账本同根）。 */
const SYS_DATA_ROOT = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const JOB_SPEC_FILE = join(SYS_DATA_ROOT, 'data', 'ledger', 'g7-jobs.json')

/** 批次输入（move.start / transform-request 共用）。 */
export interface MoveInput {
  targetVolumeId: string | null
  mode: TransformMode
  project?: string
  includePersonal: boolean
  deleteSource?: boolean
  setDefault?: boolean
  gapMs: number
  actor: string
  /** 仅处理指定 id（就地换形态 / 单文件重试用）。 */
  onlyIds?: string[]
  /** 显式候选 id（W-SCAN-BE-01 / I3）：非空时只搬这些条目；不传保持旧语义兼容直调方。 */
  ids?: string[]
  /** 续跑时从中读取已完成原子的原始 jobId（原子写到新 job，避免 I4 拒绝终态任务）。 */
  originJobId?: string
  /**
   * 本批次动作类型（ARCH-20261204-02 §2.1 `job:closed` 载荷的 `action`）。
   * 附加可选字段：不传时按 `onlyIds` 形态推断（单文件换形态 vs 批量搬移），
   * 既有直调方零改动。
   */
  action?: 'g7:move' | 'g7:transform'
  /** 受理方透传（`g7:transform-request` 的 requestedBy），随 `job:closed` 原样广播。 */
  requestedBy?: string
  /**
   * 迁移方式（蓝图 3-D §2.5）：`incremental`（默认，跳过账本已完成 + 查重命中跳过）
   * / `full`（忽略记录与查重，全部重搬）。不传 = incremental，既有直调方零改动。
   */
  migrationMode?: 'incremental' | 'full'
  /** 迁移前置预对齐已改指向的条目 id（bp-3C §6.9）：不作为待搬条目重搬。 */
  bridgedIds?: Set<string>
  /** 已搬密文条目 id（联合测试 F1）：move-preview 标 bridged/dedupSkip，move 阶段一律跳过。 */
  migratedIds?: Set<string>
}

/** 批次运行态（前端 move-status 用）。 */
export interface RunState {
  running: boolean
  phase: 'move' | 'scan' | null
  jobId: string | null
  startedAt: number
  finishedAt: number
  target: number
  done: number
  moved: number
  skipped: number
  failedCount: number
  cancelRequested: boolean
  lastPath: string
  lastError: string
  /** 受理瞬间冻结的「用户所选目标卷」意图（归一后的 targetVolumeId），与实际落点分开存。 */
  requestedTargetVolumeId: string | null
  /** 实际落点卷（流水线真正写入的卷）。intentMatch = 意图 === 实际。 */
  targetVolumeId: string | null
  mode: TransformMode | null
  /** W-SCAN-BE-01：三阶段子阶段（phase-one/phase-two/phase-three）；附加字段，旧 phase 不变。 */
  stagePhase: 'phase-one' | 'phase-two' | 'phase-three' | null
  /** 本批候选数（显式 ids 或旧语义的候选总数）。 */
  candidateCount: number
  /** P-RESOLVE 预检排除项计数（dangling/orphan-failure/unattributed）。 */
  excludedCounts: { dangling: number; orphanFailure: number; unattributed: number }
  failedRecent: Array<{
    id: string; path: string; error: string
    sourcePath?: string; via?: string; phase?: string; reason?: string
  }>
  /**
   * 本轮成功搬移的逐条清单（move-status 结果展示/导出用；与 failedRecent 对称）。
   * 只记「实际搬到目标盘」的条目，跳过/失败分别进 skippedRecent / failedRecent，三者不重叠。
   */
  movedRecent: Array<{
    id: string; virtualPath: string; project: string
    sourcePath: string; targetPath: string
    size: number; via: string; encryptedTo: string; ms: number
  }>
  /** 本轮跳过的逐条清单：本来就在目标盘 / 目标盘已有相同内容并已改指向。 */
  skippedRecent: Array<{
    id: string; virtualPath: string; project: string
    reason: string; sourcePath: string; targetPath: string; via: string
  }>
  /** 镜像失败单列（N10：不报「源字节不存在」混淆搬移结果）。 */
  mirrorFailed: Array<{ path: string; error: string }>
  /** 本轮镜像链接数 / 包含的个人条目数（G13/前端面板展示）。 */
  mirrored: number
  personalIncluded: number
  /** 本轮因查重命中而跳过的条目数（蓝图 3-D §3.2：增量模式下"已存在，跳过搬运并改指向"）。 */
  dedupSkipped: number
  /** 本轮因迁移前置预对齐已改指向而排除/跳过的条目数（蓝图 3-C §6.9）。 */
  prealignBridgedSkipped: number
  /** 已桥接跳过逐条清单（与 skippedRecent 对称，供核对「没重搬哪些」）。 */
  bridgedSkippedRecent: Array<{ id: string; virtualPath: string; project: string; reason: string }>
  /** 本轮扫描段登记结果（scan+build）。 */
  scanResult: { scanned: number; created: number; updated: number; failed: number } | null
}

function emptyRun(): RunState {
  return {
    running: false, phase: null, jobId: null, startedAt: 0, finishedAt: 0, target: 0,
    done: 0, moved: 0, skipped: 0, failedCount: 0, cancelRequested: false,
    lastPath: '', lastError: '', requestedTargetVolumeId: null, targetVolumeId: null, mode: null,
    stagePhase: null, candidateCount: 0,
    excludedCounts: { dangling: 0, orphanFailure: 0, unattributed: 0 },
    failedRecent: [], movedRecent: [], skippedRecent: [], mirrorFailed: [],
    mirrored: 0, personalIncluded: 0, dedupSkipped: 0, prealignBridgedSkipped: 0,
    bridgedSkippedRecent: [], scanResult: null,
  }
}

/** 任务规格（持久到 sidecar，重启后仍可按 jobId 续跑）。 */
interface JobSpec {
  jobId: string
  input: MoveInput
  ids: string[]
  openedAt: number
}

/** 单文件执行结果。 */
interface FileResult {
  ok: boolean
  reason?: string
  physicalName?: string
  targetPath?: string
  /** 跳过标记：已达成目标、无需重复搬（与 moved 分开，供逐条清单消费）。 */
  skipped?: boolean
  skipReason?: string
  dedup?: boolean
}

export class StoreOpsOrchestrator {
  private run: RunState = emptyRun()
  private busy = false
  private readonly jobs = new Map<string, JobSpec>()
  private offEvents: Array<() => void> = []
  /** 本批 P-RESOLVE 预检缓存（id → 判定），moveOne 复用真值与 via。 */
  private resolveCache = new Map<string, Awaited<ReturnType<typeof resolvePhysicalSource>>>()

  constructor(private readonly ctx: Context, private readonly resolveDeps: () => StoreOpsDeps | null) {}

  /** 挂载事件订阅（cordis effect 卸载自动退订）。 */
  mount(): void {
    this.loadJobSpecs()
    const bus = this.safeBus()
    /* G1 g7:transform-request 经 I5 总线 publish。 */
    bus?.declareListen?.('g7:transform-request', 'privhub-storeops', 'G1 加解密入口 → G7 就地换形态')
    /* 批次结束广播（ARCH-20261204-02 §2.1）：本插件是 `job:closed` 的唯一发布方。
     * 事件类型在 svc-events 蓝图表中早已登记（`EVENT_TYPES['job:closed']`），
     * 这里补的是「发布方声明」——控制台/自检据此看到谁在发。 */
    bus?.declareEmit?.('job:closed', 'privhub-storeops', 'G7 批次结束（搬移/换形态）')
    const offBus = bus?.subscribe('g7:transform-request', 'privhub-storeops', (p) => {
      void this.onTransformRequest(p as Record<string, unknown>).catch(() => { /* 事件不阻断发布方 */ })
    })
    if (offBus) this.offEvents.push(offBus)

    /* G13 job:retry-requested 现走 cordis ctx.emit（G13 L265），也兼容 I5 总线投递。 */
    bus?.declareListen?.('job:retry-requested', 'privhub-storeops', 'G13 逐任务重试 → G7 按 I4 续跑')
    const offRetryBus = bus?.subscribe('job:retry-requested', 'privhub-storeops', (p) => {
      void this.onRetryRequest(p as Record<string, unknown>).catch(() => {})
    })
    if (offRetryBus) this.offEvents.push(offRetryBus)
    try {
      const off = this.ctx.on('job:retry-requested' as never, ((p: unknown) => {
        void this.onRetryRequest(p as Record<string, unknown>).catch(() => {})
      }) as never)
      if (off) this.offEvents.push(off as () => void)
    } catch { /* ctx.on 不可用（精简装配）时只走总线 */ }

    this.ctx.effect(() => () => { for (const off of this.offEvents) { try { off() } catch { /* 忽略 */ } } })
  }

  private safeBus(): EventBusLike | null {
    try { return this.resolveDeps()?.eventBus ?? null } catch { return null }
  }

  get status(): Readonly<RunState> { return this.run }
  get activeJobId(): string | null { return this.run.jobId }

  /* ==================== 批次入口 ==================== */

  /**
   * 候选筛选。W-SCAN-BE-01 / I3：
   *   ids 非空 → 只取这些 id 的条目（仍过 project/includePersonal 过滤）；
   *   ids 未传 → 完全走旧 candidates() 语义，直调方零回归。
   */
  private candidates(deps: StoreOpsDeps, input: MoveInput): FileIndexEntryLike[] {
    const base = deps.fileindex.all().filter((e) => !e.isDir && e.source !== undefined
      && (input.project === undefined || e.project === input.project)
      && (input.includePersonal || !(e as unknown as { personal?: boolean }).personal))
    if (input.ids && input.ids.length > 0) {
      const wanted = new Set(input.ids)
      return base.filter((e) => wanted.has(e.id))
    }
    return base
  }

  /**
   * P-RESOLVE 并发预检（issue #7：preview 与 startMove 共用，固定上限 16）。
   *
   * 每条候选要 isEncrypted + stat + plainSize 三次磁盘读；串行跑 634 条按 40ms/条
   * 就是 >25s（搬移启动首请求 25341ms 的根因之一）。这里固定上限 16 并发：
   *   · 每条候选的判定与顺序完全不变（结果按下标回填，不 push 乱序）；
   *   · 并发上限避免一次打开上千个文件句柄 / 把线程池打满。
   *
   * 返回值与 queue 等长同序：orphan-failure 条目为 null（调用方按需计数）。
   */
  private async resolveAll(
    deps: StoreOpsDeps,
    queue: FileIndexEntryLike[],
  ): Promise<Array<Awaited<ReturnType<typeof resolvePhysicalSource>> | null>> {
    const LIMIT = 16
    const results: Array<Awaited<ReturnType<typeof resolvePhysicalSource>> | null> = new Array(queue.length).fill(null)
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = cursor++
        if (i >= queue.length) return
        const e = queue[i]
        if (isOrphanFailure(deps, e.id)) { results[i] = null; continue }
        results[i] = await resolvePhysicalSource(deps, e)
      }
    }
    const slots = new Array<Promise<void>>(Math.min(LIMIT, queue.length))
    for (let i = 0; i < slots.length; i++) slots[i] = worker()
    await Promise.all(slots)
    return results
  }

  /**
   * 候选预览（只读）：按 ids 显式候选集跑 P-RESOLVE 预检，返回逐条明细 + 排除计数。
   * 契约字段逐字对齐工单 §6 / ARCH §3.3。
   */
  async preview(deps: StoreOpsDeps, input: MoveInput & { ids: string[] }): Promise<{
    candidates: CandidateView[]
    excludedCounts: { dangling: number; orphanFailure: number; unattributed: number }
    candidateCount: number
    /** 查重预检（蓝图 3-D §4.5）：增量模式下将因「已存在同内容」被跳过的条数。 */
    dedupSkip: number
  }> {
    const queue = this.candidates(deps, input)
    /* A7（性能）：P-RESOLVE 固定上限 16 并发（详见 resolveAll）。 */
    const resolved = await this.resolveAll(deps, queue)

    const candidates: CandidateView[] = []
    const excludedCounts = { dangling: 0, orphanFailure: 0, unattributed: 0 }
    /* 查重预检计数：只看**已有内容哈希**的候选（不读字节，避免预检变慢）——
     * 哈希倒排表已建表时每条候选都有哈希，命中另一条池内同哈希条目即"将跳过"。 */
    const incremental = input.migrationMode !== 'full'
    let dedupSkip = 0
    const seenDedup = new Set<string>()
    for (let i = 0; i < queue.length; i++) {
      const e = queue[i]
      const r = resolved[i]
      if (!r) {
        candidates.push({
          id: e.id, project: e.project, virtualPath: e.virtualPath,
          size: Number((e as unknown as { size?: number }).size ?? 0), isEncrypted: false,
          sourcePath: '', via: 'none', status: 'orphan-failure',
          reason: '失败清单记录无对应索引条目（fileindex.get(id)===null）',
        })
        continue
      }
      if (r.kind === 'dangling') excludedCounts.dangling++
      if (!(e.project || '').trim()) excludedCounts.unattributed++
      candidates.push(toCandidateView(e, r))
      if (incremental && r.kind !== 'dangling') {
        const h = String((e as unknown as { contentHash?: string }).contentHash
          ?? (e as unknown as { sha256?: string }).sha256 ?? '').toLowerCase()
        if (/^[0-9a-f]{64}$/.test(h) && typeof deps.fileindex.findByContentHash === 'function') {
          /* 判据与 moveOne 完全对齐：池内 + 有 physicalId + 非回收站 + 同扩展名。
           * 扩展名不一致时 moveOne 会回落正常重搬，预检若仍计跳过就会与实际口径打架。 */
          const extKey = (v: unknown): string => String(v ?? '').toLowerCase()
          const hit = deps.fileindex.findByContentHash(h)
            .find((x) => x.id !== e.id && x.source === 'pool' && !!x.physicalId
              && !(x as unknown as { trashed?: boolean }).trashed
              && extKey(x.ext) === extKey(e.ext))
          if (hit && !seenDedup.has(e.id)) { dedupSkip++; seenDedup.add(e.id) }
        }
      }
      /* 迁移前置预对齐已改指向目标卷 .pool 的条目（蓝图 3C §6.9）：
       * 不再作为待搬候选，计入「查重预检将跳过 N 份」，不重复搬字节。 */
      if (incremental && input.bridgedIds?.has(e.id)) {
        const view = candidates[candidates.length - 1]
        if (view && !view.bridged) {
          view.bridged = true
          view.reason = '迁移前自动扫目标库已改指向目标卷 .pool，无需重搬（只改索引、不删字节）'
          if (!seenDedup.has(e.id)) { dedupSkip++; seenDedup.add(e.id) }
        }
      }
      /* 已搬密文条目（联合测试 F1）：同一批勾选再发起②时在预览即标 bridged + 计入跳过数，
       * 与 move 阶段 moveOne 的跳过捷径同源，不重复搬字节。 */
      if (incremental && input.migratedIds?.has(e.id)) {
        const view = candidates[candidates.length - 1]
        if (view && !view.bridged) {
          view.bridged = true
          view.reason = '已经搬到目标卷 .pool，无需重搬（只改索引、不删字节）'
          if (!seenDedup.has(e.id)) { dedupSkip++; seenDedup.add(e.id) }
        }
      }
    }
    return { candidates, excludedCounts, candidateCount: candidates.length, dedupSkip }
  }

  /** 受理一次搬移。返回 null = 依赖未就绪（调用方回 503）。 */
  async startMove(input: MoveInput): Promise<{
    started: boolean; queued: number; jobId?: string
    candidateCount?: number; excludedCounts?: RunState['excludedCounts']
    prealignBridgedSkipped?: number
  } | null> {
    const deps = this.resolveDeps()
    if (!deps) return null
    if (this.busy) return { started: false, queued: 0 }

    let queue = this.candidates(deps, input)
    if (input.onlyIds && input.onlyIds.length > 0) {
      const ids = new Set(input.onlyIds)
      queue = queue.filter((e) => ids.has(e.id))
    } else if (input.mode === 'keep' && input.targetVolumeId !== null && !(input.ids && input.ids.length > 0)) {
      /* keep + 指定卷：池内且已在该卷的条目无需搬（收敛 legacy 用）。
       * 显式 ids 时跳过此收敛过滤 —— 用户点名要搬的必须照办（I3）。 */
      queue = queue.filter((e) => !(e.source === 'pool' && (e.volumeId ?? null) === input.targetVolumeId))
    }
    const candidateCount = queue.length
    if (candidateCount === 0) return { started: false, queued: 0 }
    /* 迁移前置预对齐已改指向的条目绝不重搬（蓝图 3C §6.9）；
     * full 模式按用户意图全量重搬，不做预对齐跳过。 */
    let prealignBridgedSkipped = 0
    const bridgedSkippedRecent: RunState['bridgedSkippedRecent'] = []
    if (input.migrationMode !== 'full' && input.bridgedIds && input.bridgedIds.size > 0) {
      const before = queue.length
      queue = queue.filter((e) => {
        if (!input.bridgedIds!.has(e.id)) return true
        bridgedSkippedRecent.push({
          id: e.id, virtualPath: e.virtualPath, project: e.project,
          reason: '迁移前自动预对齐已改指向目标卷 .pool，无需重搬（只改索引、不删字节）',
        })
        return false
      })
      prealignBridgedSkipped = before - queue.length
    }
    if (queue.length === 0) {
      return { started: false, queued: 0, candidateCount, excludedCounts: { dangling: 0, orphanFailure: 0, unattributed: 0 }, prealignBridgedSkipped }
    }

    /* P-RESOLVE 预检：dangling/orphan 不进搬移队列（N6/I6），进对账人工确认。
     * 预检结果缓存进 resolveCache，moveOne 复用，避免重复探测。
     * issue #7：改走 resolveAll（固定上限 16 并发）—— 原先这里是**串行 for + await**，
     * 634 条按 40ms/条 >25s，正是「搬移启动首请求极端 25341ms」的根因之一。
     * 并发后顺序不变（结果按下标回填），排除计数口径一字未动。 */
    const resolved = await this.resolveAll(deps, queue)
    const resolveCache = new Map<string, Awaited<ReturnType<typeof resolvePhysicalSource>>>()
    const excluded = { dangling: 0, orphanFailure: 0, unattributed: 0 }
    const movable: FileIndexEntryLike[] = []
    for (let i = 0; i < queue.length; i++) {
      const e = queue[i]
      const r = resolved[i]
      if (!r) { excluded.orphanFailure++; continue }
      resolveCache.set(e.id, r)
      if (r.kind === 'dangling') { excluded.dangling++; continue }
      if (!(e.project || '').trim()) excluded.unattributed++
      movable.push(e)
    }
    queue = movable
    if (queue.length === 0) return { started: false, queued: 0, candidateCount, excludedCounts: excluded }

    const jobId = await this.openJob(deps, input, queue.map((e) => e.id))
    this.run = {
      ...emptyRun(), running: true, phase: 'move', jobId, startedAt: Date.now(),
      target: queue.length,
      /* B-05/B-07：受理瞬间冻结意图，与实际落点分列，供 move-status 做 intentMatch 比对。 */
      requestedTargetVolumeId: input.targetVolumeId,
      targetVolumeId: input.targetVolumeId, mode: input.mode,
      stagePhase: 'phase-one', candidateCount, excludedCounts: excluded,
      prealignBridgedSkipped, bridgedSkippedRecent,
      personalIncluded: queue.filter((e) => (e as unknown as { personal?: boolean }).personal === true).length,
    }
    this.resolveCache = resolveCache
    this.busy = true
    /* 6.2（issue#13）：executeBatch 内已用 finally 保证 jobClose；这里再兜一层 catch，
     * 异常必须可见（不再无人处理的 void 脱离），收口状态仍由 finally 落定。 */
    void this.executeBatch(deps, jobId, queue, input)
      .catch((e) => { console.warn('[g7] 批次执行异常（收口已由 finally 完成）: ' + msgOf(e)) })
      .finally(() => {
        this.busy = false
        this.run = { ...this.run, running: false, finishedAt: Date.now() }
      })
    return { started: true, queued: queue.length, jobId }
  }

  /** 开启 I4 总记录并持久化规格。每次调用都开新 job（I4 终态 job 不可再记原子）。 */
  private async openJob(deps: StoreOpsDeps, input: MoveInput, ids: string[]): Promise<string> {
    if (!deps.ledger) {
      /* 6.2（issue#13）：无账本时本批不进 I4、无法收口；合成 id 必须可见，
       * 不再静默降级为运维看不见的"孤儿任务"。 */
      console.warn('[g7] I4 账本未装载，批次以本地合成 id 运行（无收口/看板不可见）: ' + input.actor + ' → ' + input.targetVolumeId)
      return 'g7-local-' + Date.now().toString(36)
    }
    const jobId = await deps.ledger.jobOpen({
      actor: input.actor,
      action: 'g7:move',
      target: input.targetVolumeId ?? '默认库根',
      detail: JSON.stringify({ mode: input.mode, count: ids.length }),
    })
    this.jobs.set(jobId, { jobId, input, ids: [...ids], openedAt: Date.now() })
    void this.saveJobSpecs()
    return jobId
  }

  /** 批次执行：逐文件跑六原子链，单条失败跳过不中断整批。 */
  private async executeBatch(deps: StoreOpsDeps, jobId: string, queue: FileIndexEntryLike[], input: MoveInput): Promise<void> {
    let okCount = 0
    let batchError: unknown = null
    try {
      for (const entry of queue) {
        if (this.run.cancelRequested) break
        this.run.lastPath = entry.virtualPath
        const t0 = Date.now()
        const r = await this.moveOne(deps, jobId, entry, input)
        const ms = Date.now() - t0
        if (r.ok) {
          okCount++
          /* 结果凭证：成功/跳过/失败三组分开记，互不重叠（主人 2026-12-18 生产实测要看到「迁了哪些」）。 */
          if (r.skipped) {
            if (this.run.skippedRecent.length < 200) this.run.skippedRecent.push({
              id: entry.id,
              virtualPath: entry.virtualPath,
              project: entry.project || '',
              reason: r.skipReason || (r.dedup ? '目标盘已有相同内容，已改指向，不重复占空间' : '无需重复搬'),
              sourcePath: r.sourcePath || '',
              targetPath: r.targetPath || r.physicalName || '',
              via: r.via || '',
            })
          } else if (this.run.movedRecent.length < 200) {
            this.run.movedRecent.push({
              id: entry.id,
              virtualPath: entry.virtualPath,
              project: entry.project || '',
              sourcePath: r.sourcePath || '',
              targetPath: r.targetPath || '',
              size: Number((entry as unknown as { size?: number }).size) || 0,
              via: r.via || '',
              encryptedTo: input.mode === 'decrypt' ? '明文' : input.mode === 'encrypt' ? '密文' : '保持不变',
              ms,
            })
          }
        } else {
          this.run.failedCount++
          this.run.lastError = entry.virtualPath + '：' + (r.reason ?? '未知错误')
          if (this.run.failedRecent.length < 200) {
            this.run.failedRecent.push({
              id: entry.id, path: entry.virtualPath, error: r.reason ?? '未知错误',
              /* I8/N13：失败四列（sourcePath/via/phase/reason）——附加字段，旧 path/error 不动。 */
              sourcePath: r.sourcePath || '未找到', via: r.via || 'none',
              phase: r.phase || 'phase-one', reason: r.reason ?? '未知错误',
            })
          }
        }
        this.run.done++
        if (this.run.cancelRequested) break
        if (input.gapMs > 0) await sleep(input.gapMs)
      }

      /* 索引落盘收敛为单一路径：每条目落位后已在 moveOne 内 commit 一次；
       * 这里只镜像（软副作用，失败只 warn）。 */
      this.run.stagePhase = 'phase-three'
      const mirror = await this.buildMirror(deps, input.targetVolumeId, queue)
      this.run.mirrored = mirror.linked
      this.run.mirrorFailed = mirror.failed
      if (input.setDefault && input.targetVolumeId !== null && deps.volumes.setDefault) {
        const r = await deps.volumes.setDefault(input.targetVolumeId)
        if (!r.ok && deps.ledger) {
          await deps.ledger.entry({ actor: input.actor, action: 'g7:move', target: jobId, detail: '切默认卷失败：' + r.error })
        }
      }
    } catch (err) {
      /* 6.2（issue#13）：前置抛错（buildMirror/setDefault 等）不再越过收口——
       * 记录后交给下方 finally 必定 jobClose，状态标 failed，异常可见。 */
      batchError = err
      this.run.lastError = (this.run.lastError ? this.run.lastError + '；' : '') + '批次收尾异常：' + msgOf(err)
    } finally {
      /* 6.2（issue#13）· 蓝图 §6.2：jobClose 放 finally，必定执行；失败写结构化日志
       * + I4 entry() 告警，不再 `.catch(()=>{})` 空吞导致僵尸任务 + 蓝绿自锁。 */
      if (deps.ledger) {
        const err = batchError
          ? '批次异常：' + msgOf(batchError)
          : this.run.failedCount > 0
            ? '失败 ' + this.run.failedCount + '/' + this.run.target + ' 条（G13 可逐任务重试）'
            : undefined
        const status = this.run.cancelRequested ? 'cancelled' : (batchError || this.run.failedCount > 0 ? 'failed' : 'done')
        try {
          await deps.ledger.jobClose(jobId, { status, ...(err ? { error: err } : {}) })
        } catch (e) {
          const detail = 'g7:jobClose 失败（任务可能残留 running）: ' + jobId + ' ' + status + ' → ' + msgOf(e)
          console.warn('[g7] ' + detail)
          try { await deps.ledger.entry({ actor: input.actor, action: 'g7:job-close-failed', target: jobId, detail }) } catch { /* 告警不可阻断 */ }
        }
        try {
          await deps.ledger.entry({
            actor: input.actor,
            action: 'g7:move:summary',
            target: jobId,
            detail: JSON.stringify({ target: input.targetVolumeId, mode: input.mode, ok: okCount, failed: this.run.failedCount, canceled: this.run.cancelRequested }),
          })
        } catch (e) {
          console.warn('[g7] 批次摘要记账失败: ' + msgOf(e))
        }
      }
      /* 批次结束广播（ARCH-20261204-02 §2.1 / 蓝图 A17）：
       * 202 受理型任务必须给触发方可感知的完成信号 —— 在此之前 G1 只能 toast
       * 「已提交，进度见状态看板」，普通成员没有看板入口就永远等不到结果。
       *
       * 载荷一次性发全（附加契约，不删不改既有字段）：
       *   job_id / ids / status 是本方案的核心三键；action/actor/ok/failed/total/
       *   targetVolumeId 供消费方定位与展示；requestedBy 原样透传受理方。
       * 发布失败**不阻断**批次收尾（总线既有纪律：publish 内部吞异常，这里再兜一层）。 */
      this.publishJobClosed(deps, jobId, queue, input, okCount)
      /* 对账兜底：批次结束记一条健康快照（重复态/悬空由 G10 对账处理，这里只暴露）。 */
      void this.reconcileSnapshot(deps, jobId)
    }
  }

  /**
   * 发 `job:closed`（事件类型在 svc-events 蓝图表中既有，见其 `EVENT_TYPES`）。
   *
   * 消费面：`privhub-files-explorer-v3` 逐条转 `file:changed`（前端角标闭环）、
   * Webhook 外推（`privhub-webhook` 目录登记）。
   */
  private publishJobClosed(
    deps: StoreOpsDeps,
    jobId: string,
    queue: FileIndexEntryLike[],
    input: MoveInput,
    okCount: number,
  ): void {
    try {
      const bus = deps.eventBus
      if (!bus || typeof bus.publish !== 'function') return
      const status: 'done' | 'failed' | 'cancelled' = this.run.cancelRequested
        ? 'cancelled'
        : (this.run.failedCount > 0 ? 'failed' : 'done')
      const action: 'g7:move' | 'g7:transform' = input.action
        ?? (input.onlyIds && input.onlyIds.length === 1 && queue.length <= 1 ? 'g7:transform' : 'g7:move')
      /* 用局部 emit 绑定发布方：与 task-board 同一写法（`emit('task:changed', …)`），
       * 也让 `tests/integrity.mjs` 的「全仓实际 emit」扫描认得出这条事件
       * （它按 `emit('…')` 字面收集，只写 `bus.publish(` 会被判成幽灵事件）。 */
      const emit = (type: string, payload: unknown): void => { bus.publish(type, payload, 'privhub-storeops') }
      emit('job:closed', {
        job_id: jobId,
        action,
        actor: input.actor,
        status,
        ok: okCount,
        failed: this.run.failedCount,
        total: this.run.target,
        dedupSkipped: this.run.dedupSkipped,
        prealignBridgedSkipped: this.run.prealignBridgedSkipped,
        targetVolumeId: input.targetVolumeId ?? null,
        ids: queue.map((e) => e.id),
        ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}),
      })
    } catch (e) {
      console.warn('[g7] job:closed 广播失败（不影响批次结果）：' + msgOf(e))
    }
  }

  /* ==================== 单文件六原子链 ==================== */

  /** 从 I4 账本还原该文件已 ok 的原子，返回续跑起点。 */
  private async resumeInfo(deps: StoreOpsDeps, jobId: string, id: string): Promise<{
    from: number
    physicalName: string | null
    targetPath: string | null
    targetMd5: string | null
    transformMd5: string | null
    sourcePath: string | null
  }> {
    const empty = { from: 0, physicalName: null, targetPath: null, targetMd5: null, transformMd5: null, sourcePath: null }
    if (!deps.ledger) return empty
    const p = await deps.ledger.progress(jobId).catch(() => null)
    if (!p) return empty
    /* 同一动作可能有重试留下的多条原子 —— 取最后一条为准。 */
    const byAction = new Map<string, { status: string; detail?: string }>()
    for (const a of p.atoms) {
      if (a.target !== id) continue
      byAction.set(a.action, { status: a.status, detail: a.detail })
    }
    let from = 0
    for (const atom of ATOM_ORDER) {
      const rec = byAction.get(atom)
      if (rec && rec.status === 'ok') from++
      else break
    }
    const detailOf = (action: string): Record<string, unknown> => {
      const raw = byAction.get(action)?.detail
      if (!raw) return {}
      try { return JSON.parse(raw) as Record<string, unknown> } catch { return {} }
    }
    const w = detailOf(ATOMS.write)
    const tr = detailOf(ATOMS.transform)
    const rd = detailOf(ATOMS.read)
    return {
      from,
      physicalName: typeof w.physicalName === 'string' ? w.physicalName
        : (typeof detailOf(ATOMS.alloc).physicalName === 'string' ? String(detailOf(ATOMS.alloc).physicalName) : null),
      targetPath: typeof w.targetPath === 'string' ? w.targetPath : null,
      targetMd5: typeof w.md5 === 'string' ? w.md5 : null,
      transformMd5: typeof tr.md5 === 'string' ? tr.md5 : null,
      sourcePath: typeof rd.sourcePath === 'string' ? rd.sourcePath : null,
    }
  }

  /**
   * 组装源快照（冻结）。W-SCAN-BE-01 / I4：
   *   sourcePath/via/sourceEncrypted/plainSize 全部来自 P-RESOLVE 真值探测，
   *   不再写死 sourceEncrypted=false / plainSize=0，也不再拼名 existsSync 当唯一判据。
   */
  private async snapshot(deps: StoreOpsDeps, e: FileIndexEntryLike): Promise<{
    snap: SourceSnapshot | null
    via: string
    reason: string
  }> {
    const r = this.resolveCache.get(e.id) ?? await resolvePhysicalSource(deps, e)
    if (r.kind !== 'found' || !r.path) {
      return { snap: null, via: r.via, reason: r.reason ?? '源字节不存在' }
    }
    return {
      snap: {
        id: e.id,
        snowflakeId: e.snowflake_id ?? e.id,
        project: e.project,
        virtualPath: e.virtualPath,
        ext: e.ext ?? '',
        physicalId: e.physicalId,
        source: e.source,
        volumeId: e.volumeId ?? null,
        mtime: e.mtime ?? Date.now(),
        sourcePath: r.path,
        sourceEncrypted: r.encrypted === true,
        plainSize: r.plainSize,
      },
      via: r.via,
      reason: '',
    }
  }

  /** 单文件三阶段事务搬移（六原子链重组，ARCH §3.2.3）。失败只返回结构化结果。 */
  private async moveOne(deps: StoreOpsDeps, jobId: string, entry: FileIndexEntryLike, input: MoveInput): Promise<FileResult & { sourcePath?: string; via?: string; phase?: string }> {
    const targetVolumeId = input.targetVolumeId
    /* 续跑读取原始 job 的原子；新原子写到当前（新开的）job。 */
    const resume = await this.resumeInfo(deps, input.originJobId ?? jobId, entry.id)

    /* 续跑捷径：repoint 已 ok ⇒ 整条链已完成，直接跳过（幂等）。 */
    /* 续跑捷径：原子链已齐 = 上次已完整搬过，标为跳过（不再计 moved），
     * 这样「只重试失败项」不会把已完成条目又搬到 movedRecent 里重复记账。 */
    if (resume.from >= ATOM_ORDER.length) return {
      ok: true, physicalName: resume.physicalName ?? undefined,
      skipped: true, skipReason: '上次已完成，无需重复搬',
      sourcePath: resume.sourcePath || '', via: 'resume-atom',
    }

    /* 目标目录可由续跑细节还原，无需源文件在场。 */
    const targetDir = resume.physicalName
      ? (resume.targetPath ? resume.targetPath.slice(0, resume.targetPath.lastIndexOf(/[\\/]/.test(resume.targetPath) ? (resume.targetPath.includes('\\') ? '\\' : '/') : '/')) : this.dirOfVolume(deps, targetVolumeId, entry))
      : this.dirOfVolume(deps, targetVolumeId, entry)

    const { snap, via, reason } = await this.snapshot(deps, entry)

    /* issue #6 P1：decrypt + 指定目标卷的「已在目标卷」跳过。
     *
     * 场景：用户把一批文件解密搬到卷 V，中途刷新/重试后再次提交同一批 ids。
     * 这些条目已经落在 V 上且源字节已是明文 —— 解密目标已达成，再跑一遍
     * 只会白白重写字节、改物理名。
     *
     * 为什么放在 moveOne 而不是 startMove 的 queue.filter：
     *   前端 startMove 始终传 `ids`（"看到的就是搬的"），而 startMove 里既有的
     *   keep 收敛过滤在「显式 ids」时被刻意绕过（用户点名的要照办，I3），
     *   所以只补 queue.filter 对 UI 路径不生效。moveOne 是 ids 路径与直调路径
     *   的公共汇合点，判断放这里才能同时覆盖。
     *
     * 判据必须同时满足：指定了目标卷（decrypt + null 是就地解密，没有"目标卷"
     * 概念，不跳过）、条目是池内条目（legacy 仍要搬进池完成收敛，不能因卷号相同
     * 就跳过）、条目已在目标卷、且源字节真值为明文（仍加密的条目必须继续解密，
     * 不能因为卷对了就跳过）。真值来自 P-RESOLVE 预检缓存，不额外读盘。
     *
     * `resume.from === 0` 限定「本轮从零开始」：若续跑点已越过某个原子（例如
     * repoint 已 ok、只差删源），必须让它把剩余原子补完，不能被本捷径提前拦下
     * —— 否则 G13 重试会永久留下「目标已写、源未删」的重复态。 */
    /* 联合测试 F1：上面的捷径只覆盖「明文 + 指定卷」，二次勾选已搬密文条目
     * （source='pool'、盘上 .enc 密文、目标卷一致或默认库根就地）时仍会重写一份新字节。
     * 补齐已搬密文分支：keep 形态下源字节已是密文且已落在目标卷 → 目标已达成，跳过。
     * 明文池条目在 keep + 默认库根下仍按旧语义重搬（mig-dedup 跨扩展名用例依赖该行为）。 */
    const alreadyAtTarget = entry.source === 'pool' && (entry.volumeId ?? null) === targetVolumeId && snap !== null
    const plainTargetReached = alreadyAtTarget && targetVolumeId !== null && snap.sourceEncrypted === false
    const cipherTargetReached = alreadyAtTarget && input.mode === 'keep' && snap.sourceEncrypted === true
    if (resume.from === 0
      && input.migrationMode !== 'full'
      && (input.mode === 'decrypt' || input.mode === 'keep')
      && (plainTargetReached || cipherTargetReached)) {
      this.run.skipped++
      return {
        ok: true, skipped: true,
        skipReason: cipherTargetReached
          ? '已经搬到目标卷 .pool，无需重搬（只改索引、不删字节）'
          : input.mode === 'keep' ? '迁移前自动预对齐已改指向目标卷 .pool，无需重搬' : '本来就在目标盘，无需搬',
        sourcePath: snap?.sourcePath || '', via,
      }
    }

    /* 源字节可能已被上一轮删掉（续跑点 ≥ 删源）——用原子记录里的 sourcePath 兜底。 */
    const sourcePath = snap?.sourcePath ?? resume.sourcePath ?? ''
    const srcInfo = { sourcePath, via: via || (resume.sourcePath ? 'resume-atom' : 'none') }
    if (resume.from <= 3 && !sourcePath) {
      return { ok: false, reason: '源字节不存在（P-RESOLVE 三路均未找到）：' + reason, ...srcInfo, phase: 'phase-one' }
    }

    const spec: MoveSpec = {
      id: entry.id,
      snowflakeId: entry.snowflake_id ?? entry.id,
      project: entry.project,
      virtualPath: entry.virtualPath,
      ext: entry.ext ?? '',
      physicalId: entry.physicalId,
      source: entry.source,
      volumeId: entry.volumeId ?? null,
      mtime: entry.mtime ?? Date.now(),
      sourcePath,
      /* I4 真值注入：不再写死 false/0。 */
      sourceEncrypted: snap?.sourceEncrypted ?? false,
      plainSize: snap?.plainSize ?? 0,
      targetVolumeId, mode: input.mode, actor: input.actor, jobId, targetDir,
    }
    const resolved = sourcePath ? resolveSource(spec, targetVolumeId, deps) : { ok: true as const, targetDir }
    if (!resolved.ok) return { ok: false, reason: resolved.reason, ...srcInfo, phase: 'phase-one' }

    const atom = async (action: string, target: string, status: 'ok' | 'fail', detail?: string, error?: string): Promise<void> => {
      if (!deps.ledger) return
      try {
        await deps.ledger.jobAtom(jobId, {
          action, target, status,
          ...(detail ? { detail } : {}),
          ...(error ? { error } : {}),
        })
      } catch (e) {
        console.warn('[g7] jobAtom 记账失败：' + action + ' — ' + msgOf(e))
      }
    }

    let allocated: Allocated | null = null
    let stagedBytes: Buffer | null = null
    try {
      /* ============ 阶段一：真实搬移（读源→形态→领名→写目标+读回校验→删源），不碰索引 ============ */
      this.run.stagePhase = 'phase-one'
      let t: Transformed
      /** 源**明文**字节（查重算内容哈希用；仅 resume.from<=1 分支有）。 */
      let plainForHash: Buffer | null = null
      /** 源内容哈希（SHA-256，明文口径）。查重与正常搬移都写进条目，保证后续可查。 */
      let srcContentHash = ''

      if (resume.from <= 1) {
        const plain = await readSource(spec, deps)
        plainForHash = plain
        await atom(ATOMS.read, entry.id, 'ok', JSON.stringify({ sourcePath, bytes: plain.length }))
        t = await transform(plain, input.mode, spec.sourceEncrypted, deps)
        await atom(ATOMS.transform, entry.id, 'ok', JSON.stringify({ md5: t.md5, encrypted: t.encrypted, plainSize: t.plainSize }))
      } else {
        /* 续跑点 ≥ alloc：直接读已写目标字节作为基准（源可能已删）。 */
        const priorMd5 = resume.targetMd5 ?? resume.transformMd5 ?? ''
        const priorName = resume.physicalName ?? ''
        const priorPath = resume.targetPath ?? (priorName ? join(targetDir, priorName) : '')
        const disk = priorPath ? await readFileSafe(priorPath) : null
        if (!disk) return { ok: false, reason: '续跑时已写目标字节不存在，需重新发起搬移', ...srcInfo, phase: 'phase-one' }
        if (priorMd5 && deps.crypto.md5(disk) !== priorMd5) {
          return { ok: false, reason: '续跑时已写目标字节 MD5 不符，需重新发起搬移', ...srcInfo, phase: 'phase-one' }
        }
        t = { bytes: disk, encrypted: /\.enc$/i.test(priorName), plainSize: disk.length, md5: priorMd5 || deps.crypto.md5(disk) }
      }

      /* ============ 查重（蓝图 3-D §3.2）：领新名/写目标之前先查哈希倒排表 ============
       * 只在「增量模式 + 从头开始」时查：全量模式按主人意图全部重搬，续跑（from>0）
       * 已经动过字节，不再回退到查重分支。
       * 命中 = 库里已有同一份内容的**池内副本**（source='pool' 且有 physicalId）：
       *   · 跳过搬运，不写目标字节；
       *   · 把已存在副本的物理定位替换进源条目（源条目从此指向那份文件，不再留重复字节）。
       * 未命中 = 正常走六原子链。
       * 内容哈希在**明文**上算（与建表口径一致：透明解密后的字节），encrypt 模式下也
       * 先算明文再加密，否则同一文件换个形态就查不到自己。 */
      if (plainForHash) {
        /* 内容哈希在明文上算一次；正常搬移与查重共用（encrypt 模式下也算明文，否则
         * 同一文件换个形态就查不到自己）。 */
        srcContentHash = await contentHashOf(plainForHash, deps)
      }
      if (resume.from === 0 && input.migrationMode !== 'full' && srcContentHash
        && typeof deps.fileindex.findByContentHash === 'function') {
        const contentHash = srcContentHash
        {
          /* 命中判据必须带扩展名：改指向后源条目保留自己的 ext，物理路径由
           * `resolvePhysical` 按 `physicalId + '.' + 源ext` 自拼（index.ts:704）。
           * 跨扩展名命中（如 .txt 命中 .md 副本）会把源条目指到不存在的
           * `<pid>.txt` → 条目悬空 404。跨扩展名一律视为未命中，回落正常重搬。 */
          const extKey = (v: unknown): string => String(v ?? '').toLowerCase()
          const hit = deps.fileindex.findByContentHash(contentHash)
            .find((x) => x.id !== entry.id && x.source === 'pool' && !!x.physicalId
              && !(x as unknown as { trashed?: boolean }).trashed
              && extKey(x.ext) === extKey(entry.ext))
          if (hit) {
            const hitPath = deps.fileindex.resolvePhysical(hit) ?? ''
            /* 改指向：源条目指到已存在副本（不写字节、不删源字节 —— 源字节与副本字节
             * 内容相同，但源可能是 legacy 老库只读区，不删；池内源字节由引用计数兜底）。 */
            const before = deps.fileindex.get(entry.id)
            const prior = before ? { ...before } : null
            try {
              if (typeof deps.fileindex.bridgeMutate === 'function') {
                deps.fileindex.bridgeMutate(entry.id, (x) => {
                  const extra = x as FileIndexEntryLike & { encrypted?: boolean; physicalPath?: string; legacyPath?: string }
                  extra.physicalId = hit.physicalId
                  extra.physical_name = hit.physical_name ?? hit.physicalId ?? undefined
                  if (hit.volumeId) extra.volumeId = hit.volumeId
                  else delete (extra as { volumeId?: string | null }).volumeId
                  extra.source = 'pool'
                  extra.physicalPath = hitPath
                  extra.contentHash = contentHash
                  extra.size = Number((hit as unknown as { size?: number }).size ?? (x as unknown as { size?: number }).size ?? 0)
                  delete extra.legacyPath
                })
              }
              await deps.fileindex.commit()
            } catch (e) {
              /* 改指向失败 → 补偿回滚内存索引，本条报失败（不进 moved）。 */
              if (prior && typeof deps.fileindex.bridgeMutate === 'function') {
                deps.fileindex.bridgeMutate(entry.id, (x) => { Object.assign(x, prior) })
              }
              return { ok: false, reason: '查重命中改指向失败：' + msgOf(e), ...srcInfo, phase: 'phase-two' }
            }
            await atom(ATOMS.repoint, entry.id, 'ok', JSON.stringify({
              dedup: true, physicalName: hit.physical_name ?? hit.physicalId, volumeId: hit.volumeId ?? null,
              contentHash,
            }))
            this.run.dedupSkipped++
            this.run.skipped++
            this.run.stagePhase = 'phase-three'
            return {
              ok: true, physicalName: hit.physical_name ?? hit.physicalId ?? undefined, ...srcInfo, phase: 'phase-three',
              /* 查重命中：跳过搬运、改指向已存在副本，不重复占空间。 */
              skipped: true, dedup: true, skipReason: '目标盘已有相同内容，已改指向，不重复占空间',
            }
          }
        }
      }

      /* 停止即时生效（联合测试 F2）：取消请求可能在读源/查重期间到达，
       * 在领名写盘之前再拦一次，保证未开始的文件不产生任何字节动作。 */
      if (this.run.cancelRequested) {
        return {
          ok: true, skipped: true, skipReason: '已请求停止，未开始搬字节',
          sourcePath, via, phase: 'phase-one',
        }
      }

      if (resume.from <= 2) {
        allocated = allocateTarget(spec, t, deps)
        await atom(ATOMS.alloc, entry.id, 'ok', JSON.stringify({ physicalName: allocated.physicalName, targetPath: allocated.targetPath }))
      } else {
        const name = resume.physicalName ?? ''
        if (!name) return { ok: false, reason: '续跑缺少已领物理名（原子账本不完整）', ...srcInfo, phase: 'phase-one' }
        const p = resume.targetPath ?? join(targetDir, name)
        allocated = { physicalName: name, targetPath: p, tmpPath: p + '.g7tmp' }
      }

      if (resume.from <= 3) {
        const w = await writeTarget(allocated, t)
        const v = await verifyTarget(w, t)
        if (!v.ok) throw new Error(v.reason ?? '写目标校验失败')
        stagedBytes = t.bytes
        await atom(ATOMS.write, entry.id, 'ok', JSON.stringify({ physicalName: w.physicalName, targetPath: w.targetPath, md5: t.md5 }))
      }

      /* ⑤ 删源（默认执行；deleteSource=false 时跳过——保留源，可回退）。 */
      if (input.deleteSource !== false) {
        if (resume.from <= 4 && sourcePath) {
          try {
            await deleteSource(spec, deps, sourcePath)
            await atom(ATOMS.delete, entry.id, 'ok', JSON.stringify({ sourcePath }))
          } catch (e) {
            /* 删源失败不是整条失败：目标已写好，留重复态由对账兜底（子篇 3-D §二）。 */
            await atom(ATOMS.delete, entry.id, 'fail', undefined, '删源失败待对账：' + msgOf(e))
          }
        }
      } else if (resume.from <= 4) {
        await atom(ATOMS.delete, entry.id, 'ok', JSON.stringify({ skipped: true, reason: 'deleteSource=false 保留源' }))
      }

      /* ============ 阶段二：库内状态改写（事务）——verify 成功后才执行 ============ */
      this.run.stagePhase = 'phase-two'
      /* 事务快照：失败时把内存索引恢复原状（磁盘未 commit，内存也不能留部分提交）。 */
      const before = deps.fileindex.get(entry.id)
      const prior = before ? { ...before } : null
      try {
        if (resume.from <= 5) {
          await repoint(spec, allocated.physicalName, deps)
          /* 阶段二事务的一部分：I3.repoint 只改 physical_name/volumeId，不翻 source。
           * 用 bridgeMutate 在同一逻辑事务内翻 source=pool + 写形态真值，
           * 与 repoint 一起只在最后的 commit() 一次落盘。 */
          if (typeof deps.fileindex.bridgeMutate === 'function') {
            const targetPath = allocated.targetPath
            /* 索引 ext 必须与物理文件真实后缀一致（联合测试 F3）：
             * resolvePhysical 按 `physicalId + '.' + ext` 拼路径，解密后物理名是
             * `M...md`（无 .enc），若 ext 仍留 'enc' 就会解析到不存在的 M...enc。 */
            const plainPhysical = allocated.physicalName.replace(/\.enc$/i, '')
            const dot = plainPhysical.lastIndexOf('.')
            const physicalExt = dot > 0 ? plainPhysical.slice(dot + 1).toLowerCase() : ''
            deps.fileindex.bridgeMutate(entry.id, (x) => {
              const extra = x as FileIndexEntryLike & { encrypted?: boolean; physicalPath?: string; legacyPath?: string; size?: number; contentHash?: string }
              extra.source = 'pool'
              delete extra.legacyPath
              extra.encrypted = t.encrypted
              extra.ext = physicalExt
              extra.size = t.plainSize
              extra.physicalPath = targetPath
              if (srcContentHash) extra.contentHash = srcContentHash
            })
          }
          await atom(ATOMS.repoint, entry.id, 'ok', JSON.stringify({ physicalName: allocated.physicalName, volumeId: targetVolumeId, encrypted: t.encrypted, plainSize: t.plainSize }))
        }
        /* 索引落盘收敛唯一路径：阶段二事务内一次原子 commit。 */
        await deps.fileindex.commit()
      } catch (e2) {
        /* 阶段二失败 → 补偿：内存索引回滚 + 删掉刚写目标字节，索引保持旧态（绝不部分提交）。 */
        if (prior && typeof deps.fileindex.bridgeMutate === 'function') {
          deps.fileindex.bridgeMutate(entry.id, (x) => { Object.assign(x, prior) })
        }
        void stagedBytes
        try { await unlink(allocated.targetPath) } catch { /* 目标可能已不存在 */ }
        await cleanupTmp(allocated)
        await atom(ATOMS.repoint, entry.id, 'fail', JSON.stringify({ compensated: true, targetPath: allocated.targetPath }), '阶段二失败已补偿删目标字节：' + msgOf(e2))
        selfLog('阶段二补偿：删目标字节 ' + allocated.targetPath + '（索引未变，dangling 进对账）')
        return { ok: false, reason: '阶段二事务失败已补偿（索引未变）：' + msgOf(e2), ...srcInfo, phase: 'phase-two' }
      }

      /* ============ 阶段三：收尾（镜像/账本/对账由 executeBatch 统一做） ============ */
      this.run.stagePhase = 'phase-three'
      this.run.moved++
      return { ok: true, physicalName: allocated.physicalName, targetPath: allocated.targetPath, ...srcInfo, phase: 'phase-three' }
    } catch (e) {
      /* 阶段一失败：索引从未改动，只清 tmp。 */
      await cleanupTmp(allocated)
      const reason = msgOf(e)
      await atom(this.failedAtomAt(resume.from), entry.id, 'fail', undefined, reason)
      return { ok: false, reason, ...srcInfo, phase: 'phase-one' }
    }
  }

  /** 按卷 layout 算目标目录（续跑时源文件已删的场景）。 */
  private dirOfVolume(deps: StoreOpsDeps, volumeId: string | null, entry: FileIndexEntryLike): string {
    return deps.volumes.writeDirOf(volumeId, entry.project, entry.mtime ?? Date.now())
  }

  /** 续跑失败时把 fail 原子记在「下一步」上，便于 G13 replayPlan 定位。 */
  private failedAtomAt(from: number): string {
    return ATOM_ORDER[Math.min(from, ATOM_ORDER.length - 1)]
  }

  /* ==================== 事件消费 ==================== */

  /** G1 就地换形态：单文件六原子链（目标卷 = 源卷，不换盘）。 */
  private async onTransformRequest(p: Record<string, unknown>): Promise<void> {
    const deps = this.resolveDeps()
    if (!deps) return
    const id = String(p.id ?? '').trim()
    const mode: TransformMode = p.mode === 'encrypt' ? 'encrypt' : p.mode === 'decrypt' ? 'decrypt' : 'keep'
    const actor = String(p.actor ?? 'system')
    const entry = deps.fileindex.get(id)
    if (!entry) {
      await deps.ledger?.entry({ actor, action: 'g7:transform', target: id, detail: '文件不存在' })
      return
    }
    if (this.busy) {
      await deps.ledger?.entry({ actor, action: 'g7:transform', target: id, detail: 'G7 忙，换形态请求被跳过（可重试）' })
      return
    }
    const r = await this.startMove({
      targetVolumeId: entry.volumeId ?? null,
      mode, includePersonal: true, actor, gapMs: 0, onlyIds: [id],
      /* 就地换形态不做查重跳过（换形态就是要改字节形态，跳过就违背意图）。 */
      migrationMode: 'full',
      /* ARCH-20261204-02 §2.1：`job:closed` 要能区分「换形态」与「搬移」，
       * 并把受理方透传给前端（角标闭环按 requestedBy 认领）。 */
      action: 'g7:transform',
      ...(typeof p.requestedBy === 'string' && p.requestedBy !== '' ? { requestedBy: p.requestedBy } : {}),
    })
    await deps.ledger?.entry({
      actor, action: 'g7:transform', target: id,
      detail: JSON.stringify({ mode, queued: r?.started ?? false, jobId: r?.jobId ?? null }),
    })
  }

  /** G13 逐任务重试：按 jobId 找规格，重放未完成原子。 */
  private async onRetryRequest(p: Record<string, unknown>): Promise<void> {
    const deps = this.resolveDeps()
    if (!deps) return
    const jobId = String(p.jobId ?? '').trim()
    const spec = this.jobs.get(jobId)
    if (!spec) {
      await deps.ledger?.entry({ actor: 'system', action: 'g7:retry', target: jobId, detail: '任务规格不在本进程（重启后请重新发起搬移）' })
      return
    }
    if (this.busy) {
      await deps.ledger?.entry({ actor: 'system', action: 'g7:retry', target: jobId, detail: 'G7 忙，重试延后' })
      return
    }
    /* 只重放未完成的文件：已 repoint ok 的由 resume 幂等跳过。 */
    const ids = new Set(spec.ids)
    const queue = deps.fileindex.all().filter((e) => ids.has(e.id))
    /* I4 铁律：终态 job 拒绝再记原子。续跑必须新开一个 job 写原子，
     * 从原 job 读已完成原子决定起点（originJobId）。 */
    const input: MoveInput = { ...spec.input, originJobId: jobId }
    const newJobId = await this.openJob(deps, { ...input, actor: 'g7:retry' }, ids.size ? [...ids] : spec.ids)
    this.run = {
      ...emptyRun(), running: true, phase: 'move', jobId: newJobId, startedAt: Date.now(),
      target: queue.length, requestedTargetVolumeId: input.targetVolumeId,
      targetVolumeId: input.targetVolumeId, mode: input.mode,
    }
    this.busy = true
    void this.executeBatch(deps, newJobId, queue, input).finally(() => {
      this.busy = false
      this.run = { ...this.run, running: false, finishedAt: Date.now() }
    })
    await deps.ledger?.entry({ actor: 'system', action: 'g7:retry', target: jobId, detail: '已按 I4 原子续跑（新 job=' + newJobId + '）' })
  }

  /* ==================== 辅助 ==================== */

  /** 原名可见镜像（软副作用：失败只记 mirrorFailed，不报「源字节不存在」混淆搬移结果）。 */
  private async buildMirror(deps: StoreOpsDeps, volumeId: string | null, queue: FileIndexEntryLike[]): Promise<{ linked: number; failed: Array<{ path: string; error: string }> }> {
    const empty = { linked: 0, failed: [] as Array<{ path: string; error: string }> }
    const root = volumeId === null ? deps.volumes.defaultRoot : (deps.volumes.get?.(volumeId)?.root ?? null)
    if (!root) return empty
    const mirrorRoot = join(resolvePath(root), MIRROR_DIRNAME)
    const items: MirrorItem[] = []
    const ids = new Set(queue.map((e) => e.id))
    for (const e of deps.fileindex.all()) {
      if (e.isDir || !ids.has(e.id)) continue
      const physical = deps.fileindex.resolvePhysical(e)
      if (physical) items.push({ project: e.project, virtualPath: e.virtualPath, physicalPath: physical })
    }
    let n = 0
    for (const it of items) {
      const r = await linkIntoMirror(mirrorRoot, it)
      if (r.ok) n++
      else empty.failed.push({ path: it.virtualPath, error: '可见镜像建立失败（不影响搬移）：' + (r.error ?? '未知错误') })
    }
    if (items.length > 0) console.log('[g7] 原名可见镜像：' + n + '/' + items.length + ' 条已建立（' + mirrorRoot + '）')
    return { linked: n, failed: empty.failed }
  }

  /** 对账兜底快照：重复态（目标已写+源未删）与悬空计数，写一条 I4 entry。 */
  private async reconcileSnapshot(deps: StoreOpsDeps, jobId: string): Promise<void> {
    if (!deps.ledger) return
    try {
      const all = deps.fileindex.all().filter((e) => !e.isDir && e.source === 'pool')
      let dangling = 0
      for (const e of all) {
        const p = deps.fileindex.resolvePhysical(e)
        if (!p || !existsSync(p)) dangling++
      }
      await deps.ledger.entry({
        actor: 'system', action: 'g7:reconcile', target: jobId,
        detail: JSON.stringify({ poolTotal: all.length, dangling, note: '重复态（目标写+源未删）由 G10 对账识别并人工确认' }),
      })
    } catch { /* 对账快照失败不影响批次结果 */ }
  }

  /** 取消（协作式）。 */
  cancel(): boolean {
    const wasRunning = this.run.running
    this.run.cancelRequested = true
    return wasRunning
  }

  /** 扫描 + 建库（串接 storeinfo.scanVolume → keep 搬移收敛进池）。 */
  async startScanBuild(volumeId: string | null, actor: string): Promise<string | null> {
    const deps = this.resolveDeps()
    if (!deps?.storeinfo) return null
    if (this.busy) return 'busy'
    this.run = { ...emptyRun(), running: true, phase: 'scan', startedAt: Date.now(), requestedTargetVolumeId: volumeId, targetVolumeId: volumeId, mode: 'keep' }
    this.busy = true
    void (async () => {
      try {
        const r = await deps.storeinfo!.scanVolume(volumeId, {
          signal: { get aborted() { return false } },
        })
        this.run.scanResult = { scanned: r.scanned, created: r.created, updated: r.updated, failed: r.failed.length }
        await deps.ledger?.entry({ actor, action: 'g7:scan-build', target: volumeId ?? '默认库根', detail: JSON.stringify(this.run.scanResult) })
        /* N8 / 主人定义：扫描只登记、不搬字节。scan+build 保留兼容路由但停止在扫描段，
         * 不再自动 keep 搬移全库；搬移须用户显式选候选后单独发起（POST /storeops/move）。 */
        this.run.lastError = '扫描登记完成（scanned=' + r.scanned + '）；请单独发起搬移并显式选择候选'
      } catch (e) {
        this.run.lastError = '扫描建库异常：' + msgOf(e)
      } finally {
        this.busy = false
        this.run = { ...this.run, running: false, finishedAt: Date.now() }
      }
    })()
    return 'started'
  }

  /* ---------------- 任务规格 sidecar（重启后重试用） ---------------- */

  private loadJobSpecs(): void {
    try {
      if (!existsSync(JOB_SPEC_FILE)) return
      const raw = JSON.parse(readFileSync(JOB_SPEC_FILE, 'utf8')) as JobSpec[]
      if (Array.isArray(raw)) for (const j of raw) if (j && typeof j.jobId === 'string') this.jobs.set(j.jobId, j)
    } catch { /* 规格文件损坏按空表继续（I4 原子仍是真相） */ }
  }

  private async saveJobSpecs(): Promise<void> {
    try {
      const dir = join(SYS_DATA_ROOT, 'data', 'ledger')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(dir, { recursive: true })
      const tmp = JOB_SPEC_FILE + '.g7tmp'
      await writeFile(tmp, JSON.stringify([...this.jobs.values()], null, 2))
      await rename(tmp, JOB_SPEC_FILE)
    } catch (e) {
      console.warn('[g7] 任务规格落盘失败（I4 原子仍可续跑）：' + msgOf(e))
    }
  }
}

/**
 * 算一段明文字节的内容哈希（SHA-256）。优先线程池（批量路径不阻塞主线程），
 * 缺失/失败回落 crypto.sha256 或内置 createHash。
 */
async function contentHashOf(bytes: Buffer, deps: StoreOpsDeps): Promise<string> {
  const c = deps.crypto
  if (typeof c.sha256Pooled === 'function') {
    try { return await c.sha256Pooled(bytes) } catch { /* 回落 */ }
  }
  if (typeof c.sha256 === 'function') return c.sha256(bytes)
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(bytes).digest('hex')
}

/** 安全读盘文件（不存在返回 null）。 */
async function readFileSafe(p: string): Promise<Buffer | null> {
  try { return await (await import('node:fs/promises')).readFile(p) } catch { return null }
}
