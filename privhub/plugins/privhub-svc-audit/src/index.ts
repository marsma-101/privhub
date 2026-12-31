/**
 * PrivHub I4 日志账本（privhub-svc-audit，蓝图 v2 I4 / 分册二 I4 节 / 修订批次1 P2-21）
 *
 * append-only 唯一真相：只追加不删改；改账=写更正条；查账行为本身记账。
 *
 * 数据契约（蓝图 I4）：entries（请求级/动作级流水）+ jobs（总记录）+ atoms（原子步骤）
 * + archive（归档，同结构只读，按年-月分文件）。
 *   - entries  ：data/audit.jsonl（沿用老文件，既有数据无缝兼容）
 *   - jobs     ：data/ledger/jobs.jsonl（事件流：job-open / job-close）
 *   - atoms    ：data/ledger/atoms.jsonl（事件流：atom）
 *   - archive  ：data/ledger/archive/{entries|jobs|atoms}-YYYY-MM.jsonl（只读）
 * jobs/atoms 采用事件流而非可变行：终态由「追加 job-close 条」表达，天然 append-only。
 *
 * API 清单（分册二 I4 节，服务接口挂 ctx.ledger，兼容别名 ctx.audit）：
 *   ledger.entry(...)            请求级/动作级流水（双轨：source=middleware|plugin）
 *   ledger.jobOpen(...)          开总记录 → jobId
 *   ledger.jobAtom(jobId, atom)  业务原子显式记账（P2-21 第二轨）
 *   ledger.jobClose(jobId, st)   终态（done/failed/cancelled）；重复终态拒绝
 *   ledger.progress(jobId)       任务进度/原子状态（G13 消费）
 *   ledger.listIncomplete()      未完成任务清单（未完成任务永不归档的前提）
 *   ledger.replayPlan(jobId)     失败任务的重放计划（按 atoms 推导）
 *   ledger.query(filter)         admin 直查数据接口（HTTP 面 /privhub/api/ledger/query）
 * HTTP 查询面（原 privhub-admin-audit 全部并入本插件，一个 I4 出全 API）：
 *   GET /privhub/api/audit          面板查询（兼容旧路径）
 *   GET /privhub/api/audit/export   CSV 导出
 *   GET /privhub/api/audit/recent   实时环形窗口（面板轮询，不记账）
 *   GET /privhub/api/audit/stats    完整性诊断
 *   GET /privhub/api/ledger/query   蓝图新路径（查账行为本身记账）
 *
 * 归档：双重条件（任务终态 + 超保留期）→ archive；未完成任务永不归档。
 *
 * ── 可靠性加固 D1/D2/D3（2026-09-05「446MB 事故」防复发，原样保留）────────
 *  D1 迁移竞态：明文 JSONL → 加密块的惰性迁移按【文件】单飞 Promise 串行化；
 *     魔数按字节比对；迁移前校验内容确为 JSONL，否则拒绝迁移并报错；
 *     迁移与清理均走原子替换并留备份。
 *  D2 保留策略失效：按【写入计数】触发清理 + 定时器兜底双通道（原墙钟取模命中率 0.5%）。
 *  D3 非原子写：整文件重写统一 writeFile(tmp) + rename，替换前保留 .bak。
 *
 * 调用纪律：除叶子模块 `privhub-core/src/roles`（角色判定单一来源，零 IO）外，
 * 无对 privhub-core / 其他插件的相对 import；核身走 I1（ctx.privhubAuth），
 * 加密块走底座 storage（结构化最小契约，运行期注入、编译期形状断言）。
 *
 * @module privhub-svc-audit
 */

import { appendFile, readFile, writeFile, mkdir, rename, open, copyFile, rm, stat } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/* ============ 数据契约 ============ */

/** 一条审计流水（entries）。老字段 id/at/user/action/target/detail 与旧库完全兼容。 */
export interface AuditEntry {
  id: string
  /** epoch 毫秒时间戳 */
  at: number
  /** 操作者用户名 */
  user: string
  /** 操作类型 */
  action: string
  /** 目标文件/项目路径（可选） */
  target?: string
  /** 补充说明（可选） */
  detail?: string
  /** P2-21 记账双轨：middleware=底座中间件请求级进账；plugin=业务显式记账。缺省=plugin。 */
  source?: 'middleware' | 'plugin'
  /** 更正条指向的原条目 id（append-only：改账只写更正条，绝不删改原条） */
  refId?: string
  /** 条目种类：entry=正常流水；correction=更正条。缺省=entry。 */
  kind?: 'entry' | 'correction'
}

/** jobs 事件：开总记录。 */
export interface JobOpenEvent {
  id: string
  at: number
  kind: 'job-open'
  jobId: string
  actor: string
  action: string
  target?: string
  detail?: string
}

/** jobs 事件：终态。终态唯一：已终态的任务再收 close 一律拒绝（append-only 纪律）。 */
export interface JobCloseEvent {
  id: string
  at: number
  kind: 'job-close'
  jobId: string
  status: 'done' | 'failed' | 'cancelled'
  error?: string
}

/** atoms 事件：业务原子步骤（P2-21 第二轨，由插件显式调用）。 */
export interface AtomEvent {
  id: string
  at: number
  kind: 'atom'
  jobId: string
  action: string
  target?: string
  detail?: string
  status: 'ok' | 'fail'
  error?: string
}

/** 查询过滤条件（全部可选，命中即包含）。 */
export interface AuditFilter {
  user?: string
  action?: string
  /** 时间范围（epoch 毫秒，含端点） */
  from?: number
  to?: number
  limit?: number
}

/* ============ 底座服务形状（结构化最小契约，不 import 其它插件实现） ============ */

/** 底座 storage：透明加解密 + 审计块格式（与 svc-storage 的既有契约一致）。 */
interface LedgerStorageLike {
  readText(file: string): Promise<string>
  writeText(file: string, data: string): Promise<void>
  /** 加密追加块（PHAUD1 格式），调用方 append 到文件末尾。 */
  auditEncryptBlock(plain: string): Promise<Buffer>
  /** 逐块解析 + 完整性统计（446MB 事故教训：坏块必须可见）。 */
  auditScan(file: string): Promise<{
    lines: string[]
    totalBlocks: number
    okBlocks: number
    badBlocks: number
    trailingBytes: number
    encrypted: boolean
  }>
  /** 只读块头统计（不解密；可选——旧底座没有这个方法时调用方自动回退到 auditScan）。 */
  auditBlockStats?(file: string): Promise<{
    totalBlocks: number
    okBlocks: number
    badBlocks: number
    trailingBytes: number
    encrypted: boolean
    size: number
  }>
}

/** I1 核身（ctx.privhubAuth）最小面。 */
interface AuthLike {
  requireUser(req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null
}

/** 底座 webServer（exact 路由注册，auth 同款形状）。 */
interface WebServerLike {
  register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): void
}

/* ============ 配置 ============ */

export interface Config {
  /** entries JSONL 文件路径；留空则按数据根（PRIVHUB_DATA_ROOT，缺省回退 PRIVHUB_ROOT）定位 data/audit.jsonl */
  file: string
  /** 保留天数，默认 60；超过后终态数据归档、流水清理 */
  retentionDays: number
}

