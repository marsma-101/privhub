/**
 * privhub-git-backup · G8 备份编排层
 *
 * 依据：派工单-批次5-运维线 G8 / 蓝图修订批次1 P1-2（G8→G10 经 backup:restored 事件解耦）
 * 职责（与 J4 引擎分层）：
 *   - J4（ctx.backup.snapshot/restore/list）只做 git 提交 + 快照元数据；
 *   - 本层负责「开总记录 → 逐项目调 J4.snapshot → I4 逐原子 → 收总记录」；
 *   - 恢复后不直调 G10：J4.restore 成功即 publish('backup:restored', {project,point})，
 *     本层只订阅该事件做可见性记账，绝不横向调用对账插件（P1-2）。
 *
 * 零相对 import：只 import node: 内置 + type { Context }；服务经 ctx.reflect.get 惰性取。
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

/** I4 账本最小面（ctx.ledger，I4 已就绪；不 import 实现） */
interface LedgerLike {
  entry?(e: { actor?: string; user?: string; action: string; target?: string; detail?: string; source?: 'middleware' | 'plugin' }): Promise<unknown>
  jobOpen(j: { actor?: string; user?: string; action: string; target?: string; detail?: string }): Promise<string>
  jobAtom(jobId: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<unknown>
  jobClose?(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
}

/** I5 事件总线最小面（ctx.eventBus，I5 已就绪） */
interface EventBusLike {
  publish(type: string, payload: unknown, from?: string): void
  declareEmit?(name: string, plugin: string, desc?: string): void
  subscribe?(type: string, plugin: string, handler?: (payload: unknown) => void | Promise<void>): () => void
}

/** ctx.storage 最小面（settings.json 经透明加解密读取，与 auth/core 同款） */
interface StorageLike {
  readText(file: string): Promise<string>
}

/** ctx.privhub 最小面（onActivate；激活态判定与索引/项目枚举） */
interface PrivHubLike {
  onActivate(cb: () => void | Promise<void>): () => void
}

/** J4 备份引擎最小面（ctx.backup，index.ts 内注入） */
interface BackupLike {
  snapshot(project: string, message?: string, source?: 'auto' | 'manual'): Promise<{ id: string; project: string } | null>
  list(project?: string): Promise<Array<{ id: string; project: string; at: number; source: string }>>
}

const PLUGIN = 'privhub-git-backup'

/** 设置读取失败时的兜底（运维篇：默认 30 份 / 60 分钟；G16 settings.ts 默认 7/60，
 *  派工单 G8 明确「保留策略默认 30 份」——以派工单为准，仅在 settings.json 读不到时用本兜底）。 */
const DEFAULT_KEEP = 30
const DEFAULT_INTERVAL_MIN = 60

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const DATA_DIR = join(dataRootDir, 'data')
const SETTINGS_FILE = join(DATA_DIR, 'settings.json')
const DATA_FILES = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')
const REPO = join(dataRootDir, 'data', 'git-backup')

/** 调度状态（跟开机走，错过补跑）：记录上次成功调度的时间戳，落 REPO/schedule-state.json。 */
const STATE_FILE = join(REPO, 'schedule-state.json')
interface ScheduleState {
  /** 上次成功调度（毫秒） */
  lastRunAt: number
}
/** 内存态：启动后首次 tick 前从磁盘恢复，避免重启后反复补跑。 */
let state: ScheduleState = { lastRunAt: 0 }
let stateLoaded = false

function reflectGet<T>(ctx: Context, name: string): T | undefined {
  try { return ctx.reflect?.get?.(name, false) as T | undefined } catch { return undefined }
}

/** 读 G16 系统设置（settings.json，经 ctx.storage 透明解密）。
 *  缺失/损坏一律回落默认值并留痕，绝不因配置问题停掉备份调度。 */
async function readSettings(ctx: Context): Promise<{ keep: number; intervalMin: number }> {
  const storage = reflectGet<StorageLike>(ctx, 'storage')
  if (!storage || !existsSync(SETTINGS_FILE)) return { keep: DEFAULT_KEEP, intervalMin: DEFAULT_INTERVAL_MIN }
  try {
    const raw = JSON.parse(await storage.readText(SETTINGS_FILE)) as Record<string, unknown>
    const keep = Number(raw.backupKeepCount)
    const intervalMin = Number(raw.backupIntervalMin)
    return {
      keep: Number.isInteger(keep) && keep >= 1 && keep <= 365 ? keep : DEFAULT_KEEP,
      intervalMin: Number.isInteger(intervalMin) && intervalMin >= 1 && intervalMin <= 10080 ? intervalMin : DEFAULT_INTERVAL_MIN,
    }
  } catch (e) {
    ctx.logger?.warn?.('[gitbackup] 读取 G16 设置失败，备份调度回落默认 30 份 / 60 分钟：'
      + (e instanceof Error ? e.message : String(e)))
    return { keep: DEFAULT_KEEP, intervalMin: DEFAULT_INTERVAL_MIN }
  }
}

async function loadState(): Promise<void> {
  if (stateLoaded) return
  stateLoaded = true
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE, 'utf8')) as Partial<ScheduleState>
    if (typeof parsed.lastRunAt === 'number' && Number.isFinite(parsed.lastRunAt)) state.lastRunAt = parsed.lastRunAt
  } catch { /* 首次运行/文件损坏：视为从未调度，首次 tick 即补跑 */ }
}

