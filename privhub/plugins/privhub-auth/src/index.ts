/**
 * I1 身份认证插件（privhub-auth）· 蓝图 v2 改造版
 *
 * 改造要点（派工单-批次1-I1）：
 *   1. 账号/会话数据【本插件自持】：users/sessions 存储内置，消除对 privhub-core
 *      的相对 import（`../../privhub-core/src/*`）。数据文件路径与 core 时代完全一致
 *      （`data/users.json` / `data/sessions.json`），既有用户数据无缝兼容（可加列不可破坏）。
 *   2. role 三档值域（蓝图修订批次1 P0-2）：`user / project_admin / sys_admin`。
 *      老数据 `system_admin`→`sys_admin`、`admin`→`project_admin`（内存归一，落盘即迁移，幂等）。
 *      register 一律默认 `user`。
 *   3. API 清单对齐蓝图分册二 I1 节六个接口：auth.login / auth.register / auth.logout /
 *      auth.verify / auth.changepassword / auth.setstatus（新旧两套路径并存，旧路径为别名）。
 *   4. 核身契约：verify(token) → { user_id, role }，供底座中间件与 I2 消费；
 *      认证与授权分离——I1 只答"你是谁"。
 *   5. 记账：登录/注册/改密/停用各动作调 I4 记账。I4 尚未改造完成，
 *      调用点以 `[I4 记账占位]` 注释标明，I4 改完后接上。
 *   6. 只可调 I4/I5 公共服务；本插件 inject 仅 webServer/storage（底座基础服务）。
 *
 * @module privhub-auth
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'

/* ============ 路径（与 core 时代同源，保证既有数据无缝沿用） ============ */

const codeRootDir = process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || codeRootDir
const dataDir = join(dataRootDir, 'data')
const dataFilesDir = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')

/* ============ role 三档（P0-2 值域）与老数据归一 ============ */

export type Role = 'user' | 'project_admin' | 'sys_admin'

/** 角色强弱排序（数字越大权限越高）。判定一律用 rank，别写 `=== 'admin'`。 */
export const ROLE_RANK: Record<Role, number> = { user: 0, project_admin: 1, sys_admin: 2 }

export function isRole(x: unknown): x is Role {
  return x === 'user' || x === 'project_admin' || x === 'sys_admin'
}

export function roleAtLeast(a: Role | string | null | undefined, b: Role): boolean {
  const r = (x: unknown): number => (isRole(x) ? ROLE_RANK[x] : -1)
  return r(a) >= ROLE_RANK[b]
}

/** 是否算「管理层」（项目管理员 / 系统管理员）。 */
export function isManagerRole(role: Role | string | null | undefined): boolean {
  return roleAtLeast(role, 'project_admin')
}

/**
 * 老数据角色归一（幂等，落盘即迁移）：
 *   · 老三层值 `system_admin` → `sys_admin`；`admin` → `project_admin`（语义平移）；
 *   · 非法/未知值一律按 `user` 处理（最小权限）并告警。
 * 只在内存归一，users.json 里原值保留到下次自然落盘——不破坏既有数据。
 */
function normalizeRole(raw: unknown, username: string, warn: (s: string) => void): Role {
  if (raw === 'user') return 'user'
  if (raw === 'project_admin' || raw === 'admin') return raw === 'admin' ? 'project_admin' : 'project_admin'
  if (raw === 'sys_admin' || raw === 'system_admin') return 'sys_admin'
  warn('[auth] 账号 ' + username + ' 的角色值非法（' + String(raw) + '），按「用户」处理。')
  return 'user'
}

/* ============ 数据模型（与 core 时代 users.json / sessions.json 同构，可加列不可破坏） ============ */

export interface UserRecord {
  username: string
  password: string   // scrypt 盐哈希格式 salt:hash（与旧库完全一致）
  displayName: string
  role: Role
  projects: string[] // 有权限的项目文件夹名（管理层忽略此字段，默认全部）
  /** 个人空间目录名（data-files 下的顶层文件夹，与 displayName 同步）。历史账号可能缺失。 */
  personalDir?: string
  /** 【新增列】停用标记（auth.setstatus 写入）。老数据无此字段 = 未停用。 */
  disabled?: boolean
  /** 【新增列】停用时间（epoch ms）。仅记录，不参与判定。 */
  disabledAt?: number
}

interface SessionEntry {
  username: string
  /** epoch 毫秒过期时间（A8：TTL + 滑动续期） */
  expiresAt: number
}

