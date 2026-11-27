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
import { readdir, writeFile, rename } from 'node:fs/promises'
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

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const sleep = (ms: number): Promise<void> => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })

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
  /** 续跑时从中读取已完成原子的原始 jobId（原子写到新 job，避免 I4 拒绝终态任务）。 */
  originJobId?: string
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
  targetVolumeId: string | null
  mode: TransformMode | null
  failedRecent: Array<{ id: string; path: string; error: string }>
  /** 本轮镜像链接数 / 包含的个人条目数（G13/前端面板展示）。 */
  mirrored: number
  personalIncluded: number
  /** 本轮扫描段登记结果（scan+build）。 */
  scanResult: { scanned: number; created: number; updated: number; failed: number } | null
}

function emptyRun(): RunState {
  return {
    running: false, phase: null, jobId: null, startedAt: 0, finishedAt: 0, target: 0,
    done: 0, moved: 0, skipped: 0, failedCount: 0, cancelRequested: false,
    lastPath: '', lastError: '', targetVolumeId: null, mode: null, failedRecent: [],
    mirrored: 0, personalIncluded: 0, scanResult: null,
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
}

export class StoreOpsOrchestrator {
  private run: RunState = emptyRun()
  private busy = false
  private readonly jobs = new Map<string, JobSpec>()
  private offEvents: Array<() => void> = []

  constructor(private readonly ctx: Context, private readonly resolveDeps: () => StoreOpsDeps | null) {}

  /** 挂载事件订阅（cordis effect 卸载自动退订）。 */
  mount(): void {
    this.loadJobSpecs()
    const bus = this.safeBus()
    /* G1 g7:transform-request 经 I5 总线 publish。 */
    bus?.declareListen?.('g7:transform-request', 'privhub-storeops', 'G1 加解密入口 → G7 就地换形态')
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

  /** 候选筛选（v2 口径：全部非目录条目，按 project/includePersonal 过滤）。 */
  private candidates(deps: StoreOpsDeps, input: MoveInput): FileIndexEntryLike[] {
    return deps.fileindex.all().filter((e) => !e.isDir && e.source !== undefined
      && (input.project === undefined || e.project === input.project)
      && (input.includePersonal || !(e as unknown as { personal?: boolean }).personal))
  }

  /** 受理一次搬移。返回 null = 依赖未就绪（调用方回 503）。 */
  async startMove(input: MoveInput): Promise<{ started: boolean; queued: number; jobId?: string } | null> {
    const deps = this.resolveDeps()
    if (!deps) return null
    if (this.busy) return { started: false, queued: 0 }

    let queue = this.candidates(deps, input)
    if (input.onlyIds && input.onlyIds.length > 0) {
      const ids = new Set(input.onlyIds)
      queue = queue.filter((e) => ids.has(e.id))
    } else if (input.mode === 'keep' && input.targetVolumeId !== null) {
      /* keep + 指定卷：池内且已在该卷的条目无需搬（收敛 legacy 用），保持既有语义。 */
      queue = queue.filter((e) => !(e.source === 'pool' && (e.volumeId ?? null) === input.targetVolumeId))
    }
    if (queue.length === 0) return { started: false, queued: 0 }

    const jobId = await this.openJob(deps, input, queue.map((e) => e.id))
    this.run = {
      ...emptyRun(), running: true, phase: 'move', jobId, startedAt: Date.now(),
      target: queue.length, targetVolumeId: input.targetVolumeId, mode: input.mode,
      personalIncluded: queue.filter((e) => (e as unknown as { personal?: boolean }).personal === true).length,
    }
    this.busy = true
    void this.executeBatch(deps, jobId, queue, input).finally(() => {
      this.busy = false
      this.run = { ...this.run, running: false, finishedAt: Date.now() }
    })
    return { started: true, queued: queue.length, jobId }
  }

  /** 开启 I4 总记录并持久化规格。每次调用都开新 job（I4 终态 job 不可再记原子）。 */
  private async openJob(deps: StoreOpsDeps, input: MoveInput, ids: string[]): Promise<string> {
    if (!deps.ledger) return 'g7-local-' + Date.now().toString(36)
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
    for (const entry of queue) {
      if (this.run.cancelRequested) break
      this.run.lastPath = entry.virtualPath
      const r = await this.moveOne(deps, jobId, entry, input)
      if (r.ok) okCount++
      else {
        this.run.failedCount++
        this.run.lastError = entry.virtualPath + '：' + (r.reason ?? '未知错误')
        if (this.run.failedRecent.length < 200) {
          this.run.failedRecent.push({ id: entry.id, path: entry.virtualPath, error: r.reason ?? '未知错误' })
        }
      }
      this.run.done++
      if (input.gapMs > 0) await sleep(input.gapMs)
    }

    /* 索引落盘收敛为单一路径：每条目落位后已在 moveOne 内 commit 一次；
     * 这里只镜像（软副作用，失败只 warn）。 */
    this.run.mirrored = await this.buildMirror(deps, input.targetVolumeId, queue)
    if (input.setDefault && input.targetVolumeId !== null && deps.volumes.setDefault) {
      const r = await deps.volumes.setDefault(input.targetVolumeId)
      if (!r.ok && deps.ledger) {
        await deps.ledger.entry({ actor: input.actor, action: 'g7:move', target: jobId, detail: '切默认卷失败：' + r.error })
      }
    }

    if (deps.ledger) {
      const err = this.run.failedCount > 0
        ? '失败 ' + this.run.failedCount + '/' + this.run.target + ' 条（G13 可逐任务重试）'
        : undefined
      await deps.ledger.jobClose(jobId, {
        status: this.run.cancelRequested ? 'cancelled' : (this.run.failedCount > 0 ? 'failed' : 'done'),
        ...(err ? { error: err } : {}),
      }).catch(() => {})
      await deps.ledger.entry({
        actor: input.actor,
        action: 'g7:move:summary',
        target: jobId,
        detail: JSON.stringify({ target: input.targetVolumeId, mode: input.mode, ok: okCount, failed: this.run.failedCount, canceled: this.run.cancelRequested }),
      }).catch(() => {})
    }
    /* 对账兜底：批次结束记一条健康快照（重复态/悬空由 G10 对账处理，这里只暴露）。 */
    void this.reconcileSnapshot(deps, jobId)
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

  /** 自愈：索引说的源路径不在盘上时，按 physicalId+ext 到各卷池里找真实字节。 */
  private locateInPools(deps: StoreOpsDeps, e: FileIndexEntryLike): string | null {
    const pid = e.physicalId
    if (!pid) return null
    const names = [pid, pid + (e.ext ? '.' + e.ext : '')]
    const dirs = [deps.volumes.poolDirOf(null), ...deps.volumes.list().map((v) => deps.volumes.poolDirOf(v.id))]
    const seen = new Set<string>()
    for (const d of dirs) {
      if (seen.has(d)) continue
      seen.add(d)
      for (const n of names) {
        const p = join(d, n)
        if (existsSync(p)) return p
      }
    }
    return null
  }

  /** 组装源快照（冻结，避免流水线读可变索引条目）。 */
  private snapshot(deps: StoreOpsDeps, e: FileIndexEntryLike, volumeId: string | null): SourceSnapshot | null {
    let sourcePath = deps.fileindex.resolvePhysical(e)
    if (!sourcePath || !existsSync(sourcePath)) sourcePath = this.locateInPools(deps, e) ?? sourcePath
    if (!sourcePath || !existsSync(sourcePath)) return null
    return {
      id: e.id,
      snowflakeId: e.snowflake_id ?? e.id,
      project: e.project,
      virtualPath: e.virtualPath,
      ext: e.ext ?? '',
      physicalId: e.physicalId,
      source: e.source,
      volumeId: e.volumeId ?? null,
      mtime: e.mtime ?? Date.now(),
      sourcePath,
      sourceEncrypted: false, // 由调用方异步探测后覆盖（store.read 透明解密，形态探测只影响 keep）
      plainSize: 0,
    }
  }

  /** 单文件六原子链。失败只返回结构化结果，不抛出（批次需要继续）。 */
  private async moveOne(deps: StoreOpsDeps, jobId: string, entry: FileIndexEntryLike, input: MoveInput): Promise<FileResult> {
    const targetVolumeId = input.targetVolumeId
    /* 续跑读取原始 job 的原子；新原子写到当前（新开的）job。 */
    const resume = await this.resumeInfo(deps, input.originJobId ?? jobId, entry.id)

    /* 续跑捷径：repoint 已 ok ⇒ 整条链已完成，直接跳过（幂等）。 */
    if (resume.from >= ATOM_ORDER.length) return { ok: true, physicalName: resume.physicalName ?? undefined }

    /* 目标目录可由续跑细节还原，无需源文件在场。 */
    const targetDir = resume.physicalName
      ? (resume.targetPath ? resume.targetPath.slice(0, resume.targetPath.lastIndexOf(/[\\/]/.test(resume.targetPath) ? (resume.targetPath.includes('\\') ? '\\' : '/') : '/')) : this.dirOfVolume(deps, targetVolumeId, entry))
      : this.dirOfVolume(deps, targetVolumeId, entry)

    const snap = this.snapshot(deps, entry, targetVolumeId)
    /* 源字节可能已被上一轮删掉（续跑点 ≥ 删源）——用原子记录里的 sourcePath 兜底。 */
    const sourcePath = snap?.sourcePath ?? resume.sourcePath ?? ''
    if (resume.from <= 3 && !sourcePath) return { ok: false, reason: '源字节不存在（各卷池均未找到）' }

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
      sourceEncrypted: false,
      plainSize: 0,
      targetVolumeId, mode: input.mode, actor: input.actor, jobId, targetDir,
    }
    if (sourcePath && resume.from <= 1) {
      spec.sourceEncrypted = await deps.storage.isEncrypted(sourcePath).catch(() => false)
    }
    const resolved = sourcePath ? resolveSource(spec, targetVolumeId, deps) : { ok: true as const, targetDir }
    if (!resolved.ok) return { ok: false, reason: resolved.reason }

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
    try {
      let t: Transformed

      if (resume.from <= 1) {
        /* 需要源字节：读源 + 形态转换。 */
        const plain = await readSource(spec, deps)
        await atom(ATOMS.read, entry.id, 'ok', JSON.stringify({ sourcePath, bytes: plain.length }))
        t = await transform(plain, input.mode, spec.sourceEncrypted, deps)
        await atom(ATOMS.transform, entry.id, 'ok', JSON.stringify({ md5: t.md5, encrypted: t.encrypted, plainSize: t.plainSize }))
      } else {
        /* 续跑点 ≥ alloc：直接读已写目标字节作为基准（源可能已删）。 */
        const priorMd5 = resume.targetMd5 ?? resume.transformMd5 ?? ''
        const priorName = resume.physicalName ?? ''
        const priorPath = resume.targetPath ?? (priorName ? join(targetDir, priorName) : '')
        const disk = priorPath ? await readFileSafe(priorPath) : null
        if (!disk) return { ok: false, reason: '续跑时已写目标字节不存在，需重新发起搬移' }
        if (priorMd5 && deps.crypto.md5(disk) !== priorMd5) {
          return { ok: false, reason: '续跑时已写目标字节 MD5 不符，需重新发起搬移' }
        }
        t = { bytes: disk, encrypted: /\.enc$/i.test(priorName), plainSize: disk.length, md5: priorMd5 || deps.crypto.md5(disk) }
      }

      if (resume.from <= 2) {
        allocated = allocateTarget(spec, t, deps)
        await atom(ATOMS.alloc, entry.id, 'ok', JSON.stringify({ physicalName: allocated.physicalName, targetPath: allocated.targetPath }))
      } else {
        const name = resume.physicalName ?? ''
        if (!name) return { ok: false, reason: '续跑缺少已领物理名（原子账本不完整）' }
        const p = resume.targetPath ?? join(targetDir, name)
        allocated = { physicalName: name, targetPath: p, tmpPath: p + '.g7tmp' }
      }

      if (resume.from <= 3) {
        const w = await writeTarget(allocated, t)
        const v = await verifyTarget(w, t)
        if (!v.ok) throw new Error(v.reason ?? '写目标校验失败')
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

      /* ⑥ 改指向（J2.repoint，唯一入口）。 */
      if (resume.from <= 5) {
        await repoint(spec, allocated.physicalName, deps)
        await atom(ATOMS.repoint, entry.id, 'ok', JSON.stringify({ physicalName: allocated.physicalName, volumeId: targetVolumeId }))
      }

      /* 索引落盘收敛唯一路径：每条目落位后一次原子 commit。 */
      await deps.fileindex.commit()
      this.run.moved++
      return { ok: true, physicalName: allocated.physicalName, targetPath: allocated.targetPath }
    } catch (e) {
      await cleanupTmp(allocated)
      const reason = msgOf(e)
      await atom(this.failedAtomAt(resume.from), entry.id, 'fail', undefined, reason)
      return { ok: false, reason }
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
      target: queue.length, targetVolumeId: input.targetVolumeId, mode: input.mode,
    }
    this.busy = true
    void this.executeBatch(deps, newJobId, queue, input).finally(() => {
      this.busy = false
      this.run = { ...this.run, running: false, finishedAt: Date.now() }
    })
    await deps.ledger?.entry({ actor: 'system', action: 'g7:retry', target: jobId, detail: '已按 I4 原子续跑（新 job=' + newJobId + '）' })
  }

  /* ==================== 辅助 ==================== */

  /** 原名可见镜像（软副作用：硬链接同盘零空间，失败不阻断）。 */
  private async buildMirror(deps: StoreOpsDeps, volumeId: string | null, queue: FileIndexEntryLike[]): Promise<number> {
    const root = volumeId === null ? deps.volumes.defaultRoot : (deps.volumes.get?.(volumeId)?.root ?? null)
    if (!root) return 0
    const mirrorRoot = join(resolvePath(root), MIRROR_DIRNAME)
    const items: MirrorItem[] = []
    const ids = new Set(queue.map((e) => e.id))
    for (const e of deps.fileindex.all()) {
      if (e.isDir || !ids.has(e.id)) continue
      const physical = deps.fileindex.resolvePhysical(e)
      if (physical) items.push({ project: e.project, virtualPath: e.virtualPath, physicalPath: physical })
    }
    let n = 0
    for (const it of items) if ((await linkIntoMirror(mirrorRoot, it)).ok) n++
    if (items.length > 0) console.log('[g7] 原名可见镜像：' + n + '/' + items.length + ' 条已建立（' + mirrorRoot + '）')
    return n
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
    this.run = { ...emptyRun(), running: true, phase: 'scan', startedAt: Date.now(), targetVolumeId: volumeId, mode: 'keep' }
    this.busy = true
    void (async () => {
      try {
        const r = await deps.storeinfo!.scanVolume(volumeId, {
          signal: { get aborted() { return false } },
        })
        this.run.scanResult = { scanned: r.scanned, created: r.created, updated: r.updated, failed: r.failed.length }
        await deps.ledger?.entry({ actor, action: 'g7:scan-build', target: volumeId ?? '默认库根', detail: JSON.stringify(this.run.scanResult) })
        if (!this.run.cancelRequested) {
          const queue = deps.fileindex.all().filter((e) => !e.isDir && !(e.source === 'pool' && (e.volumeId ?? null) === volumeId))
          const jobId = await this.openJob(deps, { targetVolumeId: volumeId, mode: 'keep', includePersonal: true, gapMs: 20, actor }, queue.map((e) => e.id))
          this.run = { ...this.run, phase: 'move', jobId, target: queue.length }
          await this.executeBatch(deps, jobId, queue, { targetVolumeId: volumeId, mode: 'keep', includePersonal: true, gapMs: 20, actor })
        }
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

/** 安全读盘文件（不存在返回 null）。 */
async function readFileSafe(p: string): Promise<Buffer | null> {
  try { return await (await import('node:fs/promises')).readFile(p) } catch { return null }
}