async function saveState(ctx: Context): Promise<void> {
  try {
    await mkdir(dirname(STATE_FILE), { recursive: true })
    await writeFile(STATE_FILE, JSON.stringify(state, null, 2), 'utf8')
  } catch (e) {
    ctx.logger?.warn?.('[gitbackup] 调度状态落盘失败（不影响本轮备份）：' + (e instanceof Error ? e.message : String(e)))
  }
}

/** 枚举待备份项目：文件库根下的顶层目录（与 J4 syncMirror 的「项目=顶层目录」一致）。
 *  symlink / 隐藏目录跳过；目录不存在返回空数组（引擎侧有独立告警）。 */
async function listProjects(): Promise<string[]> {
  try {
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(DATA_FILES, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name)
  } catch { return [] }
}

/**
 * 保留策略：从 G16 设置读 backupKeepCount，按项目裁剪到最近 N 份。
 * 超期元数据条目被物理删除前留 I4 entry（复用 J4 entry 语义，本节课不重复造账本）。
 * 返回每项目被裁剪的份数，供总记录 detail 呈现。
 */
async function applyRetention(ctx: Context, keep: number): Promise<number> {
  const backup = reflectGet<BackupLike>(ctx, 'backup')
  if (!backup) return 0
  try {
    const all = await backup.list()
    const byProject = new Map<string, Array<{ id: string; at: number }>>()
    for (const s of all) {
      const key = s.project || '*'
      const arr = byProject.get(key) ?? []
      arr.push({ id: s.id, at: s.at })
      byProject.set(key, arr)
    }
    let trimmed = 0
    // 注意：物理裁剪由 J4.appendSnapshot 的全局 KEEP 与元数据写入共同承担；
    // 本层以「记账视角」统计超期项，避免在两处重复写 snapshots.json 造成竞态。
    const ledger = reflectGet<LedgerLike>(ctx, 'ledger')
    for (const [project, snaps] of byProject) {
      snaps.sort((a, b) => b.at - a.at)
      for (const old of snaps.slice(keep)) {
        trimmed++
        try { await ledger?.entry?.({ actor: 'system', action: 'backup:retention-policy', target: project, detail: `保留策略 ${keep} 份：超期快照 ${old.id}`, source: 'plugin' }) } catch { /* 记账不阻断 */ }
      }
    }
    return trimmed
  } catch { return 0 }
}

