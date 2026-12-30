/**
 * 存储运维·执行搬移（G7 文件移动重写 · 批次5）
 *
 * ## 重写说明（主人点名重点："多次修改总有问题，直接删除按新蓝图重写"）
 *
 * 旧实现 862 行单闭包，五个病根全部消除：
 *   ① 60 秒轮询注册 / 45 处 reflect 探测 → 依赖一次解析即缓存（deps.ts），路由仍由父插件共用闸门注册
 *   ② 280 行 runMove 单闭包         → pipeline.ts 六个纯函数，每步独立可测
 *   ③ 索引落盘散（commit/flushNow）→ 每条目落位后一次 commit（orchestrator.moveOne）
 *   ④ tmp 双命名（pid/relocate/glob）→ 统一 `<物理名>.g7tmp`，失败清一条路径
 *   ⑤ 三代平移（relocate 注释/旧口径）→ 全部删除，按子篇 3-D 六原子链重写
 *
 * 新增（批次5 要求）：
 *   · 就地换形态归 G7：订阅 g7:transform-request（G1 发的 501 挂点），复用六原子链
 *   · 消费 job:retry-requested（G13 发的逐任务重试），按 I4 账本续跑
 *   · 断点续跑 / 批量跳过失败 / G13 可视（I4 progress）/ 对账兜底快照
 *   · 改指向复用 J2.repoint（不再手写 sharePhysical/setVolume/physicalPath 三连）
 *
 * ## 路由契约（前端 privhub-store-ops 原样保留）
 *   POST /privhub/api/storeops/move          202 启动
 *   GET  /privhub/api/storeops/move-status   进度（含 I4 jobId，G13 可关联）
 *   POST /privhub/api/storeops/move-cancel   协作式取消
 *   POST /privhub/api/storeops/scan+build    扫描登记 + keep 收敛
 *   GET  /privhub/api/storeops/status        转调 storeinfo.status
 *
 * ## 系统边界（6.1 / issue#13 · 2026-12-21，蓝图 bp-3D §6.1）
 *   本 G7 storeops 是全系统**唯一权威搬移编排入口**，配套唯一前端面板 privhub-store-ops
 *   （slot admin-storeops）。历史 G20（`/api/migration/*`，privhub-g20-migration）无活跃前端，
 *   定位为遗留内部调度/只读盘点；新流程不得再经 G20 发起搬移。两者同写 I4 账本、
 *   jobId 仅作关联键；同时作用于同一批文件时以 G7 结果为准。边界详见 G20 index.ts 头注释。
 *
 * ## 纪律
 *   零跨插件相对 import（仅本插件内 ./deps ./types ./pipeline ./orchestrator ./mirror）；
 *   所有服务经依赖束显式注入；route label 原样保留（cordis effect 账目）。
 *
 * @module privhub-svc-storage/storeops
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Service } from '@deepseek-ai/cordis'
import { resolve as resolvePath } from 'node:path'
import { createDepsResolver, getSvc, type StoreOpsDeps, type UserLike } from './deps'
import { StoreOpsOrchestrator } from './orchestrator'
import { PrealignEngine, enumeratePoolPlan, type PrealignOptions, type PrealignResult } from './prealign'
import { bindWriteAt } from './pipeline'
import type { TransformMode } from './deps'

/* ---------------- HTTP 工具（就地实现，消除跨插件相对 import） ---------------- */

const MAX_BODY = 16 * 1024 * 1024
function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

function readJsonBody<T>(req: IncomingMessage, res: ServerResponse): Promise<T | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const finish = (v: T | null): void => {
      if (done) return
      done = true
      resolve(v)
    }
    req.on('data', (c: Buffer) => {
      if (done) return
      size += c.length
      if (size > MAX_BODY) {
        json(res, 413, { ok: false, error: '请求体过大' })
        req.destroy()
        finish(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T) }
      catch { json(res, 400, { ok: false, error: 'invalid json' }); finish(null) }
    })
    req.on('error', () => { json(res, 400, { ok: false, error: '请求读取失败' }); finish(null) })
  })
}

/** role 三档 rank（与 core 同口径；就地实现避免相对 import）。 */
function roleAtLeast(role: string | undefined, min: 'system_admin'): boolean {
  const rank: Record<string, number> = { user: 0, project_admin: 1, admin: 1, sys_admin: 2, system_admin: 2 }
  return (rank[String(role ?? '')] ?? -1) >= rank[min]
}

/**
 * B-04/B-05：把归一后的目标卷 id 反查成「用户能看懂的」label 与 root。
 * id=null → 默认库根（就地），label 固定文案、root 取 volumes.defaultRoot。
 * id 非空但查不到卷 → 回退成 id 本身（不抛、不阻断，受理前已先验存在性）。
 */
function describeTarget(
  volumes: StoreOpsDeps['volumes'] | null | undefined,
  id: string | null,
): { label: string; root: string | null } {
  if (!volumes) {
    return { label: id === null ? '默认库根（就地）' : id, root: null }
  }
  if (id === null) return { label: '默认库根（就地）', root: volumes.defaultRoot ?? null }
  const v = volumes.get?.(id) ?? volumes.list().find((x) => x.id === id)
  return { label: v?.label || id, root: v?.root ?? null }
}