/* ============ HTTP 共享工具（自持，原 core 导出同实现） ============ */

export function json(res: ServerResponse, status: number, body: unknown): void {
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

const MAX_BODY_BYTES = 16 * 1024 * 1024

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

/** 解析 JSON 请求体；失败时已代为响应（400），返回 null 调用方直接 return。 */
async function readJsonBody<T = unknown>(req: IncomingMessage, res: ServerResponse): Promise<T | null> {
  try { return JSON.parse(await readBody(req)) as T }
  catch { json(res, 400, { ok: false, error: 'invalid json' }); return null }
}

/** 会话 Cookie 名（与 core 时代一致：Cookie 是静态资源鉴权的回退通道）。 */
const SESSION_COOKIE = 'privhub_sid'

function cookieToken(req: IncomingMessage): string | undefined {
  const raw = req.headers.cookie
  if (!raw) return undefined
  for (const seg of raw.split(';')) {
    const i = seg.indexOf('=')
    if (i < 0) continue
    if (seg.slice(0, i).trim() !== SESSION_COOKIE) continue
    const v = seg.slice(i + 1).trim()
    if (v === '') return undefined
    try { return decodeURIComponent(v) } catch { return v }
  }
  return undefined
}

/** 取请求携带的会话 token：优先 Authorization: Bearer，回退会话 Cookie。 */
export function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization
  if (h) {
    const m = /^Bearer\s+(.+)$/i.exec(h)
    if (m) return m[1]
  }
  return cookieToken(req)
}

function sessionSetCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
}

function sessionClearCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
}

/* ============ 密码：scrypt 盐哈希（与旧库格式逐字节一致，老账号直接可登录） ============ */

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

/* ============ 并发写锁（原 core withFileLock 同实现） ============ */

function makeFileLock(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<unknown>>()
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(() => undefined, () => undefined)
    locks.set(key, tail)
    void tail.finally(() => { if (locks.get(key) === tail) locks.delete(key) })
    return run
  }
}

/* ============ 服务：users / sessions 自持 ============ */

/* ============ 底座服务形状（结构化最小契约，不 import 其它插件） ============ */

/** 底座 storage 服务（透明加解密落盘，core 时代同款形状）。 */
interface StorageLike {
  readText(file: string): Promise<string>
  writeText(file: string, data: string): Promise<void>
}

/** 底座 webServer 服务（exact 路由注册）。 */
interface WebServerLike {
  register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): void
  close?(): Promise<unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** I1 自持账号/会话服务（供底座核身中间件与 I2 消费） */
    privhubAuth: PrivHubAuthService
    /** 底座服务：由 base/其他插件提供，这里只声明形状不 import 实现 */
    storage: StorageLike
    /* 2026-11-27 修：webServer 不再在此重复声明——src/web-server.ts:81 已全局声明
     * webServer: WebServerService，重复声明成 WebServerLike 触发 TS2717 类型冲突。
     * 本插件内部用局部 cast 取服务即可（见 webServerOf）。 */
  }
}

/** 核身契约返回值（I1 → 底座中间件 / I2）。 */
export interface VerifyResult {
  user_id: string
  role: Role
}

export class PrivHubAuthService {
  readonly usersFile = join(dataDir, 'users.json')
  readonly sessionsFile = join(dataDir, 'sessions.json')
  readonly sessionTtlMs: number
  users: Map<string, UserRecord> = new Map()
  sessions: Map<string, SessionEntry> = new Map()
  /** 登录防爆破表（内存态，用户名+IP 双维度） */
  loginFails: Map<string, { count: number; until: number }> = new Map()
  /** D8：会话过期清理定时器句柄（apply 里注册、卸载时清除） */
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  withFileLock = makeFileLock()

  constructor(private ctx: Context, sessionTtlDays: number) {
    this.sessionTtlMs = (sessionTtlDays > 0 ? sessionTtlDays : 7) * 24 * 3600 * 1000
  }

  private warn(msg: string): void {
    this.ctx.logger?.warn?.(msg)
  }

  /* ---------- 持久化 ---------- */

