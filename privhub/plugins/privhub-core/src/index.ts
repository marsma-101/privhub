/**
 * 私域枢纽核心插件（privhub-core）
 *
 * 唯一持有共享状态的插件：封装账号/会话/回收站持久化、data-files 文件根
 * 与权限判定，以 cordis Service 形式挂到 `ctx.privhub` 供各 privhub-* 业务
 * 插件（auth/files/trash/admin）消费。本插件自身不暴露任何 HTTP 接口——
 * 接口按域归属各业务插件，路由注册通过 svc.route() 复用底座 webServer。
 *
 * 数据模型：
 *   - users.json       账号列表（密码 scrypt 盐哈希、角色、负责的项目、个人空间目录）
 *   - data-files/      文件存储根，顶层文件夹即「项目」
 *                      另有一类特殊顶层文件夹＝用户「个人空间」，在 users[].personalDir 登记，
 *                      不属于项目：仅归属者本人可见可访问（管理员亦不可见，只能看到审计记录）、
 *                      不参与查重/向量化/全文索引、且系统永不自动删除。
 *   - sessions.json    持久会话（token -> username）
 *   - trash.json + data-files/.trash/  回收站记录与实体文件
 *
 * ## J3 拆分状态（批次2，2026-11-27）
 *   - **账号/会话 → 已迁移完成（I1 / privhub-auth）**：下方 users/sessions 字段与
 *     loadUsers/loadSessions/me/hashPassword/verifyPassword/requireUser 等保留为
 *     【兼容层】（全仓 ~40 插件仍经 ctx.privhub 调用，签名不得改）。新代码请走
 *     ctx.privhubAuth（I1）。本兼容层与 I1 读同一份 data/users.json / sessions.json，
 *     密码哈希同格式，互不破坏。
 *   - **项目/回收站 → 权威归 J3（privhub-project）**：createProject /
 *     moveProjectToTrash / loadTrash / saveTrash / restoreTrash / purgeTrash /
 *     purgeExpiredTrash 等保留为【兼容层】（全仓 200+ 处调用点，签名不得改）。
 *     分工避免成环：①【记录读写】loadTrash/saveTrash 委托 J3（记录权威归 J3，
 *     同一份 data/trash.json 不迁移）；②【实体搬迁】moveProjectToTrash/
 *     restoreTrash/purgeTrash/purgeExpiredTrash 保留底层实现，由 J3 的 proj.delete/
 *     trashRestore 向下调用（J3 → core 单向，不反向）。
 *   - **公共件下沉**：file-exts / json-store / events / http-range 的稳定再导出见
 *     ./public-api.ts；原 import 路径保持有效（不改其他插件文件）。
 *   - 权限兜底 → I2（批次3）；本文件的 canAccess 等暂保留兼容。
 *
 * @module privhub-core
 */

import { readFile, writeFile, mkdir, readdir, stat, rename, unlink, rm, realpath } from 'node:fs/promises'
import { join, resolve, extname, sep, dirname, basename } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
/* 【扩展名一处定义】全仓的扩展名分类都取自本模块（详见该文件头：一处定义 + 各处显式派生）。 */
import { isImageExt, isMediaExt, isPreviewTextExt } from './file-exts'
import { readJsonStore } from './json-store'
/* 托管判定与令牌发现统一口径（蓝图 5.1④）：core 控制接口与 update 面板共用同一实现。 */
import { controlToken as discoverControlToken, managed as isManaged, deploymentLabel } from './control-token'

export const name = 'privhub-core'
export const inject = ['webServer', 'storage']

/**
 * 角色（三层，2026-11-15 主人定；2026-12-03 值域统一）。
 *
 *   system_admin / sys_admin  系统管理员：最高权限。账号、角色、系统本体（存储/更新/
 *                             迁移/自检/集成/审计/权限开关表）都归它。
 *   admin / project_admin     管理员：**只管业务与用户**——数据文件、用户与项目权限、
 *                             内容治理（标签/模板/发布/回收站）。碰不到「系统相关设置」。
 *   user                      用户：只能动文件（读写自己有权访问的项目文件、协作元数据）。
 *
 * 两套值域并列（`admin` ≡ `project_admin`，`system_admin` ≡ `sys_admin`），
 * 判定与归一**只在 ./roles 一处定义**，core / auth / svc-cap / svc-acl 共用，
 * 不再各写一份（此前三份漂移导致 project_admin 被 core 降级为 user）。
 */
/* 角色类型与判定统一到 ./roles（单一事实来源）。这里保留同名再导出，
 * 全仓既有 `import { roleAtLeast } from 'privhub-core'` 的写法零改动。
 * 类型字面量保持老三段在前（历史源码契约断言按此前缀匹配），新值追加在后。 */
export type Role = 'system_admin' | 'admin' | 'user' | 'project_admin' | 'sys_admin'
export {
  ROLE_RANK, isRole, roleAtLeast, isManagerRole, roleRank, isSystemRole,
  normalizeRole, canonicalRole,
} from './roles'
import { isManagerRole, normalizeRole, type Role as RoleValue } from './roles'

/** 角色中文名（界面与文档共用一处，避免两处漂移）。 */
export const ROLE_LABEL: Record<RoleValue, string> = {
  system_admin: '系统管理员',
  sys_admin: '系统管理员',
  admin: '管理员',
  project_admin: '管理员',
  user: '用户',
}

/* D4：系统 JSON 数据文件的统一读取入口（损坏 → 隔离 + 抛错，绝不静默当空数据）。
 * 从这里转出，方便各插件沿用「一处 import core」的既有写法。 */
export { readJsonStore, readJsonStoreLenient, assertStoreWritable, CorruptDataError, UserVisibleError } from './json-store'

export interface UserRecord {
  username: string
  password: string   // scrypt 盐哈希格式 salt:hash
  displayName: string
  role: Role
  projects: string[] // 有权限的项目文件夹名（管理员忽略此字段，默认全部）
  /**
   * 个人空间目录名（data-files 下的顶层文件夹，与 displayName 同步）。
   * 未开通个人空间的历史账号为 undefined。
   */
  personalDir?: string
}

/** 回收站一条记录。 */
export interface TrashRecord {
  id: string
  project: string
  relPath: string
  name: string
  isDir: boolean
  /** 是否为「整个项目」被删除（relPath 为 ''） */
  isProject?: boolean
  deletedBy: string
  deletedAt: number
}

/**
 * 上传上限的**保守回落值**（2GB）。
 *
 * 正常上限不再写死在这里：它来自 `data/settings.json` 的 `maxUploadMB`
 * （0 = 不限），由 `PrivHubStore.uploadLimitBytes()` 在每次上传时读取 ——
 * 否则管理员在设置面板把上限调到 4GB/8GB 也不会生效（旧实现的实际缺陷）。
 * 这个常量只在「settings.json 存在但读/解析失败」时兜底，避免损坏的配置
 * 把原本设过的小上限静默放开成无限。
 */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024

/** 文本在线预览的体积上限（10 MB）。
 *
 *  来历：原为 512 KB，用户要求「抬到 10 MB」（覆盖 `AI小说研究/参考文/` 下的 5 本书，
 *  实测最大 2.4 MB）。上限的作用是**不让整份文件被读进内存并塞进 JSON 响应**，
 *  不是「能不能看」——超限仍如实回带 size 与 limit，由界面说清「多大、超了多少」。
 *  注意：这是**本服务（预览）自己的**阈值，与 files-export / files-fulltext /
 *  svc-search / files-kg 等插件各自的阈值无关，那些一律不动。 */
export const MAX_TEXT_PREVIEW_BYTES = 10 * 1024 * 1024

export interface Config {
  usersFile: string
  dataRoot: string
  /** 会话有效天数（A8：会话 TTL + 滑动续期），默认 7 */
  sessionTtlDays: number
}

/** 装配后存储自检结果（GitHub issue #2 / REQ-4）。 */
export interface StoreCheckResult {
  ok: boolean
  /** 硬失败原因（库不可读 / 抽样解密失败）；ok=false 时必有值 */
  error?: string
  codeRoot: string
  dataRoot: string
  library: {
    dataFiles: string
    exists: boolean
    /** 顶层可见条目（项目 + 个人空间） */
    entries: number
    projects: number
    personalSpaces: number
  }
  key: { source: string; file: string; env: boolean }
  sample: {
    ok: boolean
    label: string
    file?: string
    error?: string
    /** 若抽样的是库内文件，这里是相对库根的路径 */
    libraryFile?: string
  }
  /** 回收站根与配置库根的一致性（issue #2 / REQ-5） */
  trash?: { dataFiles: string; trashDir: string; ok: boolean; reason: string }
  warnings: string[]
  strict: boolean
  at: string
}

export const Config: z<Config> = z.object({
  usersFile: z.string().default(''),
  dataRoot: z.string().default(''),
  sessionTtlDays: z.number().default(7),
})

/** 项目根：由启动脚本注入 PRIVHUB_ROOT；缺省回退 cwd，兼容旧启动方式。 */
const codeRootDir = process.env.PRIVHUB_ROOT?.trim() || process.cwd()
/** 系统数据根：其下 data/ 存 users/sessions/audit/trash；未设置时回落应用根。
 *  控制槽（PRIVHUB_SLOT）必须拿到显式数据根：缺则拒绝启动（store-paths 已先行拦截，
 *  这里再守一道，覆盖直接 import 本模块的场景）；dev 无 SLOT 保留回落。 */
const slotFlag = process.env.PRIVHUB_SLOT?.trim()
if (slotFlag && !process.env.PRIVHUB_DATA_ROOT?.trim()) {
  throw new Error(`控制槽 ${slotFlag} 缺少 PRIVHUB_DATA_ROOT，拒绝以应用根冒充数据根启动`)
}
const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || codeRootDir
/** 文件库根（项目 / 个人空间）：可独立于系统数据根（GitHub issue #2 / REQ-1、REQ-3）。 */
const defaultDataFilesDir = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')

function resolvePath(value: string, fallback: string): string {
  const t = value.trim()
  return t === '' ? fallback : resolve(t)
}

/* ============ 蓝绿热更新（写入冻结） ============ */

/** 视为「写操作」的方法。冻结期间只有这些请求会被拒绝；读请求照常服务。 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * 运行时控制端点：它们自身要能在冻结状态下工作（否则无法解冻 / 查询状态），
 * 因此不参与冻结拦截与在途写计数。
 */
const CONTROL_ROUTES = new Set([
  '/privhub/api/runtime/state',
  '/privhub/api/runtime/freeze',
  '/privhub/api/runtime/unfreeze',
  '/privhub/api/runtime/shutdown',
  '/privhub/api/runtime/reload',
  '/privhub/api/runtime/activate',
  '/privhub/api/runtime/store-check',
])

/**
 * 恢复维护窗口（蓝图 bp-ops.md:154-155）：恢复期间除登录与状态查询外拒绝写入与新操作；
 * 恢复后须强制对账通过才解除维护态。这些 POST 端点自身要在维护态下工作。
 */
const MAINTENANCE_EXEMPT = new Set([
  '/privhub/api/auth/login',
  '/privhub/api/auth/verify',
  '/privhub/api/session/check',
  '/privhub/api/backup/restore',
  '/privhub/api/backup/reconcile-confirm',
])

/** 应用版本：health 与 runtime 状态共用；异步读取，请求到来时通常已就绪。 */
let appVersion = 'unknown'

function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

interface UserView {
  username: string
  displayName: string
  role: Role
  projects: string[]
  /** 本人个人空间目录名；未开通为 undefined。前端据此在项目列表里标记「我的空间」。 */
  personalDir?: string
}

/* ============ HTTP 共享工具（供各业务插件 import） ============ */

export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    // A13：安全响应头基线
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

/** S1：JSON/表单请求体默认上限 16MB（chunked 无 content-length 时由本函数兜底）。 */
export const MAX_BODY_BYTES = 16 * 1024 * 1024

/** 请求体超限错误（调用方据此回 413 而非 400）。 */
export class BodyTooLargeError extends Error {
  readonly statusCode = 413
  constructor(limit: number) {
    super(`请求体过大（上限 ${Math.floor(limit / 1024 / 1024)}MB）`)
    this.name = 'BodyTooLargeError'
  }
}

/** 判断错误是否为请求体超限。 */
export function isBodyTooLarge(e: unknown): boolean {
  return e instanceof BodyTooLargeError || (typeof e === 'object' && e !== null && (e as { statusCode?: number }).statusCode === 413)
}

/**
 * 读取文本请求体（有上限）。
 * S1：默认 16MB，超限即以 413 语义 reject 并断开，避免无界累积打爆进程内存。
 * 需要更大体积的路由显式传入 max。
 */