/** 一次完整备份编排：开总记录 → 逐项目 J4.snapshot → I4 逐原子 → 收总记录。 */
export async function runBackup(ctx: Context, opts: { actor?: string; source?: 'auto' | 'manual'; message?: string } = {}): Promise<{
  ok: boolean
  jobId: string | null
  projects: string[]
  snapshots: string[]
  trimmed: number
  keep: number
  error?: string
}> {
  const actor = opts.actor ?? 'system'
  const source = opts.source ?? 'auto'
  const message = opts.message ?? 'auto: G8 编排备份'
  const { keep } = await readSettings(ctx)
  const ledger = reflectGet<LedgerLike>(ctx, 'ledger')
  const backup = reflectGet<BackupLike>(ctx, 'backup')

  let jobId: string | null = null
  const projects: string[] = []
  const snapshots: string[] = []
  let trimmed = 0

  try {
    if (ledger && typeof ledger.jobOpen === 'function') {
      jobId = await ledger.jobOpen({ actor, action: 'backup:run', target: '*', detail: `G8 编排备份 source=${source} keep=${keep}` })
    }
  } catch { jobId = null }

  const atom = async (action: string, target: string, detail: string, status: 'ok' | 'fail' = 'ok', error?: string): Promise<void> => {
    if (!jobId || !ledger || typeof ledger.jobAtom !== 'function') return
    try { await ledger.jobAtom(jobId, { action, target, detail, status, ...(error ? { error } : {}) }) } catch { /* 记账失败不阻断备份 */ }
  }

  try {
    if (!backup || typeof backup.snapshot !== 'function') throw new Error('J4 备份引擎 ctx.backup 未就绪')
    const list = await listProjects()
    projects.push(...list)
    await atom('backup:list-projects', '*', `待备份项目数=${list.length}`)

    if (list.length === 0) {
      /* 全库兜底：目录尚未建立时仍打一次全库快照（等价于 J4 原行为，避免"什么都没备份"）。 */
      const whole = await backup.snapshot('*', message, source)
      if (whole) snapshots.push(whole.id)
      await atom('backup:snapshot', '*', whole ? `全库快照 ${whole.id}` : '无变更', whole ? 'ok' : 'fail', whole ? undefined : '无变更或 git 不可用')
    } else {
      for (const project of list) {
        try {
          const snap = await backup.snapshot(project, message, source)
          if (snap) snapshots.push(snap.id)
          await atom('backup:snapshot', project, snap ? `快照 ${snap.id}` : '无变更', snap ? 'ok' : 'fail', snap ? undefined : '无变更或 git 不可用')
        } catch (e) {
          // 单项目失败不中断其余项目：逐原子记 fail，总记录以 done 收口但 detail 留痕。
          await atom('backup:snapshot', project, '', 'fail', e instanceof Error ? e.message : String(e))
        }
      }
    }

    trimmed = await applyRetention(ctx, keep)
    await atom('backup:retention', '*', `保留 ${keep} 份，本轮标记超期 ${trimmed} 份`)

    state.lastRunAt = Date.now()
    await saveState(ctx)
    await closeJob('done')
    return { ok: true, jobId, projects, snapshots, trimmed, keep }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    await atom('backup:run', '*', '', 'fail', error)
    await closeJob('failed', error)
    ctx.logger?.error?.('[gitbackup] G8 编排备份失败: ' + error)
    return { ok: false, jobId, projects, snapshots, trimmed, keep, error }
  }

  /** 6.2（issue#13）：jobClose 失败不得空吞——结构化日志 + I4 entry() 告警。 */
  async function closeJob(status: 'done' | 'failed', error?: string): Promise<void> {
    if (!jobId || !ledger?.jobClose) return
    try { await ledger.jobClose(jobId, { status, ...(error ? { error } : {}) }) }
    catch (e) {
      const detail = 'g8:jobClose 失败（任务可能残留 running）: ' + jobId + ' ' + status + ' → ' + (e instanceof Error ? e.message : String(e))
      console.warn('[gitbackup] ' + detail)
      try { await ledger.entry?.({ actor: 'system', action: 'g8:job-close-failed', target: jobId, detail, source: 'plugin' }) }
      catch { /* 告警不可阻断备份 */ }
    }
  }
}

/** 定时器状态（供 D11 status / 新增的 backup/schedule 路由展示） */
export interface ScheduleInfo {
  lastRunAt: number
  intervalMin: number
  keep: number
  running: boolean
  nextRunAt: number
}

