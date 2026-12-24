/**
 * I3 索引登记的 10 个蓝图 API（3A §四）+ 四表接线 + I4/I5 集成。
 *
 * 本模块以独立服务 I3IndexApi 承载新 API，不改动 FileIndexService 既有方法
 * （那批方法是 ~10 个消费方的稳定契约，见 privhub-core 的 FileIndexLike）。
 * 两者共享同一份 FileEntry store —— 通过桥接回调注入可操作能力。
 *
 * ## 10 API 一览（3A §四）
 * allocName / register / resolve / dedupCheck / repoint / softDelete /
 * restore / hardDelete / stats / reconcile
 *
 * ## 纪律
 * · 错误一律返回结构化 {ok:false,code,error}，不自行重试（重试归 G 级编排）。
 * · 幂等：register/dedupCheck/softDelete 重复调用返回相同结果，无副作用。
 * · 记账：索引变更处 ctx.ledger.entry（P2-21 插件轨）+ change_log 双写；
 *   长任务（reconcile）用 jobOpen/jobAtom/jobClose。
 * · 事件：变更完成 ctx.events.publish / ctx.eventBus.publish（I5）。
 *
 * @module privhub-svc-fileindex/index-api
 */

import type { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import {
  defaultSnowflake, Snowflake, formatPhysicalName, dayStamp,
  candidateFromSnowflake, claimSlot, parsePhysicalName,
  type FileEntry, type ChangeAction, type FileStatus,
} from './core'
import { I3Tables } from './store'
import { msgOf } from './json-store'

/** 结构化结果（3A §五：错误码 + 人话，不抛给调用方）。 */
export interface ApiResult<T = unknown> {
  ok: boolean
  code?: string
  error?: string
  value?: T
}

const ok = <T>(v: T): ApiResult<T> => ({ ok: true, value: v })
const fail = (code: string, error: string): ApiResult<never> => ({ ok: false, code, error })

/**
 * 从物理名取物理 ID 主体（= `.pool/` 里的文件名，不含扩展名与 `.enc` 后缀）。
 *
 * 与 `register` 旧内联写法一致：先去 `.enc`，再去最后一个扩展名。抽出来是因为
 * 占位行升级要按它匹配 `physicalId`，两处算法一旦分叉就会漏命中。
 */
function physicalIdOf(physicalName: string): string {
  return String(physicalName ?? '').replace(/\.enc$/, '').replace(/\.[^.]+$/, '')
}

/** I4 账本最小面（不 import 实现，避免插件间编译期依赖）。 */
interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string; source?: 'plugin' }): Promise<unknown>
  jobOpen(j: { actor?: string; action: string; target?: string; detail?: string }): Promise<string>
  jobAtom(jobId: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<unknown>
  jobClose(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<unknown>
}

/** I5 事件总线最小面（ctx.events / ctx.eventBus 两家别名）。 */
interface EventsLike {
  publish(type: string, payload: unknown, from?: string): void
}

/** FileIndexService 提供给本模块的最小可操作面（避免循环 import 类类型）。 */
export interface IndexBridge {
  /** 按 id 取。 */
  get(id: string): FileEntry | null
  /** 按 project+虚拟路径取。 */
  getByPath(project: string, virtualPath: string): FileEntry | null
  /** 按内容查重（同项目，排除回收站）。 */
  findByContent(project: string, sha256: string): FileEntry[]
  /** 物理字节引用计数（excludeId：排除待删条目自身）。 */
  refCountOf(physicalId: string, excludeId?: string): number
  /** 解析物理路径（reconcile 用它判断盘上字节是否还在）。 */
  resolvePhysical(e: FileEntry): string | null
  /* 以下为 fileindex 服务为 I3 API 新增的桥方法（前缀避免撞既有方法名）。 */
  bridgeAll(): readonly FileEntry[]
  bridgeHasPhysicalName(name: string): boolean
  bridgeInsert(e: FileEntry): void
  bridgeMutate(id: string, mutate: (e: FileEntry) => void): FileEntry | null
  bridgeDrop(id: string): boolean
}

export interface I3ApiConfig {
  /** 机器号（雪花 ID 10bit）；默认 1。 */
  machineId?: number
  /** 侧车表文件路径覆盖（测试用）。 */
  files?: { seqFile?: string; logFile?: string; volFile?: string; tagFile?: string }
}

export class I3IndexApi {
  readonly tables: I3Tables
  private readonly snowflake: Snowflake
  private readonly ledger: LedgerLike | null
  private readonly events: EventsLike | null

  constructor(
    private readonly ctx: Context,
    private readonly bridge: IndexBridge,
    config: I3ApiConfig = {},
  ) {
    this.tables = new I3Tables(ctx.storage as never, config.files)
    this.snowflake = config.machineId ? new Snowflake(config.machineId) : defaultSnowflake
    this.ledger = ledgerOf(ctx)
    this.events = eventsOf(ctx)
  }

  /** 启动载入四表。 */
  async ready(): Promise<void> { await this.tables.load() }

  /** 立即落盘四表（主表落盘由 FileIndexService.flushNow 统一驱动）。 */
  async flush(): Promise<void> { await this.tables.flush() }

  /* ---------------- I4 记账 + change_log 双写 ---------------- */

  private async record(action: ChangeAction, sf: string, detail: Record<string, unknown>, actor = 'system'): Promise<void> {
    this.tables.appendLog({
      id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      snowflake_id: sf,
      action,
      detail: JSON.stringify(detail),
      occurred_at: Date.now(),
    })
    if (this.ledger) {
      try {
        await this.ledger.entry({ actor, action: 'index:' + action, target: sf, detail: JSON.stringify(detail) })
      } catch { /* 记账失败不影响索引主流程（与 I4 口径：不阻断业务） */ }
    }
  }

  private emit(type: string, payload: unknown): void {
    if (!this.events) return
    try { this.events.publish(type, payload, 'privhub-svc-fileindex') } catch { /* 广播失败不影响主流程 */ }
  }

  /* ========== 1. allocName ========== */

  /**
   * 分配 M 编号名候选（3A §二 · NAMING-01 方案 A）。
   *
   * 规则（新）：发一枚雪花 ID → 从雪花位解出当日候选 candidate → 拼 6 位 base36 M 名 →
   * 冲突检查（files 已存在 + 磁盘占用）→ 命中则**再发一枚雪花 ID**重试（雪花保证不撞号，
   * 冲突只来自外部手工占用/迁移遗留）。不再读 name_seq.last_seq 发号——那是旧 hex3
   * 时代的计数器；last_seq 现仅作审计水位，登记成功时由 register 推进。
   *
   * 为什么不直接「candidate+1」：编号段来自雪花 ID 的 ts/seq（与雪花同源），
   * 自行 +1 会脱离雪花位、跨进程可能撞名；重新发号才是正确口径。
   *
   * @param opts.diskExists 磁盘占用检查回调（可选；卷根/池目录由调用方给）
   */
  allocName(opts: {
    date?: string; ext?: string; isEncrypted?: boolean
    diskExists?: (name: string) => boolean
  } = {}): ApiResult<{ physicalName: string; candidate: number; date: string; snowflake_id: string }> {
    const date = opts.date && /^\d{8}$/.test(opts.date) ? opts.date : dayStamp()
    const ext = String(opts.ext ?? '').replace(/^\.+/, '')
    const used = new Set(this.bridge.bridgeAll().map((e) => e.physical_name ?? e.physicalId ?? '').filter(Boolean))
    /* 理论上雪花 ID 不撞号，重试只为兜住「磁盘上有手工造的同名文件」这类外部占用。
     * 4096 次远超合理冲突量；一旦触顶说明调用方磁盘检查有系统性问题，明确报错。 */
    for (let attempt = 0; attempt < 0x1000; attempt++) {
      const snowflake_id = this.snowflake.next()
      const candidate = candidateFromSnowflake(snowflake_id, date)
      /* 撞槽守卫（与 newPhysicalName 共用）：同毫秒 seq 相差 25 的倍数会产生同一候选，
       * 只靠已登记集合 / 磁盘检查挡不住「尚未登记」的并发领名。 */
      if (!claimSlot(candidate, date)) continue
      const name = formatPhysicalName(date, candidate, ext, opts.isEncrypted === true)
      if (used.has(name)) continue
      if (opts.diskExists?.(name)) continue
      /* 3A §二阶段一：返回同源雪花 ID，由阶段二 register 凭它正式生效，不二次发号。 */
      return ok({ physicalName: name, candidate, date, snowflake_id })
    }
    return fail('E_NO_NAME', '连续 4096 次领名均冲突（雪花 ID 不重复，请检查磁盘占用回调）')
  }

  /* ========== 2. register ========== */

  /**
   * 登记并返回雪花 ID（3A §四 #2）。
   *
   * 幂等：同 md5 + 同物理名的已有记录 → 返回已有 snowflake_id，无副作用。
   * 成功才推进 name_seq.last_seq（P2-35）。发放雪花 ID（先落盘后登记）。
   */
  register(input: {
    physical_name: string
    volume_id: string
    physical_path: string
    original_name: string
    file_ext?: string
    file_type?: string
    mime_type?: string
    size_bytes: number
    md5: string
    is_encrypted?: boolean
    project_id: string
    logical_path: string
    actor?: string
    /** 阶段一 allocName 领出的同源雪花 ID；给出则不再另发一枚，登记成功即正式生效。 */
    snowflake_id?: string
  }): ApiResult<{ snowflake_id: string }> {
    const p = String(input.project_id ?? '').trim()
    const md5 = String(input.md5 ?? '').trim()
    if (p === '' || md5 === '') return fail('E_INVALID', 'project_id 与 md5 必填')

    /* 幂等：同项目同 md5 + 同物理名 → 返回已有 ID。 */
    const dup = this.bridge.bridgeAll().find((e) => e.project === p && e.md5 === md5
      && (e.physical_name ?? e.physicalId) === input.physical_name && !e.trashed)
    if (dup?.snowflake_id) return ok({ snowflake_id: dup.snowflake_id })

    const now = Date.now()
    const ext = String(input.file_ext ?? input.original_name.split('.').pop() ?? '').replace(/^\.+/, '')
    const physicalId = physicalIdOf(input.physical_name)

    /* ── P0-2 幽灵行根修：原地升级 J1 暂存行 ────────────────────────────────
     * `J1.store.write` 领名时会先 `createFile` adopt 一条**占位行**：
     *   virtualPath = `M` / `M.<ext>`，无 snowflake_id、无 md5，physicalId 与本次
     *   落盘的物理名主体同源。旧实现对此视而不见、无条件 `bridgeInsert` 另一行，
     *   于是占位行永远留在索引里 —— 项目根多出 `M.txt` 幽灵行、总览统计翻倍。
     *
     * 这里按 physicalId 命中占位行后**就地补齐**业务元数据：物理名、雪花 ID 都
     * 不变（J1 领名仍是唯一裁决点，六步原子链语义不动），索引里同一文件只有一行。
     * 找不到占位行（G7/G20 等不经 store.write 的登记）则按原逻辑新插一行。 */
    const placeholder = physicalId === '' ? undefined : this.bridge.bridgeAll().find((e) => !e.isDir && !e.snowflake_id && !e.md5
      && e.project === p && !e.trashed && e.physicalId === physicalId
      && /^M(\.[^/]*)?$/.test(e.virtualPath))
    /* 3A §二阶段二：这枚编号取自阶段一同源发号（占位行 candidate_snowflake 或
     * allocName 返回的 snowflake_id），登记成功才正式生效；无候选时才新发号。 */
    const sf = input.snowflake_id || (placeholder as { candidate_snowflake?: string } | undefined)?.candidate_snowflake || this.snowflake.next()
    if (placeholder) {
      this.bridge.bridgeMutate(placeholder.id, (x) => {
        /* id 归一成 `F`<雪花>（与新建行同口径），`get('F'+sf)` / `find()` 两条查法
         * 都能命中同一行；占位行的旧 id 从未对外暴露，替换无兼容负担。 */
        x.id = 'F' + sf
        x.virtualPath = input.logical_path
        x.name = input.original_name
        x.ext = ext
        x.isDir = false
        x.size = Number(input.size_bytes) || 0
        x.mtime = now
        x.physicalId = physicalId
        x.physical_name = input.physical_name
        x.physical_path = input.physical_path
        x.volumeId = input.volume_id
        x.snowflake_id = sf
        delete x.candidate_snowflake
        x.md5 = md5
        x.status = 'normal' as FileStatus
        x.at = now
        if (input.file_type !== undefined) x.file_type = input.file_type
        if (input.mime_type !== undefined) x.mime_type = input.mime_type
        if (!Array.isArray(x.tags)) x.tags = []
      })
      const parsedP = parsePhysicalName(input.physical_name)
      if (parsedP) this.tables.advanceSeq(parsedP.date, parsedP.candidate)
      void this.record('register', sf, {
        physical_name: input.physical_name, project_id: p, md5, size_bytes: input.size_bytes, upgraded: true,
      }, input.actor)
      this.emit('file:uploaded', { snowflake_id: sf, project_id: p, physical_name: input.physical_name })
      return ok({ snowflake_id: sf })
    }

    const entry: FileEntry = {
      id: 'F' + sf,
      project: p,
      virtualPath: input.logical_path,
      name: input.original_name,
      ext,
      isDir: false,
      size: Number(input.size_bytes) || 0,
      mtime: now,
      physicalId,
      physical_name: input.physical_name,
      source: 'pool',
      volumeId: input.volume_id,
      createdAt: now,
      at: now,
      aliases: [],
      snowflake_id: sf,
      md5,
      file_type: input.file_type,
      mime_type: input.mime_type,
      status: 'normal' as FileStatus,
      tags: [],
    }
    this.bridge.bridgeInsert(entry)

    /* 登记成功才推进 name_seq（P2-35）。新格式下 last_seq 仅作审计水位，
     * 不再驱动分配（分配已改由雪花 ID 发号）；解析兼容旧 hex3 与新 base36 6。 */
    const parsed = parsePhysicalName(input.physical_name)
    if (parsed) this.tables.advanceSeq(parsed.date, parsed.candidate)

    void this.record('register', sf, {
      physical_name: input.physical_name, project_id: p, md5, size_bytes: input.size_bytes,
    }, input.actor)
    this.emit('file:uploaded', { snowflake_id: sf, project_id: p, physical_name: input.physical_name })
    return ok({ snowflake_id: sf })
  }

  /* ========== 3. resolve ========== */

  /** 解析雪花 ID 或物理名 → 卷 + 物理路径（3A §四 #3）。 */
  resolve(input: { snowflake_id?: string; physical_name?: string }): ApiResult<{
    snowflake_id: string; volume_id: string | null; physical_path: string | null
  }> {
    const e = this.find(input)
    if (!e) return fail('E_NOT_FOUND', '文件不存在')
    if (e.status === 'dangling') return fail('E_DANGLING', '文件丢失（索引有条目但盘上无字节）')
    if (e.trashed) return fail('E_DELETED', '文件已在回收站')
    return ok({
      snowflake_id: e.snowflake_id ?? e.id,
      volume_id: e.volumeId ?? null,
      physical_path: e.physical_path ?? this.bridge.resolvePhysical(e),
    })
  }

  /* ========== 4. dedupCheck ========== */

  /**
   * 查重（3A §四 #4 + P2-15 project 维度）。
   * 只在同项目内查重才幂等；跨项目不提示（信息泄漏）。
   */
  dedupCheck(input: { md5: string; project_id: string }): ApiResult<Array<{
    snowflake_id: string; logical_path: string; size_bytes: number
  }>> {
    const p = String(input.project_id ?? '').trim()
    const md5 = String(input.md5 ?? '').trim()
    if (p === '' || md5 === '') return ok([])
    const hits = this.bridge.bridgeAll()
      .filter((e) => e.project === p && e.md5 === md5 && !e.trashed && e.status !== 'dangling')
      .map((e) => ({ snowflake_id: e.snowflake_id ?? e.id, logical_path: e.virtualPath, size_bytes: e.size }))
    return ok(hits)
  }

  /* ========== 5. repoint ========== */

  /** 改指向：雪花 ID 不变，改卷 + 新物理名（3A §四 #5）。新名已被占 → 失败让调用方换名重试。 */
  repoint(input: { snowflake_id: string; volume_id: string; physical_name: string; actor?: string }): ApiResult<{ ok: true }> {
    const e = this.find({ snowflake_id: input.snowflake_id })
    if (!e) return fail('E_NOT_FOUND', '文件不存在')
    const taken = this.bridge.bridgeAll().some((x) => x !== e && (x.physical_name ?? x.physicalId) === input.physical_name)
    if (taken) return fail('E_NAME_TAKEN', '新物理名已被占用，请换名重试')
    const before = { volume_id: e.volumeId, physical_name: e.physical_name ?? e.physicalId }
    this.bridge.bridgeMutate(e.id, (x) => {
      /* 空串 = 默认卷（与 createFile「默认卷留空」口径一致）：写空串会让
       * `(e.volumeId ?? null) === null` 的默认卷判据失效（storeinfo/entries 按卷
       * 过滤时该条目会凭空消失，实测）。默认卷一律 delete 该列。 */
      if (input.volume_id === '') delete x.volumeId
      else x.volumeId = input.volume_id
      x.physical_name = input.physical_name
      x.physical_path = input.physical_name
      x.physicalId = physicalIdOf(input.physical_name)
      /* 2026-12-10 P0 暗门 D2 配套：改指向时同步字节形态真值。
       * 新物理名带 .enc = 盘上是 PHENC1 密文；否则明文。不清这个标记，
       * 解密迁移后 repoint 完索引仍显示 encrypted=true（186 漂移文件误判 dangling），
       * 且下次 files.save 又按旧标记把明文重新加密。 */
      if (/\.enc$/i.test(input.physical_name)) x.encrypted = true
      else delete x.encrypted
      x.at = Date.now()
    })
    void this.record('repoint', e.snowflake_id ?? e.id, { before, after: { volume_id: input.volume_id, physical_name: input.physical_name } }, input.actor)
    /* P0-2 幽灵行根修（save 路径）：`J1.store.write` 为新版本领名时同样会 adopt 一条
     * 占位行（virtualPath=`M.<ext>`、无 snowflake_id）。本行 repoint 之后旧条目已指向
     * 新物理名，占位行就是多余的「同一物理字节的第二行」——不清掉，每次保存都会在
     * 项目根留下一个 `M.<ext>` 幽灵条目。只摘占位行，不动任何有雪花 ID 的真实条目。 */
    const newPhysicalId = physicalIdOf(input.physical_name)
    for (const x of this.bridge.bridgeAll().slice()) {
      if (x === e || x.isDir || x.snowflake_id || x.md5) continue
      if (x.project !== e.project || x.trashed) continue
      if (x.physicalId !== newPhysicalId) continue
      if (!/^M(\.[^/]*)?$/.test(x.virtualPath)) continue
      this.bridge.bridgeDrop(x.id)
    }
    this.emit('file:moved', { snowflake_id: e.snowflake_id, volume_id: input.volume_id })
    return ok({ ok: true })
  }

  /* ========== 6. softDelete ========== */

  /** 软删（3A §四 #6）：status→deleted-pending + trashed=true + deleted_at；幂等。
   *  根因6b：旧实现只写 status，没设 trashed —— listTrash 只筛 trashed、listDir 只跳
   *  trashed，于是软删文件既不进回收站也不从列表消失（目录走 moveToTrash 旧路径正常）。
   *  这里补上 trashed 三件套，与 trashEntry（文件软删外的另一条路径）语义对齐。 */
  softDelete(input: { snowflake_id: string; actor?: string }): ApiResult<{ ok: true }> {
    const e = this.find({ snowflake_id: input.snowflake_id })
    if (!e) return fail('E_NOT_FOUND', '文件不存在')
    if (e.status === 'deleted-pending' || e.trashed) return ok({ ok: true }) // 幂等
    const now = Date.now()
    const actor = String(input.actor ?? '').trim() || 'system'
    this.bridge.bridgeMutate(e.id, (x) => {
      x.status = 'deleted-pending' as FileStatus
      x.trashed = true
      x.trashedAt = now
      x.trashedFrom = x.virtualPath
      x.trashedBy = actor
      x.deleted_at = now
      x.at = now
    })
    /* logical_path 保留不覆盖（回收站原地址来源）。 */
    void this.record('soft-delete', e.snowflake_id ?? e.id, { deleted_at: now, logical_path: e.virtualPath, trashed: true }, input.actor)
    this.emit('file:deleted', { snowflake_id: e.snowflake_id, logical_path: e.virtualPath, trashed: true })
    return ok({ ok: true })
  }

  /* ========== 7. restore ========== */

  /** 恢复（3A §四 #7）：同名冲突拒绝（返回冲突详情），否则 status→normal + 清 trashed/deleted_at。
   *  根因6b：softDelete 设了 trashed=true，restore 必须对称清掉，否则条目恢复后仍被
   *  listDir 跳过、listTrash 仍显示为回收站条目。 */
  restore(input: { snowflake_id: string; actor?: string }): ApiResult<{ ok: true }> {
    const e = this.find({ snowflake_id: input.snowflake_id })
    if (!e) return fail('E_NOT_FOUND', '文件不存在')
    if (e.status !== 'deleted-pending' && !e.trashed) return ok({ ok: true }) // 已是 normal，幂等
    const clash = this.bridge.bridgeAll().find((x) => x !== e && x.project === e.project
      && x.virtualPath === e.virtualPath && !x.trashed && x.status !== 'deleted-pending')
    if (clash) return fail('E_NAME_CONFLICT', '同名冲突：目标位置已有文件，请先改名')
    this.bridge.bridgeMutate(e.id, (x) => {
      x.status = 'normal' as FileStatus
      delete x.trashed
      delete x.trashedAt
      delete x.trashedFrom
      delete x.trashedBy
      delete x.deleted_at
      x.at = Date.now()
    })
    void this.record('restore', e.snowflake_id ?? e.id, { logical_path: e.virtualPath }, input.actor)
    this.emit('file:written', { snowflake_id: e.snowflake_id, logical_path: e.virtualPath })
    return ok({ ok: true })
  }

  /* ========== 8. hardDelete ========== */

  /** 彻底删除（3A §四 #8）：字节仍被其它真实文件引用 → 拒绝，必须先 J1 删字节。
   *  排除待删条目自身（excludeId=e.id），且 refCountOf 已忽略 J1 暂存行——
   *  单文件彻底删除时真实引用数为 0，不再被"暂存行 + 自身"误判为 E_BYTES_IN_USE。 */
  hardDelete(input: { snowflake_id: string; actor?: string }): ApiResult<{ ok: true }> {
    const e = this.find({ snowflake_id: input.snowflake_id })
    if (!e) return fail('E_NOT_FOUND', '文件不存在')
    if (e.physicalId && this.bridge.refCountOf(e.physicalId, e.id) > 0) {
      return fail('E_BYTES_IN_USE', '字节仍被其它索引引用，不能彻底删除')
    }
    const sf = e.snowflake_id ?? e.id
    void this.record('hard-delete', sf, { logical_path: e.virtualPath, physical_name: e.physical_name ?? e.physicalId }, input.actor)
    this.bridge.bridgeDrop(e.id)
    this.emit('file:deleted', { snowflake_id: sf, hard: true })
    return ok({ ok: true })
  }

  /* ========== 9. stats ========== */

  /** 统计（3A §四 #9）：数量/容量/类型分布，project_id 空=全库。 */
  stats(input: { project_id?: string } = {}): ApiResult<{
    count: number; bytes: number; by_type: Record<string, number>
  }> {
    const p = input.project_id?.trim()
    const rows = this.bridge.bridgeAll().filter((e) => !e.isDir && !e.trashed && (!p || e.project === p))
    const byType: Record<string, number> = {}
    let bytes = 0
    for (const e of rows) {
      bytes += e.size || 0
      const t = e.file_type || e.ext || 'other'
      byType[t] = (byType[t] ?? 0) + 1
    }
    return ok({ count: rows.length, bytes, by_type: byType })
  }

  /* ========== 10. reconcile ========== */

  /**
   * 对账（3A §四 #10）：盘有索引无=orphan / 索引有盘无=dangling / MD5 不符=corrupt。
   * 大库耗时 → 开 I4 总记录 + 每个差异记 atom，异步不阻塞。
   */
  async reconcile(input: {
    volume_id?: string
    diskList?: Array<{ physical_name: string; md5?: string }>
    actor?: string
  } = {}): Promise<ApiResult<{
    orphan: string[]; dangling: string[]; corrupt: string[]; job_id: string
  }>> {
    const actor = input.actor ?? 'system'
    const jobId = this.ledger
      ? await this.ledger.jobOpen({ actor, action: 'index:reconcile', target: input.volume_id ?? 'all' })
      : 'local-' + Date.now()
    const orphan: string[] = []
    const dangling: string[] = []
    const corrupt: string[] = []

    try {
      const disk = new Map((input.diskList ?? []).map((d) => [d.physical_name, d.md5]))
      const seen = new Set<string>()
      for (const e of this.bridge.bridgeAll()) {
        if (e.isDir || e.trashed) continue
        if (input.volume_id && e.volumeId !== input.volume_id) continue
        const name = e.physical_name ?? e.physicalId
        if (!name) continue
        seen.add(name)
        const physical = this.bridge.resolvePhysical(e)
        const onDisk = input.diskList ? disk.has(name) : (physical ? existsSync(physical) : false)
        if (!onDisk) {
          dangling.push(e.snowflake_id ?? e.id)
          if (this.ledger) await this.ledger.jobAtom(jobId, { action: 'dangling', target: e.snowflake_id ?? e.id, status: 'ok' })
          continue
        }
        if (input.diskList && e.md5 && disk.get(name) && disk.get(name) !== e.md5) {
          corrupt.push(e.snowflake_id ?? e.id)
          if (this.ledger) await this.ledger.jobAtom(jobId, { action: 'corrupt', target: e.snowflake_id ?? e.id, status: 'fail', error: 'MD5 不符' })
        }
      }
      for (const name of disk.keys()) {
        if (!seen.has(name)) {
          orphan.push(name)
          if (this.ledger) await this.ledger.jobAtom(jobId, { action: 'orphan', target: name, status: 'ok' })
        }
      }
      if (this.ledger) await this.ledger.jobClose(jobId, { status: 'done' })
      this.emit('job:closed', { job_id: jobId, action: 'index:reconcile' })
      return ok({ orphan, dangling, corrupt, job_id: jobId })
    } catch (e) {
      if (this.ledger) await this.ledger.jobClose(jobId, { status: 'failed', error: msgOf(e) }).catch(() => {})
      return fail('E_RECONCILE', '对账失败：' + msgOf(e))
    }
  }

  /* ---------------- 标签（meta 并入 files 元数据） ---------------- */

  getTags(snowflakeId: string): string[] { return this.tables.getTags(snowflakeId) }
  setTags(snowflakeId: string, tags: string[], actor?: string): void {
    this.tables.setTags(snowflakeId, tags)
    const e = this.find({ snowflake_id: snowflakeId })
    if (e) this.bridge.bridgeMutate(e.id, (x) => { x.tags = [...tags]; x.at = Date.now() })
    void this.record('rename', snowflakeId, { tags }, actor)
    this.emit('meta:changed', { snowflake_id: snowflakeId, tags })
  }

  /* ---------------- 工具 ---------------- */

  private find(input: { snowflake_id?: string; physical_name?: string }): FileEntry | null {
    if (input.snowflake_id) {
      const raw = input.snowflake_id
      const bySf = this.bridge.bridgeAll().find((e) => e.snowflake_id === raw || e.snowflake_id === 'F' + raw)
      if (bySf) return bySf
      /* ID 口径（根因 6）：byId 的键是 `F`<snowflake>（core.ts newFileId），而
       * I3.resolve 返回的 snowflake_id 无 F 前缀；老条目甚至没有 snowflake_id 字段。
       * 两种格式都试，保证 g1/read?id=F<id> 与 id=<无F> 都能命中同一条目。 */
      return this.bridge.get(raw) ?? this.bridge.get(raw.startsWith('F') ? raw.slice(1) : 'F' + raw)
    }
    if (input.physical_name) {
      return this.bridge.bridgeAll().find((e) => (e.physical_name ?? e.physicalId) === input.physical_name) ?? null
    }
    return null
  }
}

/* ---------------- 外部服务获取（最小形状，零 import 实现） ---------------- */

function ledgerOf(ctx: Context): LedgerLike | null {
  /* cordis：未 inject 的服务「取值即抛」⇒ 走 reflect 惰性探测（与 volumesOrNull 同款）。 */
  const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
  return (r?.get?.('ledger', false) ?? r?.get?.('audit', false) ?? null) as LedgerLike | null
}

function eventsOf(ctx: Context): EventsLike | null {
  const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
  return (r?.get?.('events', false) ?? r?.get?.('eventBus', false) ?? null) as EventsLike | null
}