/* ---- G7-FIX-01 I2 判权：复用 ctx.acl.can（文件级）+ privhub.canAccess（项目级），不直读 acl.json ---- */
interface AclLike {
  can(user: { username: string; role?: string }, action: string, project: string, path?: string): { allow: boolean } | null | undefined
}
interface PrivHubAclLike {
  canAccess(user: { username: string; role?: string }, project: string): boolean
}

/**
 * I2 判定：文件级 ACL 命中即裁决；未命中由项目级 canAccess 兜底（与 G1 check 同口径）。
 * 'move'/'transform' 都要求 edit 权限：源与目标都不允许只读成员触碰。
 */
function i2Can(
  acl: AclLike | undefined, ph: PrivHubAclLike,
  u: { username: string; role?: string }, project: string, path: string,
): boolean {
  const d = acl?.can?.(u, 'edit', project, path)
  if (d && typeof d.allow === 'boolean') return d.allow
  return ph.canAccess(u, project)
}

/* ---------------- 服务 ---------------- */

export class StoreOpsService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'storeops')
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    storeops: StoreOpsService
  }
}

/** 兼容旧调用方：导出 RelocateMode 别名。 */
export type RelocateMode = TransformMode

/**
 * 注册 G7 路由。由父插件在 privhub 就绪后调用（共用闸门），
 * 但服务依赖由 deps.ts 一次解析缓存，本函数不做任何轮询/reflect。
 */