/** 启动调度：定时器跟开机走，错过补跑（间隔由 G16 backupIntervalMin 决定）。
 *  蓝绿待命槽：由调用方（index.ts 的 onActivate）在激活后调用，避免旧槽并发写仓库。
 *  返回 StopHandle；effect 负责清理。 */
export function startScheduler(ctx: Context, opts: { tick?: () => void | Promise<void> } = {}): {
  stop: () => void
  info: () => Promise<ScheduleInfo>
  activate: () => void
} {
  let timer: ReturnType<typeof setInterval> | null = null
  let active = false
  let busy = false

  const tick = async (catchUp: boolean): Promise<void> => {
    if (!active || busy) return
    busy = true
    try {
      await loadState()
      const { intervalMin } = await readSettings(ctx)
      const periodMs = intervalMin * 60 * 1000
      /* 2026-12-10 P0：旧条件 `!catchUp || due` 让定时器每 60s 的 tick(false) 恒跑
       * 全量备份（!catchUp=true），绕过 backupIntervalMin（默认 60 分钟）。
       * 修法：due 只看"距上次成功是否满一个 interval"，不再与 catchUp 绑死；
       * 只有 due 为真才备份。开机 tick(true) 与每 60s tick(false) 走同一口径，
       * 未到期一律跳过 —— backupIntervalMin 真正生效。 */
      const due = Date.now() - state.lastRunAt >= periodMs
      if (due) {
        if (opts.tick) await opts.tick()
        else await runBackup(ctx, { source: 'auto', actor: 'system' })
      }
    } catch (e) {
      ctx.logger?.error?.('[gitbackup] 定时备份 tick 失败: ' + (e instanceof Error ? e.message : String(e)))
    } finally { busy = false }
  }

  const start = (): void => {
    if (timer) return
    // 固定 1 分钟巡检粒度；实际间隔由 G16 backupIntervalMin 在每次 tick 内判定，
    // 管理员改间隔无需重启（下次 tick 即按新值生效）。
    timer = setInterval(() => { void tick(false) }, 60 * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    // 开机立即补跑：上次成功调度距离现在 >= 间隔（或从未跑过）就补一次。
    void tick(true)
  }

  const activate = (): void => {
    active = true
    start()
  }

  return {
    stop: () => { if (timer) { clearInterval(timer); timer = null } },
    activate,
    info: async () => {
      await loadState()
      const { keep, intervalMin } = await readSettings(ctx)
      const nextRunAt = state.lastRunAt > 0 ? state.lastRunAt + intervalMin * 60 * 1000 : Date.now()
      return { lastRunAt: state.lastRunAt, intervalMin, keep, running: timer !== null && active, nextRunAt }
    },
  }
}

/**
 * G8 对 backup:restored 的订阅：按 P1-2 事件解耦，恢复后**不直调 G10**。
 * 这里只登记监听（告知总线"有人在听"）并留 I4 entry 做可观测性；
 * 真正的对账由 G10 自己订阅同一事件触发，二者无横向引用。
 */
export function subscribeRestored(ctx: Context): () => void {
  const bus = reflectGet<EventBusLike>(ctx, 'eventBus')
  if (!bus || typeof bus.subscribe !== 'function') {
    // 兼容：只声明监听，G10 若走 ctx.on 仍能收到 cordis 广播。
    try { bus?.declareEmit?.('backup:restored', PLUGIN, 'J4 恢复完成 → G10 对账') } catch { /* 可选 */ }
    return () => {}
  }
  const off = bus.subscribe('backup:restored', PLUGIN + '-observer', (payload) => {
    const p = (payload ?? {}) as { project?: string; point?: string }
    const ledger = reflectGet<LedgerLike>(ctx, 'ledger')
    void ledger?.entry?.({
      actor: 'system', action: 'backup:restored-observed', target: p.project ?? '*',
      detail: `G8 观测到恢复事件 point=${p.point ?? ''}（对账由 G10 自行订阅处理，G8 不横向调用）`, source: 'plugin',
    }).catch(() => {})
  })
  return () => { try { off() } catch { /* 退订失败不影响卸载 */ } }
}