  async loadUsers(): Promise<void> {
    await mkdir(dataDir, { recursive: true })
    if (!existsSync(this.usersFile)) {
      /* 首次启动：初始账号（role 用新值域；与 core 时代初始账号等价） */
      const initial = {
        users: [
          { username: 'admin', password: hashPassword('admin123'), displayName: '系统管理员', role: 'sys_admin', projects: [] },
          { username: 'user1', password: hashPassword('user123'), displayName: '普通员工', role: 'user', projects: ['公共'] },
        ] satisfies UserRecord[],
        retiredPersonalDirs: {},
      }
      await this.ctx.storage.writeText(this.usersFile, JSON.stringify(initial, null, 2))
    }
    let parsed: { users?: UserRecord[]; retiredPersonalDirs?: Record<string, string> }
    try {
      parsed = JSON.parse(await this.ctx.storage.readText(this.usersFile)) as typeof parsed
      if (!parsed || !Array.isArray(parsed.users)) throw new Error('users 字段缺失或非数组')
    } catch (e) {
      /* D4 口径：账号库损坏必须显著失败，绝不静默当空（当空 → 所有人登不上且看不见原因） */
      throw new Error(
        `账号文件解析失败（${this.usersFile}）：${e instanceof Error ? e.message : String(e)}。` +
        '该文件已保持原样未改动，请先备份并人工修复后再启动。',
      )
    }
    this.users = new Map()
    for (const u of parsed.users) {
      if (!u || typeof u.username !== 'string') continue
      this.users.set(u.username, {
        ...u,
        projects: u.projects ?? [],
        role: normalizeRole(u.role, u.username, (s) => this.warn(s)),
      })
    }
    /* sys_admin 兜底：归一后若一个系统管理员都没有，把 admin 账号（或最早的管理员）提升，
     * 保证系统有人管得住（幂等：已有 sys_admin 则完全不动）。 */
    if (this.users.size > 0 && ![...this.users.values()].some((u) => u.role === 'sys_admin')) {
      const elevated = this.users.get('admin')
        ?? [...this.users.values()].find((u) => u.role === 'project_admin')
      if (elevated) {
        elevated.role = 'sys_admin'
        this.warn('[auth] 账号 ' + elevated.username + ' 已提升为系统管理员（role 值域迁移兜底）。')
        void this.saveUsers().catch(() => { /* 落盘失败不阻塞启动，下次启动会再迁一次 */ })
      }
    }
  }

  async saveUsers(): Promise<void> {
    await this.ctx.storage.writeText(this.usersFile, JSON.stringify({
      users: [...this.users.values()],
      retiredPersonalDirs: Object.fromEntries(this.retiredDirs),
    }, null, 2))
  }

  async loadSessions(): Promise<void> {
    if (!existsSync(this.sessionsFile)) return
    try {
      const raw = await this.ctx.storage.readText(this.sessionsFile)
      const parsed = JSON.parse(raw) as Record<string, string | SessionEntry>
      this.sessions = new Map()
      for (const [token, v] of Object.entries(parsed)) {
        /* 兼容旧格式（纯 username 字符串 → 视为剩余 TTL 全量） */
        if (typeof v === 'string') this.sessions.set(token, { username: v, expiresAt: Date.now() + this.sessionTtlMs })
        else if (v && typeof v.username === 'string') this.sessions.set(token, { username: v.username, expiresAt: Number(v.expiresAt) || Date.now() + this.sessionTtlMs })
      }
    } catch { /* 损坏则忽略（会话属易失数据，丢了重新登录即可） */ }
  }

  async saveSessions(): Promise<void> {
    await this.ctx.storage.writeText(this.sessionsFile, JSON.stringify(Object.fromEntries(this.sessions), null, 2))
  }

  /** D8：定时清理过期会话（原 core 同款，30 分钟一轮）。 */
  startSweep(): void {
    this.sweepTimer = setInterval(() => {
      const now = Date.now()
      let removed = 0
      for (const [token, entry] of this.sessions) {
        if (entry.expiresAt <= now) { this.sessions.delete(token); removed++ }
      }
      if (removed > 0) void this.saveSessions().catch(() => { /* 静默：不影响主流程 */ })
    }, 30 * 60 * 1000)
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref()
  }