export function readBody(req: IncomingMessage, max: number = MAX_BODY_BYTES): Promise<string> {
  return new Promise((ok, reject) => {
    const limit = max > 0 ? max : MAX_BODY_BYTES
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        req.destroy()
        reject(new BodyTooLargeError(limit))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * S1：读取并解析 JSON 请求体，失败时**已代为响应**（413 体积超限 / 400 JSON 非法）。
 * 返回 null 表示已响应，调用方直接 `return`。
 */
export async function readJsonBody<T = unknown>(
  req: IncomingMessage,
  res: ServerResponse,
  max?: number,
): Promise<T | null> {
  try {
    return JSON.parse(await readBody(req, max)) as T
  } catch (e) {
    if (isBodyTooLarge(e)) { json(res, 413, { ok: false, error: '请求体过大' }); return null }
    json(res, 400, { ok: false, error: 'invalid json' })
    return null
  }
}

/** 读取原始字节请求体（文件上传用），超限则拒绝并断开。 */
export function readBodyRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((ok, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > max) {
        reject(new Error('文件过大（超过 2GB 上限）'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/* 会话 Cookie / 凭据解析：唯一实现在 ./session-cookie，三处消费方统一走它。
 * 本模块仍按原名再导出，保持所有既有 import 路径不变（web-server 静态鉴权、
 * 各业务插件经 ctx.privhub 取 tokenOf 的口径都不变）。 */
import { SESSION_COOKIE, cookieToken, tokenOf, sessionSetCookie, sessionClearCookie } from './session-cookie'
export { SESSION_COOKIE, cookieToken, tokenOf, sessionSetCookie, sessionClearCookie } from './session-cookie'

/* ============ 密码：scrypt 盐哈希（Node 内置，自包含） ============ */

export function hashPassword(raw: string): string {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(raw, salt, 64).toString('hex')
  return `${salt}:${hash}`
}

export function verifyPassword(raw: string, stored: string): boolean {
  const [salt, hash] = stored.split(':')
  if (!salt || !hash) return false
  const target = Buffer.from(hash, 'hex')
  const attempt = scryptSync(raw, salt, 64)
  return target.length === attempt.length && timingSafeEqual(target, attempt)
}

/** 体积人类可读化（B/KB/MB/GB）。供 listFiles 与外部扫描类插件（引用检查等）共用一处口径。 */
export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

/**
 * `listFiles` 的返回项（`/api/list` 直接透传给前端）。
 *
 * v6 新增 `id`（主索引的稳定文件 ID）：
 *   · 前端用它拼 nginx 直读地址 `/f/<id>`；没有 id 时自动回退老的
 *     `/api/preview-raw?project=&path=`（见前端 utils.js 的 contentUrlFor）；
 *   · **磁盘回退分支拿不到 id**（那些条目还不在索引里，比如老库没扫描、
 *     或刚上传还没登记）——此时字段缺省，前端走回退，语义不变。
 *
 * 为什么不把 id 设成必填：磁盘分支本来就不产生它，设必填等于逼着那条路径
 * 编一个假 ID 出来 —— 编出来的 ID 拼进 `/f/` 就是 404，比缺省更糟。
 */
export interface FileListEntry {
  name: string
  isDir: boolean
  size: number
  sizeText: string
  mtime: string
  type: string
  /** 主索引稳定 ID；磁盘分支没有（老数据/未登记）。前端据此决定走直读还是回退。 */
  id?: string
}

/**
 * 列目录的排序口径：**目录优先，再按名称 `localeCompare`**。
 *
 * 抽成模块级函数是因为现在有两个产出点（索引分支 / 磁盘分支），
 * 两处必须逐字一致 —— 界面已有「先文件夹后文件」的肌肉记忆，换了顺序会被当成 bug。
 */
export function compareFileListEntries(a: FileListEntry, b: FileListEntry): number {
  return a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1
}

/**
 * 主索引服务（`ctx.fileindex`）在 core 侧需要的**最小**结构契约。
 *
 * 为什么不 import `FileIndexService` 的类类型：那是 L2 服务的实现，core 引它就把
 * 「派生索引」写成编译期依赖；而这里只需要一个**可选**的读能力。用结构类型 +
 * `reflect.get` 取值，索引被拆掉时 core 照样编译、照样跑（回退磁盘实现）。
 *
 * 字段声明为 `unknown` 是刻意的：索引里的数据来自磁盘，读侧一律当**不可信**来源
 * 逐项裁决（形状不对就跳过这一条），与 svc-links/svc-dup 的「宽容读取」同口径。
 */
interface FileIndexLike {
  listDirItems(project: string, subPath?: string): ReadonlyArray<{
    name?: unknown
    isDir?: unknown
    size?: unknown
    mtime?: unknown
    /** 稳定文件 ID（前端拼 `/f/<id>` 用）。形状也要裁决：非字符串一律当没有。 */
    id?: unknown
  }>
  /** v6 扁平池：池目录绝对路径（上传/读取都按它定位物理字节）。 */
  poolDir?: string
  /** v6 扁平池：按虚拟路径取条目（`resolveReal` 靠它把虚拟路径翻译成池路径）。 */
  getByPath?(project: string, virtualPath: string): unknown
  /**
   * 物理路径解析唯一事实来源（规格书 v2）：布局分派在卷服务里，
   * resolveReal 不自己拼池路径（拼了 tiered/新名文件全 404——实测）。
   */
  resolvePhysical?(entry: unknown): string | null
  /** v6 扁平池：确保池目录存在并返回它（上传落盘用）。 */
  ensurePoolDir?(): Promise<string>
  /** v6 扁平池：登记一个刚写入的新文件。 */
  createFile?(input: {
    project: string
    virtualPath: string
    physicalId: string
    size?: number
    mtime?: number
    sha256?: string
  }): { id?: unknown } | null
  /** v6 扁平池：登记一个目录条目（项目根、子目录）。位置参数，与 fileindex 一致。 */
  createDir?(project: string, virtualPath: string): { id?: unknown } | null
  /** v6 扁平池：按 id 改名。成功返回条目（对象），失败返回 null。 */
  renameEntry?(id: string, newName: string): unknown
}

/** 物理 ID 形状：32 位小写十六进制（与 fileindex 的 `newPhysicalId` 同格式）。
 *  这里做形状校验是因为索引是**派生数据**，被手工改过也不能让它拼出越界路径。 */
/** 物理 ID 的合法形状（NAMING-01 三形状并存）：新名 M日期+6位base36
 * （M20261127f8a3k2）、旧名 M日期+3位hex（M20261124a3f，迁移不改名）、
 * 老名 32 位 hex。与 fileindex/core.ts 的同口径正则保持一致（两处独立维护，
 * 改一处必须改另一处——这里没有 import 环可借，注释即契约）。
 * 放宽后直读回落的 1534/1567 两处自动支持新格式磁盘名（N-09）。 */
const PHYSICAL_ID_RE = /^(M[0-9]{8}[0-9a-z]{6}|M[0-9]{8}[0-9a-f]{3}|[0-9a-f]{32})$/

/* ---------------- v6 上传目标解析用的小工具 ---------------- */

/** 把相对目录规范成 `a/b` 形式（去首尾斜杠、反斜杠转正斜杠、折叠重复分隔符）。 */
function normalizeRel(p: string): string {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/')
}

/** 把父目录与名字拼成虚拟路径（`a/b` 形式）。空父目录就是顶层。 */
function joinVirtualPath(dir: string, name: string): string {
  const d = normalizeRel(dir)
  return d === '' ? name : d + '/' + name
}

/** 取扩展名（小写、不含点）。与 fileindex 的 `extOf` 同口径：只取最后一个点之后。 */
function extOfName(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : ''
}

/** 物理文件名用的 ID：32 位小写十六进制（与 fileindex 的 `newPhysicalId` 同格式）。
 * v2.1 规格后这里只是**兜底**——走扁平池布局时优先用 fileindex 的
 * allocPhysicalName（M日期+编号，肉眼可读）；索引不可用时才退回随机哈希。 */
function newPhysicalId(): string {
  return randomUUID().replace(/-/g, '')
}

/* ============ 共享存储服务 ============ */

declare module '@deepseek-ai/cordis' {
  interface Context {
    privhub: PrivHubStore
  }
}

/** 会话条目（A8：TTL + 滑动续期）。 */
export interface SessionEntry {
  username: string
  /** epoch 毫秒过期时间 */
  expiresAt: number
}

export class PrivHubStore extends Service {
  readonly usersFile: string
  readonly dataRoot: string
  users: Map<string, UserRecord> = new Map()
  /**
   * I1（privhub-auth）账号表接入口的状态。
   *
   * 【为什么必须有】注册只写 I1 自己的 Map，core 的 `users` 是启动快照 ——
   * 运行期注册的用户 core 查不到 ⇒ `requireUser` 全线 401；admin 的
   * user-update/delete 又用旧快照整表回写 users.json ⇒ 运行期改动重启后丢失。
   *
   * 修法：I1 在 apply 时调用 `attachAuthStore()`，core 直接**采用 I1 的
   * users / retiredDirs Map 引用**（见下方 attachAuthStore）。此后两表本就是
   * 同一份数据，读取与写入都不再需要同步逻辑。未接上时退回单表行为。
   */
  private authAttached = false
  /** 接上 I1 后，落盘统一走 I1 的 saveUsers（写的就是共享表）。 */
  private authSaveUsers: (() => Promise<void>) | null = null
  private authLoadUsers: (() => Promise<void>) | null = null
  sessions: Map<string, SessionEntry> = new Map() // token -> { username, expiresAt }
  loginFails: Map<string, { count: number; until: number }> = new Map()
  /**
   * 「退休」的个人空间目录名：改过名之后，旧名字永久保留在此，映射到原归属者。
   *
   * 为什么必须保留而不能直接释放：个人空间的数据不止在文件夹里，还散落在
   * 一批【以目录名为键】的存储中（versions/comments/meta/fulltext/回收站/
   * 收藏/最近…）。这些存储只用 canAccess 把关，而 canAccess 对管理员
   * 是「任意合法名字都放行」。一旦旧名字被释放：
   *   ① 管理员可以按旧名直接读到私人文件的历史版本正文（越权）；
   *   ② 若之后有人注册成同名，新人会拿到旧名的可见性，直接读到前任的
   *      版本历史与批注内容。
   * 保留旧名字并维持其归属，canAccess / visibleProjects 就会继续把
   * 旧名字对所有人（含管理员）挡在外面，从根上关闭这一整类越权，
   * 也无需逐个存储去补清理钩子。
   */
  private retiredDirs: Map<string, string> = new Map()
  private readonly dataDir: string
  /** 分片上传会话目录（`data/.upload-sessions/`）。
   *  系统临时数据，不属于用户文件；由 privhub-files 读写，core 只负责给出
   *  与 `PRIVHUB_DATA_ROOT` 同源的路径（避免插件各自拼数据根）。 */
  readonly uploadSessionDir: string
  private readonly sessionsFile: string
  private readonly trashFile: string
  readonly trashDir: string
  /** 会话 TTL 毫秒（auth 登录写入、me 滑动续期共用） */
  readonly sessionTtlMs: number
  /** D4：初始化完成信号——由 apply 赋值，main.ts 在 listen 前 await，避免「空用户表」竞态。 */
  ready: Promise<void> = Promise.resolve()

  /* ---- 蓝绿热更新：写入冻结状态（进程级，仅控制层可改） ---- */
  /** 冻结后新到的写请求一律 503；读请求不受影响。 */
  frozen = false
  /** 已进入 handler 且尚未完成的写请求数（冻结时等它归零再切流量）。 */
  writesInFlight = 0
  /** 在途写归零时唤醒冻结等待者。 */
  private writeWaiters = new Set<() => void>()

  /* ---- 恢复维护窗口（蓝图 bp-ops.md:154-155，全站写入单一闸门） ----
   * privhub-git-backup 置 active=true 后，全站写请求在此统一 503；
   * 恢复成功后保持 active=true，须系统管理员跑强制对账通过才解除。 */
  maintenance = {
    active: false,
    reason: '',
    startedAt: 0,
    protectPoint: '',
    reconcileRequired: false,
  }

  /* ---- 前台请求延迟采样（bp-3C §6.5 第四道前端延迟闸门，P1-08） ----
   * 只采非迁移、非控制、非长连接请求的耗时；空闲基线仅在后台迁移未激活时更新。 */
  backgroundMigrationActive = false
  private frontSamples: Array<{ at: number; ms: number }> = []
  private idleBaselineP95Ms = 100
  setBackgroundMigrationActive(active: boolean): void {
    this.backgroundMigrationActive = active
  }
  frontLatencyStats(windowMs = 60000): { p95Ms: number | null; baselineP95Ms: number; samples: number } {
    const cutoff = Date.now() - windowMs
    const vals = this.frontSamples.filter((s) => s.at >= cutoff).map((s) => s.ms).sort((a, b) => a - b)
    const p95 = vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.95))] : null
    return { p95Ms: p95, baselineP95Ms: this.idleBaselineP95Ms, samples: vals.length }
  }
  private noteFrontLatency(path: string, ms: number): void {
    if (path.startsWith('/privhub/api/migration/') || CONTROL_ROUTES.has(path) || ms > 30000) return
    this.frontSamples.push({ at: Date.now(), ms })
    if (this.frontSamples.length > 2000) this.frontSamples.splice(0, this.frontSamples.length - 2000)
    if (!this.backgroundMigrationActive) {
      const s = this.frontLatencyStats()
      if (s.p95Ms !== null && s.samples >= 10) this.idleBaselineP95Ms = s.p95Ms
    }
  }

  /* ---- 蓝绿热更新：待命（standby）状态 ----
   *
   * 新槽在旧槽仍在服务时先启动预热（冷启动可达数十秒）。预热期间它绝不能
   * 执行后台写任务（回收站清理 / RAG 重建 / 会话清理 / 备份…），否则两个
   * 进程会并发写同一个数据根。控制层以 PRIVHUB_STANDBY=1 启动目标槽，
   * 各定时任务检查这里的状态；切换流量前控制层调用 /runtime/reload 刷新
   * 文件态缓存，再调用 /runtime/activate 解除待命并启动延后的后台任务。 */
  standby = process.env.PRIVHUB_STANDBY === '1'
  private activateHooks: Array<() => void | Promise<void>> = []

  constructor(ctx: Context, private config: Config) {
    super(ctx, 'privhub')
    this.usersFile = resolvePath(config.usersFile, join(dataRootDir, 'data', 'users.json'))
    this.dataRoot = resolvePath(config.dataRoot, defaultDataFilesDir)
    this.dataDir = join(dataRootDir, 'data')
    this.uploadSessionDir = join(this.dataDir, '.upload-sessions')
    this.sessionsFile = join(this.dataDir, 'sessions.json')
    this.trashFile = join(this.dataDir, 'trash.json')
    this.trashDir = join(this.dataRoot, '.trash')
    this.sessionTtlMs = (config.sessionTtlDays > 0 ? config.sessionTtlDays : 7) * 24 * 3600 * 1000
  }

  /**
   * 单文件上传上限（字节）。**唯一事实来源 = `data/settings.json` 的 `maxUploadMB`**，
   * 返回 0 表示不限。
   *
   * 为什么放在 core：`privhub-shell-settings`（L3）负责写设置，`privhub-files`（L1）
   * 负责上传，两者不能互相 import；由 core 在请求时读同一份文件，避免「设置面板
   * 允许 8GB、上传路由却仍硬编码 2GB」的口径分裂（GitHub issue #1 P0#3）。
   *
   * 文件不存在（从未改过设置）=> 不限（与 settings 默认 0 一致）；
   * 文件存在但读/解析失败 => 保守回落 2GB，绝不因配置损坏而静默放开上限。
   */
  async uploadLimitBytes(): Promise<number> {
    const file = join(this.dataDir, 'settings.json')
    if (!existsSync(file)) return 0
    try {
      const raw = await this.ctx.storage.readText(file)
      const mb = Number((JSON.parse(raw) as { maxUploadMB?: unknown }).maxUploadMB)
      if (!Number.isFinite(mb) || mb <= 0) return 0
      return Math.floor(mb) * 1024 * 1024
    } catch (e) {
      /* 配置损坏 → 保守回落 2GB，方向是对的（绝不因读不到配置就放开上限）。
       * 但**必须留痕**：否则管理员会遇到「明明设了 8GB，传 3GB 却 413」，
       * 而日志里什么都没有 —— 这类"静默降级"最难排查。
       * 自检（doctor）会读同一条线索，把它变成可见的问题项。 */
      console.error('[upload-limit] 读取 settings.json 失败，上传上限回落为 2GB：'
        + (e instanceof Error ? e.message : String(e)))
      return MAX_UPLOAD_BYTES
    }
  }

  /** 注册一条 exact 路由（业务插件共用入口，可随插件停用回收）。
   *  label 可选：多数调用点只传 path+handler（历史各插件影子类型也把它标成可选），
   *  缺省取 path 本身作为副作用标签，便于自检与回收记录。
   *
   *  蓝绿热更新：所有业务路由在这里统一包装，因此「冻结写入」对全站一致生效 —
   *  不需要每个插件自己判断。冻结时写请求立即 503（并给 Retry-After），
   *  读请求与运行时控制端点照常；在途写请求会计数，供冻结端点等待排空。 */
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label: string = path): void {
    const self = this
    const wrapped = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const t0 = Date.now()
      const method = (req.method ?? 'GET').toUpperCase()
      const isWrite = WRITE_METHODS.has(method)
      const exempt = CONTROL_ROUTES.has(path)
      if (isWrite && !exempt) {
        if (self.frozen) { self.rejectFrozen(req, res); return }
        if (self.maintenance.active && !MAINTENANCE_EXEMPT.has(path)) { self.rejectMaintenance(req, res); return }
        self.writesInFlight++
        try {
          await handler(req, res)
        } finally {
          self.writesInFlight--
          self.noteFrontLatency(path, Date.now() - t0)
          if (self.writesInFlight === 0) {
            for (const wake of self.writeWaiters) wake()
            self.writeWaiters.clear()
          }
        }
        return
      }
      try { await handler(req, res) }
      finally { self.noteFrontLatency(path, Date.now() - t0) }
    }
    this.ctx.effect(() => this.ctx.webServer.register({ kind: 'exact', path, handler: wrapped }), label)
  }

  /** 冻结期间拒绝新的写请求。
   *
   *  与 413 的处理同理：先把 503 响应完全交给内核，再断开请求。
   *  大请求体（上传）此时可能仍在发送，立即 destroy 会触发 RST 把响应一起吞掉，
   *  客户端只会看到 ECONNRESET，误以为服务挂了。 */
  private rejectFrozen(req: IncomingMessage, res: ServerResponse): void {
    const payload = JSON.stringify({
      ok: false,
      code: 'PRIVHUB_RESTARTING',
      error: '服务正在更新，请刷新页面后重试',
    })
    try {
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'retry-after': '2',
        connection: 'close',
      })
      res.end(payload, () => { req.destroy() })
    } catch {
      req.destroy()
    }
  }

  /** 恢复维护窗口期间拒绝新写操作（蓝图 bp-ops.md:154：除登录与状态查询外拒绝写入与新操作）。 */
  private rejectMaintenance(req: IncomingMessage, res: ServerResponse): void {
    const payload = JSON.stringify({
      ok: false,
      code: 'PRIVHUB_MAINTENANCE',
      error: '系统处于恢复维护窗口，已隔离用户写操作，请稍后重试',
      maintenance: { ...this.maintenance },
    })
    try {
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'retry-after': '30',
        connection: 'close',
      })
      res.end(payload, () => { req.destroy() })
    } catch {
      req.destroy()
    }
  }

  /** 等待在途写请求归零；超时返回 false（控制层据此决定是否继续/回滚）。 */
  waitForWrites(timeoutMs: number): Promise<boolean> {
    if (this.writesInFlight === 0) return Promise.resolve(true)
    return new Promise((done) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const wake = (): void => {
        if (timer) clearTimeout(timer)
        timer = null
        this.writeWaiters.delete(wake)
        done(this.writesInFlight === 0)
      }
      this.writeWaiters.add(wake)
      timer = setTimeout(() => {
        this.writeWaiters.delete(wake)
        done(this.writesInFlight === 0)
      }, Math.max(0, timeoutMs))
      if (typeof timer.unref === 'function') timer.unref()
    })
  }

  /**
   * 装配后存储自检（只读）。启动时打印、蓝绿切流前由控制层调用（REQ-4）。
   *
   * 检查三件事，任何一项硬失败都让 ok=false：
   *   1. 文件库根是否存在、顶层项目/个人空间数量；
   *   2. 系统账号文件（通常是密文）能否读并通过 GCM 认证 —— 解不开即密钥错配；
   *   3. 库内抽样一个密文文件整段解密（有界：最多看 300 个文件、≤8MB）。
   *
   * 「空库」不算硬失败（新装初始化是合法状态），只记警告；是否因此拒绝启动
   * 由 PRIVHUB_STORE_STRICT / store.json strict 决定。
   */
  async storeCheck(): Promise<StoreCheckResult> {
    const warnings: string[] = []
    let hardError: string | null = null
    const library: StoreCheckResult['library'] = {
      dataFiles: this.dataRoot, exists: false, entries: 0, projects: 0, personalSpaces: 0,
    }

    try {
      library.exists = existsSync(this.dataRoot)
      if (library.exists) {
        const ents = await readdir(this.dataRoot, { withFileTypes: true })
        const personal = this.personalDirSet()
        for (const ent of ents) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue
          library.entries++
          if (personal.has(ent.name)) library.personalSpaces++
          else library.projects++
        }
      } else {
        warnings.push('文件库根不存在：' + this.dataRoot)
      }
      if (library.exists && library.entries === 0) {
        warnings.push('文件库根存在，但顶层没有任何项目或个人空间目录：' + this.dataRoot)
      }
      if (library.projects === 0 && library.personalSpaces > 0) {
        warnings.push('文件库只有个人空间，没有可见项目')
      }
    } catch (e) {
      hardError = '文件库根无法读取：' + (e instanceof Error ? e.message : String(e))
      warnings.push(hardError)
    }

    const key = this.ctx.storage.keyInfo
    const sample: StoreCheckResult['sample'] = { ok: true, label: '系统账号文件 users.json', file: this.usersFile }
    try {
      if (existsSync(this.usersFile)) {
        const raw = await this.ctx.storage.readText(this.usersFile)
        JSON.parse(raw)
      } else {
        warnings.push('系统账号文件不存在（新库首次启动尚未生成？）：' + this.usersFile)
      }
    } catch (e) {
      sample.ok = false
      sample.error = e instanceof Error ? e.message : String(e)
      hardError = hardError || ('抽样解密失败：' + sample.error)
    }

    /* 库内抽样：只在系统账号文件抽查通过后追加；找不到密文（明文旧库/新库）不算失败。 */
    if (sample.ok) {
      try {
        const found = await this.ctx.storage.findCiphertextFile(this.dataRoot, 300)
        if (found) {
          const st = await stat(found)
          if (st.size <= 8 * 1024 * 1024) {
            await this.ctx.storage.readBuffer(found)
            sample.libraryFile = found.startsWith(this.dataRoot)
              ? found.slice(this.dataRoot.length).replace(/^[\\/]+/, '')
              : found
          } else {
            warnings.push('库内抽样文件超过 8MB，跳过整段解密：' + found)
          }
        } else {
          warnings.push('库根内未抽样到密文文件（可能是明文旧库，或库为空）')
        }
      } catch (e) {
        sample.ok = false
        sample.error = e instanceof Error ? e.message : String(e)
        hardError = hardError || ('库内文件抽样解密失败：' + sample.error)
      }
    }

    /* 破坏性操作的根一致性（issue #2 / REQ-5）：回收站必须落在配置的库根下，
     * 否则「清空回收站 / 定时清理」会在错误的库上删文件。这是硬失败，
     * 因为它是「库根配错」在删除路径上的直接后果。 */
    const trash = this.trashRootStatus()
    if (!trash.ok) {
      hardError = hardError || trash.reason
      warnings.push(trash.reason)
    }

    const strictFlag = (process.env.PRIVHUB_STORE_STRICT || '').toLowerCase()
    return {
      ok: hardError === null,
      ...(hardError ? { error: hardError } : {}),
      codeRoot: codeRootDir,
      dataRoot: dataRootDir,
      library,
      key,
      sample,
      trash,
      warnings,
      strict: ['1', 'true', 'yes'].includes(strictFlag),
      at: new Date().toISOString(),
    }
  }

  /** 鉴权辅助：从请求解析登录用户；未登录时直接回 401 并返回 null。 */
  requireUser(req: IncomingMessage, res: ServerResponse): UserRecord | null {    const u = this.me(tokenOf(req))
    if (!u) { json(res, 401, { ok: false, error: '未登录' }); return null }
    return u
  }

  /** 唯一控制令牌来源：env 优先，仅控制槽可读 control.token（见 ./control-token）。 */
  controlToken(): string { return discoverControlToken() }

  /** 是否托管：与 update 面板、版本门控共用同一判定函数（蓝图 5.1①④）。 */
  managed(): boolean { return isManaged() }

  /** 部署形态标签（界面口径统一）。 */
  deployment(): string { return deploymentLabel(this.managed()) }

  /**
   * 运行时控制接口的准入：仅本机回环 + 控制令牌。
   *
   * 这些端点能冻结全站写入、决定蓝绿切换，绝不能落到 LAN 客户端手里。
   * 令牌取本类唯一来源 controlToken()：直连/dev（无控制层授权）一律关闭，
   * 不让「本地调试」意外变成「任何人可冻结」。
   */
  controlAllowed(req: IncomingMessage, res: ServerResponse): boolean {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      json(res, 403, { ok: false, error: '运行时控制接口仅允许本机访问' })
      return false
    }
    const expected = this.controlToken()
    if (expected === '') {
      json(res, 403, { ok: false, error: '运行时控制接口未启用（缺少控制层令牌）' })
      return false
    }
    const raw = req.headers['x-privhub-control-token']
    const given = Array.isArray(raw) ? raw[0] : raw
    if (typeof given !== 'string' || given.length !== expected.length
      || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      json(res, 403, { ok: false, error: '控制令牌无效' })
      return false
    }
    return true
  }

  /** 注册「解除待命时执行」的回调。非待命进程立即执行（等价于正常启动路径）。
   *  返回解除注册函数，供 ctx.effect 清理（插件卸载后不再触发）。 */
  onActivate(fn: () => void | Promise<void>): () => void {
    if (!this.standby) { void fn(); return () => { /* 已执行，无需清理 */ } }
    this.activateHooks.push(fn)
    return () => {
      const i = this.activateHooks.indexOf(fn)
      if (i >= 0) this.activateHooks.splice(i, 1)
    }
  }

  /** 解除待命：先置 false（让回调看到已激活），再逐个执行延后的后台任务。 */
  async activate(): Promise<{ activated: boolean; hooks: number }> {
    if (!this.standby) return { activated: false, hooks: 0 }
    this.standby = false
    const hooks = this.activateHooks
    this.activateHooks = []
    for (const fn of hooks) {
      try { await fn() } catch (e) {
        console.error('[runtime] 激活钩子失败：' + (e instanceof Error ? e.message : String(e)))
      }
    }
    /* L2 服务（如 svc-audit）在 core 之前挂载，拿不到 ctx.privhub.standby，
     * 用事件解除待命。 */
    try { this.ctx.emit('runtime:activated', { at: Date.now(), pid: process.pid, hooks: hooks.length }) } catch { /* 无监听方不影响激活 */ }
    return { activated: true, hooks: hooks.length }
  }

  /** runtime 状态快照（控制层与运维脚本共用）。 */
  runtimeState(): Record<string, unknown> {
    return {
      ok: true,
      frozen: this.frozen,
      writesInFlight: this.writesInFlight,
      standby: this.standby,
      version: appVersion,
      pid: process.pid,
      slot: process.env.PRIVHUB_SLOT ?? null,
      uptimeSeconds: Math.floor(process.uptime()),
    }
  }

  /* ---------- 并发控制 ---------- */

  /**
   * D6：按 key（通常取文件路径）串行化的写队列。
   *
   * 背景：单次写盘是原子的（svc-storage 走 tmp+rename），但「读 → 改 → 写」
   * 这个【序列】不是。两个并发的删除操作会各自读到同一份旧列表、各自写回，
   * 后者覆盖前者 —— 实体文件已移入 .trash，记录却丢了，
   * 表现为「文件从界面上彻底消失，既恢复不了也清理不掉」。
   *
   * 用法：把整段读改写包进来，不要只锁最后一步的写。
   *   await svc.withFileLock(file, async () => { const l = await load(); l.push(x); await save(l) })
   */
  private readonly fileLocks = new Map<string, Promise<unknown>>()

  async withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(key) ?? Promise.resolve()
    // 无论前一个成功或失败，都继续执行（错误不传染，但顺序不破坏）
    const run = prev.then(fn, fn)
    const tail = run.then(() => undefined, () => undefined)
    this.fileLocks.set(key, tail)
    void tail.finally(() => {
      // 仅当自己仍是队尾时清理，避免无界增长
      if (this.fileLocks.get(key) === tail) this.fileLocks.delete(key)
    })
    return run
  }

  /* ---------- 持久化 ---------- */
  async ensureDirs(): Promise<void> {
    await mkdir(this.dataRoot, { recursive: true })
    await mkdir(this.dataDir, { recursive: true })
  }

  async loadUsers(): Promise<void> {
    await this.ensureDirs()
    /* 账号库若已存在，只做「读取」；不存在才写初始账号。
     * 注意：I1 可能已经先建了 users.json（L1 装配顺序 core 在 auth 之前，
     * 但蓝绿 reload 时二者都会重读同一文件），这里不存在才写即可。 */
    if (!existsSync(this.usersFile)) {
      const initial = {
        users: [
          { username: 'admin', password: hashPassword('admin123'), displayName: '系统管理员', role: 'system_admin', projects: [] },
          { username: 'user1', password: hashPassword('user123'), displayName: '普通员工', role: 'user', projects: ['公共', 'A项目'] },
        ],
      }
      await this.ctx.storage.writeText(this.usersFile, JSON.stringify(initial, null, 2))
    }
    const raw = await this.ctx.storage.readText(this.usersFile)
    let parsed: { users: UserRecord[] }
    try {
      parsed = JSON.parse(raw) as { users: UserRecord[] }
      if (!parsed || !Array.isArray(parsed.users)) throw new Error('users 字段缺失或非数组')
    } catch (e) {
      // D5：账号库损坏必须【显著失败】而非静默降级为空。
      // 若降级为空，所有人都登不上且看不出原因；若继续写入还会覆盖掉可恢复的数据。
      // 这里原样保留损坏文件，交由运维处理（备份/修复后重启）。
      throw new Error(
        `账号文件解析失败（${this.usersFile}）：${e instanceof Error ? e.message : String(e)}。` +
        '该文件已保持原样未改动，请先备份并人工修复后再启动。',
      )
    }
    /* 接上 I1 后 `this.users` 是共享 Map：必须**原地清空重填**，不能整体换新引用，
     * 否则 core 会脱离共享表，I1 后续的注册/改密对 core 不可见（又退回快照缺陷）。 */
    const prevUsers = this.users
    this.users = prevUsers
    prevUsers.clear()
    for (const u of parsed.users) {
      if (u && typeof u.username === 'string') prevUsers.set(u.username, { ...u, projects: u.projects ?? [] })
    }
    /* 角色值域归一（2026-12-03，单一来源 ./roles）：
     * 磁盘上可能是新值域（project_admin / sys_admin，由 I1 落盘）或老值域
     * （admin / system_admin）。**已知值一律原样保留** —— 旧实现只认老三值，
     * 把 `project_admin` 判非法并改写成 `user`，导致重启后项目管理员被降级、
     * 🟡项目级功能全 403。未知/非法值才按 `user` 处理（最小权限）并告警。 */
    if (this.users.size > 0) {
      /* 两套值域都算「已有系统管理员」（新值 sys_admin / 老值 system_admin）。 */
      const hasSys = [...this.users.values()].some((u) => u.role === 'system_admin')
        || [...this.users.values()].some((u) => (u.role as string) === 'sys_admin')
      if (!hasSys) {
        const elevated = this.users.get('admin')
          ?? [...this.users.values()].find((u) => (u.role as string) === 'admin')
          ?? [...this.users.values()].find((u) => (u.role as string) === 'project_admin')
        if (elevated) {
          elevated.role = 'system_admin'
          this.users.set(elevated.username, elevated)
          console.warn('[core] 三层角色迁移：账号 ' + elevated.username + ' 已提升为系统管理员'
            + (elevated.username === 'admin'
              ? '（admin 默认即系统管理员）。'
              : '（库中没有 admin 账号，改提升最早的管理员；其余管理员仍为「管理员」）。'))
          void this.saveUsers().catch(() => { /* 落盘失败不阻塞启动，下次启动会再迁一次 */ })
        }
      }
      for (const u of this.users.values()) {
        const before = u.role
        u.role = normalizeRole(before, (s) => console.warn('[core] 账号 ' + u.username + ' 的' + s)) as RoleValue
      }
    }
    // 旧文件没有 retiredPersonalDirs 字段：视为空（不影响既有账号）
    /* 同 users：接上 I1 后这是共享 Map，必须原地清空（保留引用），否则 I1 的
     * 退休表与 core 脱钩，旧名越权防护会失效。 */
    this.retiredDirs.clear()
    const retired = (parsed as { retiredPersonalDirs?: Record<string, string> }).retiredPersonalDirs
    if (retired && typeof retired === 'object') {
      for (const [dir, owner] of Object.entries(retired)) {
        if (typeof dir === 'string' && dir !== '' && typeof owner === 'string' && owner !== '') {
          this.retiredDirs.set(dir, owner)
        }
      }
    }
  }

  async saveUsers(): Promise<void> {
    /* 接上 I1 后，users / retiredDirs 就是同一份 Map —— 直接走 I1 的 saveUsers
     * 落盘（它是 users.json 的唯一写入口，且会带上 retiredPersonalDirs）。
     * 不接 I1 时退回 core 自己写，保持单插件可用的降级行为。
     * 无论哪条路径，写的都是当前共享表，绝不存在「用旧快照覆盖新用户」。 */
    if (this.authAttached && this.authSaveUsers) { await this.authSaveUsers(); return }
    await this.atomicWrite(this.usersFile, JSON.stringify({
      users: [...this.users.values()],
      retiredPersonalDirs: Object.fromEntries(this.retiredDirs),
    }, null, 2))
  }

  /**
   * 把 I1（privhub-auth）的账号表接进 core —— **同一个 Map 实例**，不是副本。
   *
   * 这是「用户表快照回流」的根修：此前 I1 与 core 各持一份内存表，注册只写 I1，
   * core 的启动快照查不到新用户（`requireUser` 全线 401）；admin 写操作又用 core
   * 旧快照整表回写 users.json（运行期改动重启后丢失）。
   *
   * 现在 I1 在 apply 时把自己的 users / retiredDirs Map 与读写函数交给 core，
   * core 直接**采用同一引用**：任一侧的增删改对另一侧立即可见，落盘也只走
   * I1 的 saveUsers（写的就是这张共享表）。
   *
   * 幂等：重复调用只是替换引用（蓝绿 reload 时两边都会重读同一份 users.json）。
   */
  attachAuthStore(store: {
    users: Map<string, UserRecord>
    retiredDirs: Map<string, string>
    saveUsers: () => Promise<void>
    loadUsers: () => Promise<void>
    /** 首次载入的进行中 promise（I1 的 init）；用于让 core.ready 等「表真的填好」。 */
    initialLoad?: () => Promise<unknown>
  }): void {
    this.users = store.users
    this.retiredDirs = store.retiredDirs
    this.authSaveUsers = store.saveUsers
    this.authLoadUsers = store.loadUsers
    this.authAttached = true
    /* 关键时序：core 的 ready 在 auth 挂载之前就已开始（甚至已完成），而共享表要等
     * auth 自己的 loadUsers 填充。把 auth 的载入也并进 ready —— main.ts 在 listen 前
     * await 它，保证「账号表已填好」才开始接请求（否则首屏登录可能撞上空表）。
     * initialLoad 是 I1 已在跑的 init（避免再 loadUsers 一次造成两次并行写表）；
     * 用 catch 保证单侧失败不产生 unhandled rejection（与 store.ready 同口径）。 */
    const authReady = store.initialLoad ? store.initialLoad() : store.loadUsers()
    this.ready = Promise.all([this.ready, authReady]).then(() => undefined)
    this.ready.catch(() => { /* 由 main.ts 统一处理 */ })
  }

  /** 取账号记录（共享表后与 `users.get` 等价；保留此入口便于语义化调用）。 */
  userOf(username: string): UserRecord | null {
    return this.users.get(username) ?? null
  }

  /**
   * 重载账号表（蓝绿 reload 入口）。接上 I1 后由 I1 重读（它才是 users.json 的
   * 唯一写入口，且负责新值域归一）；未接上时退回 core 自己的 loadUsers。
   */
  async reloadUsers(): Promise<void> {
    if (this.authAttached && this.authLoadUsers) { await this.authLoadUsers(); return }
    await this.loadUsers()
  }

  async loadSessions(): Promise<void> {
    if (existsSync(this.sessionsFile)) {
      try {
        const raw = await this.ctx.storage.readText(this.sessionsFile)
        const parsed = JSON.parse(raw) as Record<string, string | SessionEntry>
        this.sessions = new Map()
        for (const [token, v] of Object.entries(parsed)) {
          // 兼容旧格式（纯 username 字符串 → 视为剩余 TTL 全量）
          if (typeof v === 'string') this.sessions.set(token, { username: v, expiresAt: Date.now() + this.sessionTtlMs })
          else if (v && typeof v === 'object' && typeof v.username === 'string') this.sessions.set(token, { username: v.username, expiresAt: Number(v.expiresAt) || Date.now() + this.sessionTtlMs })
        }
      } catch { /* 损坏则忽略 */ }
    }
  }
  async saveSessions(): Promise<void> {
    await this.atomicWrite(this.sessionsFile, JSON.stringify(Object.fromEntries(this.sessions), null, 2))
  }

  /** A12+S7：原子写 + 静态加密（经 ctx.storage 透明加解密，密文/明文自动识别）。 */
  private async atomicWrite(file: string, data: string): Promise<void> {
    await this.ctx.storage.writeText(file, data)
  }

  /* ---------- 权限辅助 ---------- */
  userView(u: UserRecord): UserView {
    return { username: u.username, displayName: u.displayName, role: u.role, projects: [...u.projects], personalDir: u.personalDir }
  }

  /* ---------- 个人空间 ---------- */
  /*
   * 个人空间与「项目」是两类东西：它同样是 data-files 下的顶层文件夹，但在
   * users[].personalDir 中登记，因此：
   *   ① 不计入 allProjects()（管理员的项目列表/项目下拉里看不到）；
   *   ② canAccess 只对归属者本人放行（管理员也不行）；
   *   ③ 不参与查重/向量化/全文索引（见 indexableProjects）；
   *   ④ 系统永不自动删除（项目软删、删除账号都不动它）。
   */

  /** 所有已登记的个人空间目录名。 */
  private personalDirSet(): Set<string> {
    // 含「退休」名：旧名仍然必须被当作个人空间对待，
    // 否则它会退回普通项目身份（管理员 canAccess 放行），泄露历史数据。
    const set = new Set<string>(this.retiredDirs.keys())
    for (const u of this.users.values()) {
      const d = (u.personalDir ?? '').trim()
      if (d !== '' && this.isValidProjectName(d)) set.add(d)
    }
    return set
  }

  /** 该顶层文件夹是否是某个用户的个人空间。 */
  isPersonalDir(name: string): boolean {
    return this.personalDirSet().has(name)
  }

  /** 个人空间的归属者用户名；不是个人空间返回 null。 */
  ownerOfPersonalDir(name: string): string | null {
    for (const u of this.users.values()) if ((u.personalDir ?? '').trim() === name) return u.username
    // 退休名仍归原主：canAccess 因此继续拒绝其他人（含管理员）
    return this.retiredDirs.get(name) ?? null
  }

  /**
   * 删除账号**之前**调用：把该账号的个人空间名登记进退休表。
   *
   * 为什么必须有：个人空间的「私有」身份完全来自 `users[].personalDir` 这条登记。
   * 账号一删，登记没了，`ownerOfPersonalDir()` 返回 null ⇒ 该目录退回普通项目身份
   * ⇒ `canAccess` 对管理员放行，管理员（以及任何被授权的项目成员）就能读到
   * 一个已离职同事的全部私人文件。而文件本身按设计是**永不自动删除**的。
   *
   * 所以删除账号必须先把目录名「退休」，让它继续保持「只有原主可见」的语义 ——
   * 原主已不存在，因此谁都不再能访问，但文件安全地留在磁盘上。
   *
   * @returns 退休的目录名（该账号没有个人空间时返回 null）
   */
  async retirePersonalDirOnDelete(username: string): Promise<string | null> {
    const u = this.users.get(username)
    if (!u) return null
    const d = String(u.personalDir ?? '').trim()
    if (d === '') return null
    this.retiredDirs.set(d, username)
    await this.saveUsers()
    return d
  }

  /** 本人个人空间目录名；未开通或目录不存在返回 null。 */
  personalDirOf(user: UserRecord): string | null {
    const d = (user.personalDir ?? '').trim()
    if (d === '' || !this.isValidProjectName(d)) return null
    return existsSync(resolve(this.dataRoot, d)) ? d : null
  }

  /**
   * 姓名查重（注册与改名共用）。冲突来源：
   *   ① 其他账号的显示名  ② 其他账号的个人空间目录名  ③ data-files 下已存在的同名顶层文件夹。
   * exceptUsername 用于「改自己的名字」时排除自己。
   */
  async checkNameAvailable(name: string, exceptUsername?: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const n = String(name ?? '').trim()
    if (n === '') return { ok: false, reason: '姓名不能为空' }
    if (n.length > 32) return { ok: false, reason: '姓名过长（上限 32 字）' }
    if (!this.isValidProjectName(n)) return { ok: false, reason: '姓名不能包含 / \\ .. 等字符' }
    for (const u of this.users.values()) {
      if (exceptUsername !== undefined && u.username === exceptUsername) continue
      if ((u.displayName ?? '').trim() === n) return { ok: false, reason: `姓名「${n}」已被账号 ${u.username} 使用` }
      if ((u.personalDir ?? '').trim() === n) return { ok: false, reason: `姓名「${n}」已被占用` }
    }
    // 退休名不可给他人：否则新人会继承旧名的可见性，
    // 从而读到前任留在版本历史/批注/全文索引里的私人内容
    const retiredOwner = this.retiredDirs.get(n)
    if (retiredOwner !== undefined && retiredOwner !== exceptUsername) {
      return { ok: false, reason: `姓名「${n}」曾被使用，为保护历史数据不可复用` }
    }
    if (existsSync(resolve(this.dataRoot, n))) return { ok: false, reason: `已存在同名文件夹「${n}」` }
    return { ok: true }
  }

  /**
   * 绑定个人空间：把 users[].personalDir 置为 dirName 并确保目录存在。
   * 只负责建目录与登记，不改 displayName——一致性由调用方（注册/改名）保证。
   */
  async bindPersonalDir(username: string, dirName: string): Promise<boolean> {
    const u = this.users.get(username)
    if (!u) return false
    const n = String(dirName ?? '').trim()
    if (n === '' || !this.isValidProjectName(n)) return false
    const owner = this.ownerOfPersonalDir(n)
    if (owner !== null && owner !== username) return false
    await mkdir(resolve(this.dataRoot, n), { recursive: true })
    /* 个人空间同样要进主索引登记根条目：扁平池下「目录是否存在」只认索引，
     * 不登记的话它下面的子目录永远建不出来、文件也传不进去（实测：
     * 往个人空间的子目录上传一律 400「目标目录不存在」）。 */
    const fiBind = this.fileIndexOrNull()
    if (fiBind && typeof fiBind.createDir === 'function') {
      try { fiBind.createDir(n, '') } catch { /* 索引异常不阻断开通 */ }
    }
    u.personalDir = n
    return true
  }

  /**
   * 改显示名 —— 与个人空间目录名 live-bound（二者必须同名）。
   *
   * 为什么必须在一个方法里同时改：显示名与目录名是同一件事的两个副本，
   * 任何只改一半的结果都是「文件夹叫新名、账号记着旧名」——那样本人访问不到、
   * 而旧名又因为不再登记为个人空间而被当成普通项目名（管理员可见），是最坏状态。
   *
   * 顺序与回滚：
   *   ① 查重（其他账号姓名 / 其他账号个人空间名 / 退休名 / data-files 下已存在同名顶层目录）
   *   ② 改磁盘目录（先做，失败则整体放弃，registry 未动）
   *   ③ 改 registry + 旧名退休，一并落盘；落盘失败则把磁盘与退休表都【改回去】
   *
   * 旧名退休是关键（见 retiredDirs 说明）：改完名后旧名不能直接消失，
   * 否则它会退回普通项目身份，让管理员按旧名读到版本历史/批注等私人内容。
   *
   * 未开通个人空间的历史账号（personalDir 为空）只改显示名，不碰磁盘。
   *
   * @returns ok=false 时保证不产生任何改动。
   */
  async changeDisplayName(username: string, rawName: string): Promise<
    | { ok: true; oldName: string; newName: string; renamedDir: boolean }
    | { ok: false; reason: string }
  > {
    const u = this.users.get(username)
    if (!u) return { ok: false, reason: '用户不存在' }
    const newName = String(rawName ?? '').trim()
    if (newName === '') return { ok: false, reason: '姓名不能为空' }
    const oldName = String(u.displayName ?? '').trim()
    if (newName === oldName) return { ok: true, oldName, newName, renamedDir: false }

    const avail = await this.checkNameAvailable(newName, username)
    if (!avail.ok) return { ok: false, reason: avail.reason }

    const oldDir = String(u.personalDir ?? '').trim()
    const hasSpace = oldDir !== ''
    const willRename = hasSpace && oldDir !== newName
    const oldAbs = resolve(this.dataRoot, oldDir)
    const newAbs = resolve(this.dataRoot, newName)

    if (willRename && existsSync(newAbs)) {
      return { ok: false, reason: `已存在同名文件夹「${newName}」` }
    }

    let renamedDir = false
    if (willRename && existsSync(oldAbs)) {
      try {
        await rename(oldAbs, newAbs)
        renamedDir = true
      } catch (e) {
        return { ok: false, reason: '改名失败：' + (e instanceof Error ? e.message : String(e)) }
      }
    }
    /* 扁平池下「个人空间」只是索引条目上的 project 字段，磁盘上通常没有目录
     * 可 rename。不同步索引的话，改名后「文件夹还在、文件全没了」（实测）。
     * 索引操作是纯内存的，失败不影响磁盘结果，所以放在 rename 之后、落盘之前。 */
    if (willRename) {
      const fiRen = this.fileIndexOrNull() as
        { renameProject?: (a: string, b: string) => number } | null
      if (fiRen && typeof fiRen.renameProject === 'function') {
        try { fiRen.renameProject(oldDir, newName) } catch { /* 索引异常不阻断改名 */ }
      }
    }
    // 幂等：改名成功后目录已在；旧目录缺失时补建，保证个人空间始终可用
    if (hasSpace) await mkdir(newAbs, { recursive: true })

    const prevDisplay = u.displayName
    const prevPersonal = u.personalDir
    const retiredSnapshot = new Map(this.retiredDirs)
    u.displayName = newName
    if (hasSpace) u.personalDir = newName
    if (renamedDir) {
      // 旧名退休 + 本人的旧名若被重新取回则取消退休
      this.retiredDirs.set(oldDir, username)
      this.retiredDirs.delete(newName)
    }
    try {
      await this.saveUsers()
    } catch (e) {
      u.displayName = prevDisplay
      u.personalDir = prevPersonal
      this.retiredDirs = retiredSnapshot
      if (renamedDir) await rename(newAbs, oldAbs).catch(() => { /* 回滚尽力而为 */ })
      /* 索引也要回滚，否则会留下「磁盘叫旧名、索引叫新名」的半改状态。 */
      if (willRename) {
        const fiRb = this.fileIndexOrNull() as
          { renameProject?: (a: string, b: string) => number } | null
        if (fiRb && typeof fiRb.renameProject === 'function') {
          try { fiRb.renameProject(newName, oldDir) } catch { /* 尽力而为 */ }
        }
      }
      return { ok: false, reason: '保存账号失败：' + (e instanceof Error ? e.message : String(e)) }
    }
    return { ok: true, oldName, newName, renamedDir }
  }

  /* ---------- 项目列表与权限 ---------- */

  /** 所有「真正的项目」——不含任何个人空间（管理员界面与索引类功能都以此为准）。
   *
   * v6 扁平化后**磁盘上不再有项目目录**（字节全在 `.pool/`，项目只是索引里的一个字段），
   * 所以「有哪些项目」必须改成「磁盘 ∪ 索引」的并集：
   *   · 老库 / 未迁移数据：磁盘上还有目录 → 靠 readdir 拿到；
   *   · 已扁平化数据：磁盘上没有目录 → 靠索引的 project 字段拿到；
   *   · 过渡期两者都有 → 并集去重。
   * 只取索引会让「还没扫描的老库」看不见；只取磁盘会让「已扁平化」看不见 —— 两种都试过。
   */
  async allProjects(): Promise<string[]> {
    const names = new Set<string>()
    /* ① 磁盘（老布局 / 混合库） */
    if (existsSync(this.dataRoot)) {
      try {
        const ents = await readdir(this.dataRoot, { withFileTypes: true })
        for (const e of ents) {
          if (e.isDirectory() && !e.name.startsWith('.')) names.add(e.name)
        }
      } catch { /* 目录读不了就只靠索引 */ }
    }
    /* ② 索引（扁平化布局） */
    const fi = this.projectNamesFromIndex()
    if (fi) for (const n of fi) names.add(n)
    const personal = this.personalDirSet()
    return [...names]
      .filter((n) => !personal.has(n))
      .sort()
  }

  /**
   * 从主索引拿「有哪些项目」。
   *
   * 走 `ctx.reflect.get('fileindex', false)` 而非 `ctx.fileindex`：cordis 对未 inject
   * 的服务是**取值即抛**（连可选链都拦不住），而 core 不能 inject 它 —— 索引是派生
   * 数据，它缺失时 core 必须还能工作。索引不可用时返回 null，由调用方回退磁盘。
   */
  private projectNamesFromIndex(): string[] | null {
    const fi = (this.ctx as unknown as { reflect?: { get?: (n: string, strict?: boolean) => unknown } })
      .reflect?.get?.('fileindex', false) as { all?: () => ReadonlyArray<{ project?: string; trashed?: boolean; parentId?: unknown }> } | undefined
    if (!fi || typeof fi.all !== 'function') return null
    try {
      const out = new Set<string>()
      /* 【必须排除回收站条目】扁平化后「项目存在」完全由索引决定：一个项目之所以
       * 存在，是因为索引里还有属于它的条目。而删除项目会把**目录条目本身**
       * （`project=P, relPath=''`、`isDir=true`）放进回收站 —— 那条记录仍然带着
       * `project=P`，若不排除，删掉的项目会永远留在项目列表里。
       *
       * 实测过这个缺陷：删除一个空项目后接口返回 `{ok:true}`、回收站里也确有那条
       * 目录记录，但 `/api/projects` 依旧列出它，点进去是空目录 —— 用户会以为
       * 「删不掉」。这不是显示问题，是「什么算存在」的判定漏了一维。 */
      for (const e of fi.all()) {
        if (!e || typeof e.project !== 'string' || e.project === '') continue
        if (e.trashed === true) continue
        if (!this.isValidProjectName(e.project)) continue
        out.add(e.project)
      }
      return [...out]
    } catch { return null }
  }

  /**
   * 用户可见的顶层文件夹：本人的个人空间 + 有权限的项目。
   * 管理员拿到全部项目，但【不含】他人个人空间。
   */
  async visibleProjects(user: UserRecord): Promise<string[]> {
    const own = this.personalDirOf(user)
    const personal = this.personalDirSet()
    /* 三层角色：管理员与系统管理员都看得到全部项目（业务面一致）；
     * 差别在「能做什么」，不在「能看见什么」——见 svc-cap/levelFor。 */
    const base = isManagerRole(user.role)
      ? await this.allProjects()
      : user.projects.filter((p) => this.isValidProjectName(p) && !personal.has(p))
    return own === null ? base : [own, ...base.filter((p) => p !== own)]
  }

  /** 索引类功能（查重/向量化/全文索引）的目标范围：只针对项目，排除个人空间。 */
  async indexableProjects(user: UserRecord): Promise<string[]> {
    const personal = this.personalDirSet()
    return (await this.visibleProjects(user)).filter((p) => !personal.has(p))
  }

  isValidProjectName(name: string): boolean {
    return name !== '' && !name.includes('/') && !name.includes('\\') && !name.includes('..') && name !== '.'
  }

  /**
   * 文件访问判定。个人空间优先级最高：只有归属者本人可以访问，
   * 管理员同样不可访问（管理员对个人空间的可见性仅限审计记录，不含文件内容）。
   *
   * 入参用**结构化的最小契约**而非 `UserRecord`：判定只看 `username` / `role` /
   * `projects` 三项，与密码、显示名无关。写成 `UserRecord` 会逼调用方构造（或强转）
   * 出带 `password` 的完整对象 —— 那是把敏感字段塞进一个只读判定里，
   * 类型上也不诚实（files-lock / refcheck 就是因为这个才报错的）。
   */
  canAccess(user: { username: string; role: string; projects?: readonly string[] }, project: string): boolean {
    if (!this.isValidProjectName(project)) return false
    const owner = this.ownerOfPersonalDir(project)
    if (owner !== null) return user.username === owner
    /* 管理层（管理员 / 系统管理员）都能访问全部**项目**；
     * 个人空间已在上面按归属者拦掉，管理员一样进不去（既有安全契约）。 */
    if (isManagerRole(user.role)) return true
    return (user.projects ?? []).includes(project)
  }

  /** A8：会话 TTL + 滑动续期。过期删除；剩余不足一半时续期（内存更新 + 异步落盘）。 */
  me(token: string | undefined): UserRecord | null {
    if (!token) return null
    let entry = this.sessions.get(token)
    if (!entry) {
      /* 2026-11-27：I1 自持会话后，新签发的 token 只在 I1 内存+sessions.json 里，
       * core 的启动时快照查不到 → 兼容层 requireUser 全部 401。
       * 降级：reflect 取 I1.verify（权威），用返回的 user_id 查本地 users。
       * 2026-12-03：core 与 I1 已共享同一张账号表（attachAuthStore），所以这里
       * 只要 verify 通过就一定查得到人 —— 新注册用户不再被 401。 */
      const auth = this.ctx.reflect?.get?.('privhubAuth', false) as
        | { verify?: (t: string | undefined) => { user_id?: string } | null }
        | undefined
      const verified = auth?.verify?.(token)
      if (verified?.user_id && this.userOf(verified.user_id)) {
        entry = { username: verified.user_id, expiresAt: Date.now() + this.sessionTtlMs }
        this.sessions.set(token, entry)
        void this.saveSessions()
      }
    }
    if (!entry) return null
    const now = Date.now()
    if (entry.expiresAt <= now) {
      this.sessions.delete(token)
      void this.saveSessions()
      return null
    }
    if (entry.expiresAt - now < this.sessionTtlMs / 2) {
      entry.expiresAt = now + this.sessionTtlMs
      void this.saveSessions()
    }
    return this.userOf(entry.username) ?? null
  }

  /* ---------- 文件与项目操作 ---------- */

  /** 安全解析项目内相对路径为绝对路径；越界返回 null。 */
  resolveInProject(project: string, relPath: string): string | null {
    const base = resolve(this.dataRoot, project)
    const target = relPath === '' || relPath === '.' ? base : resolve(base, relPath)
    if (target !== base && !target.startsWith(base + sep)) return null
    return target
  }

  /**
   * 取主索引（容错）。索引未挂载 / 抛异常一律返回 null，调用方必须能走回退路径。
   * 统一入口，避免每处各写一遍 reflect.get + try/catch。
   */
  fileIndexOrNull(): FileIndexLike | null {
    try {
      const fi = (this.ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('fileindex', false) as FileIndexLike | undefined
      return fi ?? null
    } catch { return null }
  }

  /**
   * v6 扁平化：解析**上传/新建文件**的落盘目标。
   *
   * 与 `resolveReal` 的区别：扁平化后磁盘上不再有「项目目录」，
   * 新文件必须落到 `.pool/<physicalId>.<ext>`，虚拟路径只存在于索引里。
   * 所以上传不能再用 `resolveReal(project, subPath)` —— 那会永远返回
   * 「目标目录不存在」（目录本来就不该存在）。
   *
   * 返回：
   * - `{ dir, target }` 传统布局（索引不可用 / 索引未启用）→ 调用方按原逻辑写
   * - `{ dir, target, physicalId, flat: true }` 扁平池 → 调用方写完后须登记索引
   * - `null` 越界或参数非法
   *
   * **不改上传语义**：仍然由调用方决定写什么、怎么写；这里只回答「写到哪个路径」。
   */
  /**
   * 解析上传落点。
   *
   * 返回值用**带原因的联合类型**而不是 `null`：`null` 无法区分
   * 「目录不存在」（400，用户操作问题）和「所有存储卷都写不了」（507，
   * 运维问题）。两者都回 400 会让管理员去查用户，都回 507 会让用户以为
   * 服务器坏了 —— 猜错方向比不报错更浪费时间。
   */
  async resolveUploadTarget(
    project: string,
    subPath: string,
    name: string,
    needBytes = 0,
  ): Promise<
    | { ok: true; dir: string; target: string; physicalId?: string; flat: boolean; volumeId?: string | null }
    | { ok: false; reason: 'invalid' | 'no-dir' | 'no-space' }
  > {
    const relDir = normalizeRel(subPath)
    if (!this.isValidProjectName(project)) return { ok: false, reason: 'invalid' }
    if (!this.isValidName(name)) return { ok: false, reason: 'invalid' }

    const fi = this.fileIndexOrNull()
    if (fi && typeof fi.ensurePoolDir === 'function') {
      try {
        /* 扁平池下「目录是否存在」只存在于索引里，磁盘上没有对应目录可 stat，
         * 所以必须显式问索引，否则「上传到不存在的目录」会静默成功，
         * 在索引里留下一条父目录不存在的孤儿条目。
         *
         * **只校验子目录，不校验项目本身**：项目是否存在由调用方的
         * `canAccess` / 权限层负责；而且老部署里「公共」这类项目是首次运行时
         * 由用户授权名隐含出来的，磁盘和索引里都可能没有对应条目，
         * 在这里硬判存在性会把「往项目根上传」全部打成 400（实测 8 条用例）。 */
        if (relDir !== '' && typeof fi.getByPath === 'function') {
          const dirEntry = fi.getByPath(project, relDir) as { isDir?: unknown } | null | undefined
          if (!dirEntry || dirEntry.isDir !== true) return { ok: false, reason: 'no-dir' }
        }
        /* 多卷：先问卷服务「这次写哪块盘」。拿不到卷服务（单卷部署）就走原路径。 */
        const vols = this.volumesOrNull()
        let poolDir: string
        let volumeId: string | null = null
        if (vols && typeof vols.pickForWrite === 'function') {
          const picked = await vols.pickForWrite(needBytes)
          if (picked === null) {
            /* 有卷配置但**一块都写不了**（全满 / 全离线 / 全停用）。
             * 必须明确失败，绝不静默回落到默认库根 —— 那会让数据堆在系统盘上，
             * 而用户以为分层生效了。 */
            return { ok: false, reason: 'no-space' }
          }
          poolDir = picked.dir
          const v = picked.volume as { id?: unknown } | null
          volumeId = v && typeof v.id === 'string' ? v.id : null
        } else {
          poolDir = await fi.ensurePoolDir()
        }
        if (typeof poolDir === 'string' && poolDir !== '') {
          const ext = extOfName(name)
          /* 物理名（规格书 v2.1）：优先 fileindex 的 allocPhysicalName
           * （M日期+3位hex，肉眼可读；磁盘查重由它做），索引能力不全才退回
           * 旧随机哈希名（存量兼容，迁移脚本认两种形状）。 */
          let physicalId: string
          if (typeof (fi as unknown as { allocPhysicalName?: unknown }).allocPhysicalName === 'function') {
            physicalId = (fi as unknown as {
              allocPhysicalName: (ext: string, encrypted: boolean, dirs: ReadonlyArray<string>) => string
            }).allocPhysicalName(ext, false, [poolDir])
          } else {
            physicalId = newPhysicalId()
          }
          const target = join(poolDir, physicalId + (ext ? '.' + ext : ''))
          /* 越界自证：池目录之外一律拒绝（防 poolDir 被配到别处后拼出怪路径）。 */
          const rp = resolve(poolDir)
          if (!resolve(target).startsWith(rp + sep)) return { ok: false, reason: 'invalid' }
          return { ok: true, dir: poolDir, target, physicalId, flat: true, volumeId }
        }
      } catch { /* 索引异常 → 回落传统布局，绝不因索引故障导致不能上传 */ }
    }

    const dir = await this.resolveReal(project, relDir)
    if (dir === null || !existsSync(dir)) return { ok: false, reason: 'no-dir' }
    return { ok: true, dir, target: join(dir, name), flat: false }
  }

  /**
   * 卷服务（多卷部署时存在）。单卷部署返回 null，调用方按原路径处理。
   *
   * 用 reflect 而不是 inject：core 是 L1 枢纽，inject 一个可选服务会让
   * 「卷服务出问题」升级成「整个 core 起不来」，方向反了。
   */
  private volumesOrNull(): {
    pickForWrite?: (needBytes?: number) => Promise<{ volume: unknown; dir: string } | null>
    poolDirOf?: (id: string | null) => string
    resolveDir?: (id: string | null) => { dir: string; online: boolean }
  } | null {
    const c = this as unknown as { ctx?: { reflect?: { get?: (k: string, d?: unknown) => unknown } } }
    const v = c.ctx?.reflect?.get?.('volumes', false)
    return (v ?? null) as never
  }

  /**
   * 安全解析 + realpath 防 junction/symlink 穿越（读取/写入类接口调用）。
   *  字符串校验通过后仍可能经 junction 指向数据根之外（如 data/），必须二次校验。
   *  目标不存在时（新建场景）校验其父目录，父目录安全即放行。
   *
   * **v6 扁平化**：磁盘上不再有「项目目录」，文件的物理字节在 `.pool/<physicalId>.<ext>`。
   * 所以先问主索引：命中 `source='pool'` 的条目就返回池路径 —— 这样所有按
   * `resolveReal` 读文件的调用点（office / versions / rag / export / fulltext / kg …）
   * 不用逐个改就能继续工作。索引不可用或条目不存在时才走原来的物理布局逻辑。
   */
  async resolveReal(project: string, relPath: string): Promise<string | null> {
    /* 扁平池优先：只对**文件条目**生效。relPath='' 表示项目根目录本身，
     * 那不是文件，扁平化后也不该存在，交给下面原逻辑处理（返回 null 是对的）。 */
    const rel = normalizeRel(relPath)
    if (rel !== '') {
      const fi = this.fileIndexOrNull()
      if (fi && typeof fi.getByPath === 'function') {
        try {
          const e = fi.getByPath(project, rel) as
            { source?: unknown; physicalId?: unknown; isDir?: unknown; volumeId?: unknown } | undefined
          /* 根因 6：老文件（source='legacy' / 无 physicalId / physicalId 非新格式）先前
           * 在这里被 source==='pool' && PHYSICAL_ID_RE 直接挡掉，落下 404。物理路径的
           * 唯一事实来源是 fileindex.resolvePhysical —— 它自己处理 legacy / pool /
           * flat / tiered / 多卷，所以先无条件交给它裁决；它解析不到再回落下面的
           * 文件名直拼口径。新格式路径与之前逐字节一致。 */
          if (e && e.isDir !== true) {
            if (typeof fi.resolvePhysical === 'function') {
              const entry = fi.getByPath(project, rel) as never
              const physical = (fi as unknown as { resolvePhysical: (entry: never) => string | null }).resolvePhysical(entry)
              if (physical && existsSync(physical)) return physical
            }
            /* resolvePhysical 不可用或未命中（老索引实现 / legacy 路径不在盘上）→ 回落旧口径。 */
            if (typeof e.physicalId === 'string' && PHYSICAL_ID_RE.test(e.physicalId)) {
              const ext = extOfName(rel)
              const name = e.physicalId + (ext ? '.' + ext : '')
              const vols = this.volumesOrNull()
              const candidates: string[] = []
              const vid = typeof e.volumeId === 'string' && e.volumeId !== '' ? e.volumeId : null
              if (vols && typeof vols.poolDirOf === 'function') {
                if (vid) candidates.push(join(vols.poolDirOf(vid), name))
                candidates.push(join(vols.poolDirOf(null), name))
              }
              candidates.push(join(this.fileIndexPoolDir(fi), name))
              for (const c of candidates) {
                if (existsSync(c)) return c
              }
            }
            /* legacy 条目可能带着相对路径（legacyPath），resolvePhysical 未命中时
             * 用索引里记录的老库根 + 项目 + 相对路径再找一次，确保老文件可读。 */
            const legacy = e as { legacyPath?: unknown; legacyRoot?: unknown }
            if (typeof legacy.legacyPath === 'string' && legacy.legacyPath !== '') {
              try {
                const { isAbsolute, resolve: presolve } = await import('node:path')
                const root = typeof legacy.legacyRoot === 'string' && legacy.legacyRoot !== ''
                  ? legacy.legacyRoot : this.dataRoot
                const candidate = isAbsolute(legacy.legacyPath)
                  ? legacy.legacyPath : presolve(root, project, legacy.legacyPath)
                if (existsSync(candidate)) return candidate
              } catch { /* 老路径解析失败 → 继续回落原物理布局 */ }
            }
            /* 老文件（00-总览.md）实测：条目 source='pool'、物理名是 32hex，但字节
             * 落在**外挂卷** `<卷根>/.pool/<id>.<ext>`，条目没带 volumeId，
             * resolvePhysical 只探默认池就返回不存在的路径 → download/preview 404。
             * 挂载卷数量有限，按物理名在各卷池里补探一次（只读 existsSync，零写入），
             * 既有默认池/新格式路径优先，不受影响。 */
            if (typeof e.physicalId === 'string' && PHYSICAL_ID_RE.test(e.physicalId)) {
              try {
                const volsFull = (this as unknown as { ctx?: { reflect?: { get?: (k: string, d?: unknown) => unknown } } })
                  .ctx?.reflect?.get?.('volumes', false) as { roots?: () => string[] } | undefined
                const ext = extOfName(rel)
                const name = e.physicalId + (ext ? '.' + ext : '')
                for (const root of volsFull?.roots?.() ?? []) {
                  for (const dir of [join(root, '.pool'), root]) {
                    const candidate = join(dir, name)
                    if (existsSync(candidate)) return candidate
                  }
                }
              } catch { /* 卷服务异常 → 按原逻辑回落 */ }
            }
          }
        } catch { /* 索引异常 → 回落物理布局 */ }
      }
    }

    const target = this.resolveInProject(project, relPath)
    if (target === null) return null
    try {
      const base = resolve(this.dataRoot, project)
      const rb = await realpath(base)
      const check = (real: string): boolean => real === rb || real.startsWith(rb + sep)
      let rt: string
      try {
        rt = await realpath(target)
      } catch {
        // 目标不存在：父目录 realpath 校验（防 junction 目录下新建穿透）
        const parent = await realpath(dirname(target)).catch(() => null)
        if (parent === null || !check(parent)) return null
        return target
      }
      if (!check(rt)) return null
      return target
    } catch { return null }
  }

  /** 取扁平池目录（不建目录，只算路径）。索引没给出就回落到 `<dataRoot>/.pool`。
   *  注意 `this.dataRoot` 是**文件库根**（data-files），不是系统数据根。 */
  private fileIndexPoolDir(fi: FileIndexLike): string {
    const p = typeof fi.poolDir === 'string' ? fi.poolDir : ''
    return p !== '' ? p : join(this.dataRoot, '.pool')
  }

  /** A14/A22：并行 stat（Promise.all，千级目录不串行卡顿）；mtime 返回完整 ISO 时间戳。 */
  async listFiles(project: string, subPath = ''): Promise<FileListEntry[]> {
    /* 路径安全先判：`resolveInProject` 是纯字符串包含性检查（不碰磁盘），
     * 保持「越界即空」的既有语义，也让下面两条分支共用同一个裁决结果。 */
    const dir = this.resolveInProject(project, subPath)
    if (dir === null) return []
    /* ① 主索引优先（v6 §3.2）：查表出列表，零磁盘 I/O。
     *   返回 null = 索引不可用/没这个目录 → 落到 ② 的原实现。 */
    const fromIndex = this.listFilesFromIndex(project, subPath)
    if (fromIndex !== null) return fromIndex
    if (!existsSync(dir)) return []
    // 防 junction/symlink 目录穿越：不跟随符号链接条目（Windows junction 的 isSymbolicLink() 为 true）
    const ents = await readdir(dir, { withFileTypes: true })
    const stats = await Promise.all(ents.map(async (e) => {
      if (e.name.startsWith('.') || e.isSymbolicLink()) return null
      const full = join(dir, e.name)
      try {
        const s = await stat(full)
        // S7：密文文件大小减 36（20 字节头 + 16 字节 GCM tag），展示明文体积
        let size = s.isDirectory() ? 0 : s.size
        if (!s.isDirectory() && await this.ctx.storage.isEncrypted(full)) size = Math.max(0, size - 36)
        return { name: e.name, isDir: s.isDirectory(), size, mtime: s.mtime.toISOString() }
      } catch { return null }
    }))
    const out: FileListEntry[] = []
    for (const s of stats) {
      if (!s) continue
      out.push({
        name: s.name,
        isDir: s.isDir,
        size: s.size,
        sizeText: s.isDir ? '—' : fmtSize(s.size),
        mtime: s.mtime,
        type: s.isDir ? '文件夹' : (extname(s.name).slice(1).toUpperCase() || '文件'),
      })
    }
    return out.sort(compareFileListEntries)
  }

  /**
   * `listFiles` 的索引分支。放到主索引里查一次表，**不碰磁盘**。
   *
   * 返回 `null` 的三种情况，都表示「这次别用索引，走磁盘原实现」：
   *   · 主索引服务不存在（被卸载 / 装配顺序变化）；
   *   · 该目录在索引里一条都没有 —— **这是关键**：老库还没扫描时索引必然是空的，
   *     而「空目录」与「索引里没有这个目录」在语义上不可区分。无条件优先会让
   *     升级后打开就是空目录，那是最坏的第一印象；
   *   · 读取过程中抛错（索引是派生数据，坏了绝不能挡住列目录）。
   *
   * 形状裁决：索引里的数据来自磁盘，逐项当**不可信**来源校验，单条不合法就跳过
   * 这一条（与 svc-links/svc-dup 的宽容读取同口径）。
   */
  private listFilesFromIndex(project: string, subPath: string): FileListEntry[] | null {
    let items: ReadonlyArray<{ name?: unknown; isDir?: unknown; size?: unknown; mtime?: unknown }>
    try {
      /* 【不要写成 `this.ctx.fileindex`】cordis 的 Context 代理对「未 inject 的服务」
       * 是**取值即抛**（`cannot get property "fileindex" without inject`），可选链也拦不住。
       * 而给 core 加 `inject: ['fileindex']` 更糟：索引缺失会连带 core 装配失败，
       * 整个文件功能跟着停摆 —— 索引是可重建的派生数据，不该有这个否决权。
       * `reflect.get(name, false)` 直接读服务表：缺失返回 undefined，不触发依赖判定。 */
      const fi = this.ctx.reflect.get('fileindex', false) as FileIndexLike | undefined
      if (!fi || typeof fi.listDirItems !== 'function') return null
      items = fi.listDirItems(project, subPath)
    } catch (e) {
      console.warn('[core] 主索引列目录失败，回退磁盘实现：' + (e instanceof Error ? e.message : String(e)))
      return null
    }
    if (!Array.isArray(items) || items.length === 0) return null
    const out: FileListEntry[] = []
    for (const it of items) {
      if (!it || typeof it.name !== 'string' || it.name === '') continue
      /* 点开头条目与磁盘分支一致地隐藏（历史行为：`listFiles` 过滤 `.` 开头，
       * 全文搜索等消费方都建立在这个口径上）。 */
      if (it.name.startsWith('.')) continue
      const isDir = it.isDir === true
      const size = isDir ? 0 : (typeof it.size === 'number' && Number.isFinite(it.size) ? it.size : 0)
      out.push({
        name: it.name,
        isDir,
        size,
        sizeText: isDir ? '—' : fmtSize(size),
        mtime: typeof it.mtime === 'string' ? it.mtime : '',
        type: isDir ? '文件夹' : (extname(it.name).slice(1).toUpperCase() || '文件'),
        /* v6：把主索引的稳定 ID 透给前端，让它能拼 `/f/<id>` 直读。
         * 形状裁决：非字符串/空串一律当没有（脏 id 拼进 URL 只会得到 404，
         * 不如让前端走 preview-raw 回退）。 */
        ...(typeof it.id === 'string' && it.id !== '' ? { id: it.id } : {}),
      })
    }
    /* 一条都没通过裁决 → 等同于「索引没这个目录」，回退。 */
    if (out.length === 0) return null
    /* 排序在 core 侧再排一次：界面语义（目录优先 + localeCompare）由 core 保证，
     * 不依赖 L2 服务内部实现是否变更。一页最多几百条，代价可忽略。 */
    /* ⚠ 符号链接：本分支不做 `isSymbolicLink()` 过滤，这是**有意接受**的，不是遗漏。
     *   · 索引里本来就不应该有符号链接条目：来源只有两处 —— 上传（新文件）与老库扫描，
     *     而扫描的 walk 里已有 `if (st.isSymbolicLink()) continue`，直接把链接跳掉。
     *   · 若有人手工往索引 JSON 里塞一条指向 junction 的行，下游 `resolveReal()`（读/写
     *     路由都会调，走 realpath 二次校验）是第二道闸，会拒绝它。
     *   · 反过来说，给 FileEntry 加 `isLink` 字段意味着每次列出都要重新 stat 一遍，
     *     把「索引免扫盘」的收益吃掉一部分 —— 为一个几乎不可能出现的场景牺牲主路径
     *     性能不划算。所以按现状固化：索引里不应有符号链接条目；若人工篡改，由下游
     *     resolveReal 兜底。 */
    return out.sort(compareFileListEntries)
  }

  /** 读取文件内容用于预览（仅允许数据根内部）
   *
   *  返回的 `type` 是【互斥的原因】，不是「能不能看」：
   *  `text` 文本可读 / `image` / `pdf` / `media`（音视频）走原始字节流 /
   *  `too-large` 类型支持但体积超上限 / `unknown` 确实不支持预览。
   *  前端据此分别给话，不再把「超限」说成「类型不支持」。
   *  ⚠ 音视频（`media`）只保证"这是音视频"，**不保证浏览器能播** ——
   *  能不能原生解码由前端那份白名单判（见 `file-exts.ts` 的 `AUDIO_EXTS` 注释）。 */
  async readFileForPreview(project: string, relPath: string): Promise<{ data: string; type: string; size?: number; limit?: number } | null> {
    /* v6 扁平化：必须先问索引要真实路径。`resolveInProject` 只是字符串拼接，
     * 扁平池下项目目录并不存在 ⇒ 永远 `existsSync=false` ⇒ 所有预览都 404。
     * `resolveReal` 已经是扁平感知的（内部先查索引、再回退物理），复用它即可。 */
    const target = await this.resolveReal(project, relPath)
    if (target === null || !existsSync(target)) return null
    const s = await stat(target)
    if (s.isDirectory()) return null
    const ext = extname(target).slice(1).toLowerCase()
    /* 【扩展名一处定义】文本清单与图片清单都不再写在这里，统一取自 `./file-exts`：
     *   · `isPreviewTextExt` = 最宽的那份（纯文本即可预览，不要求可编辑）；
     *   · `isImageExt`       = 与前端 `kindOf` 的图片清单**同一份取值**（`.ico` 的分裂由此根除）。
     * 迁前这里是两份手写字面量数组，与 fulltext / rag / versions / agent / 前端各自一份，
     * 且已经不一致（见 `file-exts.ts` 文件头那张表）。 */
    const isTextExt = isPreviewTextExt(ext)
    const maxTextBytes = MAX_TEXT_PREVIEW_BYTES
    /* 文本格式超出体积上限：与「类型不支持」是两件事，必须能区分。
     * 这里【不返回文件内容】（上限本身就是挡「把几百 MB 文本读进内存」），
     * 但如实回带体积与上限，让界面能说清「多大、超了多少」。
     * 注意：判定要放在图片/PDF 分支之前——图片/PDF 本来就不读进 JSON，
     * 不受此上限约束，不能被这条抢走。 */
    if (isTextExt && s.size > maxTextBytes + 20) {
      return { data: '', type: 'too-large', size: s.size, limit: maxTextBytes }
    }
    if (isTextExt && s.size <= maxTextBytes + 20) {
      // S7：文本预览走解密读（密文/明文自动识别）
      const buf = await this.ctx.storage.readBuffer(target)
      // 智能编码检测：UTF-8 合法 → utf8；否则回退 GBK（中文 Windows 常见 txt）
      const utf8 = new TextDecoder('utf-8', { fatal: true })
      let data: string
      try {
        data = utf8.decode(buf)
      } catch {
        data = new TextDecoder('gbk').decode(buf)
      }
      return { data, type: 'text' }
    }
    if (isImageExt(ext)) return { data: '', type: 'image' }
    /* 音视频（2026-10-09）：与图片/PDF 同一种处理 —— **不把字节读进 JSON**，
     * 界面拿 `preview-raw` 的直链交给 `<video>`/`<audio>`，由浏览器自己按 Range 分段取。
     * 判定要放在文本分支之后（`isMediaExt` 与文本集无交集，顺序其实无碍，但
     * 与图片/PDF 排在一起才读得懂"这三类都是直链类"）。
     * ⚠ 这里**不判体积**：几十 MB 的视频要能播，而"读进内存"这条路根本没走（见上）。 */
    if (isMediaExt(ext)) return { data: '', type: 'media' }
    if (ext === 'pdf') return { data: '', type: 'pdf' }
    /* 语义收敛：走到这里只可能是【真的不支持在线预览的扩展名】。
     * 文本格式的「体积超限」已在上面的 too-large 分支返回，不再落到这里。 */
    return { data: '', type: 'unknown' }
  }

  async createProject(project: string): Promise<boolean> {
    if (!this.isValidProjectName(project)) return false
    // 不允许与任何个人空间同名：顶层目录撞名会让权限判定无法区分二者
    if (this.isPersonalDir(project)) return false
    /* v6 扁平化：项目在磁盘上没有目录了，它只是索引里的一个字段。
     * 但「项目存在」这件事仍需要一个可判定的凭据 —— 否则新建的空项目
     * 既不在磁盘、也不在索引，`/api/list` 会判它「不存在」，
     * 建完就 404（实测）。所以在索引里登记一条**项目根目录条目**（virtualPath=''）。
     * 索引不可用时回落到原来的物理目录逻辑，保持老部署行为。 */
    const fi = this.fileIndexOrNull()
    if (fi && typeof fi.createDir === 'function') {
      try {
        const created = fi.createDir(project, '')
        if (created !== null && created !== undefined) return true
      } catch { /* 索引异常 → 回落物理目录 */ }
    }
    const dir = resolve(this.dataRoot, project)
    if (existsSync(dir)) return false
    await mkdir(dir, { recursive: true })
    return true
  }
  /** 项目软删除：整个项目文件夹移入回收站（可恢复）。 */
  async moveProjectToTrash(project: string, operator: string): Promise<boolean> {
    if (!this.isValidProjectName(project)) return false
    // 个人空间永不删除：即使管理员直接调接口，这里也硬拦
    if (this.isPersonalDir(project)) return false
    const target = resolve(this.dataRoot, project)
    if (!existsSync(target)) return false
    const id = `${Date.now()}_${randomBytes(4).toString('hex')}`
    const dest = join(this.trashDir, id + '_' + project)
    await mkdir(this.trashDir, { recursive: true })
    await rename(target, dest)
    const list = await this.loadTrash()
    list.push({
      id, project, relPath: '', name: project, isDir: true, isProject: true,
      deletedBy: operator, deletedAt: Date.now(),
    })
    await this.saveTrash(list)
    return true
  }
  /** 在项目内某子目录下新建文件夹 */
  async createFolder(project: string, subPath: string, name: string): Promise<boolean> {
    if (!this.isValidName(name)) return false
    /* v6 扁平化：目录是纯虚拟的，磁盘上不建任何东西，只在索引里登记。
     * 父目录的存在性也要问索引（磁盘上没有项目目录，existsSync 永远 false）。 */
    const fi = this.fileIndexOrNull()
    if (fi && typeof fi.createDir === 'function') {
      try {
        const vp = joinVirtualPath(subPath, name)
        const dup = typeof fi.getByPath === 'function' ? fi.getByPath(project, vp) : null
        /* 2026-11-27：回收站条目（trashed / deleted-pending）不应占住路径——
         * 否则软删同名目录后无法重建，UI 冲突场景也建立不起来（F 组 P0-4）。
         * 只有仍在主线（未删）的同名条目才算真冲突。 */
        const inTrash = dup && (dup.trashed === true || dup.status === 'deleted-pending')
        if (dup && !inTrash) return false
        const created = fi.createDir(project, vp)
        if (created !== null && created !== undefined) return true
      } catch { /* 索引异常 → 回落物理目录 */ }
    }
    const parent = this.resolveInProject(project, subPath)
    if (parent === null || !existsSync(parent)) return false
    const dir = join(parent, name)
    if (existsSync(dir)) return false
    await mkdir(dir, { recursive: true })
    return true
  }
  async renameEntry(project: string, relPath: string, newName: string): Promise<boolean> {
    /* v6 扁平化：改的是索引里的 virtualPath，物理池文件按 physicalId 命名，
     * 不受改名影响 —— 这正是扁平化的好处之一（改名零字节搬动）。 */
    if (!this.isValidName(newName)) return false
    const fi = this.fileIndexOrNull()
    if (fi && typeof fi.renameEntry === 'function') {
      try {
        const rel = normalizeRel(relPath)
        const parentDir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
        const vp = joinVirtualPath(parentDir, newName)
        const dup = typeof fi.getByPath === 'function' ? fi.getByPath(project, vp) : null
        if (dup) return false
        const e = typeof fi.getByPath === 'function' ? fi.getByPath(project, rel) : null
        const id = (e as { id?: unknown } | null)?.id
        if (typeof id === 'string' && id !== '') {
          /* fileindex.renameEntry 返回 FileEntry（成功）或 null（失败），不是计数。 */
          const renamed = (fi.renameEntry as (x: string, y: string) => unknown)(id, newName)
          if (renamed !== null && renamed !== undefined) return true
        }
      } catch { /* 索引异常 → 回落物理改名 */ }
    }
    const base = resolve(this.dataRoot, project)
    const target = resolve(base, relPath)
    if (target === base || !target.startsWith(base + sep) || !this.isValidName(newName)) return false
    const dest = join(dirname(target), newName)
    if (existsSync(dest)) return false
    await rename(target, dest)
    return true
  }
  /** 较宽松的文件/文件夹名校验（允许中文与常见符号，禁止路径分隔符）
   *
   *  A3 修复：禁止【首字符为点】的名字。
   *  为什么二选一里选「拒绝创建」而不是「取消隐藏」：
   *  ① 点开头条目是被有意隐藏的——core.listFiles 过滤 `name.startsWith('.')`，
   *     目的是不把 回收站 `data-files/.trash/`（内部实现）与历史遗留的
   *     `data-files/.agents/` 旧个人空间暴露到文件列表里；
   *  ② 而全文搜索是递归调用 listFiles 的 ⇒ 点开头目录的【整棵子树】都是搜索盲区；
   *  ③ 于是「新建 .合同」表现为：上传成功、列表看不见、搜索搜不到 —— 用户以为数据丢了。
   *  取消隐藏（另一种改法）会把 ① 里的内部目录一并放出来，风险更大；故选择在入口拒绝。
   *  影响面：只拦【新建/上传/改名】；已存在的历史点开头条目（.trash/.agents 及其内容）
   *  保持原状、不受影响，仍按既有的隐藏语义处理（不动任何既有数据）。 */
  isValidName(name: string): boolean {
    return name !== '' && name !== '.' && name !== '..'
      && !name.startsWith('.')
      && !name.includes('/') && !name.includes('\\') && !name.includes(':') && !name.includes('*')
      && !name.includes('?') && !name.includes('"') && !name.includes('<') && !name.includes('>') && !name.includes('|')
  }

  /* ---------- 回收站 ---------- */

  /**
   * 载入回收站记录列表（D4：损坏时隔离存证并抛错，不静默当空）。
   * J3 拆分后：回收站记录【权威归 privhub-project】；本方法保留为兼容层——
   * J3 已挂载时委托其 loadTrash（同一份 data/trash.json，数据不迁移），
   * 未挂载时回退下方原实现。签名不变（全仓 trash/admin-acl/shell 等在用）。
   */
  async loadTrash(): Promise<TrashRecord[]> {
    const j3 = this.projectOrNull()
    if (j3 && typeof j3.loadTrash === 'function') {
      try { return await j3.loadTrash() as TrashRecord[] } catch { /* J3 故障 → 回退本实现 */ }
    }
    return readJsonStore<TrashRecord[]>(this.ctx.storage, this.trashFile, [])
  }
  async saveTrash(list: TrashRecord[]): Promise<void> {
    const j3 = this.projectOrNull()
    if (j3 && typeof j3.saveTrash === 'function') {
      try { await j3.saveTrash(list); return } catch { /* J3 故障 → 回退本实现 */ }
    }
    await this.atomicWrite(this.trashFile, JSON.stringify(list, null, 2))
  }

  /** J3 兼容层入口：reflect 取 ctx.project（不 inject，避免 core↔J3 成环）。 */
  private projectOrNull(): { loadTrash?: () => Promise<unknown>; saveTrash?: (list: unknown) => Promise<void>; trashList?: (u: unknown, p?: string) => Promise<TrashRecord[]> } | null {
    try {
      const p = (this.ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('project', false) as { loadTrash?: () => Promise<unknown> } | undefined
      return p ?? null
    } catch { return null }
  }

  /** 软删除：把项目内条目移入 .trash，并记一条回收站记录。
   *  D6：整段「读列表 → 追加 → 写回」持锁，否则并发删除会互相覆盖记录。
   *
   *  v6：**索引优先** —— 主索引里能找到该条目时，删除只是打 trashed 标记，
   * 物理字节一个都不动（用户拍板：「文件实际上还在原先的物理位置」）。
   *  这样少两次磁盘搬迁，且「新旧对比」天然可做（索引记着 trashedFrom）。
   *  索引不可用 / 查不到（老数据、索引未扫描）时，回退到原来的物理实现 ——
   *  **否则存量文件会无法删除**。 */
  async moveToTrash(project: string, relPath: string, operator: string): Promise<boolean> {
    /* ① 虚拟回收站：只标记，不搬字节。 */
    const fi = (this.ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
      .reflect?.get?.('fileindex', false) as
      { getByPath?: (p: string, v: string) => { id?: unknown; trashed?: unknown } | null; trashEntry?: (id: string, op: string) => number } | undefined
    if (fi && typeof fi.getByPath === 'function' && typeof fi.trashEntry === 'function') {
      try {
        const e = fi.getByPath(project, relPath)
        if (e && typeof e.id === 'string' && e.trashed !== true) {
          const n = fi.trashEntry(e.id, operator)
          if (n > 0) return true
        }
      } catch { /* 索引异常 → 走物理回退，绝不因索引故障而删不掉文件 */ }
    }

    /* ② 物理回退（改造前实现，原样保留）。 */
    const base = resolve(this.dataRoot, project)
    const target = resolve(base, relPath)
    if (target === base || !target.startsWith(base + sep) || !existsSync(target)) return false
    return this.withFileLock(this.trashFile, async () => {
      // 实体移动与记录写入必须同锁内完成，保证两者一致
      if (!existsSync(target)) return false
      const s = await stat(target)
      const isDir = s.isDirectory()
      const name = basename(target)
      const id = `${Date.now()}_${randomBytes(4).toString('hex')}`
      const dest = join(this.trashDir, id + '_' + name)
      /* D4：先读记录再动实体。loadTrash 现在会在 trash.json 损坏时抛错 ——
       * 若把 rename 放在它前面，抛错后会出现「文件已进 .trash、但回收站里查不到」
       * 的半截状态。先读后动，读失败就什么都没发生。 */
      const list = await this.loadTrash()
      await mkdir(this.trashDir, { recursive: true })
      await rename(target, dest)
      list.push({
        id, project, relPath, name, isDir,
        deletedBy: operator, deletedAt: Date.now(),
      })
      await this.saveTrash(list)
      return true
    })
  }

  /** 恢复：从回收站移回原位置。D6：整段读改写持锁。 */
  async restoreTrash(id: string): Promise<boolean> {
    return this.withFileLock(this.trashFile, async () => {
      const list = await this.loadTrash()
      const rec = list.find((r) => r.id === id)
      if (!rec) return false
      const src = join(this.trashDir, id + '_' + rec.name)
      if (!existsSync(src)) return false
      const dest = resolve(this.dataRoot, rec.project, rec.relPath)
      // 若原位置已有同名，恢复失败（避免覆盖）
      if (existsSync(dest)) return false
      if (rec.relPath !== '') {
        // 普通条目：确保项目目录与上级目录存在；整项目恢复时不能先建空目录（会挡住 rename）
        await mkdir(resolve(this.dataRoot, rec.project), { recursive: true })
        await mkdir(dirname(dest), { recursive: true })
      }
      await rename(src, dest)
      await this.saveTrash(list.filter((r) => r.id !== id))
      return true
    })
  }

  /**
   * 破坏性操作的目标守卫（GitHub issue #2 / REQ-5）：物理删除只允许发生在
   * `<库根>/.trash/` 之内。回收站记录来自磁盘 JSON，一旦库根被错配或记录被篡改，
   * 一个越界路径就会让「清空回收站」变成「删别人的文件」。
   */
  private isInsideTrash(p: string): boolean {
    const root = resolve(this.trashDir)
    const target = resolve(p)
    return target !== root && target.startsWith(root + sep)
  }

  /**
   * 权威库根一致性检查（GitHub issue #2 / REQ-5 第二条）。
   *
   * `isInsideTrash()` 只能证明「删的是回收站目录里的东西」，它证明不了
   * **这个回收站目录本身就在配置的库根下**。当 core 的 `dataRoot` 入参被传错
   * （自定义装配、插件复用、将来有人改 mount 参数），`this.trashDir` 会跟着
   * 变成另一个库的 `.trash` —— 此时包含判断依然成立，清理会毫无怨言地在
   * 错误的库上执行，这正是 issue #2 里「自动任务的删除是最危险的放大器」。
   *
   * 因此：以启动时解析出来的权威库根（`PRIVHUB_DATA_FILES`，由
   * `src/store-paths.mjs` 统一回写）为准，回收站目录必须落在它下面。
   * 未设置该变量时（旧启动方式 / 单测直连）退化为「相信 dataRoot 入参」，
   * 但这三种情况都会打日志，不静默。
   */
  private trashRootGuard(): { ok: boolean; reason: string } {
    const authoritative = (process.env.PRIVHUB_DATA_FILES || '').trim()
    if (!authoritative) return { ok: true, reason: '' } // 旧启动方式：没有权威根可比
    const root = resolve(authoritative)
    const trash = resolve(this.trashDir)
    if (trash === root || trash.startsWith(root + sep)) return { ok: true, reason: '' }
    return {
      ok: false,
      reason: '回收站目录不在配置的文件库根内，拒绝执行物理删除：'
        + trash + ' 不在 ' + root + ' 下。'
        + '（请检查 core 的 dataRoot 入参 / PRIVHUB_DATA_FILES 是否指对了库）',
    }
  }

  /** 回收站根与被配置的库根是否一致（供 /runtime/store-check 与运维自查）。 */
  trashRootStatus(): { dataFiles: string; trashDir: string; ok: boolean; reason: string } {
    const g = this.trashRootGuard()
    return { dataFiles: (process.env.PRIVHUB_DATA_FILES || '').trim(), trashDir: resolve(this.trashDir), ok: g.ok, reason: g.reason }
  }

  /** 彻底删除回收站中的一条（物理删除）。D6：整段读改写持锁。 */
  async purgeTrash(id: string): Promise<boolean> {
    const guard = this.trashRootGuard()
    if (!guard.ok) {
      console.error('[trash] ' + guard.reason)
      return false
    }
    return this.withFileLock(this.trashFile, async () => {
      const list = await this.loadTrash()
      const rec = list.find((r) => r.id === id)
      if (!rec) return false
      const src = join(this.trashDir, id + '_' + rec.name)
      if (existsSync(src)) {
        if (!this.isInsideTrash(src)) {
          console.error('[trash] 拒绝物理删除越界路径（不在回收站根内）：' + src)
          return false
        }
        const s = await stat(src)
        // D14：fs.rmdir(recursive) 已弃用（DEP0147），改用 fs.rm
        if (s.isDirectory()) await rm(src, { recursive: true, force: true })
        else await unlink(src)
      }
      await this.saveTrash(list.filter((r) => r.id !== id))
      return true
    })
  }

  /** 清理超过 30 天的回收站条目（物理删除）。D6：整段读改写持锁。 */
  async purgeExpiredTrash(ttlMs: number): Promise<number> {
    /* 守卫必须**第一个**执行，先于任何删除动作（含索引条目）。
     * 这是「无人盯着的最危险路径」：定时器自己跑，根错配时会在错误的库上
     * 静默删文件。索引那一轮虽然只动元数据，但它会 `releasePhysical` 删池里
     * 的字节 —— 那也是真删。所以顺序是「先验根，再删」，不能反。 */
    const guard = this.trashRootGuard()
    if (!guard.ok) {
      console.error('[trash] 定时清理已中止：' + guard.reason)
      return 0
    }

    /* v6 虚拟回收站：条目只在索引里（`trashed=true`），字节还在池里。
     * 物理循环看不到它们，所以必须单独扫一遍索引，否则「回收站到期自动清理」
     * 对扁平化之后的文件**完全不生效** —— 池只会越来越大。 */
    let indexPurged = 0
    try {
      const fi = this.fileIndexOrNull() as
        { listTrash?: () => unknown[]; removeEntry?: (id: string) => unknown; releasePhysical?: (pid: string) => unknown } | null
      if (fi && typeof fi.listTrash === 'function' && typeof fi.removeEntry === 'function') {
        const now = Date.now()
        const rows = fi.listTrash()
        for (const r of rows) {
          const e = r as { id?: unknown; trashedAt?: unknown; physicalId?: unknown }
          const at = typeof e.trashedAt === 'number' && Number.isFinite(e.trashedAt) ? e.trashedAt : 0
          if (at === 0 || now - at <= ttlMs) continue
          const id = typeof e.id === 'string' ? e.id : ''
          if (id === '') continue
          try {
            fi.removeEntry(id)
            const pid = typeof e.physicalId === 'string' ? e.physicalId : ''
            if (pid !== '' && typeof fi.releasePhysical === 'function') fi.releasePhysical(pid)
            indexPurged++
          } catch { /* 单条失败不影响其余 */ }
        }
      }
    } catch { /* 索引故障不阻断物理清理 */ }

    return this.withFileLock(this.trashFile, async () => {
      const list = await this.loadTrash()
      const now = Date.now()
      const expired = list.filter((r) => now - r.deletedAt > ttlMs)
      for (const rec of expired) {
        const src = join(this.trashDir, rec.id + '_' + rec.name)
        if (existsSync(src)) {
          if (!this.isInsideTrash(src)) {
            console.error('[trash] 跳过越界路径（不在回收站根内）：' + src)
            continue
          }
          try {
            const s = await stat(src)
            // D14：同上，弃用 fs.rmdir(recursive)
            if (s.isDirectory()) await rm(src, { recursive: true, force: true })
            else await unlink(src)
          } catch { /* 忽略单条失败 */ }
        }
      }
      if (expired.length > 0) {
        await this.saveTrash(list.filter((r) => now - r.deletedAt <= ttlMs))
      }
      return expired.length + indexPurged
    })
  }
}

/* ============ 插件挂载 ============ */

export function apply(ctx: Context, config: Config): void {
  const store = new PrivHubStore(ctx, config)

  /* O2：健康检查（免登录）。只暴露「是否可用」所需的最小信息，
   * 不泄露路径、账号数、插件清单等敏感内容。 */
  const started = Date.now()
  void (async () => {
    /* JT-09：版本号有两个来源。先看代码根（蓝绿部署下每个 release 自带 package.json），
     * 取不到再回退到【本模块所在的应用目录】—— 测试/自定义 PRIVHUB_ROOT 的场景下
     * 代码根通常没有 package.json，以前这里只剩 'unknown'，界面就没法报版本。 */
    const readVer = async (p: string): Promise<string | null> => {
      try {
        const raw = await readFile(p, 'utf8')
        return (JSON.parse(raw) as { version?: string }).version ?? null
      } catch { return null }
    }
    appVersion = (await readVer(join(codeRootDir, 'package.json')))
      ?? (await readVer(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'package.json')))
      ?? 'unknown'
  })()
  /* 搜索本期不开放（bp-gen.md §四 / §六 P1-01）：直接请求搜索能力返回「功能未开放」，
   * 不返回 404 也不显示空态/灰显占位；本路由注册于 core（admin-acl 包装之前）。 */
  store.route('/privhub/api/search', async (_req, res) => {
    json(res, 403, { ok: false, code: 'PRIVHUB_FEATURE_NOT_OPEN', error: '功能未开放' })
  }, 'search-not-open')

  store.route('/privhub/api/health', async (_req, res) => {
    json(res, 200, {
      ok: true,
      service: 'privhub',
      version: appVersion,
      /* 蓝绿控制层靠 pid 收养/优雅停止已有槽进程（Windows 上信号不可用）。 */
      pid: process.pid,
      slot: process.env.PRIVHUB_SLOT ?? null,
      /* 控制层复用槽前须核对：发布目录 / 托管态 / 数据根三者匹配才收养，
       * 避免接管一个版本碰巧相同、却读着另一份会话库的外来进程（一章:21）。 */
      releaseDir: codeRootDir,
      managed: store.managed(),
      dataRoot: dataRootDir,
      frozen: store.frozen,
      writesInFlight: store.writesInFlight,
      standby: store.standby,
      /* 控制层据此判断该 release 是否支持「先预热、再冻结」的安全切换。
       * 旧 release 没有这些能力，控制层会自动回落到「先冻结、再启动」。 */
      capabilities: ['freeze', 'reload-state', 'standby', 'activate', 'session-check', 'store-check'],
      uptimeSeconds: Math.floor((Date.now() - started) / 1000),
      /* JT-19：健康检查是匿名可达、且外部集成方最先 curl 的端点——
       * 在这里给一行智能体接入指路，直接解决「拿到密钥却不知道请求头与前缀」的
       * 发现困境（前缀与头字段本就不是秘密，README 公开写着）。
       * 只加一个只读字符串字段，不暴露任何数据。 */
      agent: { header: 'X-Agent-Key', base: '/privhub/api/agent/v1/', selfCheck: '/privhub/api/agent/v1/me' },
    })
  }, 'health')

  /* ---- 版本查询（直连 Node 的开发模式） ----
   * 通过 nginx 部署时这个路径会被 nginx 的 /privhub/_version 反代到常驻控制层，
   * 永远到不了这里；只有 `npm run dev` 直连 3180 时由 Node 应答。
   * 返回 managed:false，前端据此不建立 SSE（没有控制层可听）。 */
  store.route('/privhub/_version', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    json(res, 200, {
      ok: true,
      version: appVersion,
      switchedAt: null,
      ready: true,
      managed: false,
    })
  }, 'version')

  /* ---- 蓝绿热更新的运行时控制端点（仅回环 + PRIVHUB_CONTROL_TOKEN） ----
   *
   * 控制层（runtime/control.mjs）在切流量前调用 freeze，等旧槽在途写排空后再让
   * 新槽接管。端点本身不受冻结拦截（见 CONTROL_ROUTES），否则冻结后无法解冻。 */
  store.route('/privhub/api/runtime/state', async (req, res) => {
    if (!store.controlAllowed(req, res)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    json(res, 200, store.runtimeState())
  }, 'runtime-state')

  /* 存储自检（仅控制层）：切流量前对新槽跑一遍，失败则不切换、旧槽继续服务。
   * 端点本身也在 CONTROL_ROUTES 中，冻结期间仍可调用。 */
  store.route('/privhub/api/runtime/store-check', async (req, res) => {
    if (!store.controlAllowed(req, res)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const check = await store.storeCheck()
    json(res, check.ok ? 200 : 500, { ok: check.ok, error: check.error, check })
  }, 'runtime-store-check')

  store.route('/privhub/api/runtime/freeze', async (req, res) => {
    if (!store.controlAllowed(req, res)) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ timeoutMs?: unknown }>(req, res)
    if (body === null) return
    const raw = Number(body?.timeoutMs)
    const timeoutMs = Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 60000) : 15000
    store.frozen = true
    const drained = await store.waitForWrites(timeoutMs)
    json(res, 200, {
      ...store.runtimeState(),
      drained,
      timeoutMs,
    })
  }, 'runtime-freeze')

  store.route('/privhub/api/runtime/unfreeze', async (req, res) => {
    if (!store.controlAllowed(req, res)) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    store.frozen = false
    json(res, 200, store.runtimeState())
  }, 'runtime-unfreeze')

  /* 优雅停机：控制层切完流量后让旧槽退出。
   *
   * Windows 上 `child.kill('SIGTERM')` 走 TerminateProcess，子进程里的 SIGTERM 处理器
   * 根本不会执行，在途读请求（大文件预览/下载）会被直接掐断。所以由控制层调这个
   * 端点，先关监听（Node 19+ 会自动断开空闲 keep-alive，等在途连接自然结束），
   * 再退出；控制层另有超时兜底强杀。 */
  store.route('/privhub/api/runtime/shutdown', async (req, res) => {
    if (!store.controlAllowed(req, res)) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    json(res, 200, { ok: true, shuttingDown: true, pid: process.pid })
    setTimeout(() => {
      const force = setTimeout(() => process.exit(0), 15000)
      if (typeof force.unref === 'function') force.unref()
      void ctx.webServer.close().then(() => process.exit(0), () => process.exit(0))
    }, 30)
  }, 'runtime-shutdown')

  /* ---- nginx 静态插件的鉴权子请求 ----
   *
   * 插件前端代码即 API 全貌：未登录者不应靠猜地址枚举走。nginx 现在负责
   * `/privhub-plugins/` 的静态服务，但 nginx 只能看到 Cookie 是否存在，无法判定
   * 会话是否有效；因此由它发 auth_request 到这里，用与业务接口完全相同的会话校验。
   * 路径不进入冻结逻辑（GET），也只需 204/401 两种结果。 */
  store.route('/privhub/api/session/check', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!store.me(tokenOf(req))) {
      json(res, 401, { ok: false, error: '未登录' })
      return
    }
    res.writeHead(204, {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end()
  }, 'session-check')

  /* D8：定时清理过期会话。原实现仅在「同一 token 再次被使用」时才删除，
   * 实测会话表累积到 3121 条、其中 93% 已过期（且每次续期都全量重写该文件）。 */
  const sessionSweep = setInterval(() => {
    /* 待命槽不写盘：切流前控制层会 reload，旧槽的会话写入不会丢。 */
    if (store.standby) return
    const now = Date.now()
    let removed = 0
    for (const [token, entry] of store.sessions) {
      if (entry.expiresAt <= now) { store.sessions.delete(token); removed++ }
    }
    if (removed > 0) void store.saveSessions().catch(() => { /* 静默：不影响主流程 */ })
  }, 30 * 60 * 1000)
  if (typeof sessionSweep.unref === 'function') sessionSweep.unref()
  ctx.effect(() => () => clearInterval(sessionSweep))

  // D4：初始化必须可等待——main.ts 在 listen 之前 await ctx.privhub.ready。
  // 此前是 fire-and-forget，服务可能在账号/会话尚未载入时就开始接受请求，
  // 表现为「刚启动时登录偶发 用户名或密码错误」（实际是用户表还是空的）。
  store.ready = (async () => {
    await store.loadUsers()
    await store.loadSessions()
  })()
  // 避免 ready 在无人 await 时成为 unhandled rejection（main.ts 会 await 它）
  store.ready.catch(() => { /* 由 main.ts 统一处理 */ })
}