export const Config: z<Config> = z.object({
  file: z.string().default(''),
  retentionDays: z.number().default(60),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** I4 日志账本（蓝图名）。与 ctx.audit 为同一实例。 */
    ledger: LedgerService
    /** 兼容别名：既有插件 inject 'audit' 继续可用。 */
    audit: LedgerService
  }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()

/** 加密块魔数：'PHAUD1' + 2 个 NUL，共 8 字节（与 svc-storage 写入格式一致）。 */
const MAGIC = Buffer.from('PHAUD1\u0000\u0000', 'latin1')

/** role 三档 rank（取 core 单一来源；叶子模块，零 IO）。 */
import { roleAtLeast } from '../../privhub-core/src/roles'

/** 本地 JSON 响应（原 privhub-core 版的安全响应头口径照抄，不 import）。 */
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

function newId(prefix: string): string {
  return prefix + Date.now().toString(36) + '_' + randomBytes(4).toString('hex')
}

/* ============ B1（2026-12-09 提速）：账本内存索引 ============ */

/**
 * 单个任务的折叠状态（jobs 事件流 + atoms 聚合）。
 *
 * 设计要点（决定内存占用）：
 *   - **只为「未完成任务」保留 atoms 明细**；已完成任务只留聚合计数（ok/failed/total）。
 *     实测生产账本 265,452 条原子里 98.8% 属于 backup:run 且已收口 —— 若全量留明细
 *     会占上百 MB，而它们永远不会再被看板读到。
 *   - `atoms` 为 undefined 表示「明细未保留」，此时 total/ok/failed 仍是准的
 *     （增量维护时累加），只是拿不到逐条步骤。
 */
interface LedgerJobEntry {
  jobId: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  open: JobOpenEvent
  close?: JobCloseEvent
  total: number
  ok: number
  failed: number
  /** 仅未完成任务保留（收口后丢弃明细，只留计数） */
  atoms?: AtomEvent[]
}

/**
 * 账本内存索引。
 *
 * 为什么需要：旧实现 `progress()` / `listIncomplete()` / `stats()` 每次都把
 * 68 MB 的 atoms.jsonl **整本解密 + JSON.parse**（实测 7,467 ms），而状态看板
 * 一次要调 20 次 progress（20 × 7.5 s ≈ 150 s），这就是「状态看板卡两分钟」。
 * 更隐蔽的是 `jobAtom()` 每次都先 `jobState()` → 整本解 jobs.jsonl（257 ms），
 * 于是每一次上传/保存都在交这笔隐形税（备份一轮约 49 个原子 ≈ 12.6 秒）。
 *
 * 一致性纪律（B1 验收的核心）：
 *   ① **写失败不更新索引**：所有增量更新都放在 appendLine 成功之后；
 *   ② **归档/重写后失效重建**：pruneNow 改写文件后调 invalidate()；
 *   ③ **切版本丢弃重建**：reload() 清空，待命槽不带旧索引切流（main.ts 已接）。
 */
interface LedgerIndex {
  jobs: Map<string, LedgerJobEntry>
}

/* ============ I4 日志账本 Service ============ */

export class LedgerService extends Service {
  private readonly st: LedgerStorageLike
  /** entries 文件（沿用 data/audit.jsonl，既有数据无缝兼容） */
  private readonly entriesFile: string
  private readonly jobsFile: string
  private readonly atomsFile: string
  private readonly archiveDir: string
  private readonly ttlMs: number
  private readonly maxEntries: number
  /** D1：迁移单飞 Promise，按文件各一份（并发首写只会迁移一次）。 */
  private readonly migrate = new Map<string, Promise<void>>()
  /** 写操作串行链：保证 append 与 prune/archive 不会交错。 */
  private writeChain: Promise<unknown> = Promise.resolve()
  /** D2：自上次清理以来的写入条数。 */
  private sincePrune = 0
  /** 每写入 N 条触发一次清理（可用 PRIVHUB_AUDIT_PRUNE_EVERY 调整，测试用）。 */
  private readonly pruneEvery: number
  /** 损坏告警每个文件只报一次，避免刷屏。 */
  private readonly integrityWarned = new Set<string>()
  /** B1：内存索引（null = 尚未建/已失效，下次读取时重建）。 */
  private index: LedgerIndex | null = null
  /** B1：索引构建的单飞 Promise（并发首读只扫一次盘）。 */
  private indexBuilding: Promise<LedgerIndex> | null = null
  /** B1：stats() 中「需解密才能确认的统计」按文件 size+mtime 缓存（默认 5 分钟）。 */
  private badBlockCache = new Map<string, { key: string; at: number; records: number; bad: number; unreadable: boolean }>()
  private static readonly BADBLOCK_TTL_MS = 5 * 60 * 1000

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'audit')
    this.st = (ctx as unknown as { storage: LedgerStorageLike }).storage
    const f = config.file.trim()
    this.entriesFile = f === '' ? join(dataRootDir, 'data', 'audit.jsonl') : resolve(f)
    const ledgerDir = join(dirname(this.entriesFile), 'ledger')
    this.jobsFile = join(ledgerDir, 'jobs.jsonl')
    this.atomsFile = join(ledgerDir, 'atoms.jsonl')
    this.archiveDir = join(ledgerDir, 'archive')
    this.ttlMs = (config.retentionDays > 0 ? config.retentionDays : 60) * 24 * 3600 * 1000
    // 防止无限膨胀：保留天数之外再兜底 20 万条（446MB 事故的量级防线）
    this.maxEntries = 200_000
    const every = Number(process.env.PRIVHUB_AUDIT_PRUNE_EVERY)
    this.pruneEvery = Number.isFinite(every) && every > 0 ? Math.floor(every) : 200
  }

  /* ---------------- 内部：文件格式（D1/D3，按文件泛化） ---------------- */

  /** 读取文件头 8 字节，判断是否为加密块格式。 */
  private async hasMagic(file: string): Promise<boolean> {
    if (!existsSync(file)) return false
    const fh = await open(file, 'r')
    try {
      const head = Buffer.alloc(MAGIC.length)
      const { bytesRead } = await fh.read(head, 0, MAGIC.length, 0)
      // D1：按字节比对，绝不把二进制当 utf8 字符串比较
      return bytesRead === MAGIC.length && head.equals(MAGIC)
    } finally { await fh.close() }
  }

  /**
   * 诊断日志（迁移拒绝 / 写入失败 / 替换失败等必须可见）。
   * 原事故长期未被发现，根因之一就是失败被静默吞掉；
   * 因此除 ctx.logger 外再兜底写 stderr——本部署未挂 logger 插件时也能看到。
   */
  private warn(msg: string, e?: unknown, visible = true): void {
    const detail = e === undefined ? '' : ' → ' + (e instanceof Error ? e.message : String(e))
    const line = '[audit] ' + msg + detail
    try { this.ctx.logger?.warn?.(line) } catch { /* logger 不可用则放弃 */ }
    if (visible) console.error(line)
  }

  /**
   * D3：原子替换整个文件（临时文件名带 pid + 随机后缀，避免并发写互相覆盖），
   * 替换前保留一份 .bak。
   *
   * Windows 注意：目标文件被其它句柄占用时 rename 会抛 EPERM/EBUSY，
   * 因此带短重试；失败时清理临时文件，绝不留下半成品。
   */
  private async atomicReplace(file: string, data: Buffer): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    if (existsSync(file)) {
      await copyFile(file, file + '.bak').catch((e) => this.warn('备份 .bak 失败（不阻断）', e, false))
    }
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, data)
    let lastErr: unknown = null
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmp, file)
        return
      } catch (e) {
        lastErr = e
        // 目标被占用（Windows 常见）：退避后重试
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)))
      }
    }
    // 重试仍失败：清理临时文件，避免残留堆积，并把错误交给调用方
    await rm(tmp, { force: true }).catch(() => { /* 清理失败也不掩盖原错误 */ })
    this.warn('原子替换失败（已清理临时文件）' + file, lastErr)
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }

  /**
   * D1：惰性把明文 JSONL 迁移为加密块格式（按文件单飞）。
   * 并发首写只迁移一次；迁移前校验内容特征，拒绝误迁移。
   */
  private ensureBlockFormat(file: string): Promise<void> {
    if (!this.migrate.has(file)) {
      const p = this.doMigrate(file).catch((e) => {
        // 迁移失败必须让后续写入失败，而不是带着错误状态继续跑
        this.migrate.delete(file)
        throw e
      })
      this.migrate.set(file, p)
    }
    return this.migrate.get(file)!
  }

  private async doMigrate(file: string): Promise<void> {
    /* 2026-12-10 P0 暗门 D1：全明文模式下禁止把明文账本整本重新加密成 PHAUD1。
     * 账本迁成明文后，appendLine 每次都调 ensureBlockFormat；旧逻辑见无魔数就把
     * 整本 JSONL 重新加密，第二天账本又变回密文。plainAll 下直接 return，
     * 让 append 继续走 auditEncryptBlock 的明文分支（一行 JSONL）。 */
    if ((this.st as unknown as { plaintextAll?: boolean }).plaintextAll === true) return
    if (!existsSync(file)) return
    if (await this.hasMagic(file)) return // 已是加密格式

    // 明文 → 先读全文并做特征校验
    const raw = await readFile(file, 'utf8')
    const lines = raw.split('\n').filter((l) => l.trim() !== '')
    if (lines.length > 0) {
      const allJsonObjects = lines.every((l) => l.trim().startsWith('{'))
      if (!allJsonObjects) {
        // 内容既不是密文（无魔数）也不是合法 JSONL —— 极可能是历史损坏或误格式。
        // 此时【拒绝迁移】，宁可报错也不要把内容再加密一遍放大损坏。
        throw new Error(
          `[audit] 拒绝迁移 ${file}：内容既非加密块（无 PHAUD1 魔数）也非 JSONL。` +
          '请人工确认该文件（可能是历史损坏产物），处理后重启。',
        )
      }
    }
    const blocks = await Promise.all(lines.map((l) => this.st.auditEncryptBlock(l)))
    await this.atomicReplace(file, Buffer.concat(blocks))
  }

  /**
   * 读取一个块文件的全部条目 + 完整性统计（文件不存在返回空）。
   *
   * 完整性统计是必需的：2026-09-05 事故期间损坏完全不可见（坏块静默跳过），
   * 管理员只看到「审计条目变少了」，无从判断是数据损坏还是本来就没记录。
   */
  private async readStore<T>(file: string): Promise<{
    records: T[]
    badBlocks: number
    unreadable: boolean
    totalBlocks: number
    trailingBytes: number
  }> {
    if (!existsSync(file)) {
      return { records: [], badBlocks: 0, unreadable: false, totalBlocks: 0, trailingBytes: 0 }
    }
    let scan: Awaited<ReturnType<LedgerStorageLike['auditScan']>>
    try {
      scan = await this.st.auditScan(file)
    } catch {
      // 整体不可读（例如密钥不匹配 / 文件严重损坏）：必须让调用方知道，
      // 否则 prune 会误判为「空文件」而放弃修复，或更糟——按空内容覆写。
      return { records: [], badBlocks: 0, unreadable: true, totalBlocks: 0, trailingBytes: 0 }
    }
    const records: T[] = []
    let badBlocks = scan.badBlocks
    for (const line of scan.lines) {
      try {
        const parsed = JSON.parse(line) as T
        records.push(parsed)
      } catch { badBlocks++ }
    }
    // 损坏可见：坏块或结构断裂时显著告警（每文件仅一次，避免刷屏）
    const damaged = badBlocks > 0 || scan.trailingBytes > 0
    if (damaged && !this.integrityWarned.has(file)) {
      this.integrityWarned.add(file)
      this.warn(
        `账本文件存在损坏：可读 ${records.length} 条 / 坏块 ${badBlocks} 个 / 尾部未解析 ${scan.trailingBytes} 字节。` +
        `文件：${file}。损坏块无法恢复，但【不会】被自动删除或覆盖；` +
        '请备份该文件后联系维护者，并检查是否曾发生并发首写（历史上曾导致密文被二次加密）。',
      )
    }
    return { records, badBlocks, unreadable: false, totalBlocks: scan.totalBlocks, trailingBytes: scan.trailingBytes }
  }

  /** 追加一行（JSON → 加密块 → appendFile）。调用方须已在 writeChain 内。
   *
   * B1：写入成功后**增量更新内存索引**（不读盘）。更新发生在 appendFile 之后 ——
   * 写失败时异常向上抛，索引保持原样（纪律①：写失败不更新索引）。 */
  private async appendLine(file: string, obj: unknown): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    await this.ensureBlockFormat(file)
    const block = await this.st.auditEncryptBlock(JSON.stringify(obj))
    await appendFile(file, block)
    /* B1：落盘成功后才动索引。索引尚未建立时不在这里触发全量扫描 ——
     * 那会把「一次写入」变成「一次 7.5 秒扫描」，反而更慢；索引会在下一次读取时建，
     * 而建索引时是从盘上读的全量数据（已包含本条），所以不会漏。 */
    this.indexAppend(file, obj)
    // D2：按写入计数触发清理（原实现用墙钟取模，命中率 0.5%，实际从未生效）
    if (++this.sincePrune >= this.pruneEvery) {
      this.sincePrune = 0
      // 记录已落盘；清理失败不得让本次账本写入失败，但必须留下日志
      try { await this.pruneNow() } catch (e) { this.warn('清理失败（本次写入已成功）', e) }
    }
  }

  /** 串行化执行一次写任务（append 与 prune 不交错，避免读-改-写丢记录）。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const p = this.writeChain.then(task, task)
    this.writeChain = p.catch((e) => { this.warn('账本写入失败', e) })
    return p
  }

  /* ---------------- B1：内存索引（构建 / 增量 / 失效） ---------------- */

  /** 丢弃索引，下次读取时从盘上重建。归档/重写后、蓝绿 reload 时调用。 */
  invalidate(): void {
    this.index = null
    this.indexBuilding = null
    this.badBlockCache.clear()
  }

  /**
   * 后台预热（**不阻塞调用方**）：建索引 + 预热「需解密才能确认的坏块」缓存。
   *
   * 为什么单独有它：`buildIndex()` 在 68 MB 账本上要 7.5 秒，`decryptStatsCached()`
   * 首次也要解一遍。如果这些都压在第一个用户请求上（打开状态看板 / 管理台概览），
   * 首屏又会被按住几秒。放在进程启动后与解除待命时各跑一次，用户就永远碰不到冷启动。
   * 失败只记日志 —— 预热失败不影响任何业务（下次读取仍会自己重建）。
   */
  async warm(): Promise<void> {
    try {
      await this.getIndex()
      await Promise.all([
        this.decryptStatsCached(this.entriesFile),
        this.decryptStatsCached(this.jobsFile),
        this.decryptStatsCached(this.atomsFile),
      ])
    } catch (e) {
      this.warn('账本索引预热失败（不影响读取：下次读取会自行重建）', e, false)
    }
  }

  /**
   * 蓝绿契约：待命槽切流前丢弃索引（reload 由 main.ts 的 reload 清单调用）。
   * 待命期间本进程不写盘，但盘上可能已被在线槽写过 —— 旧索引必须作废，
   * 否则新槽会带着陈旧任务状态切流（CLAUDE.md 的 reload 硬约定）。
   */
  async reload(): Promise<void> {
    this.invalidate()
    // 立刻重建一次：切流后第一个请求就不必再等一次 7.5 秒扫描。
    await this.getIndex()
  }

  /** 取索引；未建立时做一次全量扫描（单飞，并发首读只扫一次）。 */
  private async getIndex(): Promise<LedgerIndex> {
    if (this.index) return this.index
    if (!this.indexBuilding) {
      this.indexBuilding = this.buildIndex().then((idx) => {
        this.index = idx
        this.indexBuilding = null
        return idx
      }, (e) => {
        this.indexBuilding = null
        throw e
      })
    }
    return this.indexBuilding
  }

  /**
   * 全量扫描 jobs.jsonl + atoms.jsonl 建索引（只付一次）。
   *
   * 内存纪律：已收口任务只留计数、丢 atoms 明细；未完成任务留明细（实测生产仅
   * 100 个任务 / 239 条原子，可忽略）。这与 `progress()` 的返回契约一致 ——
   * 已收口任务的 progress() 只需要 total/ok/failed，不需要逐条步骤。
   */
  private async buildIndex(): Promise<LedgerIndex> {
    const idx: LedgerIndex = { jobs: new Map() }
    const j = await this.readStore<JobOpenEvent | JobCloseEvent>(this.jobsFile)
    for (const r of j.records) {
      if (!r || typeof r !== 'object' || !('kind' in r)) continue
      if (r.kind === 'job-open') {
        idx.jobs.set(r.jobId, { jobId: r.jobId, status: 'running', open: r, total: 0, ok: 0, failed: 0, atoms: [] })
      } else if (r.kind === 'job-close') {
        const e = idx.jobs.get(r.jobId)
        // 无对应 open 的 close 是孤儿事件：忽略（与旧 readJobs() 的折叠语义一致）
        if (e) { e.status = r.status; e.close = r }
      }
    }
    const a = await this.readStore<AtomEvent>(this.atomsFile)
    for (const r of a.records) {
      if (!r || r.kind !== 'atom') continue
      const e = idx.jobs.get(r.jobId)
      if (!e) continue // 孤儿原子（任务不在 jobs 里）：与旧 progress() 的 filter 语义一致，不计数
      e.total++
      if (r.status === 'ok') e.ok++; else if (r.status === 'fail') e.failed++
      if (e.atoms) e.atoms.push(r)
    }
    /* 收口任务丢明细：只为「还需要明细」的任务保留 atoms。
     * 判据是 **status === 'done'** 才丢 —— failed 要留（replayPlan 靠 atoms 推导续跑点），
     * cancelled 也留（重放计划里要如实展示它跑过哪些步骤）。生产上 98.8% 的原子属于
     * backup:run 且 status=done，丢这些就够把内存压到可忽略。 */
    for (const e of idx.jobs.values()) {
      if (!e.atoms) continue
      e.atoms.sort((x, y) => x.at - y.at)
      if (e.status === 'done') e.atoms = undefined
    }
    return idx
  }

  /**
   * 增量：把刚落盘的一条事件并入索引。
   * 索引未建立时什么都不做（下次 getIndex 从盘上全量重建，本条已包含在内）。
   */
  private indexAppend(file: string, obj: unknown): void {
    const idx = this.index
    if (!idx) return
    if (!obj || typeof obj !== 'object' || !('kind' in obj)) return
    const rec = obj as { kind?: string }
    if (file === this.jobsFile) {
      if (rec.kind === 'job-open') {
        const r = obj as JobOpenEvent
        idx.jobs.set(r.jobId, { jobId: r.jobId, status: 'running', open: r, total: 0, ok: 0, failed: 0, atoms: [] })
      } else if (rec.kind === 'job-close') {
        const r = obj as JobCloseEvent
        const e = idx.jobs.get(r.jobId)
        if (e) {
          e.status = r.status
          e.close = r
          // done 才丢明细（failed/cancelled 要留给 replayPlan 展示步骤，见 buildIndex 注释）
          if (r.status === 'done') e.atoms = undefined
        }
      }
    } else if (file === this.atomsFile) {
      const r = obj as AtomEvent
      if (r.kind !== 'atom') return
      const e = idx.jobs.get(r.jobId)
      if (!e) return // 孤儿原子不计数（与 buildIndex 同口径）
      e.total++
      if (r.status === 'ok') e.ok++; else if (r.status === 'fail') e.failed++
      if (e.atoms) e.atoms.push(r)
    }
  }

  /* ---------------- 公开 API ①：ledger.entry（请求级/动作级流水） ---------------- */

  /**
   * 追加一条流水（append-only）。自动带 id/at。
   * P2-21 双轨：底座中间件传 source:'middleware'（请求级）；业务插件缺省 'plugin'。
   * 追加成功后广播 audit:logged（面板实时窗口 / webhook 消费，契约不变）。
   */
  async entry(e: { actor?: string; user?: string; action: string; target?: string; detail?: string; source?: 'middleware' | 'plugin'; refId?: string }): Promise<AuditEntry> {
    const rec: AuditEntry = {
      user: e.user ?? e.actor ?? 'system',
      action: e.action,
      ...(e.target !== undefined ? { target: e.target } : {}),
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
      ...(e.refId !== undefined ? { refId: e.refId } : {}),
      source: e.source ?? 'plugin',
      kind: 'entry',
      id: newId('e'),
      at: Date.now(),
    }
    await this.enqueue(() => this.appendLine(this.entriesFile, rec))
    try { this.ctx.emit('audit:logged', rec) } catch { /* 广播失败不影响记账主流程 */ }
    return rec
  }

  /** 兼容旧埋点形状（全仓 ~15 处 ctx.audit.log 调用点零改动）。 */
  async log(entry: Omit<AuditEntry, 'id' | 'at' | 'kind' | 'source' | 'refId'> & { source?: 'middleware' | 'plugin' }): Promise<AuditEntry> {
    return this.entry({ user: entry.user, action: entry.action, target: entry.target, detail: entry.detail, source: entry.source })
  }

  /**
   * 更正条（append-only 纪律的唯一改账方式）：不删改原条，追加一条 kind=correction
   * 的更正记录，指向 refId 并携带更正后的内容。
   */
  async correct(refId: string, patch: { user?: string; action?: string; target?: string; detail?: string }, reason: string, actor?: string): Promise<AuditEntry> {
    return this.entry({
      actor: actor,
      action: 'ledger:correct',
      target: refId,
      detail: JSON.stringify({ reason, patch }),
      refId,
    }).then((rec) => ({ ...rec, kind: 'correction' as const }))
  }

  /* ---------------- 公开 API ②③④：jobOpen / jobAtom / jobClose ---------------- */

  /** 开总记录（jobs 事件流追加 job-open）。返回 jobId。 */
  async jobOpen(j: { actor?: string; user?: string; action: string; target?: string; detail?: string }): Promise<string> {
    const jobId = newId('J')
    const ev: JobOpenEvent = {
      id: newId('j'), at: Date.now(), kind: 'job-open', jobId,
      actor: j.actor ?? j.user ?? 'system',
      action: j.action,
      ...(j.target !== undefined ? { target: j.target } : {}),
      ...(j.detail !== undefined ? { detail: j.detail } : {}),
    }
    await this.enqueue(() => this.appendLine(this.jobsFile, ev))
    return jobId
  }

  /** 业务原子显式记账（P2-21 第二轨）。任务不存在/已终态时拒绝（防孤儿原子）。 */
  async jobAtom(jobId: string, atom: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }): Promise<AtomEvent> {
    const state = await this.jobState(jobId)
    if (!state) throw new Error(`[audit] jobAtom 拒绝：任务 ${jobId} 不存在（先 jobOpen）`)
    if (state.status !== 'running') throw new Error(`[audit] jobAtom 拒绝：任务 ${jobId} 已终态（${state.status}），不得再记原子`)
    const ev: AtomEvent = {
      id: newId('a'), at: Date.now(), kind: 'atom', jobId,
      action: atom.action,
      ...(atom.target !== undefined ? { target: atom.target } : {}),
      ...(atom.detail !== undefined ? { detail: atom.detail } : {}),
      status: atom.status ?? 'ok',
      ...(atom.error !== undefined ? { error: atom.error } : {}),
    }
    await this.enqueue(() => this.appendLine(this.atomsFile, ev))
    return ev
  }

  /** 终态（done/failed/cancelled）。append-only：终态表达为追加 job-close 条；重复终态拒绝。 */
  async jobClose(jobId: string, st: { status: 'done' | 'failed' | 'cancelled'; error?: string }): Promise<boolean> {
    const state = await this.jobState(jobId)
    if (!state) throw new Error(`[audit] jobClose 拒绝：任务 ${jobId} 不存在`)
    if (state.status !== 'running') return false // 已终态：拒绝重复收口（幂等安全）
    const ev: JobCloseEvent = {
      id: newId('j'), at: Date.now(), kind: 'job-close', jobId,
      status: st.status,
      ...(st.error !== undefined ? { error: st.error } : {}),
    }
    await this.enqueue(() => this.appendLine(this.jobsFile, ev))
    return true
  }

  /* ---------------- 公开 API ⑤⑥⑦：progress / listIncomplete / replayPlan ---------------- */

  /** 折叠 jobs 事件流 → 每个 jobId 的开/终态。
   *  B1：改走内存索引（旧实现每次整本解 jobs.jsonl，257 ms）。 */
  private async readJobs(): Promise<{ open: Map<string, JobOpenEvent>; close: Map<string, JobCloseEvent> }> {
    const idx = await this.getIndex()
    const open = new Map<string, JobOpenEvent>()
    const close = new Map<string, JobCloseEvent>()
    for (const e of idx.jobs.values()) {
      open.set(e.jobId, e.open)
      if (e.close) close.set(e.jobId, e.close)
    }
    return { open, close }
  }

  /** 单个任务的折叠状态（B1：查索引，O(1)；旧实现每次整本解 jobs.jsonl）。 */
  private async jobState(jobId: string): Promise<{ status: 'running' | 'done' | 'failed' | 'cancelled'; open?: JobOpenEvent; close?: JobCloseEvent } | null> {
    const idx = await this.getIndex()
    const e = idx.jobs.get(jobId)
    if (!e) return null
    return { status: e.status, open: e.open, ...(e.close ? { close: e.close } : {}) }
  }

  /** 任务进度/原子状态（G13 状态看板消费）。
   *  B1：查索引 O(1)；旧实现每个任务整本解 68 MB 的 atoms.jsonl（7,467 ms × 20 = 卡两分钟）。
   *
   *  契约细节：已 done 的任务索引里不保留 atoms 明细（内存纪律），此时 `atoms` 返回空数组，
   *  但 `total/ok/failed` 仍然准（增量/建索引时累加）。看板只读计数，不读明细；
   *  需要明细的是 replayPlan，而它只对 failed/running 有意义 —— 那两类明细都保留着。 */
  async progress(jobId: string): Promise<{
    jobId: string
    status: 'running' | 'done' | 'failed' | 'cancelled'
    action?: string
    target?: string
    actor?: string
    openedAt?: number
    closedAt?: number
    error?: string
    total: number
    ok: number
    failed: number
    atoms: Array<{ id: string; at: number; action: string; target?: string; detail?: string; status: 'ok' | 'fail'; error?: string }>
  } | null> {
    const idx = await this.getIndex()
    const e = idx.jobs.get(jobId)
    if (!e) return null
    const atoms = e.atoms ?? []
    return {
      jobId,
      status: e.status,
      action: e.open.action,
      ...(e.open.target !== undefined ? { target: e.open.target } : {}),
      actor: e.open.actor,
      openedAt: e.open.at,
      ...(e.close ? { closedAt: e.close.at, ...(e.close.error !== undefined ? { error: e.close.error } : {}) } : {}),
      total: e.total,
      ok: e.ok,
      failed: e.failed,
      atoms,
    }
  }

  /** 未完成任务清单（G13「重试」入口 / 归档豁免依据）。未完成任务永不归档。
   *  B1：查索引 O(n)，不读盘。 */
  async listIncomplete(): Promise<Array<{ jobId: string; openedAt: number; actor: string; action: string; target?: string; detail?: string }>> {
    const idx = await this.getIndex()
    const out: Array<{ jobId: string; openedAt: number; actor: string; action: string; target?: string; detail?: string }> = []
    for (const e of idx.jobs.values()) {
      if (e.status !== 'running') continue
      const o = e.open
      out.push({ jobId: e.jobId, openedAt: o.at, actor: o.actor, action: o.action, ...(o.target !== undefined ? { target: o.target } : {}), ...(o.detail !== undefined ? { detail: o.detail } : {}) })
    }
    return out.sort((a, b) => a.openedAt - b.openedAt)
  }

  /** issue#18：已收口失败任务清单（只读内存索引，供状态看板呈现失败原因；不改 I4 口径）。 */
  async failedJobList(limit = 20): Promise<Array<{
    jobId: string; action?: string; target?: string; actor?: string
    openedAt?: number; closedAt?: number; error?: string
    total: number; ok: number; failed: number
  }>> {
    const idx = await this.getIndex()
    const out: Array<{
      jobId: string; action?: string; target?: string; actor?: string
      openedAt?: number; closedAt?: number; error?: string
      total: number; ok: number; failed: number
    }> = []
    for (const e of idx.jobs.values()) {
      if (e.status !== 'failed') continue
      out.push({
        jobId: e.jobId, action: e.open.action, target: e.open.target, actor: e.open.actor,
        openedAt: e.open.at, closedAt: e.close?.at, error: e.close?.error,
        total: e.total, ok: e.ok, failed: e.failed,
      })
    }
    out.sort((a, b) => Number(b.closedAt ?? b.openedAt ?? 0) - Number(a.closedAt ?? a.openedAt ?? 0))
    return out.slice(0, Math.max(1, Math.min(200, Math.trunc(limit))))
  }

  /** 失败任务的重放计划：按 atoms 推导从哪个原子续跑。 */
  async replayPlan(jobId: string): Promise<{
    jobId: string
    status: 'running' | 'done' | 'failed' | 'cancelled'
    replayable: boolean
    reason?: string
    resumeFrom?: number
    steps: Array<{ seq: number; at: number; action: string; target?: string; detail?: string; status: 'ok' | 'fail'; error?: string }>
  } | null> {
    const p = await this.progress(jobId)
    if (!p) return null
    const steps = p.atoms.map((a, i) => ({ seq: i + 1, at: a.at, action: a.action, ...(a.target !== undefined ? { target: a.target } : {}), ...(a.detail !== undefined ? { detail: a.detail } : {}), status: a.status, ...(a.error !== undefined ? { error: a.error } : {}) }))
    if (p.status === 'failed') {
      const firstFail = steps.findIndex((s) => s.status === 'fail')
      return {
        jobId, status: p.status, replayable: true,
        resumeFrom: firstFail >= 0 ? steps[firstFail].seq : steps.length + 1,
        ...(p.error !== undefined ? { reason: p.error } : {}),
        steps,
      }
    }
    return {
      jobId, status: p.status, replayable: false,
      reason: p.status === 'running' ? '任务仍在运行，无需重放' : `任务终态为 ${p.status}，无需重放`,
      steps,
    }
  }

  /* ---------------- 公开 API ⑧：ledger.query（admin 直查） ---------------- */

  /** 按条件查询 entries（按时间倒序；limit 默认 200）。查账行为本身记账由 HTTP 面负责。 */
  async query(filter: AuditFilter = {}): Promise<AuditEntry[]> {
    const { records, unreadable } = await this.readStore<AuditEntry>(this.entriesFile)
    if (unreadable) return []
    /* P0-3 兼容：历史版本 privhub-files 写入的 action 带 `audit:` 前缀（`audit:mkdir`），
     * 而面板/查询接口一律用裸名（`mkdir`）。筛选两侧都归一后再比，避免「老记录查不到」；
     * 同时接受调用方传带前缀的值（等价裸名），不强迫上游改调用点。 */
    const wantAction = filter.action === undefined
      ? undefined
      : String(filter.action).replace(/^audit:/, '')
    const actionOf = (a: unknown): string => String(a ?? '').replace(/^audit:/, '')
    const entries = records.filter((e) => e && typeof e.at === 'number' && !Number.isNaN(e.at))
    const out = entries.filter((e) => {
      if (filter.user !== undefined && e.user !== filter.user) return false
      if (wantAction !== undefined && actionOf(e.action) !== wantAction) return false
      if (filter.from !== undefined && e.at < filter.from) return false
      if (filter.to !== undefined && e.at > filter.to) return false
      return true
    })
    out.sort((a, b) => b.at - a.at)
    return out.slice(0, filter.limit ?? 200)
  }

  /** 导出 CSV（UTF-8 带 BOM，Excel 可直接打开）。 */
  async exportCsv(filter: AuditFilter = {}): Promise<string> {
    const rows = await this.query({ ...filter, limit: undefined })
    const esc = (v: string): string => '"' + String(v).replace(/"/g, '""') + '"'
    const head = ['id', 'at', 'user', 'action', 'target', 'detail', 'source', 'kind'].map(esc).join(',')
    const lines = rows.map((e) => [e.id, new Date(e.at).toISOString(), e.user, e.action, e.target ?? '', e.detail ?? '', e.source ?? 'plugin', e.kind ?? 'entry'].map(esc).join(','))
    return '\uFEFF' + head + '\n' + lines.join('\n')
  }

  /**
   * B1：需要解密才能确认的统计（可解析条数 / 坏块 / 不可读），**按 TTL 缓存**。
   *
   * 为什么单独缓存：`auditBlockStats` 只读块头，看不出两类问题 ——
   *   ① tag 校验失败的坏块（必须真的解密才知道）；
   *   ② 能解密但内容不是合法 JSON 的块（`readStore` 会把它计入 badBlocks）。
   * 为了既保持「损坏可见」（446MB 事故的教训）与「entries = 可解析条数」的旧语义，
   * 又不让 `/audit/stats` 每次解三本账（≈8 秒），这里复用 `readStore`（精确口径）
   * 并把结果缓存。
   *
   * ⚠ 缓存门槛是 **TTL（5 分钟）**，不是「size+mtime 一变就重算」：
   *   账本是 append-only，**每写一条 mtime 就变**。若以指纹为门槛，生产上备份/上传
   *   一直在写 → 每次 `/audit/stats` 都会重解 68 MB，缓存形同虚设（这正是要修的毛病）。
   *   所以指纹只作为诊断记录（写进缓存条目，便于排障），真正的门槛是 TTL：
   *   「最多每 5 分钟重算一次」，中间返回缓存值。代价是坏块最多晚 5 分钟被发现 ——
   *   这是为「管理台概览秒开」付的确定性代价，已在交付说明的「我判不了的」里标注。
   */
  private async decryptStatsCached(file: string, ttlMs = LedgerService.BADBLOCK_TTL_MS): Promise<{ records: number; bad: number; unreadable: boolean }> {
    let fingerprint = ''
    try {
      const s = await stat(file)
      fingerprint = s.size + ':' + s.mtimeMs
    } catch {
      return { records: 0, bad: 0, unreadable: false } // 文件不存在 = 无记录无坏块
    }
    const hit = this.badBlockCache.get(file)
    if (hit && Date.now() - hit.at < ttlMs) {
      return { records: hit.records, bad: hit.bad, unreadable: hit.unreadable }
    }
    const r = await this.readStore<unknown>(file)
    const out = { records: r.records.length, bad: r.badBlocks + r.trailingBytes, unreadable: r.unreadable }
    this.badBlockCache.set(file, { key: fingerprint, at: Date.now(), ...out })
    return out
  }

  /**
   * atoms 的「坏块 / 不可读」诊断值：**永远从缓存取，不在请求路径上解密**。
   *
   * atoms.jsonl 是三本账里最贵的（68 MB / 7,467 ms），而它的条数与坏块只用于诊断，
   * 没有任何界面消费（管理台概览只读 `entries`，状态页只读 `jobs`）。所以：
   *   · 缓存有值就用；没有就先回「0 坏块」并**后台补算**，绝不把 7.5 秒压在用户请求上；
   *   · 补算由 warm()（启动/激活）与 prune 后的 invalidate() 驱动，通常一直是热的。
   * 这样 `/audit/stats` 的请求路径成本恒为「块头 ~30 ms + entries/jobs 缓存」。
   */
  private atomsDamageFromCache(): { bad: number; unreadable: boolean } {
    const hit = this.badBlockCache.get(this.atomsFile)
    if (hit) return { bad: hit.bad, unreadable: hit.unreadable }
    // 缓存未就绪：后台补一次（不 await），本次按「暂无可确认坏块」应答
    setImmediate(() => { void this.decryptStatsCached(this.atomsFile).catch(() => { /* 诊断值，失败不影响 */ }) })
    return { bad: 0, unreadable: false }
  }

  /** 只读块头统计；旧底座没有 auditBlockStats 时回退到全量 auditScan（不改变正确性）。 */
  private async blockStats(file: string): Promise<{ totalBlocks: number; trailingBytes: number; encrypted: boolean; okBlocks: number }> {
    if (typeof this.st.auditBlockStats === 'function') {
      const b = await this.st.auditBlockStats(file)
      return { totalBlocks: b.totalBlocks, trailingBytes: b.trailingBytes, encrypted: b.encrypted, okBlocks: b.okBlocks }
    }
    // 兼容旧底座：没有块头统计就退回全量扫描（慢，但结果一致）
    try {
      const scan = await this.st.auditScan(file)
      return { totalBlocks: scan.totalBlocks, trailingBytes: scan.trailingBytes, encrypted: scan.encrypted, okBlocks: scan.okBlocks }
    } catch {
      return { totalBlocks: 0, trailingBytes: 0, encrypted: false, okBlocks: 0 }
    }
  }

  /** 当前账本各库状态（供健康检查 / 管理面板诊断）。
   *
   * B1（2026-12-09 提速）：旧实现每次解三本账（entries 126 ms + jobs 257 ms +
   * atoms 7,467 ms ≈ 8 秒），管理台概览每打开一次就付一次。现在：
   *   - 块数 / 尾部残留 → 只读块头（约 30 ms，不解密）；
   *   - 坏块 / 不可读 → 按 size+mtime 缓存（最多每 5 分钟重算一次）；
   *   - 任务计数 → 内存索引（O(1)）。
   */
  async stats(): Promise<{
    entries: number; badBlocks: number; unreadable: boolean; file: string
    totalBlocks: number; trailingBytes: number; healthy: boolean
    jobs: { open: number; closed: number; incomplete: number; failed: number; badBlocks: number }
    atoms: { total: number; badBlocks: number }
  }> {
    /* 块头统计只对 entries 需要（对外展示 totalBlocks / trailingBytes 两个诊断字段）；
     * jobs 的条数/坏块走缓存（257 ms 可接受，且它在状态页上要用）；
     * atoms 的诊断值**只从缓存取**（见 atomsDamageFromCache：7.5 秒绝不上请求路径）。 */
    const [eBlocks, eDec, jDec] = await Promise.all([
      this.blockStats(this.entriesFile),
      this.decryptStatsCached(this.entriesFile),
      this.decryptStatsCached(this.jobsFile),
    ])
    const aBlocks = await this.blockStats(this.atomsFile)
    const aDec = this.atomsDamageFromCache()
    const idx = await this.getIndex()
    let openJobs = 0
    let closedJobs = 0
    let incomplete = 0
    let failedJobs = 0
    for (const e of idx.jobs.values()) {
      openJobs++
      if (e.status === 'running') incomplete++
      else closedJobs++
      if (e.status === 'failed') failedJobs++
    }
    /* 坏块口径：解密统计（含坏 tag、非 JSON 块与尾部断裂）。 */
    const bad = eDec.bad + jDec.bad + aDec.bad
    const unreadable = eDec.unreadable || jDec.unreadable || aDec.unreadable
    return {
      /* entries 沿用旧语义：**可解析条数**（不是块数）—— 管理台概览把它当「日志条数」显示。 */
      entries: eDec.records,
      badBlocks: eDec.bad,
      unreadable: eDec.unreadable,
      file: this.entriesFile,
      totalBlocks: eBlocks.totalBlocks,
      trailingBytes: eBlocks.trailingBytes,
      healthy: !unreadable && bad === 0,
      jobs: { open: openJobs, closed: closedJobs, incomplete, failed: failedJobs, badBlocks: jDec.bad },
      /* atoms 的条数用块头（块数 = 原子条数：atoms 是纯事件流，一块一条），
       * 坏块用缓存诊断值（请求路径不解密）。 */
      atoms: { total: aBlocks.totalBlocks, badBlocks: aDec.bad },
    }
  }

  /* ---------------- 归档 + 清理（D2/D3） ---------------- */

  /** 归档月份目录名（按记录时间）。 */
  private monthOf(at: number): string {
    const d = new Date(at)
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
  }

  /** 把一批记录追加进对应 archive 文件（append-only，先归档后改源）。 */
  private async archiveRecords(store: 'entries' | 'jobs' | 'atoms', recs: ReadonlyArray<{ at: number }>): Promise<void> {
    if (recs.length === 0) return
    await mkdir(this.archiveDir, { recursive: true })
    const blocks = new Map<string, Promise<Buffer>[]>()
    for (const r of recs) {
      const m = this.monthOf(r.at)
      const arr = blocks.get(m) ?? []
      arr.push(this.st.auditEncryptBlock(JSON.stringify(r)))
      blocks.set(m, arr)
    }
    for (const [m, arr] of blocks) {
      const buf = Buffer.concat(await Promise.all(arr))
      await appendFile(join(this.archiveDir, `${store}-${m}.jsonl`), buf)
    }
  }

  /**
   * 归档 + 清理：
   *   - entries：超保留期 → 归档后从源文件移除；超上限保留最新 maxEntries 条。
   *   - jobs/atoms：【双重条件】该任务已终态 且 开启时间超保留期 → 该任务全部事件归档；
   *     未完成任务永不归档（无论多老）。
   * 走原子替换（D3）；读取失败时【不做任何写入】（D4 同源原则：损坏状态禁止覆写）。
   */
  async pruneNow(): Promise<void> {
    const now = Date.now()

    /* entries：超期 → archive；超限 → 丢最老（不归档，超限是兜底防洪） */
    const e = await this.readStore<AuditEntry>(this.entriesFile)
    if (!e.unreadable && e.records.length > 0) {
      const expired = e.records.filter((r) => typeof r.at === 'number' && now - r.at > this.ttlMs)
      let kept = e.records.filter((r) => !(typeof r.at === 'number' && now - r.at > this.ttlMs))
      let droppedOverflow = 0
      if (kept.length > this.maxEntries) {
        const sorted = kept.slice().sort((a, b) => a.at - b.at)
        droppedOverflow = sorted.length - this.maxEntries
        kept = sorted.slice(droppedOverflow)
      }
      if (expired.length > 0 || droppedOverflow > 0) {
        await this.archiveRecords('entries', expired)
        const ordered = kept.sort((a, b) => a.at - b.at)
        const blocks = await Promise.all(ordered.map((r) => this.st.auditEncryptBlock(JSON.stringify(r))))
        await this.atomicReplace(this.entriesFile, Buffer.concat(blocks))
      }
    }

    /* jobs + atoms：终态 + 超期 → 整任务归档；未完成任务永不归档 */
    const j = await this.readStore<JobOpenEvent | JobCloseEvent>(this.jobsFile)
    if (j.unreadable) return
    const { open, close } = await this.readJobs()
    const deadJobIds = new Set<string>()
    for (const [jobId, o] of open) {
      if (close.has(jobId) && now - o.at > this.ttlMs) deadJobIds.add(jobId)
    }
    if (deadJobIds.size > 0) {
      const deadJobEvents = j.records.filter((r) => r && 'jobId' in r && deadJobIds.has(r.jobId))
      const a = await this.readStore<AtomEvent>(this.atomsFile)
      if (a.unreadable) return
      const deadAtoms = a.records.filter((r) => r && deadJobIds.has(r.jobId))
      // 先归档（append-only 追加），成功后才改写源文件 —— 中断最多造成重复归档，不丢数据
      await this.archiveRecords('jobs', deadJobEvents)
      await this.archiveRecords('atoms', deadAtoms)
      const keptJobs = j.records.filter((r) => !(r && 'jobId' in r && deadJobIds.has(r.jobId)))
      const blocksJ = await Promise.all(keptJobs.map((r) => this.st.auditEncryptBlock(JSON.stringify(r))))
      await this.atomicReplace(this.jobsFile, Buffer.concat(blocksJ))
      const keptAtoms = a.records.filter((r) => !deadJobIds.has(r.jobId))
      const blocksA = await Promise.all(keptAtoms.map((r) => this.st.auditEncryptBlock(JSON.stringify(r))))
      await this.atomicReplace(this.atomsFile, Buffer.concat(blocksA))
      /* B1 一致性纪律②：jobs/atoms 被整本重写后，内存索引与盘上不再同源 —— 必须作废，
       * 下次读取从盘上重建。不这样做会出现「已归档任务仍在看板上」的幽灵行。 */
      this.invalidate()
    }
  }
}