  stopSweep(): void {
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null }
  }

  /* ---------- 退休个人空间名（沿用 core 时代语义与数据字段） ---------- */

  /** 旧名 → 原归属者。旧名字永久保留：防止管理员/新人按旧名读到前任私人数据。 */
  private retiredDirs: Map<string, string> = new Map()

  private loadRetired(parsed: { retiredPersonalDirs?: Record<string, string> }): void {
    this.retiredDirs = new Map()
    const retired = parsed?.retiredPersonalDirs
    if (retired && typeof retired === 'object') {
      for (const [dir, owner] of Object.entries(retired)) {
        if (typeof dir === 'string' && dir !== '' && typeof owner === 'string' && owner !== '') {
          this.retiredDirs.set(dir, owner)
        }
      }
    }
  }

  /* ---------- 核身契约（I1 只答"你是谁"） ---------- */

  /**
   * 核心核身函数：token → { user_id, role }。
   * 供底座中间件与 I2 消费；过期/无效/停用一律返回 null（调用方回 401）。
   * A8：滑动续期——剩余不足一半时续期（内存更新 + 异步落盘）。
   */
  verify(token: string | undefined): VerifyResult | null {
    if (!token) return null
    const entry = this.sessions.get(token)
    if (!entry) return null
    const now = Date.now()
    if (entry.expiresAt <= now) {
      this.sessions.delete(token)
      void this.saveSessions()
      return null
    }
    const u = this.users.get(entry.username)
    if (!u || u.disabled === true) return null
    if (entry.expiresAt - now < this.sessionTtlMs / 2) {
      entry.expiresAt = now + this.sessionTtlMs
      void this.saveSessions()
    }
    return { user_id: u.username, role: u.role }
  }

  /** 鉴权辅助：从请求解析登录用户；未登录时直接回 401 并返回 null。 */
  requireUser(req: IncomingMessage, res: ServerResponse): UserRecord | null {
    const v = this.verify(tokenOf(req))
    if (!v) { json(res, 401, { ok: false, error: '未登录' }); return null }
    return this.users.get(v.user_id) ?? null
  }

  /* ---------- 路由注册（直接走底座 webServer，不再经 core.route） ---------- */

  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): void {
    this.ctx.effect(() => {
      /* 局部 cast 取底座 webServer（全局声明为 WebServerService，此处只需 register 形状） */
      const ws = (this.ctx as unknown as { webServer: WebServerLike }).webServer
      ws.register({ kind: 'exact', path, handler })
      /* 返回卸载回调：插件停用时摘除路由 */
      return () => { /* webServer 按 effect 生命周期回收 exact 路由 */ }
    }, path)
  }

  /* ---------- 项目/姓名辅助（个人空间与姓名联动，沿用 core 口径） ---------- */

  isValidProjectName(name: string): boolean {
    return name !== '' && !name.includes('/') && !name.includes('\\') && !name.includes('..') && name !== '.'
  }

  private personalDirSet(): Set<string> {
    const set = new Set<string>(this.retiredDirs.keys())
    for (const u of this.users.values()) {
      const d = (u.personalDir ?? '').trim()
      if (d !== '' && this.isValidProjectName(d)) set.add(d)
    }
    return set
  }

  isPersonalDir(name: string): boolean {
    return this.personalDirSet().has(name)
  }

  /** 主索引（容错取用，仅"锦上添花"：不可用时回落磁盘，绝不阻断认证主流程）。 */
  private fileIndexOrNull(): { createDir?: (p: string, v: string) => unknown; getByPath?: (p: string, v: string) => unknown; renameProject?: (a: string, b: string) => unknown; all?: () => ReadonlyArray<{ project?: string; trashed?: boolean }> } | null {
    try {
      const fi = (this.ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
        .reflect?.get?.('fileindex', false) as object | undefined
      return (fi ?? null) as never
    } catch { return null }
  }

  /** 所有「真正的项目」：磁盘顶层 ∪ 索引 project 字段，排除个人空间（core 同口径）。 */
  async allProjects(): Promise<string[]> {
    const { readdir } = await import('node:fs/promises')
    const names = new Set<string>()
    if (existsSync(dataFilesDir)) {
      try {
        for (const e of await readdir(dataFilesDir, { withFileTypes: true })) {
          if (e.isDirectory() && !e.name.startsWith('.')) names.add(e.name)
        }
      } catch { /* 目录读不了就只靠索引 */ }
    }
    const fi = this.fileIndexOrNull()
    if (fi?.all) {
      try {
        for (const e of fi.all()) {
          if (e && typeof e.project === 'string' && e.project !== '' && e.trashed !== true && this.isValidProjectName(e.project)) names.add(e.project)
        }
      } catch { /* 索引异常忽略 */ }
    }
    const personal = this.personalDirSet()
    return [...names].filter((n) => !personal.has(n)).sort()
  }

  /** 用户可见的顶层文件夹：本人个人空间 + 有权限的项目（管理层看全部项目，不含他人个人空间）。 */
  async visibleProjects(user: UserRecord): Promise<string[]> {
    const own = (user.personalDir ?? '').trim() !== '' && existsSync(resolve(dataFilesDir, user.personalDir!.trim()))
      ? user.personalDir!.trim() : null
    const personal = this.personalDirSet()
    const base = isManagerRole(user.role)
      ? await this.allProjects()
      : user.projects.filter((p) => this.isValidProjectName(p) && !personal.has(p))
    return own === null ? base : [own, ...base.filter((p) => p !== own)]
  }

  /**
   * 姓名查重（注册与改名共用）。冲突来源：
   * 其他账号显示名 / 其他账号个人空间名 / 退休名 / data-files 已存在同名顶层文件夹。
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
    const retiredOwner = this.retiredDirs.get(n)
    if (retiredOwner !== undefined && retiredOwner !== exceptUsername) {
      return { ok: false, reason: `姓名「${n}」曾被使用，为保护历史数据不可复用` }
    }
    if (existsSync(resolve(dataFilesDir, n))) return { ok: false, reason: `已存在同名文件夹「${n}」` }
    return { ok: true }
  }

  /** 绑定个人空间：personalDir 置名 + 确保目录存在 + 尽力登记主索引根条目。 */
  async bindPersonalDir(username: string, dirName: string): Promise<boolean> {
    const u = this.users.get(username)
    if (!u) return false
    const n = String(dirName ?? '').trim()
    if (n === '' || !this.isValidProjectName(n)) return false
    try { await mkdir(resolve(dataFilesDir, n), { recursive: true }) } catch { return false }
    const fi = this.fileIndexOrNull()
    if (fi?.createDir) { try { fi.createDir(n, '') } catch { /* 索引异常不阻断开通 */ } }
    u.personalDir = n
    return true
  }
}

