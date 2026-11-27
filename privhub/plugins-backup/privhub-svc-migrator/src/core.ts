/**
 * 物理迁移器的**纯逻辑**（不认识 ctx，可复用/可测）
 *
 * 职责一句话：为「把文件字节真正物理搬迁到新卷」提供进度账本与待清理账本的
 * 落盘形状 —— 账本是跨进程状态（进程重启后能续、能查、能恢复），形状裁决
 * 与 fileindex/core.ts 的 normalizeStore 同一套宽容口径：损坏行丢弃，绝不
 * 因为账本坏了挡住迁移本身。
 *
 * ## 两个账本
 *
 * 1. **进度账本**（progress）：迁移是长任务。状态必须落盘，进程重启后
 *    `GET /migrator/status` 还能回答「上一轮跑到哪、哪些文件切了」，且
 *    `resume` 只重做「复制完成但索引还没切」的那一小段（幂等续跑）。
 * 2. **待清理账本**（pending-deletion）：A 项链路的原则是「默认不删源」。
 *    本迁移器切完一个文件的索引后，旧卷上的源字节**原地不动**，在这里登记
 *    一行「待清理」；观察期（默认 7 天）满且运维显式确认才删。
 *
 * @module privhub-svc-migrator/core
 */

/** 一个文件的迁移进度。 */
export interface MigrateItem {
  /** 稳定文件 ID（fileindex 条目 id）。 */
  id: string
  /** 虚拟路径（项目内相对路径），只展示用。 */
  virtualPath: string
  /** 项目名。 */
  project: string
  /** 状态：待处理 / 复制完成（待切换）/ 已切换 / 失败 / 跳过。 */
  state: 'pending' | 'copied' | 'switched' | 'failed' | 'skipped'
  /** 失败原因（state=failed 时有值）。 */
  error?: string
  /** 源卷 id（null=默认卷）。 */
  fromVolume: string | null
  /** 目标卷 id（null=默认卷）。 */
  toVolume: string | null
  /** 完成切换的时刻（epoch 毫秒）。 */
  switchedAt?: number
  /** 复制完成、尚未切换的时刻（断点续跑的判定依据）。 */
  copiedAt?: number
  /**
   * 磁盘字节校验哈希（sha256，state='copied' 时有值）。
   *
   * 为什么断点续跑需要它：续跑时**不再回读源盘**（老盘坏道，多读一次多一分
   * 风险），只重算目标 .pool 字节的哈希与它比对——一致才切索引。
   * 注意这是**盘上字节**的哈希（keep 形态下源/目标逐字节相同），与条目的
   * `sha256`（明文内容指纹，查重用）不是一个东西。
   */
  verifySha?: string
}

/** 一次迁移运行（长任务）的落盘形状。 */
export interface MigrateRun {
  /** 运行 ID（`M` + 时间戳36进制 + 4 位36进制）。 */
  runId: string
  /** 目标卷 id（null=默认卷）。 */
  targetVolumeId: string | null
  /** 目标卷展示名（只展示用）。 */
  targetLabel: string
  /** 源卷 id（null=默认卷）——只读闸门与审计展示用。 */
  sourceVolumeId: string | null
  /** 迁移形态（规格书 v2 §二）：keep=原样 / decrypt=解密成明文 / encrypt=加密成密文。 */
  mode: 'keep' | 'decrypt' | 'encrypt'
  /** 候选总数。 */
  total: number
  /** 状态：running / done / failed（整批未启动，如密钥预检失败）。 */
  phase: 'running' | 'done' | 'failed'
  /** startedAt / finishedAt（epoch 毫秒）。 */
  startedAt: number
  finishedAt: number
  /** 逐文件进度（按候选顺序；不截断——它是断点续跑的依据）。 */
  items: MigrateItem[]
  /** 失败清单（state=failed 的摘要，同 items 里的行）。 */
  failedList: Array<{ id: string; virtualPath: string; error: string }>
  /** 起始游标：续跑从第一个非终态项开始（items 里隐含，这里只是冗余展示）。 */
  note?: string
}

/** 待清理账本的一行。 */
export interface PendingDeletion {
  /** 稳定文件 ID。 */
  id: string
  /** 项目名。 */
  project: string
  /** 虚拟路径（展示用）。 */
  virtualPath: string
  /** 旧卷上的物理字节绝对路径。 */
  physicalPath: string
  /** 原所在卷 id（null=默认卷）。 */
  volumeId: string | null
  /** 登记时刻（epoch 毫秒）＝ 观察期起点。 */
  markedAt: number
  /** 观察期（毫秒；账本行固化当时的配置，改配置不影响历史行）。 */
  observeMs: number
  /** 0 字节 / 密文形态快照（删除前人工核对用，只展示）。 */
  bytes: number
  encrypted: boolean
}

/** 两个账本的落盘形状（同一文件，version 1）。 */
export interface MigratorStore {
  version: number
  /** 最近一次运行（含历史终态；新运行覆盖它——完整历史走审计）。 */
  lastRun: MigrateRun | null
  /** 待清理账本（只追加 + 显式删行）。 */
  pendingDeletions: PendingDeletion[]
}

