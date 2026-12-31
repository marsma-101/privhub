/**
 * privhub-git-backup —— J4 备份引擎（Git 裸仓库 + 版本快照元数据）
 *
 * 蓝图依据：分册二·后端服务篇 §四 J4 / 分册四·运维部署篇 §四备份策略 /
 *           修订批次1 P1-2（G8→G10 经 backup:restored 事件解耦）。
 *
 * API（蓝图 J4）：
 *   backup.snapshot(project)  —— Git commit + 版本快照元数据入库 → POST /privhub/api/backup/snapshot
 *   backup.restore(point)     —— 回滚到指定快照/commit     → POST /privhub/api/backup/restore
 *   backup.list               —— 列出快照（版本快照管理界面用）→ GET  /privhub/api/backup/list
 *
 * 服务面：ctx.backup（BackupService，供 G8 编排内部调用，零 HTTP 开销）。
 *
 * 调用关系（J4 → J1 / I6 / I4，公共 I5 人人可调）：
 *   - J1 读字节：ctx.store.read(id) —— 经 J1 字节唯一通道读取，禁止直读物理路径。
 *     本插件历史机制以「镜像目录 direct copy」为主，属于字节搬运而非业务读写；
 *     新代码里凡按物理 ID 取字节一律走 J1.store.read，并留 [J1 调用点] 注释。
 *   - I6 哈希：ctx.crypto.md5(bytes) —— 快照元数据生成时算字节指纹。
 *     ⚠ I6 由批次2 dev-j1 新建，当前以 [I6 调用点] 占位注释标出；服务未就绪时
 *     fallback 到本地 node:crypto md5，保证本批独立可编译/可运行，I6 上线后自动切换。
 *   - I4 记账：ctx.ledger.entry({actor, action, target, detail})（I4 已就绪）。
 *   - I5 事件：ctx.events.publish('backup:restored', {project, point})（I5 已就绪）。
 *     恢复完成后发布，供 G10 订阅触发对账（P1-2 的 G8→G10 解耦依赖此事件）。
 *
 * 保留的正确机制（改造铁律）：
 *   - Git 裸仓库 per 项目镜像（data/git-backup/mirror/{project}/…）；
 *   - 版本快照元数据（data/git-backup/snapshots.json，按项目保留最近 N 份）；
 *   - git 可用性探测 D11（缺失时显著告警并停定时器，杜绝「以为有备份」）；
 *   - windowsHide（避免每 60s 连跑 git 命令时 conhost 黑框闪烁）；
 *   - 系统数据镜像含 secret.key 排除（密钥离线保管，不进备份仓库）；
 *   - 蓝绿待命槽：onActivate 后才启动写操作，避免与旧槽并发写仓库。
 *
 * 说明：镜像存字节（与 J1 落盘形态一致，不额外落明文）；git 提供完整历史与可回滚性。
 *
 * @module privhub-git-backup
 */