export function registerRoutes(ctx: Context, _svc: StoreOpsService, _hooks?: unknown): void {
  const resolveDeps = createDepsResolver(ctx)
  const orch = new StoreOpsOrchestrator(ctx, resolveDeps)
  orch.mount()
  const prealign = new PrealignEngine()
  /* I2（ctx.acl）：与 deps.ts 同口径的 reflect 惰性取；缺服务时退回项目级 canAccess 兜底。 */
  const acl = getSvc<AclLike>(ctx, 'acl')



  /** 守卫：登录 + system_admin + 方法检查（照旧口径）。 */
  const guard = (
    req: IncomingMessage,
    res: ServerResponse,
    method: 'GET' | 'POST',
    privhub: NonNullable<ReturnType<typeof resolveDeps>>['privhub'],
  ): UserLike | null => {
    const u = privhub.requireUser(req, res)
    if (!u) return null
    if (!roleAtLeast(u.role, 'system_admin')) {
      json(res, 403, { ok: false, error: '仅系统管理员可使用存储运维功能' })
      return null
    }
    if ((req.method ?? 'GET').toUpperCase() !== method) {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return null
    }
    return { username: u.username, role: u.role }
  }

  /** 取依赖 + 待命槽闸门；返回 null 表示已回 503。 */
  const preflight = (res: ServerResponse): StoreOpsDeps | null => {
    const deps = resolveDeps()
    if (!deps) { json(res, 503, { ok: false, error: 'G7 编排依赖未就绪（J1/J2/I3/I4 未挂载）' }); return null }
    /* G7-FIX-01：绑定 J1.store.writeAt 到写目标原子（幂等；allocateTarget 也绑一次）。 */
    const wa = (deps.store as unknown as { writeAt?: Parameters<typeof bindWriteAt>[0] }).writeAt
    if (typeof wa === 'function') bindWriteAt(wa)
    if (deps.privhub.standby) {
      json(res, 503, { ok: false, error: '当前进程处于蓝绿待命槽，存储搬移不可用；请在在线槽执行' })
      return null
    }
    return deps
  }

  /* ---------------- ②迁移前置自动预对齐（bp-3C §6.9 硬门禁） ----------------
   * 迁移之前必须先扫描目标库完成预对齐：只读扫目标卷 .pool 与老库 legacy 条目，
   * 出只读预览清单、核对后确认才改指向（只改索引不删字节）；绝不静默改索引，
   * 绝不把 15,838 文件同步塞进单个 HTTP 请求。复用 PrealignEngine 的异步轮询任务。 */
  interface MigrationPrealignGate {
    required: boolean
    scanning: boolean
    needsConfirm: boolean
    jobId: string | null
    matches: number
    ambiguous: number
    unmatchedLegacy: number
    unmatchedPool: number
    keyWarning: string | null
    note: string
    trigger: 'manual' | 'migration-preflight'
  }
  const PREFLIGHT_BUDGET_MS = 1500
  /** 只读池文件清单指纹（纯 readdir，不哈希）：检测 .pool 新增/删除/改名后强制重扫，不能拿旧清单放行搬移。 */
  const poolFingerprintOf = async (deps: StoreOpsDeps, opts: PrealignOptions): Promise<string> => {
    const plan = await enumeratePoolPlan(deps, opts)
    return plan.targets.map((t) => t.dirs.join(',')).join(';')
      + '#' + plan.plan.map((x) => x.name + ':' + x.abs).sort().join('|')
  }
  const ensureMigrationPrealign = async (
    deps: StoreOpsDeps,
    opts: PrealignOptions,
  ): Promise<MigrationPrealignGate> => {
    const wantVolume = opts.targetVolumeId ?? null
    const wantProject = opts.project || null
    const gateOf = (): MigrationPrealignGate => {
      const s = prealign.getStatus()
      const pv = s.preview
      const matches = pv ? (pv.matches || []).length : 0
      const scanning = s.running
      const needsConfirm = !scanning && matches > 0
      return {
        required: scanning || needsConfirm, scanning, needsConfirm, jobId: s.jobId,
        matches, ambiguous: pv ? (pv.ambiguous || []).length : 0,
        unmatchedLegacy: pv ? (pv.unmatchedLegacy || []).length : 0,
        unmatchedPool: pv ? (pv.unmatchedPool || []).length : 0,
        keyWarning: pv ? pv.keyWarning : null,
        note: scanning
          ? '迁移前已自动启动目标卷 .pool 只读扫描（异步任务，不重复建任务）；进度见 GET /privhub/api/storeops/prealign-status'
          : needsConfirm
            ? '迁移前自动扫目标库发现 ' + matches + ' 个已迁移重复文件；请先核对只读预览清单并确认改指向（只改索引、不删字节），再发起②迁移'
            : '迁移前自动扫目标库完成：无一对一命中（歧义与未匹配只列清单，不自动处置）',
        trigger: s.trigger,
      }
    }
    const cur = prealign.getStatus()
    const sameParams = cur.preview && cur.preview.targetVolumeId === wantVolume && cur.preview.project === wantProject
      && cur.preview.poolFingerprint === await poolFingerprintOf(deps, opts)
    if (!cur.running && !sameParams) {
      /* 先让 startPreview 同步置 running=true，避免并发请求重复建任务。 */
      const jobId = 'prealign-preflight-' + Date.now().toString(36)
      const task = prealign.startPreview(deps, { ...opts, confirm: false, trigger: 'migration-preflight' }, jobId)
      void task.catch((e) => {
        console.warn('[prealign] 迁移前置自动扫描异常：' + jobId + ' — ' + (e instanceof Error ? e.message : String(e)))
      })
      /* 小卷毫秒级完成可立即取回；大卷超过预算立即交异步轮询，绝不在单请求内扫完整卷。 */
      await Promise.race([
        task.then(() => undefined),
        new Promise<void>((r) => { const t = setTimeout(r, PREFLIGHT_BUDGET_MS); t.unref?.() }),
      ])
    }
    return gateOf()
  }
  /** 已由预对齐改指向的条目 id（供 move-preview / move 排除，不重复搬字节）。 */
  const bridgedIdsOf = (): Set<string> => prealign.getBridgedEntryIds()
  /** 已搬到目标卷且仍是密文的池条目 id（联合测试 F1）：在预览里标 bridged/dedupSkip。 */
  const migratedCipherIdsOf = (deps: StoreOpsDeps, targetVolumeId: string | null): Set<string> => {
    const out = new Set<string>()
    for (const e of deps.fileindex.all()) {
      if (e.isDir || e.source !== 'pool' || !e.physicalId) continue
      if ((e.volumeId ?? null) !== targetVolumeId) continue
      const name = String((e as unknown as { physical_name?: string }).physical_name ?? e.physicalId ?? '')
      if (/\.enc\.enc$/i.test(name) || e.encrypted === true) out.add(e.id)
    }
    return out
  }

  const ph = resolveDeps()?.privhub
  if (!ph) {
    /* 父插件在 privhub 就绪后才调本函数，理论上不会到这里；留结构化兜底。 */
    console.warn('[g7] 路由注册时 privhub 未就绪，跳过（由父插件重试）')
    return
  }

  /* ---------------- 候选明细预览（W-SCAN-BE-01 / I3，只读，system_admin） ----------------
   * GET /privhub/api/storeops/move-preview?ids=id1,id2[&ids=id3][&project=xx]
   * 返回逐条 P-RESOLVE 明细 + 排除计数；不启动搬移、不改任何字节/索引。
   * 新路由不在 admin-acl GUARD_PATHS 表内（与 storeops/* 既有口径一致：本路由自带
   * method→auth→authz 守卫，且只读，不碰项目内文件）。 */
  ph.route('/privhub/api/storeops/move-preview', async (req, res) => {
    const u = guard(req, res, 'GET', ph)
    if (!u) return
    const deps = resolveDeps()
    if (!deps) { json(res, 503, { ok: false, error: 'G7 编排依赖未就绪（J1/J2/I3/I4 未挂载）' }); return }
    const url = new URL(req.url ?? '/', 'http://x')
    const ids = url.searchParams.getAll('ids').flatMap((s) => s.split(',')).map((s) => s.trim()).filter((s) => s !== '')
    const project = url.searchParams.get('project') ?? undefined
    try {
      const migrationMode: 'incremental' | 'full' = url.searchParams.get('migrationMode') === 'full' ? 'full' : 'incremental'
      const rawTarget = (url.searchParams.get('targetVolumeId') ?? '').trim()
      const targetVolumeId = rawTarget === '' || rawTarget === '__default_root__' ? null : rawTarget
      /* 蓝图 bp-3C §6.9：move-preview 只查索引、不扫 .pool，不能代替本前置步骤；
       * 因此这里自动触发目标库只读预对齐（异步轮询），把预览清单与状态随结果一并返回。 */
      const gate = await ensureMigrationPrealign(deps, {
        targetVolumeId, project, confirm: false, actor: u.username, trigger: 'migration-preflight',
      })
      const r = await orch.preview(deps, {
        ids, project, targetVolumeId, mode: 'keep',
        includePersonal: url.searchParams.get('includePersonal') === '1',
        gapMs: 0, actor: u.username, migrationMode,
        bridgedIds: bridgedIdsOf(),
        migratedIds: migratedCipherIdsOf(deps, targetVolumeId),
      })
      json(res, 200, {
        ok: true, candidates: r.candidates, excludedCounts: r.excludedCounts,
        candidateCount: r.candidateCount,
        /* 查重预检（蓝图 §4.5 + 3A「查重预检展示口径与 .pool 边界提示」）：
         * 只统计索引内已存在副本数，不扫 .pool；目标卷 .pool 由上面的 prealign 自动前置扫描。 */
        dedupSkip: r.dedupSkip,
        prealign: gate,
      })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }, 'storeops-move-preview')

  /* ---------------- 目标盘预对齐（蓝图 bp-3C §6.9 / issue#14，系统管理员） ----------------
   * POST /privhub/api/storeops/prealign
   *   body { targetVolumeId?, project?, confirm?, oldKey?, oldKeys? }
   *   confirm 缺省/false → 只读双侧扫描 + 匹配 + 歧义/未匹配清单（200，不动索引与字节）
   *   confirm:true       → 202 启动后台桥接任务，进度见 GET prealign-status
   * 路由自带 method→auth→authz 守卫（storeops/* 不在 admin-acl GUARD_PATHS 表内）。 */
  ph.route('/privhub/api/storeops/prealign', async (req, res) => {
    const u = guard(req, res, 'POST', ph)
    if (!u) return
    const deps = preflight(res)
    if (!deps) return
    const body = await readJsonBody<{
      targetVolumeId?: string | null
      project?: string
      confirm?: boolean
      oldKey?: string
      oldKeys?: string[]
      trigger?: 'manual' | 'migration-preflight'
    }>(req, res)
    if (body === null) return
    const targetVolumeId = typeof body.targetVolumeId === 'string' && body.targetVolumeId.trim() !== ''
      ? body.targetVolumeId.trim() : null
    if (targetVolumeId !== null) {
      const hit = deps.volumes.list().find((v) => v.id === targetVolumeId)
      if (!hit) { json(res, 400, { ok: false, error: '目标卷不存在：' + targetVolumeId }); return }
      if (hit.enabled === false) { json(res, 400, { ok: false, error: '目标卷已停用，不能预对齐' }); return }
    }
    const opts: PrealignOptions = {
      targetVolumeId,
      project: typeof body.project === 'string' ? body.project.trim() : undefined,
      oldKey: typeof body.oldKey === 'string' ? body.oldKey : undefined,
      oldKeys: Array.isArray(body.oldKeys) ? body.oldKeys.map((x) => String(x)) : undefined,
      confirm: body.confirm === true,
      actor: u.username,
      trigger: body.trigger === 'migration-preflight' ? 'migration-preflight' : 'manual',
    }
    try {
      const cur = prealign.getStatus()
      /* 大卷异步口径（蓝图 bp-3C §6.9）：预览与执行一律建异步轮询任务；
       * 已有任务在跑时挂接原 jobId 返回，绝不重复建任务、不重复扫盘。 */
      if (cur.running) {
        json(res, 202, {
          ok: true, started: true, jobId: cur.jobId, phase: cur.phase,
          duplicateSuppressed: true,
          note: '已有预对齐任务在执行中，已挂接原任务（不重复建任务）；进度见 GET /privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(cur.jobId ?? ''),
        })
        return
      }
      if (!opts.confirm) {
        /* 只读枚举候选文件（纯 readdir、不哈希）→ 202 当场下发准确 scanTotal，
         * 前端立即可显示「0/N + 预计耗时」，不出现「0/0」占位。 */
        const poolPlan = await enumeratePoolPlan(deps, opts)
        const previewJobId = 'prealign-preview-local-' + Date.now().toString(36)
        void prealign.startPreview(deps, opts, previewJobId, poolPlan).catch((e) => {
          console.warn('[prealign] 预览任务异常：' + previewJobId + ' — ' + (e instanceof Error ? e.message : String(e)))
        })
        json(res, 202, {
          ok: true, started: true, jobId: previewJobId, phase: 'preview',
          scanned: 0, scanTotal: poolPlan.plan.length, etaMs: 0,
          note: '只读预览已异步启动，禁止单请求同步扫完整卷；进度见 GET /privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(previewJobId),
        })
        return
      }
      /* 复用与当前参数一致的已完成预览（避免确认阶段再同步扫一次大卷）。 */
      const cachedPreview = cur.preview && cur.preview.targetVolumeId === (opts.targetVolumeId ?? null)
        && cur.preview.project === (opts.project || null) ? cur.preview : null
      let jobId = 'prealign-local-' + Date.now().toString(36)
      if (deps.ledger) {
        try {
          jobId = await deps.ledger.jobOpen({
            actor: u.username,
            action: 'g7:prealign',
            target: targetVolumeId ?? '全部卷',
            detail: JSON.stringify({ project: opts.project ?? null }),
          })
        } catch (e) {
          json(res, 500, { ok: false, error: '预对齐任务入账失败：' + (e instanceof Error ? e.message : String(e)) })
          return
        }
      }
      /* 202 受理 + 后台执行：结果进 I4 任务链与原子记录，完成广播 job:closed（蓝图 8.2）。 */
      void prealign.apply(deps, opts, jobId, cachedPreview)
        .then(async (result: PrealignResult) => {
          if (deps.ledger) {
            try {
              await deps.ledger.jobClose(jobId, {
                status: result.failed > 0 ? 'failed' : 'done',
                ...(result.failed > 0 ? { error: '预对齐失败 ' + result.failed + '/' + result.total + ' 条' } : {}),
              })
            } catch (e) {
              const detail = 'g7:prealign:jobClose 失败：' + jobId + ' → ' + (e instanceof Error ? e.message : String(e))
              console.warn('[prealign] ' + detail)
              try { await deps.ledger.entry({ actor: u.username, action: 'g7:prealign:job-close-failed', target: jobId, detail }) } catch { /* 告警不可阻断 */ }
            }
            try {
              await deps.ledger.entry({
                actor: u.username, action: 'g7:prealign:summary', target: jobId,
                detail: JSON.stringify({
                  targetVolumeId, total: result.total, bridged: result.bridged, droppedIndex: result.droppedIndex,
                  skipped: result.skipped, failed: result.failed, ambiguous: result.ambiguous,
                  unmatchedLegacy: result.unmatchedLegacy, unmatchedPool: result.unmatchedPool,
                  neverDeleteBytes: true,
                }),
              })
            } catch { /* 摘要不阻断 */ }
          }
          try {
            const bus = deps.eventBus
            if (bus && typeof bus.publish === 'function') {
              const emit = (type: string, payload: unknown): void => { bus.publish(type, payload, 'privhub-storeops') }
              emit('job:closed', {
                job_id: jobId, action: 'g7:prealign', actor: u.username,
                status: result.failed > 0 ? 'failed' : 'done',
                ok: result.bridged, failed: result.failed, total: result.total,
                targetVolumeId, ids: result.applied.map((a) => a.oldEntryId),
                ambiguous: result.ambiguous, unmatchedLegacy: result.unmatchedLegacy, unmatchedPool: result.unmatchedPool,
                neverDeleteBytes: true,
              })
            }
          } catch { /* 广播不阻断 */ }
        })
        .catch((e) => {
          const msg = e instanceof Error ? e.message : String(e)
          console.warn('[prealign] 任务异常：' + jobId + ' — ' + msg)
          if (deps.ledger) {
            void deps.ledger.jobClose(jobId, { status: 'failed', error: '预对齐异常：' + msg }).catch(() => {})
          }
        })
      json(res, 202, {
        ok: true, started: true, jobId, phase: 'apply', targetVolumeId,
        note: '进度见 GET /privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(jobId),
      })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }, 'storeops-prealign')

  /* ---------------- 预对齐状态（面板加载恢复轮询 + 进度） ---------------- */
  ph.route('/privhub/api/storeops/prealign-status', async (req, res) => {
    const u = guard(req, res, 'GET', ph)
    if (!u) return
    const deps = resolveDeps()
    const url = new URL(req.url ?? '/', 'http://x')
    const jobId = url.searchParams.get('jobId') || undefined
    const local = prealign.getStatus()
    if (jobId && deps?.ledger) {
      try {
        const p = await deps.ledger.progress(jobId)
        if (p) {
          const done = p.ok + p.failed
          json(res, 200, {
            running: p.status === 'running',
            phase: p.status === 'running' ? 'apply' : 'idle',
            jobId: p.jobId,
            action: p.action ?? 'g7:prealign',
            done, total: p.total, bridged: p.ok, failed: p.failed,
            skipped: local.jobId === jobId ? local.skipped : 0,
            scanned: local.jobId === jobId ? local.scanned : done,
            scanTotal: local.jobId === jobId ? local.scanTotal : p.total,
            etaMs: local.jobId === jobId ? local.etaMs : null,
            unmatchedPoolCount: local.jobId === jobId ? local.unmatchedPoolCount : 0,
            unmatchedLegacyCount: local.jobId === jobId ? local.unmatchedLegacyCount : 0,
            unmatchedPoolRecent: local.jobId === jobId ? local.unmatchedPoolRecent : [],
            unmatchedLegacyRecent: local.jobId === jobId ? local.unmatchedLegacyRecent : [],
            preview: null,
            targetVolumeId: local.jobId === jobId ? local.targetVolumeId : null,
            startedAt: local.jobId === jobId ? local.startedAt : null,
            finishedAt: local.jobId === jobId ? local.finishedAt : null,
            lastError: p.error || null,
            lastResult: local.jobId === jobId ? local.lastResult : null,
            ok: true,
          })
          return
        }
      } catch { /* 账本抖动 → 回落本地状态 */ }
    }
    /* ok:true 放最后，保证全局响应信封永不被状态字段（如 bridged）覆盖。 */
    json(res, 200, { ...local, ok: true })
  }, 'storeops-prealign-status')

  /* ---------------- 启动搬移 ---------------- */
  ph.route('/privhub/api/storeops/move', async (req, res) => {
    const u = guard(req, res, 'POST', ph)
    if (!u) return
    const deps = preflight(res)
    if (!deps) return
    const body = await readJsonBody<{
      targetVolumeId?: string | null; mode?: string; project?: string
      includePersonal?: boolean; deleteSource?: boolean; setDefault?: boolean; gapMs?: number
      ids?: string[]
      migrationMode?: string
    }>(req, res)
    if (body === null) return
    /* I3：显式候选 ids（前端始终传）；不传 ids 完全走旧语义（兼容直调方零回归）。 */
    const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x)).filter((x) => x !== '') : undefined

    /* I2 判权（源+目标）：move 是批量操作，逐文件/逐项目判定，任一拒绝即整批 403。
     * 复用 ctx.acl.can（文件级 edit）+ privhub.canAccess（项目级），不直读 acl.json。 */
    const projFilter = typeof body.project === 'string' && body.project.trim() !== '' ? body.project.trim() : undefined
    const idSet = ids && ids.length > 0 ? new Set(ids) : null
    const affected = deps.fileindex.all().filter((e) => !e.isDir
      && (!idSet || idSet.has(e.id))
      && (!projFilter || e.project === projFilter)
      && (body.includePersonal === true || !(e as unknown as { personal?: boolean }).personal))
    for (const e of affected) {
      if (!i2Can(acl, ph as unknown as PrivHubAclLike, u, e.project, e.virtualPath)) {
        json(res, 403, { ok: false, error: '无编辑权限：' + e.project + '/' + e.virtualPath })
        return
      }
    }
    /* 目标卷判权：目标卷承载同一批文件，项目口径与源一致（换盘不换权属）。 */

    const targetVolumeId = typeof body.targetVolumeId === 'string' && body.targetVolumeId.trim() !== ''
      ? body.targetVolumeId.trim() : null
    /* 目标卷存在性先验（不让用户白等后台报错）。 */
    if (targetVolumeId !== null) {
      const hit = deps.volumes.list().find((v) => v.id === targetVolumeId)
      if (!hit) { json(res, 400, { ok: false, error: '目标卷不存在：' + targetVolumeId }); return }
      if (hit.enabled === false) { json(res, 400, { ok: false, error: '目标卷已停用，不能作为搬移目标' }); return }
    }
    const mode: TransformMode = body.mode === 'encrypt' ? 'encrypt' : body.mode === 'keep' ? 'keep' : 'decrypt'
    /* 2026-12-10 P0 暗门 D3：全明文模式下禁止 storeops 把文件转成密文。 */
    if (mode === 'encrypt' && (deps.storage as unknown as { plaintextAll?: boolean }).plaintextAll === true) {
      json(res, 410, { ok: false, error: '全明文模式已开启，不能加密成密文（请关闭 PRIVHUB_PLAIN_ALL 后重启）' }); return
    }
    /* 蓝图 bp-gen.md:41 / bp-3D.md:110：两态下均不面向新写入提供「加密」，不产生新密文。 */
    if (mode === 'encrypt') {
      json(res, 410, { ok: false, error: '本期不提供「加密成密文」形态，仅支持「保持 / 解密」' }); return
    }
    const gapMs = Number.isFinite(Number(body.gapMs)) ? Math.max(0, Math.min(1000, Math.floor(Number(body.gapMs)))) : 20
    /* 迁移方式（蓝图 3-D §2.5）：full = 忽略记录与查重全部重搬；其余一律增量（默认）。 */
    const migrationMode: 'incremental' | 'full' = body.migrationMode === 'full' ? 'full' : 'incremental'
    /* 蓝图 bp-3C §6.9 硬门禁：发起②迁移之前自动扫描目标库完成预对齐，
     * 先出只读预览清单、核对后确认才改指向；未完成或存在未确认命中时不进入搬移。 */
    const gate = await ensureMigrationPrealign(deps, {
      targetVolumeId, project: projFilter, confirm: false, actor: u.username, trigger: 'migration-preflight',
    })
    if (gate.required) {
      json(res, 202, {
        ok: true, started: false, prealignRequired: true,
        prealignScanning: gate.scanning, prealignNeedsConfirm: gate.needsConfirm,
        prealignJobId: gate.jobId, prealignMatches: gate.matches,
        prealignAmbiguous: gate.ambiguous, prealignUnmatchedLegacy: gate.unmatchedLegacy,
        prealignUnmatchedPool: gate.unmatchedPool, prealignNote: gate.note,
        note: gate.note,
      })
      return
    }
    const r = await orch.startMove({
      targetVolumeId, mode,
      project: projFilter,
      includePersonal: body.includePersonal === true,
      deleteSource: body.deleteSource === true,
      setDefault: body.setDefault === true,
      gapMs, actor: u.username, migrationMode,
      bridgedIds: bridgedIdsOf(),
      ...(ids ? { ids } : {}),
    })
    if (r === null) { json(res, 503, { ok: false, error: 'G7 编排依赖未就绪' }); return }
    if (!r.started) {
      json(res, 200, {
        ok: true, started: false, pending: 0,
        ...(r.prealignBridgedSkipped ? { prealignBridgedSkipped: r.prealignBridgedSkipped } : {}),
        message: r.prealignBridgedSkipped
          ? '迁移前自动预对齐已改指向 ' + r.prealignBridgedSkipped + ' 条，无需重搬'
          : '没有可搬移的条目（或已有搬移在进行中）',
      })
      return
    }
    /* B-04/B-07：受理回显——把「所选目标」翻译成人读得懂的 label/root 并冻结受理时刻。
     * 所有字段均为附加，旧字段 mode/targetVolumeId/note 原样保留（直调方零回归）。 */
    const desc = describeTarget(deps.volumes, targetVolumeId)
    const requestedAt = Date.now()
    json(res, 202, {
      ok: true, started: true, queued: r.queued, jobId: r.jobId,
      mode, targetVolumeId, migrationMode,
      targetLabel: desc.label, targetRoot: desc.root, requestedAt,
      ...(targetVolumeId === null
        ? { warning: '未选择目标卷：就地搬移不换盘，文件仍落在默认库根' }
        : {}),
      note: '进度见 GET /privhub/api/storeops/move-status；G13 可按 job_id 查看逐原子状态',
    })
  }, 'storeops-move')

  /* ---------------- 就地换形态（G7 直接入口，替代 G1 的 501 挂点） ----------------
   * P1-4：加解密归 G7 编排。G1（privhub-files-explorer-v3）的
   * POST /privhub/api/g1/transform 仍发 g7:transform-request 事件（批次4 边界），
   * G7 订阅后异步执行；本路由是 G7 自身的同步受理入口，供管理端/直调使用。
   * 两者都汇入同一条六原子链（targetVolumeId=源卷，不换盘）。 */
  ph.route('/privhub/api/storeops/transform', async (req, res) => {
    const u = guard(req, res, 'POST', ph)
    if (!u) return
    const deps = preflight(res)
    if (!deps) return
    const body = await readJsonBody<{ id?: string; mode?: string; actor?: string }>(req, res)
    if (body === null) return
    const id = String(body.id ?? '').trim()
    if (!id) { json(res, 400, { ok: false, error: '缺少 id' }); return }
    const mode: TransformMode = body.mode === 'encrypt' ? 'encrypt' : body.mode === 'decrypt' ? 'decrypt' : 'keep'
    if (body.mode !== 'encrypt' && body.mode !== 'decrypt') {
      json(res, 400, { ok: false, error: 'mode 必须是 encrypt 或 decrypt' })
      return
    }
    /* 2026-12-10 P0 暗门 D3：全明文模式下禁止就地换形态成密文。 */
    if (mode === 'encrypt' && (deps.storage as unknown as { plaintextAll?: boolean }).plaintextAll === true) {
      json(res, 410, { ok: false, error: '全明文模式已开启，不能加密成密文（请关闭 PRIVHUB_PLAIN_ALL 后重启）' }); return
    }
    /* 蓝图 bp-gen.md:41 / bp-3D.md:110：两态下均不提供主动加密，就地换形态仅支持 decrypt。 */
    if (mode === 'encrypt') {
      json(res, 410, { ok: false, error: '本期不提供「加密成密文」形态，仅支持「解密」' }); return
    }
    const entry = deps.fileindex.get(id)
    if (!entry) { json(res, 404, { ok: false, error: '文件不存在：' + id }); return }
    /* I2 判权（源+目标）：就地换形态不换盘，仍要求对源文件 edit 权限。 */
    if (!i2Can(acl, ph as unknown as PrivHubAclLike, u, entry.project, entry.virtualPath)) {
      json(res, 403, { ok: false, error: '无编辑权限：' + entry.project + '/' + entry.virtualPath })
      return
    }
    const r = await orch.startMove({
      targetVolumeId: entry.volumeId ?? null, mode, includePersonal: true,
      actor: String(body.actor || u.username), gapMs: 0, onlyIds: [id],
      /* 就地换形态不做查重跳过（换形态就是要改字节形态，跳过就违背意图）。 */
      migrationMode: 'full',
      /* ARCH-20261204-02 §2.1：job:closed 的 action 显式标为换形态。 */
      action: 'g7:transform',
    })
    if (r === null) { json(res, 503, { ok: false, error: 'G7 编排依赖未就绪' }); return }
    if (!r.started) { json(res, 409, { ok: false, error: 'G7 忙或文件不可换形态，请稍后重试' }); return }
    json(res, 202, {
      ok: true, started: true, jobId: r.jobId, id, mode,
      note: '六原子链就地换形态（不换盘）；进度见 move-status / G13',
    })
  }, 'storeops-transform')

  /* ---------------- 进度 ---------------- */
  ph.route('/privhub/api/storeops/move-status', async (req, res) => {
    const u = guard(req, res, 'GET', ph)
    if (!u) return
    const deps = resolveDeps()
    const st = orch.status
    const fi = deps?.fileindex
    const all = fi ? fi.all().filter((e) => !e.isDir) : []
    const pending = fi ? all.filter((e) => (e.volumeId ?? null) !== (st.targetVolumeId ?? null) || e.source !== 'pool').length : null
    let dangling: number | null = null
    if (fi && deps) {
      try {
        dangling = all.filter((e) => e.source === 'pool' && !deps.fileindex.resolvePhysical(e)).length
      } catch { dangling = null }
    }
    json(res, 200, {
      ok: true,
      indexReady: !!fi,
      running: st.running, phase: st.phase, jobId: st.jobId,
      target: st.target, done: st.done, moved: st.moved, skipped: st.skipped,
      /* 查重命中跳过数（蓝图 3-D §3.2：增量模式下"已存在，跳过搬运并改指向"）。 */
      dedupSkipped: st.dedupSkipped,
      prealignBridgedSkipped: st.prealignBridgedSkipped,
      bridgedSkippedRecent: st.bridgedSkippedRecent.slice(-200),
      failed: st.failedCount, cancelRequested: st.cancelRequested,
      lastPath: st.lastPath, lastError: st.lastError || null,
      targetVolumeId: st.targetVolumeId, mode: st.mode,
      /* B-05/B-07：进度回显——意图 vs 实际分开暴露，intentMatch 供前端结果核对。
       * 字段名与 W-FE-01 消费端逐字一致；均为附加字段，旧字段不动。 */
      requestedTargetVolumeId: st.requestedTargetVolumeId,
      intentMatch: st.requestedTargetVolumeId === st.targetVolumeId,
      /* W-SCAN-BE-01 / I3+I5：候选计数、排除项、三阶段子阶段（均为附加字段）。 */
      candidateCount: st.candidateCount,
      excludedCounts: st.excludedCounts,
      stagePhase: st.stagePhase,
      mirrorFailed: st.mirrorFailed,
      ...(() => {
        const d = describeTarget(deps?.volumes, st.targetVolumeId ?? null)
        return { targetLabel: d.label, targetRoot: d.root }
      })(),
      startedAt: st.startedAt || null, finishedAt: st.finishedAt || null,
      poolPending: pending, poolTotal: all.length, dangling,
      personalTotal: all.filter((e) => (e as unknown as { personal?: boolean }).personal === true).length,
      personalIncluded: st.personalIncluded,
      poolCipherSample: null,
      healed: 0, mirrored: st.mirrored, srcMirrorRebuilt: 0, scanResult: st.scanResult,
      failedRecent: st.failedRecent.slice(-20),
      /* 主人 2026-12-18 要的「成功搬了哪些」凭证：成功/跳过明细与 failedRecent 对称。
       * 只暴露展示所需字段；逐原子进度仍走 G13，职责分离口径不变。 */
      movedRecent: st.movedRecent.slice(-200),
      skippedRecent: st.skippedRecent.slice(-200),
      defaultVolumeId: deps?.volumes.defaultVolumeId ?? null,
      dataFiles: deps ? resolvePath(deps.dataRoot) : null,
      mirrorRoot: deps ? resolvePath((st.targetVolumeId && deps.volumes.get?.(st.targetVolumeId)?.root) || deps.volumes.defaultRoot || deps.dataRoot) + '\\.library-view' : null,
      poolLayoutHint: '程序按卷 layout 落盘；<卷根>/.library-view/<项目>/<原文件名> 是可见入口（硬链接，不占空间）',
      note: '逐原子进度/重放计划走 G13：GET /privhub/api/status/progress?job_id=<jobId>；重试走 POST /privhub/api/status/retry',
    })
  }, 'storeops-move-status')

  /* ---------------- 取消 ---------------- */
  ph.route('/privhub/api/storeops/move-cancel', async (req, res) => {
    const u = guard(req, res, 'POST', ph)
    if (!u) return
    const wasRunning = orch.cancel()
    json(res, 200, { ok: true, wasRunning, cancelRequested: true })
  }, 'storeops-move-cancel')

  /* ---------------- 扫描 + 建库 ---------------- */
  ph.route('/privhub/api/storeops/scan+build', async (req, res) => {
    const u = guard(req, res, 'POST', ph)
    if (!u) return
    const deps = preflight(res)
    if (!deps) return
    const body = await readJsonBody<{ volumeId?: string | null }>(req, res)
    if (body === null) return
    const volumeId = typeof body.volumeId === 'string' && body.volumeId.trim() !== '' ? body.volumeId.trim() : null
    const r = await orch.startScanBuild(volumeId, u.username)
    if (r === null) { json(res, 503, { ok: false, error: '存储信息收集服务未就绪' }); return }
    if (r === 'busy') { json(res, 409, { ok: false, error: '已有搬移/扫描在进行中' }); return }
    json(res, 202, {
      ok: true, started: true, phase: 'scan', volumeId,
      note: '扫描后台执行，完成后自动 keep 收敛进池；进度见 /privhub/api/storeops/move-status',
    })
  }, 'storeops-scan-build')

  /* ---------------- 卷状态（转调 storeinfo） ---------------- */
  ph.route('/privhub/api/storeops/status', async (req, res) => {
    const u = guard(req, res, 'GET', ph)
    if (!u) return
    const deps = resolveDeps()
    if (!deps?.storeinfo?.status) { json(res, 503, { ok: false, error: '存储信息收集服务未就绪' }); return }
    const url = new URL(req.url ?? '/', 'http://x')
    const raw = url.searchParams.get('volumeId')
    try {
      const st = await deps.storeinfo.status(raw === null || raw === '' ? null : raw)
      json(res, 200, { ok: true, ...(st as Record<string, unknown>) })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }, 'storeops-status')
}

/** 兼容旧装配点：父插件仅用 `new StoreOpsService(ctx)`，路由由 registerRoutes 注册。 */
export function apply(ctx: Context): void {
  const svc = new StoreOpsService(ctx)
  ;(ctx as unknown as Record<string, unknown>).storeops = svc
  registerRoutes(ctx, svc)
  console.log('[g7] G7 文件移动编排已就绪（六原子链 + I4 账本 + 断点续跑）')
}

/* ---------------- 纯函数导出（供单测/其他插件直接调用） ---------------- */
export {
  resolveSource, readSource, transform, allocateTarget, writeTarget,
  verifyTarget, deleteSource, repoint, cleanupTmp,
} from './pipeline'
export { ATOMS, ATOM_ORDER } from './types'