/* ============ 插件挂载 ============ */

export const name = 'privhub-auth'
/* 2026-11-27 修：去掉 as const —— readonly 元组与底座 mount 期望的可变 string[] 不兼容 */
export const inject: string[] = ['webServer', 'storage']

export function apply(ctx: Context, rawConfig?: unknown): void {
  /* 会话有效期（天）：装配 config 是 apply 的第二参数（cordis 契约）。
   * 2026-11-27 修：此前读 ctx.config —— cordis Context 的 config 是受保护 getter，
   * 未 inject 时访问抛 "Cannot access 'config' without inject"，导致装配 502。 */
  const cfg = (rawConfig ?? {}) as { sessionTtlDays?: number }
  const svc = new PrivHubAuthService(ctx, Number(cfg?.sessionTtlDays) || 7)
  /* 2026-11-27 修：cordis 禁止直接赋值 ctx.xxx，必须 ctx.provide（与 dev-j1 踩过的 ctx.store 同款）。
   * 用 provide 后 ctx.privhubAuth 由 cordis 代理提供，各消费方写法不变。 */
  ctx.provide('privhubAuth', svc)

  /* [I4 记账占位] I4 改造完成后接入。统一埋点形状：
   *   ledger.entry({ actor, action, target, detail })
   * I4 未就绪期间本函数为空操作，调用点全部保留。 */
  const ledger = async (_actor: string, _action: string, _target: string, _detail?: string): Promise<void> => {
    // TODO(I4): await ctx.privhubLedger.entry({ actor: _actor, action: _action, target: _target, detail: _detail })
  }

  /**
   * S11：读取「是否允许自助注册」开关（data/settings.json，经 ctx.storage 透明解密）。
   * 语义是「显式关闭才关闭」：字段缺失或文件不存在一律视为【允许】。
   * （回归事故教训：缺省值必须等于"原来的行为"，不要写成 `=== true`。）
   */
  const selfRegisterAllowed = async (): Promise<boolean> => {
    const file = join(dataDir, 'settings.json')
    if (!existsSync(file)) return true
    try {
      const parsed = JSON.parse(await ctx.storage.readText(file)) as { allowSelfRegister?: boolean }
      return parsed.allowSelfRegister !== false
    } catch (e) {
      ctx.logger?.warn?.('[auth] 读取 settings.json 失败，自助注册按允许处理：' + (e instanceof Error ? e.message : String(e)))
      return true
    }
  }

  const userView = (u: UserRecord): Record<string, unknown> => ({
    username: u.username, displayName: u.displayName, role: u.role,
    projects: [...u.projects], personalDir: u.personalDir ?? null,
  })

  const init = svc.loadUsers().then(async () => {
    await svc.loadSessions()
  })

  /* ==================== 蓝图六 API（新路径） ==================== */

  /* auth.login —— 登录（A10：限流按 用户名+IP 双维度） */
  const loginHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ username?: unknown; password?: unknown }>(req, res)
    if (body === null) return
    const username = String(body.username ?? '')
    const password = String(body.password ?? '')
    const ip = String(req.socket.remoteAddress ?? '')
    const failKey = username + '|' + ip
    const now = Date.now()
    const fail = svc.loginFails.get(failKey)
    if (fail && fail.until > now) return json(res, 429, { ok: false, error: '尝试过于频繁，请稍后再试' })
    const rec = svc.users.get(username)
    if (!rec || rec.disabled === true || !verifyPassword(password, rec.password)) {
      const f = svc.loginFails.get(failKey)
      const count = (f?.count ?? 0) + 1
      svc.loginFails.set(failKey, { count, until: now + (count >= 5 ? 60000 : 0) })
      return json(res, 401, { ok: false, error: '用户名或密码错误' })
    }
    svc.loginFails.delete(failKey)
    const token = randomBytes(24).toString('hex')
    svc.sessions.set(token, { username, expiresAt: now + svc.sessionTtlMs })
    await svc.saveSessions()
    /* Cookie 下发：插件 JS 经 import() 加载无法带 Bearer 头，只能靠 Cookie 证明已登录 */
    res.setHeader('set-cookie', sessionSetCookie(token, svc.sessionTtlMs / 1000))
    json(res, 200, { ok: true, token, user: userView(rec) })
    /* [I4 记账占位] 动作=登录 */
    void ledger(username, 'auth:login', username)
  }

  /* auth.register —— 注册（S11 开关控制；role 一律默认 user；实名=个人空间目录名） */
  const registerHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    if (!await selfRegisterAllowed()) {
      return json(res, 403, { ok: false, error: '本系统已关闭自助注册，请联系管理员开通账号或使用邀请码加入项目' })
    }
    const body = await readJsonBody<{ username?: unknown; password?: unknown; displayName?: unknown; realName?: unknown }>(req, res)
    if (body === null) return
    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    const displayName = String(body.displayName ?? body.realName ?? '').trim()
    if (username === '' || password.length < 6) return json(res, 400, { ok: false, error: '用户名不能为空，密码至少6位' })
    if (!/^[\w.-]{2,32}$/.test(username)) return json(res, 400, { ok: false, error: '用户名需 2~32 位字母数字下划线' })
    if (displayName === '') return json(res, 400, { ok: false, error: '请填写真实姓名：系统会以你的姓名建一个文件夹' })
    if (svc.users.has(username)) return json(res, 409, { ok: false, error: '用户名已存在' })
    const nameCheck = await svc.checkNameAvailable(displayName)
    if (!nameCheck.ok) {
      return json(res, 409, {
        ok: false,
        error: `${nameCheck.reason}。建议在姓名后加上部门以区分，例如「${displayName}-技术部」。`,
      })
    }
    /* P0-2：register 默认 role=user */
    svc.users.set(username, { username, password: hashPassword(password), displayName, role: 'user', projects: ['公共'] })
    if (!await svc.bindPersonalDir(username, displayName)) {
      svc.users.delete(username)
      return json(res, 500, { ok: false, error: '文件夹创建失败，注册已取消，请重试或联系管理员' })
    }
    await svc.saveUsers()
    json(res, 200, { ok: true, personalDir: displayName, role: 'user' })
    /* [I4 记账占位] 动作=注册 */
    void ledger(username, 'auth:register', username, 'personalDir=' + displayName)
  }

  /* auth.logout —— 退出（当前 token 会话失效 + 清 Cookie） */
  const logoutHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const t = tokenOf(req)
    const entry = t ? svc.sessions.get(t) : undefined
    if (t) { svc.sessions.delete(t); await svc.saveSessions() }
    res.setHeader('set-cookie', sessionClearCookie())
    json(res, 200, { ok: true })
    if (entry) void ledger(entry.username, 'auth:logout', entry.username)
  }

  /* auth.verify —— 核身契约：token → { user_id, role }（底座中间件 / I2 消费）
   * token 来源：POST body.token 或 Authorization: Bearer / Cookie。 */
  const verifyHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ token?: unknown }>(req, res).catch(() => null)
    const token = (body && typeof body.token === 'string' && body.token !== '') ? body.token : tokenOf(req)
    const v = svc.verify(token)
    if (!v) return json(res, 401, { ok: false, error: '会话无效或已过期' })
    json(res, 200, { ok: true, ...v })
  }

  /* auth.changepassword —— 本人改密（当前密码二次确认；其它会话全部失效，当前会话保留） */
  const changePasswordHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ currentPassword?: unknown; newPassword?: unknown; current?: unknown; password?: unknown }>(req, res)
    if (body === null) return
    const current = String(body.currentPassword ?? body.current ?? '')
    const next = String(body.newPassword ?? body.password ?? '')
    if (!verifyPassword(current, u.password)) return json(res, 400, { ok: false, error: '当前密码不正确' })
    if (next.length < 6) return json(res, 400, { ok: false, error: '新密码至少 6 位' })
    if (next === current) return json(res, 400, { ok: false, error: '新密码不能与当前密码相同' })
    u.password = hashPassword(next)
    /* 泄露面收窄：改密后除当前会话外的其它会话（可能落在他人设备上）立即失效 */
    const keep = tokenOf(req)
    for (const [token, entry] of svc.sessions) {
      if (entry.username === u.username && token !== keep) svc.sessions.delete(token)
    }
    await svc.saveUsers()
    await svc.saveSessions()
    json(res, 200, { ok: true })
    /* [I4 记账占位] 动作=改密 */
    void ledger(u.username, 'auth:changepassword', u.username, '其它会话已失效')
  }

  /* auth.setstatus —— 停用/启用账号（仅 sys_admin；不能停用自己）。
   * 停用 = users[].disabled=true（新增列，不动既有列）；停用即全 sessions 踢出。 */
  const setStatusHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'sys_admin')) return json(res, 403, { ok: false, error: '仅系统管理员可停用/启用账号' })
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ username?: unknown; status?: unknown; disabled?: unknown }>(req, res)
    if (body === null) return
    const target = svc.users.get(String(body.username ?? '').trim())
    if (!target) return json(res, 404, { ok: false, error: '用户不存在' })
    const disabled = body.disabled !== undefined
      ? body.disabled === true || body.disabled === 'true'
      : String(body.status ?? '') === 'disabled'
    if (target.username === u.username && disabled) return json(res, 400, { ok: false, error: '不能停用自己的账号' })
    target.disabled = disabled
    if (disabled) {
      target.disabledAt = Date.now()
      for (const [token, entry] of svc.sessions) {
        if (entry.username === target.username) svc.sessions.delete(token)
      }
      await svc.saveSessions()
    } else {
      delete target.disabledAt
    }
    await svc.saveUsers()
    json(res, 200, { ok: true, username: target.username, disabled })
    /* [I4 记账占位] 动作=停用/启用 */
    void ledger(u.username, disabled ? 'auth:disable' : 'auth:enable', target.username)
  }

  /* ==================== 既有能力保留（客户端兼容） ==================== */

  /* 当前用户 /me（老会话自助补票：凭 Bearer 校验通过时顺便续下发 Cookie） */
  const meHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = svc.requireUser(req, res)
    if (!u) return
    const projects = await svc.visibleProjects(u)
    const tok = tokenOf(req)
    if (tok) res.setHeader('set-cookie', sessionSetCookie(tok, svc.sessionTtlMs / 1000))
    json(res, 200, { ok: true, user: { ...userView(u), projects } })
  }

  /* 修改本人真实姓名（= 个人空间目录名，二者联动改名；旧名退休防越权） */
  const renameHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ displayName?: unknown }>(req, res)
    if (body === null) return
    const next = String(body.displayName ?? '').trim()
    if (next === '') return json(res, 400, { ok: false, error: '姓名不能为空' })
    const oldName = u.displayName
    if (next === oldName) return json(res, 200, { ok: true, displayName: next, personalDir: u.personalDir ?? null, renamedDir: false })
    const avail = await svc.checkNameAvailable(next, u.username)
    if (!avail.ok) return json(res, 409, { ok: false, error: avail.reason })
    const oldDir = (u.personalDir ?? '').trim()
    const hasSpace = oldDir !== ''
    const willRename = hasSpace && oldDir !== next
    const oldAbs = resolve(dataFilesDir, oldDir)
    const newAbs = resolve(dataFilesDir, next)
    if (willRename && existsSync(newAbs)) return json(res, 409, { ok: false, error: `已存在同名文件夹「${next}」` })
    let renamedDir = false
    if (willRename && existsSync(oldAbs)) {
      try { await rename(oldAbs, newAbs); renamedDir = true }
      catch (e) { return json(res, 500, { ok: false, error: '改名失败：' + (e instanceof Error ? e.message : String(e)) }) }
    }
    const prevDisplay = u.displayName
    const prevPersonal = u.personalDir
    const retiredSnapshot = new Map((svc as unknown as { retiredDirs: Map<string, string> }).retiredDirs)
    u.displayName = next
    if (hasSpace) u.personalDir = next
    if (renamedDir) {
      const rd = (svc as unknown as { retiredDirs: Map<string, string> }).retiredDirs
      rd.set(oldDir, u.username)
      rd.delete(next)
    }
    try {
      await svc.saveUsers()
    } catch (e) {
      u.displayName = prevDisplay
      u.personalDir = prevPersonal
      ;(svc as unknown as { retiredDirs: Map<string, string> }).retiredDirs = retiredSnapshot
      if (renamedDir) await rename(newAbs, oldAbs).catch(() => { /* 回滚尽力而为 */ })
      return json(res, 500, { ok: false, error: '保存账号失败：' + (e instanceof Error ? e.message : String(e)) })
    }
    /* 目录真的改了才广播：各插件据此同步自己存储里的旧目录名引用 */
    if (renamedDir) {
      /* personal:renamed 不在cordis Events 枚举里，用宽松调用避免类型收窄报错；
       * 无监听方不影响主流程。 */
      void (ctx.emit as (event: string, payload: unknown) => void)('personal:renamed',
        { username: u.username, oldName: oldDir, newName: next })
    }
    json(res, 200, {
      ok: true, displayName: next,
      personalDir: svc.users.get(u.username)?.personalDir ?? null, renamedDir,
    })
    void ledger(u.username, 'auth:display-name', u.username, oldName + ' -> ' + next)
  }

  /* 我的规则（owner-only 自由文本）：隐私边界只认当前登录者，连管理员也读不到别人的规则 */
  const rulesHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = svc.requireUser(req, res)
    if (!u) return
    const file = join(dataDir, 'user-rules', u.username + '.json')
    if (req.method === 'GET') {
      try {
        if (!existsSync(file)) return json(res, 200, { ok: true, rules: '' })
        const parsed = JSON.parse(await ctx.storage.readText(file)) as { rules?: unknown }
        return json(res, 200, { ok: true, rules: String(parsed.rules ?? '') })
      } catch {
        return json(res, 200, { ok: true, rules: '' })
      }
    }
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ rules?: unknown }>(req, res)
    if (body === null) return
    const rules = String(body.rules ?? '')
    if (rules.length > 20000) return json(res, 400, { ok: false, error: '规则内容过长（上限 20000 字符）' })
    await svc.withFileLock(file, async () => {
      await ctx.storage.writeText(file, JSON.stringify({ rules, updatedAt: Date.now() }, null, 2))
    })
    json(res, 200, { ok: true, rules })
  }

  /* ==================== 注册路由：蓝图六 API（新路径）+ 旧路径别名 ==================== */

  svc.route('/privhub/api/auth/login', loginHandler)
  svc.route('/privhub/api/auth/register', registerHandler)
  svc.route('/privhub/api/auth/logout', logoutHandler)
  svc.route('/privhub/api/auth/verify', verifyHandler)
  svc.route('/privhub/api/auth/changepassword', changePasswordHandler)
  svc.route('/privhub/api/auth/setstatus', setStatusHandler)

  /* 旧路径别名：既有前端/插件零改动过渡（blue/green 蓝绿期并存） */
  svc.route('/privhub/api/login', loginHandler)
  svc.route('/privhub/api/register', registerHandler)
  svc.route('/privhub/api/logout', logoutHandler)
  svc.route('/privhub/api/me/password', changePasswordHandler)

  /* 既有能力路由（老客户端在用，保留） */
  svc.route('/privhub/api/me', meHandler)
  svc.route('/privhub/api/me/display-name', renameHandler)
  svc.route('/privhub/api/me/rules', rulesHandler)

  /* 初始化失败要让装配可见：账号库损坏时不带病服务 */
  init.catch((e) => {
    ctx.logger?.error?.('[auth] 账号/会话数据初始化失败：' + (e instanceof Error ? e.message : String(e)))
  })
  svc.startSweep()
  ctx.effect(() => () => svc.stopSweep())
}