import { createHash } from 'node:crypto'
import { readdir, stat, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { runBackup, startScheduler, subscribeRestored } from './orchestrator'

const execFileP = promisify(execFile)

export const name = 'privhub-git-backup'
/* 零相对 import：HTTP 工具就地实现；服务经 ctx 取（声明合并的最小形状，不 import 实现）。
 * I6 尚在批次2 dev-j1 建设中，不进 inject 以免装配期强依赖；其余走可选读取。 */
export const inject: string[] = ['privhub', 'acl']

/* ============ HTTP 共享工具（与 privhub-core/src/index.ts 同款，消除相对 import） ============ */
const MAX_BODY_BYTES = 16 * 1024 * 1024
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
function readBody(req: IncomingMessage, max: number = MAX_BODY_BYTES): Promise<string> {
  return new Promise((ok, reject) => {
    const limit = max > 0 ? max : MAX_BODY_BYTES
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) { req.destroy(); reject(new Error('请求体过大')); return }
      chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/* ============ 底座服务最小形状（声明合并，不 import 任何插件实现） ============ */
interface LedgerLike {
  entry(e: { actor?: string; user?: string; action: string; target?: string; detail?: string; source?: 'middleware' | 'plugin' }): Promise<unknown>
}
interface CryptoLike {
  md5(bytes: Buffer | string): string | Promise<string>
}
interface StoreLike {
  /** J1 字节唯一通道：按物理 ID 读回字节（id 形态由 J1 定义，此处只约束方法名）。 */
  read(id: string): Promise<Buffer | Uint8Array>
}
interface EventBusLike {
  publish(type: string, payload: unknown, from?: string): void
  declareEmit(name: string, plugin: string, desc?: string): void
}
/** ctx.privhub 最小面（只取本插件用到的方法，不 import core 实现） */
interface PrivHubUser {
  username: string
  role: string
}
interface PrivHubLike {
  onActivate(cb: () => void | Promise<void>): () => void
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  requireUser(req: IncomingMessage, res: ServerResponse): PrivHubUser | null
  canAccess(user: PrivHubUser, project: string): boolean
  resolveReal(project: string, path: string): Promise<string | null>
  /** 全站维护态（蓝图 bp-ops.md:154-155）：写操作隔离由 core.route 统一执行。 */
  maintenance: {
    active: boolean
    reason: string
    startedAt: number
    protectPoint: string
    reconcileRequired: boolean
  }
}
/** ctx.acl 最小面（文件级裁决） */
interface AclLike {
  can(user: unknown, action: string, project: string, path: string): { allow: boolean } | null | undefined
}

declare module '@deepseek-ai/cordis' {
  /* ctx.events 是 cordis 内建 EventsService；I5 的 publish 能力以可选方法挂在其上。
   * 不重新声明 events 属性本身（会与内建类型冲突），只补 publish 方法形状。 */
  interface EventsService {
    publish?(type: string, payload: unknown, from?: string): void
  }
  interface Context {
    /** I6 加解密机（批次2 dev-j1 新建，未就绪时 undefined） */
    crypto?: CryptoLike
    /** J1 存储引擎（批次2 dev-j1 改造，未就绪时 undefined） */
    store?: StoreLike
    /** J4 备份引擎（供 G8 编排调用） */
    backup: BackupService
  }
}

/**
 * 取已存在的底座服务（privhub/ledger/eventBus/acl）。
 * 用 ctx.reflect.get 而非 ctx.<service>：
 *   ① 不重复声明 Context 属性（避免与其它插件的声明合并冲突，全仓 tsc 才干净）；
 *   ② 未挂载的极端精简装配返回 undefined，不抛「without inject」。
 */
function getSvc<T>(ctx: Context, name: string): T | undefined {
  try { return ctx.reflect?.get?.(name, false) as T | undefined } catch { return undefined }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
/* 文件库根可独立于系统数据根（GitHub issue #2 / REQ-1）；否则会把「空目录」当库镜像，
 * 自动备份看起来在跑、实际什么都没备份。 */
const DATA_FILES = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')
const REPO = join(dataRootDir, 'data', 'git-backup')
const MIRROR = join(REPO, 'mirror')
/** 版本快照元数据（○版本快照管理界面用）：按项目保留最近 N 份，默认 30（运维篇 §四）。 */
const SNAPSHOTS_FILE = join(REPO, 'snapshots.json')
const KEEP_SNAPSHOTS = (() => {
  const n = Number(process.env.PRIVHUB_BACKUP_KEEP?.trim())
  return Number.isInteger(n) && n > 0 ? n : 30
})()
const POLL_MS = 60 * 1000

async function git(cwd: string, args: string[]): Promise<string> {
  /* Windows 上 git.exe 是控制台子系统程序：不加 windowsHide 时每个 git 命令
   * 都会分配一个 conhost 黑框闪一下。自动备份每 60s 连跑 6 条 git 命令，
   * 表现就是「三四个黑框一起闪」。功能不变，只隐藏子进程控制台窗口。 */
  const r = await execFileP('git', args, { cwd, timeout: 20000, windowsHide: true })
  return r.stdout
}

/**
 * D11：显式探测 git 是否可用。
 * 原实现强依赖外部 git 二进制，缺失时每 60s 静默失败（只写 logger.error），
 * 管理员会误以为「备份在正常工作」。这里探测结果供启动告警与前端状态展示。
 */
let gitAvailable: boolean | null = null
/** issue#18：git 探测原因与探测时刻（进程级缓存，供 /gitbackup/status 排障「为什么从未成功备份」）。 */
let gitProbeError = ''
let gitProbeAt = 0
async function probeGit(): Promise<boolean> {
  if (gitAvailable !== null) return gitAvailable
  gitProbeAt = Date.now()
  try {
    await execFileP('git', ['--version'], { timeout: 5000, windowsHide: true })
    gitAvailable = true
    gitProbeError = ''
  } catch (e) {
    gitAvailable = false
    gitProbeError = e instanceof Error ? e.message : String(e)
  }
  return gitAvailable
}
/** issue#18：只读探测快照（不额外触发探测，沿用进程级缓存口径）。 */
async function probeGitInfo(): Promise<{ available: boolean; reason: string; probedAt: number }> {
  const available = await probeGit()
  return { available, reason: gitProbeError, probedAt: gitProbeAt }
}

/** 初始化仓库 + 首次全量镜像 */
async function ensureRepo(): Promise<void> {
  if (!existsSync(REPO)) {
    await mkdir(REPO, { recursive: true })
    await git(REPO, ['init', '-b', 'main'])
    await writeFile(join(REPO, 'README.txt'), 'PrivHub Git 备份仓库（自动 + 手动备份，镜像为字节文件）\n', 'utf8')
  }
  // 仓库级身份（不污染全局 git 配置）
  await git(REPO, ['config', 'user.name', 'PrivHub Backup'])
  await git(REPO, ['config', 'user.email', 'backup@privhub.local'])
}

/** 递归列出目录文件（相对路径列表） */
async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  if (!existsSync(dir)) return out
  const entries = await readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    if (e.name.startsWith('.')) continue // .trash 等隐藏目录不备份
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      const sub = await walkFiles(full)
      for (const s of sub) out.push(e.name + '/' + s)
    } else out.push(e.name)
  }
  return out
}

/**
 * D11：系统数据（账号 / 权限 / 标签 / 版本 / 审计等）此前完全不在备份范围内——
 * 用户文件能回滚，但误删账号或 ACL 规则就只能重建。
 * 注意：secret.key 单独排除（密钥不应进备份仓库，应离线另行保管）。
 */
const DATA_DIR = join(dataRootDir, 'data')
const SYSTEM_BACKUP_FILES = [
  'users.json', 'acl.json', 'meta.json', 'templates.json', 'trash.json',
  'versions.json', 'favorites.json', 'recent.json', 'settings.json',
  'comments.json', 'invites.json', 'publish.json', 'office-api.json',
  'rag-curation.json', 'rag-vectorize.json', 'model.json',
]

/** 镜像同步：data-files → mirror（增量 copy），返回变更数 */
async function syncMirror(): Promise<number> {
  let changed = 0
  if (!existsSync(DATA_FILES)) return 0
  const projects = await readdir(DATA_FILES, { withFileTypes: true })
  for (const p of projects) {
    if (!p.isDirectory() || p.name.startsWith('.')) continue // 项目 = 顶层目录（.trash 等跳过）
    const srcRoot = join(DATA_FILES, p.name)
    const dstRoot = join(MIRROR, p.name)
    const files = await walkFiles(srcRoot)
    for (const f of files) {
      const src = join(srcRoot, f)
      const dst = join(dstRoot, f)
      const [ss, ds] = await Promise.all([stat(src), existsSync(dst) ? stat(dst) : Promise.resolve(null)])
      if (!ds || ss.mtimeMs !== ds.mtimeMs || ss.size !== ds.size) {
        await mkdir(dirname(dst), { recursive: true })
        await copyFile(src, dst)
        changed++
      }
    }
  }
  // 系统数据（D11）
  const sysDstRoot = join(MIRROR, '_system')
  for (const name of SYSTEM_BACKUP_FILES) {
    const src = join(DATA_DIR, name)
    if (!existsSync(src)) continue
    const dst = join(sysDstRoot, name)
    const [ss, ds] = await Promise.all([stat(src), existsSync(dst) ? stat(dst) : Promise.resolve(null)])
    if (!ds || ss.mtimeMs !== ds.mtimeMs || ss.size !== ds.size) {
      await mkdir(sysDstRoot, { recursive: true })
      await copyFile(src, dst)
      changed++
    }
  }
  // 注意：不复刻删除（保留历史版本由 git 提交承担），但显式提示不做源删除同步。
  return changed
}

/** 提交（无变更跳过）；返回 commit hash 或 null */
async function commitAll(message: string): Promise<string | null> {
  await ensureRepo()
  const changed = await syncMirror()
  if (changed === 0) {
    // 仍尝试 commit（可能仅删除/空目录结构变化由 git 捕获）
    try {
      await git(REPO, ['add', '-A'])
      const st = (await git(REPO, ['status', '--porcelain'])).trim()
      if (!st) return null
    } catch { return null }
  } else {
    await git(REPO, ['add', '-A'])
  }
  await git(REPO, ['commit', '-m', message, '--allow-empty'])
  const head = (await git(REPO, ['rev-parse', 'HEAD'])).trim()
  return head
}

/** 版本快照元数据条目（○版本快照管理界面用，字段对齐蓝图「版本快照元数据入库」） */
export interface SnapshotMeta {
  /** 快照 id = commit hash（与 git 一一对应，restore(point) 的 point 可传此值） */
  id: string
  /** 所属项目名（'*' 表示全库快照） */
  project: string
  /** git commit hash 全称 */
  commit: string
  /** 提交信息 */
  message: string
  /** 快照时刻（毫秒） */
  at: number
  /** 快照包含的文件数 */
  files: number
  /** 快照字节指纹（I6.md5 计算，供对账/去重） */
  digest?: string
  /** 该快照属于自动还是手动备份 */
  source: 'auto' | 'manual'
  /** 蓝图 bp-ops.md:158：完整性校验不过的标「损坏」，不进可恢复列表。 */
  damaged?: boolean
  integrity?: 'ok' | '损坏'
}

export function isDamagedSnapshot(s: SnapshotMeta | null | undefined): boolean {
  return !!s && (s.damaged === true || s.integrity === '损坏')
}

/** 读快照元数据（宽容读取：损坏视为空表，快照是可重建的元数据） */
async function readSnapshots(): Promise<SnapshotMeta[]> {
  try {
    const raw = await readFile(SNAPSHOTS_FILE, 'utf8')
    const parsed = JSON.parse(raw) as { snapshots?: SnapshotMeta[] }
    return Array.isArray(parsed.snapshots) ? parsed.snapshots : []
  } catch { return [] }
}

/** 追加快照元数据并做保留裁剪（最近 KEEP_SNAPSHOTS 份，过期删除过 I4）。 */
async function appendSnapshot(ctx: Context, meta: SnapshotMeta): Promise<void> {
  const list = await readSnapshots()
  list.push(meta)
  const expired = list.slice(0, Math.max(0, list.length - KEEP_SNAPSHOTS))
  const kept = list.slice(Math.max(0, list.length - KEEP_SNAPSHOTS))
  await mkdir(REPO, { recursive: true })
  await writeFile(SNAPSHOTS_FILE, JSON.stringify({ version: 1, snapshots: kept }, null, 2), 'utf8')
  for (const old of expired) {
    // I4 记账：快照过期删除（运维篇 §四「过期删除过 I4」）。
    await ledgerEntry(ctx, 'backup:snapshot-expired', old.project, old.id, '保留期裁剪')
  }
}

/** I4 记账（I4 已就绪；服务缺失时静默降级，绝不影响备份本身） */
async function ledgerEntry(ctx: Context, action: string, target: string, detail: string, actor = 'system'): Promise<void> {
  const ledger = getSvc<LedgerLike>(ctx, 'ledger')
  if (!ledger || typeof ledger.entry !== 'function') return
  try {
    await ledger.entry({ actor, action, target, detail: detail.slice(0, 2000), source: 'plugin' })
  } catch { /* 记账失败不得阻断备份/恢复主流程 */ }
}

/**
 * 计算快照字节指纹。
 * [I6 调用点] I6 由批次2 dev-j1 新建，接口 ctx.crypto.md5(bytes)；
 * 服务就绪后走 I6，未就绪时 fallback 到 node:crypto（纯算法，等价，保证本批独立可运行）。
 */
async function digestOf(ctx: Context, files: string[]): Promise<string | undefined> {
  const crypto = ctx.crypto
  try {
    const h = createHash('md5')
    for (const f of files) {
      const p = join(MIRROR, f)
      if (!existsSync(p)) continue
      const bytes = await readFile(p)
      if (crypto && typeof crypto.md5 === 'function') {
        // [I6 调用点] 每文件经 I6.md5 取指纹；I6 未上线时走本地 node:crypto
        h.update(await crypto.md5(bytes))
      } else {
        h.update(bytes)
      }
    }
    return h.digest('hex')
  } catch { return undefined }
}

/** I5 事件发布：backup:restored（P1-2 G8→G10 解耦）。
 *  裁定（lead 2026-11-27）：I5 总线最终统一到 ctx.eventBus（dev-i5 源码 super(ctx,'eventBus')）；
 *  ctx.events 是 cordis 内建 EventsService（无 publish），仅作兜底兼容。 */
function publishRestored(ctx: Context, project: string, point: string): void {
  const payload = { project, point }
  try {
    const bus = getSvc<EventBusLike>(ctx, 'eventBus')
    if (bus && typeof bus.publish === 'function') {
      bus.publish('backup:restored', payload, 'privhub-git-backup')
      return
    }
    const events = ctx.events as unknown as { publish?: (type: string, payload: unknown, from?: string) => void }
    if (events && typeof events.publish === 'function') {
      events.publish('backup:restored', payload, 'privhub-git-backup')
      return
    }
    // 两服务均未挂载的极端精简装配：仅留日志，绝不抛错打断恢复应答。
    ctx.logger?.warn?.('[gitbackup] I5 事件总线不可用，backup:restored 未发布')
  } catch { /* 事件发布失败不得影响恢复结果 */ }
}

/* ============ J4 服务面：供 G8 编排内部调用（零 HTTP 开销），同时驱动 HTTP 路由 ============ */
export class BackupService {
  constructor(private readonly ctx: Context) {}

  /** issue#17：编排层开总记录前的引擎就绪探测（git 可用才允许建 backup:run 任务）。 */
  async ready(): Promise<boolean> {
    return probeGit()
  }

  /** backup.snapshot(project)：Git commit + 版本快照元数据入库。project 可省略（全库快照）。 */
  async snapshot(project: string, message = 'auto: 文件变更备份', source: 'auto' | 'manual' = 'auto'): Promise<SnapshotMeta | null> {
    if (!(await probeGit())) return null
    const head = await commitAll(message)
    if (!head) return null
    const relFiles = await walkFiles(MIRROR)
    const digest = await digestOf(this.ctx, relFiles)
    const meta: SnapshotMeta = {
      id: head,
      project: project || '*',
      commit: head,
      message,
      at: Date.now(),
      files: relFiles.length,
      digest,
      source,
    }
    await appendSnapshot(this.ctx, meta)
    await ledgerEntry(this.ctx, 'backup:snapshot', meta.project, head, message)
    return meta
  }

  /** backup.list：按项目列出快照（版本快照管理界面用），project 省略列全部。 */
  async list(project?: string): Promise<SnapshotMeta[]> {
    const all = (await readSnapshots()).filter((s) => !isDamagedSnapshot(s))
    return project ? all.filter((s) => s.project === project || s.project === '*') : all
  }

  /**
   * backup.restore(point)：point = 快照 id（commit hash）或快照元数据对象。
   * 覆盖写回目标项目文件；完成后 I5 发布 backup:restored（P1-2）。
   */
  async restore(point: string, project: string, path?: string): Promise<{ ok: boolean; restored?: string; error?: string }> {
    if (!/^[0-9a-fA-F]{7,40}$/.test(point)) return { ok: false, error: 'point/commit 格式无效' }
    await ensureRepo()
    // point 可以是快照元数据 id（= commit hash），直接当 git commit 用。
    const rel = path ? 'mirror/' + project + '/' + path : 'mirror/' + project
    try {
      await git(REPO, ['checkout', point, '--', rel])
      const restored = join(MIRROR, project, path ?? '')
      if (!existsSync(restored)) return { ok: false, error: '该版本不存在此项目/文件' }
      if (path) {
        const target = join(DATA_FILES, project, path)
        await mkdir(dirname(target), { recursive: true })
        // [J1 调用点] 恢复后的字节写回应经 J1.store.write（字节唯一通道）。
        // 当前 J1 由批次2 dev-j1 改造中，写回沿用镜像 copy 机制（等价于字节搬运）；
        // J1.store.write 就绪后把此处替换为 await ctx.store.write(bytes, project)。
        await copyFile(restored, target)
      } else {
        // 整项目恢复：把镜像目录整体拷回项目根（增量覆盖，保留现有额外文件）。
        const targetRoot = join(DATA_FILES, project)
        await mkdir(targetRoot, { recursive: true })
        for (const f of await walkFiles(restored)) {
          await mkdir(dirname(join(targetRoot, f)), { recursive: true })
          await copyFile(join(restored, f), join(targetRoot, f))
        }
      }
      await ledgerEntry(this.ctx, 'backup:restored', project, point, '恢复完成')
      publishRestored(this.ctx, project, point)
      return { ok: true, restored: restored }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      await ledgerEntry(this.ctx, 'backup:restore-failed', project, point, error)
      return { ok: false, error }
    }
  }

  /** [J1 调用点] 按物理 ID 经 J1.store.read 读字节（供恢复时对账/校验用，J1 就绪后可用）。 */
  async readBytes(id: string): Promise<Buffer | null> {
    const store = getSvc<StoreLike>(this.ctx, 'store')
    if (!store || typeof store.read !== 'function') return null
    try {
      const bytes = await store.read(id)
      return Buffer.from(bytes)
    } catch { return null }
  }
}

export function apply(ctx: Context): void {
  /* 单一来源：直接使用 ctx.privhub 的权威类型（此前本地重抄一份 unknown 影子类型，
   * 既多余又让 req/res 退化成 unknown——已删）。 */
  const svc = getSvc<PrivHubLike>(ctx, 'privhub')
  if (!svc) throw new Error('[gitbackup] 核心服务 ctx.privhub 未就绪，插件无法装配')
  /* 维护态单一真相在 core：全站写操作由 core.route 统一隔离，本插件只负责置位与对账解除。 */
  const maintenance = svc.maintenance
  const backup = new BackupService(ctx)
  /* 2026-11-27 修：cordis 禁止直接赋值 ctx.xxx（cannot set property without provide），
   * 与 ctx.store / ctx.privhubAuth 同款。改用 ctx.provide，消费方 ctx.backup 写法不变。 */
  ctx.provide('backup', backup)

  /* I5 启动声明（I5 已就绪）：backup:restored 由本插件发布，G10 订阅后触发对账。 */
  try { getSvc<EventBusLike>(ctx, 'eventBus')?.declareEmit?.('backup:restored', 'privhub-git-backup', 'J4 恢复完成 → G10 对账') } catch { /* 可选 */ }

  /* D11：启动探测 git。缺失时【显著告警并关闭定时器】，
   * 而不是每 60 秒静默失败——"以为有备份、实际没有"比没有备份更危险。
   *
   * 蓝绿待命槽：ensureRepo / 周期 commit 都是写操作，预热期间（旧槽仍在服务）
   * 不得启动；控制层激活后再补跑。onActivate 在非待命进程上立即执行，语义与
   * 原来的「挂载即启动」完全一致。 */
  /* G8 编排层：定时器跟开机走 + 错过补跑 + 总记录/逐原子/收总记录。
   * 间隔与保留份数读 G16 系统设置（backupIntervalMin / backupKeepCount）。
   * POLL_MS 降级为调度器的巡检粒度常量（实际间隔由设置决定）。 */
  void POLL_MS
  const scheduler = startScheduler(ctx)
  const offActivate = svc.onActivate(() => {
    void (async () => {
      const has = await probeGit()
      if (!has) {
        const msg = '[gitbackup] 未检测到 git，自动备份已【停用】；探测原因：'
          + (gitProbeError || 'git --version 失败')
          + '。请安装 git 并确保其在 PATH 中，或改用其它备份方式。'
        try { ctx.logger?.error?.(msg) } catch { /* logger 不可用 */ }
        console.error(msg)
        return
      }
      /* 文件库根不存在时，备份会「看起来在跑、实际什么都没备份」。
       * 显式根缺失在启动阶段已被 store-paths 拦下；这里覆盖默认根被指到别处的情况。 */
      if (!existsSync(DATA_FILES)) {
        const msg = '[gitbackup] 文件库根不存在：' + DATA_FILES
          + '（用户文件备份将为空；请确认 PRIVHUB_DATA_FILES / config/store.json 的 dataFiles 指向真实库）'
        console.warn(msg)
      }
      try { await ensureRepo() } catch (e) {
        ctx.logger?.error?.('[gitbackup] 仓库初始化失败: ' + (e instanceof Error ? e.message : String(e)))
      }
      scheduler.activate()
    })()
  })
  /* P1-2：G8 订阅 backup:restored 只做可观测性；恢复后不直调 G10。
   * 真正对账由 G10 自己订阅同一事件，二者无横向引用。 */
  const offRestored = subscribeRestored(ctx)
  /* 卸载清理走 ctx.effect（cordis 不派发 'dispose' 事件） */
  ctx.effect(() => () => { scheduler.stop(); offRestored(); offActivate() })

  /* ================= 蓝图 J4 API（新路径） ================= */

  /** backup.snapshot(project) —— POST /privhub/api/backup/snapshot */
  svc.route('/privhub/api/backup/snapshot', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    let body: { project?: string; message?: string }
    try { body = JSON.parse(await readBody(req)) } catch { body = {} }
    const project = String(body.project ?? '*')
    if (project !== '*' && !svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    const msg = String(body.message ?? '').trim() || 'manual: ' + u.username
    try {
      /* G8 编排：指定项目时直接调 J4.snapshot（保留原响应形状）；
       * 全库（'*'）走编排层，拿到总记录 + 逐项目原子 + 收总记录。 */
      if (project !== '*') {
        const snap = await backup.snapshot(project, msg, 'manual')
        json(res, 200, {
          ok: snap !== null,
          snapshot: snap,
          commit: snap?.commit ?? null,
          changed: snap !== null,
        })
        return
      }
      const run = await runBackup(ctx, { actor: u.username, source: 'manual', message: msg })
      json(res, 200, {
        ok: run.ok,
        jobId: run.jobId,
        projects: run.projects,
        snapshots: run.snapshots,
        trimmed: run.trimmed,
        keep: run.keep,
        error: run.error,
      })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '备份失败' })
    }
  }, 'backup-snapshot')

  /** backup.restore(point) —— POST /privhub/api/backup/restore
   * 蓝图 bp-ops.md:154-159：整库恢复点 + 仅系统管理员 + 二次确认 + 维护窗口隔离 +
   * 恢复前即时保护快照 + 恢复失败回滚保护点 + 损坏快照不入可恢复列表。 */
  svc.route('/privhub/api/backup/restore', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const sysAdmin = u.role === 'system_admin' || u.role === 'sys_admin'
    if (!sysAdmin) return json(res, 403, { ok: false, error: '无权限：恢复仅系统管理员可用' })
    if (maintenance.active) return json(res, 409, { ok: false, error: '维护窗口进行中，恢复期间隔离用户操作' })
    let body: { point?: string; project?: string; path?: string; confirm?: boolean }
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    if (body.confirm !== true) return json(res, 400, { ok: false, error: '恢复须二次确认（confirm:true）' })
    const point = String(body.point ?? '')
    const project = String(body.project ?? '*')
    const path = String(body.path ?? '')
    if (!/^[0-9a-fA-F]{7,40}$/.test(point)) return json(res, 400, { ok: false, error: 'point/commit 格式无效' })
    const meta = (await backup.list()).find((s) => s.commit === point || s.id === point)
    if (isDamagedSnapshot(meta ?? null) || (meta && !await probeGit())) {
      return json(res, 409, { ok: false, error: '快照完整性校验不过或备份卷不可用，不进入可恢复列表' })
    }
    // 单文件恢复时目标必须存在（沿用旧 restore 的语义）；整项目/整库恢复跳过此项。
    if (path && project !== '*') {
      const target = await svc.resolveReal(project, path)
      if (target === null) return json(res, 404, { ok: false, error: '文件不存在' })
    }
    /* 恢复前即时快照作为保护点（备份卷可用时）。 */
    const protect = await backup.snapshot(project, 'protect: pre-restore ' + u.username, 'manual').catch(() => null)
    maintenance.active = true
    maintenance.reason = 'restore'
    maintenance.startedAt = Date.now()
    maintenance.protectPoint = protect?.commit ?? ''
    maintenance.reconcileRequired = true
    try {
      const r = await backup.restore(point, project === '*' ? '' : project, path || undefined)
      if (!r.ok) throw new Error(r.error ?? '恢复失败')
      await ledgerEntry(ctx, 'backup:restore-maintenance', project || '*', point, '恢复完成，待强制对账通过后才解除维护态')
      json(res, 200, {
        ok: true, point, project, restored: r.restored, protectPoint: maintenance.protectPoint,
        reconcileRequired: true, maintenance: { ...maintenance },
        message: '恢复完成，维护态保持；须强制对账通过后才解除',
      })
    } catch (e) {
      /* 恢复失败/中断 → 回滚到恢复前保护点，保持原系统可用，不半恢复。 */
      if (maintenance.protectPoint) {
        await backup.restore(maintenance.protectPoint, project === '*' ? '' : project, path || undefined).catch(() => null)
      }
      maintenance.active = false
      maintenance.reconcileRequired = false
      const error = e instanceof Error ? e.message : String(e)
      await ledgerEntry(ctx, 'backup:restore-rollback', project || '*', maintenance.protectPoint || point, error)
      json(res, 500, { ok: false, error: '恢复失败，已回滚保护点：' + error })
    }
  }, 'backup-restore')

  /** 恢复后强制对账（蓝图 bp-ops.md:155）：三类差异归零或逐条由系统管理员确认后才解除维护态。 */
  svc.route('/privhub/api/backup/reconcile-confirm', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const sysAdmin = u.role === 'system_admin' || u.role === 'sys_admin'
    if (!sysAdmin) return json(res, 403, { ok: false, error: '无权限：仅系统管理员可对账解除维护态' })
    if (!maintenance.active) return json(res, 409, { ok: false, error: '当前不在恢复维护态' })
    let body: { confirm?: boolean; acknowledged?: string[] }
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    if (body.confirm !== true) return json(res, 400, { ok: false, error: '强制对账解除须二次确认（confirm:true）' })
    const fi = getSvc<{
      reconcile(input?: { actor?: string }): Promise<{
        ok: boolean; error?: string
        value?: { orphan: string[]; dangling: string[]; corrupt: string[]; job_id: string }
      }>
    }>(ctx, 'fileindex')
    const r = fi ? await fi.reconcile({ actor: u.username }).catch(() => null) : null
    if (!r || !r.ok || !r.value) {
      return json(res, 500, { ok: false, error: '强制对账失败：' + (r?.error ?? '文件索引服务未就绪') })
    }
    const { orphan, dangling, corrupt, job_id } = r.value
    const allDiffs = [
      ...orphan.map((x) => 'orphan:' + x),
      ...dangling.map((x) => 'dangling:' + x),
      ...corrupt.map((x) => 'corrupt:' + x),
    ]
    const acked = new Set(Array.isArray(body.acknowledged) ? body.acknowledged : [])
    const pending = allDiffs.filter((x) => !acked.has(x))
    if (pending.length) {
      return json(res, 409, {
        ok: false,
        error: '对账存在差异，须逐条确认后才解除维护态',
        reconcile: { orphan, dangling, corrupt, job_id },
        pending,
      })
    }
    maintenance.active = false
    maintenance.reconcileRequired = false
    await ledgerEntry(ctx, 'backup:reconcile-confirm', '*', job_id,
      `强制对账通过并解除维护态：orphan=${orphan.length} dangling=${dangling.length} corrupt=${corrupt.length}`)
    json(res, 200, { ok: true, maintenance: { ...maintenance }, reconcile: { orphan, dangling, corrupt, job_id } })
  }, 'backup-reconcile-confirm')

  /** backup.list —— GET /privhub/api/backup/list */
  svc.route('/privhub/api/backup/list', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    const url = new URL(String((req as { url?: string }).url ?? '/'), 'http://x')
    const project = url.searchParams.get('project') ?? ''
    if (project && !svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    try {
      const snapshots = await backup.list(project || undefined)
      json(res, 200, { ok: true, snapshots, count: snapshots.length })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '快照列表读取失败' })
    }
  }, 'backup-list')

  /* ================= 旧路径别名（前端零改动兼容） =================
   * 隐藏依赖：privhub-files-edit-md/client 调 gitbackup/commit；
   * privhub-admin-console/client/panels 调 gitbackup/status 与 gitbackup/commit。 */

  /** 手动/即时备份（旧路径别名 → backup.snapshot） */
  svc.route('/privhub/api/gitbackup/commit', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    let body: { project?: string; message?: string }
    try { body = JSON.parse(await readBody(req)) } catch { body = {} }
    const project = String(body.project ?? '*')
    const msg = String(body.message ?? '').trim() || 'manual: ' + u.username
    try {
      const snap = await backup.snapshot(project, msg, 'manual')
      json(res, 200, { ok: true, commit: snap?.commit ?? null, changed: snap !== null })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '备份失败' })
    }
  }, 'gitbackup-commit')

  /** D11：备份可用性状态（前端/运维可见，避免"以为在备份"） */
  svc.route('/privhub/api/gitbackup/status', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    const probe = await probeGitInfo()
    const info = await scheduler.info()
    json(res, 200, {
      ok: true,
      gitAvailable: probe.available,
      /** issue#18：进程级 git 缓存的探测原因与时刻（生产排障用），以及调度失败/暂停状态。 */
      gitProbeReason: probe.reason,
      gitProbeAt: probe.probedAt,
      consecutiveFailures: info.consecutiveFailures,
      paused: info.paused,
      pausedUntil: info.pausedUntil,
      lastFailureAt: info.lastFailureAt,
      lastError: info.lastError,
      autoBackup: probe.available && info.running,
      scope: { files: DATA_FILES, system: SYSTEM_BACKUP_FILES },
      libraryMissing: !existsSync(DATA_FILES),
      maintenance: { ...maintenance },
      note: probe.available ? undefined : '未检测到 git，自动备份未运行' + (probe.reason ? '：' + probe.reason : ''),
    })
  }, 'gitbackup-status')

  /** G8 调度状态（新增，运维可见：间隔/保留份数/上次调度/下次预期） */
  svc.route('/privhub/api/backup/schedule', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    json(res, 200, { ok: true, schedule: await scheduler.info() })
  }, 'backup-schedule')

  /** 历史（旧路径）：该文件的 git log --follow */
  svc.route('/privhub/api/gitbackup/history', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    const url = new URL(String((req as { url?: string }).url ?? '/'), 'http://x')
    const project = url.searchParams.get('project') ?? ''
    const path = url.searchParams.get('path') ?? ''
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    try {
      await ensureRepo()
      const rel = 'mirror/' + project + '/' + path // git 跟踪路径含 mirror/ 前缀（正斜杠）
      const log = (await git(REPO, ['log', '--follow', '--format=%H|%at|%s', '--', rel])).trim()
      const out = log ? log.split('\n').map((l) => {
        const [hash, at, ...msgParts] = l.split('|')
        return { commit: hash, at: Number(at), message: msgParts.join('|') }
      }) : []
      json(res, 200, { ok: true, history: out })
    } catch (e) {
      json(res, 500, { ok: false, error: e instanceof Error ? e.message : '历史读取失败' })
    }
  }, 'gitbackup-history')

  /** 回滚（旧路径别名 → backup.restore，单文件，git checkout 到 mirror 工作区 → 覆盖原文件） */
  svc.route('/privhub/api/gitbackup/restore', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    let body: { project?: string; path?: string; commit?: string; point?: string }
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const project = String(body.project ?? '')
    const path = String(body.path ?? '')
    const point = String(body.point ?? body.commit ?? '')
    // S10 修复：commit 会作为参数传给 git，必须校验格式（防选项注入 / 异常输入）。
    // 注：用的是 execFile 无 shell，故非命令注入；但以 '--' 开头的值仍会被 git 当选项解析。
    if (!/^[0-9a-fA-F]{7,40}$/.test(point)) return json(res, 400, { ok: false, error: 'commit 格式无效' })
    if (!svc.canAccess(u, project)) return json(res, 403, { ok: false, error: '无权限' })
    // S10 修复：回滚 = 覆盖写文件，必须与其它写路径一致地经过文件级 ACL 裁决。
    const aclD = getSvc<AclLike>(ctx, 'acl')?.can(u, 'edit', project, path)
    if (aclD && !aclD.allow) return json(res, 403, { ok: false, error: 'ACL 拒绝访问' })
    const target = await svc.resolveReal(project, path)
    if (target === null) return json(res, 404, { ok: false, error: '文件不存在' })
    const r = await backup.restore(point, project, path)
    if (!r.ok) return json(res, 500, { ok: false, error: r.error ?? '回滚失败' })
    json(res, 200, { ok: true })
  }, 'gitbackup-restore')
}