export const STORE_VERSION = 1
/** 落盘文件名（相对 `<dataRoot>/data`）。 */
export const STORE_FILE = 'migrator-state.json'
/** 默认观察期：7 天（主人验收口径）。 */
export const DEFAULT_OBSERVE_MS = 7 * 24 * 60 * 60 * 1000
/** 待清理账本行数上限（超出按 markedAt 淘汰最旧——账本是可重建的运维数据）。 */
export const MAX_PENDING = 20000

/** 运行 ID：时间戳36进制 + 4 位36进制计数器（与 core.newFileId 同策略，前缀 M）。 */
let runSeq = Math.floor(Math.random() * 36 ** 4)
export function newRunId(): string {
  const t = Date.now().toString(36)
  const r = (runSeq++ % 36 ** 4).toString(36).padStart(4, '0')
  return 'M' + t + r
}

/**
 * 账本读入时的形状裁决（宽容口径，照 fileindex normalizeStore 同一套理由）：
 * 非法行丢弃、字段缺失给默认值，绝不抛错——账本坏了不该让迁移功能起不来。
 */
export function normalizeStore(raw: unknown): MigratorStore {
  const src = (raw ?? {}) as Record<string, unknown>
  const out: MigratorStore = { version: STORE_VERSION, lastRun: null, pendingDeletions: [] }

  /* ---- lastRun ---- */
  const lr = src.lastRun as Record<string, unknown> | null | undefined
  if (lr && typeof lr === 'object' && typeof lr.runId === 'string' && lr.runId !== '') {
    const rawItems = Array.isArray(lr.items) ? lr.items : []
    const items: MigrateItem[] = []
    for (const it of rawItems) {
      const o = it as Record<string, unknown>
      if (typeof o?.id !== 'string' || o.id === '') continue
      const st = o.state
      const state: MigrateItem['state'] =
        st === 'copied' || st === 'switched' || st === 'failed' || st === 'skipped' ? st : 'pending'
      const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
      items.push({
        id: o.id,
        virtualPath: typeof o.virtualPath === 'string' ? o.virtualPath : '',
        project: typeof o.project === 'string' ? o.project : '',
        state,
        ...(typeof o.error === 'string' && o.error !== '' ? { error: o.error } : {}),
        fromVolume: o.fromVolume == null ? null : String(o.fromVolume),
        toVolume: o.toVolume == null ? null : String(o.toVolume),
        ...(typeof o.switchedAt === 'number' ? { switchedAt: o.switchedAt } : {}),
        ...(typeof o.copiedAt === 'number' ? { copiedAt: o.copiedAt } : {}),
        ...(typeof o.verifySha === 'string' && o.verifySha !== '' ? { verifySha: o.verifySha } : {}),
      })
    }
    const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
    out.lastRun = {
      runId: lr.runId,
      targetVolumeId: lr.targetVolumeId == null ? null : String(lr.targetVolumeId),
      targetLabel: typeof lr.targetLabel === 'string' ? lr.targetLabel : '',
      sourceVolumeId: lr.sourceVolumeId == null ? null : String(lr.sourceVolumeId),
      mode: lr.mode === 'decrypt' || lr.mode === 'encrypt' ? lr.mode : 'keep',
      total: num(lr.total, items.length),
      phase: lr.phase === 'failed' ? 'failed' : lr.phase === 'done' ? 'done' : 'running',
      startedAt: num(lr.startedAt, 0),
      finishedAt: num(lr.finishedAt, 0),
      items,
      failedList: Array.isArray(lr.failedList)
        ? (lr.failedList as unknown[]).filter((f): f is { id: string; virtualPath: string; error: string } => {
            const o = f as Record<string, unknown>
            return !!o && typeof o.id === 'string' && typeof o.error === 'string'
          })
        : [],
    }
  }

  /* ---- pendingDeletions ---- */
  const pd = Array.isArray(src.pendingDeletions) ? src.pendingDeletions : []
  for (const it of pd) {
    const o = it as Record<string, unknown>
    if (!o || typeof o.id !== 'string' || o.id === '') continue
    if (typeof o.physicalPath !== 'string' || o.physicalPath === '') continue
    out.pendingDeletions.push({
      id: o.id,
      project: typeof o.project === 'string' ? o.project : '',
      virtualPath: typeof o.virtualPath === 'string' ? o.virtualPath : '',
      physicalPath: o.physicalPath,
      volumeId: o.volumeId == null ? null : String(o.volumeId),
      markedAt: typeof o.markedAt === 'number' && Number.isFinite(o.markedAt) ? o.markedAt : Date.now(),
      observeMs: typeof o.observeMs === 'number' && Number.isFinite(o.observeMs) && o.observeMs >= 0
        ? o.observeMs
        : DEFAULT_OBSERVE_MS,
      bytes: typeof o.bytes === 'number' && Number.isFinite(o.bytes) ? o.bytes : 0,
      encrypted: o.encrypted === true,
    })
  }
  return out
}

/** 某行待清理是否已过观察期。 */
export function isExpired(row: PendingDeletion, now = Date.now()): boolean {
  return now - row.markedAt >= row.observeMs
}

/** 「能续跑」的运行判定：phase=running 且还有非终态项。 */
export function resumableRun(run: MigrateRun | null): boolean {
  return !!run && run.phase === 'running' && run.items.some((i) => i.state === 'pending' || i.state === 'copied')
}