/* ============ 插件挂载 ============ */

/** 插件挂载：注册 I4 日志账本（ctx.audit 主名 + ctx.ledger 别名）并接管全部查询 HTTP 面。 */
export const name = 'privhub-svc-audit'
export const inject = ['storage', 'eventBus', 'privhubAuth', 'webServer']
export function apply(ctx: Context, config: Config): void {
  const svc = new LedgerService(ctx, config)
  /* 蓝图别名：既有插件 inject 'audit' 零改动；新调用方走 ctx.ledger。
   * 2026-11-27 修：cordis 4.0.1 禁止 ctx.xxx = svc 直赋（抛 cannot set property without provide，
   * 且 apply 错误被 Fiber 吞掉 → 启动日志全绿但服务未注册，连锁十几个路由 404）。
   * 用 ctx.provide 注册两个名（同一实例），消费方写法不变。 */
  ctx.provide('ledger', svc)
  /* 2026-11-27 修正：不能在同一插件再 provide('audit') —— cordis 不允许一插件注册两个服务名，
   * 会抛 'service "audit" has been registered' 并让整个 apply 失败（state=3、ledger 也注册不上）。
   * 'audit' 旧别名通过 ctx.reflect.get('audit') 的消费方走 ledger 名即可，或后续单独适配。 */

  /* 蓝绿待命槽：清理/归档是写盘操作，预热期间必须停手（旧槽仍在服务）。
   * 激活后由 runtime:activated 事件解除本进程的待命标记。 */
  let standby = process.env.PRIVHUB_STANDBY === '1'
  const offActivate = ctx.on('runtime:activated', () => { standby = false })
  ctx.eventBus.declareListen('runtime:activated', 'privhub-svc-audit', '蓝绿待命槽激活 → 恢复定时清理')

  /* D2：定时兜底清理（写入计数之外的第二通道）；unref 避免阻碍进程退出 */
  const timer = setInterval(() => {
    if (standby) return
    void svc.pruneNow().catch(() => { /* 忽略 */ })
  }, 30 * 60 * 1000)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(() => () => { clearInterval(timer); offActivate() })
  /* 卸载清理走 ctx.effect（cordis 不派发 'dispose' 事件） */
  ctx.effect(() => () => { if (!standby) void svc.pruneNow().catch(() => { /* 忽略 */ }) })

  /* 2026-12-09 B1：账本索引预热。
   *   · 在线槽：启动后立刻在后台建索引（不阻塞启动、不压首个用户请求）；
   *   · 待命槽：预热期间不碰盘（旧槽仍在服务），等 runtime:activated 再建，
   *     那时 reload 已把索引重建过一次，这里是幂等的兜底。
   * 用 setImmediate 让出事件循环，避免和启动阶段的其它同步工作抢同一帧。 */
  const warmLater = () => { setImmediate(() => { void svc.warm() }) }
  if (!standby) warmLater()
  const offWarm = ctx.on('runtime:activated', () => { warmLater() })
  ctx.effect(() => () => offWarm())

  /* ============ HTTP 查询面（原 privhub-admin-audit 并入，一个 I4 出全 API） ============ */

  const auth = (ctx as unknown as { privhubAuth: AuthLike }).privhubAuth
  const webServer = (ctx as unknown as { webServer: WebServerLike }).webServer

  /** 系统管理员准入（I1 核身 + role 三档判定）。
   *
   * 2026-12-03（三级权限映射表）：审计日志查询/导出/最近属 🔴系统级，**仅超管**。
   * 此前门槛写成 project_admin（管理员也能读），与「系统参数/日志/数据只归超管」
   * 的定稿口径冲突，属越级可见，已收紧为 sys_admin。 */
  const adminOnly = (req: IncomingMessage, res: ServerResponse): { username: string } | null => {
    const u = auth.requireUser(req, res)
    if (!u) return null
    if (!roleAtLeast(u.role, 'sys_admin')) { json(res, 403, { ok: false, error: '仅系统管理员' }); return null }
    return u
  }

  const route = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): void => {
    ctx.effect(() => {
      webServer.register({ kind: 'exact', path, handler })
      return () => { /* webServer 按 effect 生命周期回收 exact 路由 */ }
    }, path)
  }

  const parseFilter = (url: URL): AuditFilter => ({
    user: url.searchParams.get('user') || undefined,
    action: url.searchParams.get('action') || undefined,
    from: url.searchParams.get('from') ? Number(url.searchParams.get('from')) : undefined,
    to: url.searchParams.get('to') ? Number(url.searchParams.get('to')) : undefined,
    limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
  })

  /* 实时窗口：面板 10s 轮询，**不记账**（否则轮询自身会刷满账本）。 */
  const RING_MAX = 50
  const ring: AuditEntry[] = []
  ctx.effect(() => {
    const off = ctx.on('audit:logged', (entry: AuditEntry) => {
      ring.push(entry)
      if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX)
    })
    return () => off()
  })

  /* admin 直查（蓝图 ledger.query）：/privhub/api/ledger/query + 兼容旧路径 /privhub/api/audit。
   * 查账行为本身记账：每次查询追加一条 action=ledger:query 流水（异步，不阻塞应答）。 */
  const queryHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = adminOnly(req, res)
    if (!u) return
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const project = url.searchParams.get('project') || undefined
      const filter = parseFilter(url)
      // 项目筛选在服务端按 target 前缀匹配（entries 不感知项目维度）；
      // 带 project 时先取足量（5000）再过滤，最后按 limit 截断
      const fetchLimit = project ? 5000 : (filter.limit ?? 200)
      let entries = await svc.query({ ...filter, limit: fetchLimit })
      if (project) {
        entries = entries.filter((e) => e.target === project || (e.target ?? '').startsWith(project + '/'))
        entries = entries.slice(0, filter.limit ?? 200)
      }
      void svc.entry({ actor: u.username, action: 'ledger:query', target: 'audit', detail: JSON.stringify(filter) }).catch(() => { /* 记账失败不影响查询 */ })
      json(res, 200, { ok: true, entries })
    } catch (e) {
      json(res, 400, { ok: false, error: e instanceof Error ? e.message : '查询失败' })
    }
  }
  route('/privhub/api/ledger/query', queryHandler)
  route('/privhub/api/audit', queryHandler)

  /* 导出接口：GET /privhub/api/audit/export?user=&action=&project=&from=&to= */
  route('/privhub/api/audit/export', async (req, res) => {
    const u = adminOnly(req, res)
    if (!u) return
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const project = url.searchParams.get('project') || undefined
      const filter = parseFilter(url)
      let entries = await svc.query({ ...filter, limit: undefined })
      if (project) {
        entries = entries.filter((e) => e.target === project || (e.target ?? '').startsWith(project + '/'))
      }
      const esc = (v: string): string => '"' + String(v).replace(/"/g, '""') + '"'
      const head = ['id', 'at', 'user', 'action', 'target', 'detail', 'source', 'kind'].map(esc).join(',')
      const lines = entries.map((e) => [e.id, new Date(e.at).toISOString(), e.user, e.action, e.target ?? '', e.detail ?? '', e.source ?? 'plugin', e.kind ?? 'entry'].map(esc).join(','))
      const body = Buffer.from('\uFEFF' + head + '\n' + lines.join('\n'), 'utf8')
      const fname = 'audit-' + new Date().toISOString().slice(0, 10) + '.csv'
      const encoded = encodeURIComponent(fname).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': "attachment; filename*=UTF-8''" + encoded + '; filename="audit.csv"',
        'content-length': body.length,
      })
      res.end(body)
    } catch (e) {
      json(res, 400, { ok: false, error: e instanceof Error ? e.message : '导出失败' })
    }
  })

  /* 实时窗口接口：GET /privhub/api/audit/recent（面板轮询用，不记账） */
  route('/privhub/api/audit/recent', async (req, res) => {
    if (!adminOnly(req, res)) return
    json(res, 200, { ok: true, entries: [...ring].reverse() })
  })

  /* 完整性诊断：GET /privhub/api/audit/stats（adminOnly）——损坏必须可见，不能靠条目变少来猜。 */
  route('/privhub/api/audit/stats', async (req, res) => {
    if (!adminOnly(req, res)) return
    try {
      const s = await svc.stats()
      json(res, 200, {
        ok: true,
        ...s,
        hint: s.healthy ? undefined
          : '账本文件存在损坏块。损坏内容无法自动恢复，但文件不会被自动覆盖；请先备份再联系维护者。',
      })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '统计失败' })
    }
  })
}
