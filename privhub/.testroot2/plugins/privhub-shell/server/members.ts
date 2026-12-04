/**
 * privhub-shell/server/members — 项目成员管理 API（G16 · 蓝图 P0-2）
 *
 * 账号管理页「项目成员管理」区的服务端。三件能力：
 *   ① 加入 / 移除项目成员（成员资格权威 = users[].projects，与 canAccess 同源）；
 *   ② 设可见 / 可编辑（per-user 档位存 data/project-members.json；
 *      同时经 I2 ctx.acl.setRule 落一条按用户名打标的规则，供 listRules 审计）——
 *      说明：现有 I2（svc-acl）按 role 判定，不支持按用户名裁决，
 *      故这条规则打在 `@members/<username>` 这个保留路径上，不参与真实文件裁决；
 *      per-user 强制要等 I2 增加成员维度后再接（见交付报告「我判不了的」）。
 *   ③ 防孤儿：移除后项目管理员归零 → 409 拒绝，提示先转移。
 *
 * 依赖全部走 ctx（零相对 import）：
 *   I1 = ctx.privhubAuth（role 三档）/ ctx.privhub.me 兜底
 *   I2 = ctx.acl（setRule / listRules / removeRule）
 *   I4 = ctx.ledger（兼容 ctx.audit），entry({ actor, action, target, detail })
 *
 * @module privhub-shell/server/members
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'

/* ---- 零相对 import：最小 HTTP 工具就地实现，不跨插件引用 ---- */
function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  return Buffer.concat(chunks).toString('utf8')
}

function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization
  if (typeof h === 'string' && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim()
  const cookie = req.headers.cookie || ''
  for (const part of cookie.split(';')) {
    const [k, ...vs] = part.trim().split('=')
    if (k === 'privhub_token' || k === 'privhub_session') return decodeURIComponent(vs.join('='))
  }
  return undefined
}

/* ---- 最小服务面（不 import 任何实现） ---- */
type Perm = 'view' | 'edit'

interface UserLike {
  username: string
  displayName?: string
  role?: string
  projects?: string[]
  disabled?: boolean
}

interface AuthLike {
  users: Map<string, UserLike>
  saveUsers?: () => Promise<void>
  verify?: (t?: string) => { user_id: string; role: string } | null
}

interface AclRuleLike {
  id: string
  project: string
  path: string
  role: string
  action: string
  allow: boolean
}

interface AclLike {
  setRule: (input: { project: string; path: string; target?: 'file' | 'dir'; role?: string; action?: string; allow: boolean }) => Promise<unknown>
  listRules: () => Promise<AclRuleLike[]>
  removeRule: (id: string) => Promise<boolean>
}

interface LedgerLike {
  entry: (e: { actor: string; action: string; target?: string; detail?: string }) => Promise<unknown>
}

interface StorageLike {
  readText: (f: string) => Promise<string>
  writeText: (f: string, d: string) => Promise<void>
}

interface MemberRec {
  username: string
  perm: Perm
  addedAt: number
  addedBy: string
}
type MembersFile = Record<string, MemberRec[]>

interface CoreLike {
  requireUser(req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null
  isValidProjectName(name: string): boolean
  withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T>
  route(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, label?: string): void
  /** core 用户表：/admin/users 与 canAccess 读的就是这份 Map（F-P0-2 双 store）。 */
  users?: Map<string, UserLike>
  saveUsers?: () => Promise<void>
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const MEMBERS_FILE = join(dataRootDir, 'data', 'project-members.json')

/* role 三档 rank。
 * 新值域（I1 / 蓝图 P0-2）：user / project_admin / sys_admin；
 * 老值域（core 兼容层 / 老数据）：user / admin / system_admin。
 * 两套并列兼容：登录回的 role 可能是任一套（F-P0-3 后端半边），漏认任一档
 * 都会让管理员被当成普通用户（isManager=false → 403 / 成员入口隐藏）。
 * 就地判断，不跨插件 import。 */
const ROLE_RANK: Record<string, number> = {
  user: 0,
  project_admin: 1, admin: 1,       // 管理员：新值 / 老值
  sys_admin: 2, system_admin: 2,    // 系统管理员：新值 / 老值
}
const rankOf = (role: string | undefined): number => ROLE_RANK[role ?? ''] ?? -1
const isManager = (role: string | undefined): boolean => rankOf(role) >= 1
const isSysAdmin = (role: string | undefined): boolean => rankOf(role) >= 2

async function loadMembers(storage: StorageLike): Promise<MembersFile> {
  try {
    const text = await storage.readText(MEMBERS_FILE)
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as MembersFile : {}
  } catch {
    return {}
  }
}

async function saveMembers(ctx: Context, file: MembersFile): Promise<void> {
  const core = ctx.privhub as unknown as CoreLike
  const write = async (): Promise<void> => { await ctx.storage.writeText(MEMBERS_FILE, JSON.stringify(file, null, 2)) }
  if (typeof core.withFileLock === 'function') await core.withFileLock(MEMBERS_FILE, write)
  else await write()
}

/** 保留路径：I2 规则打在它上面，不参与真实文件裁决（svc-acl.can 对不存在的路径返回 undefined）。 */
const markerPath = (username: string): string => '@members/' + username

export function registerMemberRoutes(ctx: Context): void {
  const svc = ctx.privhub as unknown as CoreLike
  const auth = ctx.reflect?.get?.('privhubAuth', false) as AuthLike | undefined
  const acl = ctx.acl as AclLike | undefined
  const ledger = (ctx.ledger ?? ctx.audit) as LedgerLike | undefined

  /** 双 users store 同步（F-P0-2 / 根因 6c）。
   *  auth.users 是登录/成员资格的权威（写入落 users.json），core.users 是
   *  /admin/users 与 canAccess 读取的兼容层。两者各载一份 Map，互不通知：
   *  只写 auth 时管理台看不到成员变化（实测：注册的新账号 /admin/users 404、
   *  user-update 404，加入项目后 projects 不变），只写 core 时下次 auth 落盘
   *  又会覆盖。这里在 auth 写入成功后把 projects 同步进 core 的同一条记录：
   *   · core 已有该用户 → 只覆盖 projects 一个字段，保留 password/displayName/
   *     personalDir/role 等 core 侧字段；
   *   · core 尚无该用户（auth 侧新注册）→ 用 auth 记录补建一条 core 记录，
   *     并把 role 从新值域映射到 core 认的老值域（否则 core 的 isRole 判非法、
   *     roleAtLeast 返回 -1，用户会在 core 侧丢掉管理员权限）。
   *  磁盘仍以 auth.saveUsers() 为唯一写入口：这里不调 core.saveUsers()，
   *  避免用旧的 core 用户集回写 users.json 抹掉 auth 侧的新账号。
   *  core 侧持久化/统一重载由 fix-inject-id 负责，两边职责分离。
   */
  const syncProjectsToCore = (username: string, projects: string[]): void => {
    const core = ctx.privhub as unknown as CoreLike
    if (!core.users) return
    const next = [...new Set(projects)]
    const rec = core.users.get(username)
    if (rec) { rec.projects = next; return }
    const fromAuth = auth?.users?.get(username)
    if (!fromAuth) return
    /* 新值域 → core 老值域（仅 core 记录用；auth 侧仍是新值，登录判定不受影响）。 */
    const coreRole = fromAuth.role === 'sys_admin' ? 'system_admin'
      : fromAuth.role === 'project_admin' ? 'admin'
        : (fromAuth.role === 'system_admin' || fromAuth.role === 'admin' || fromAuth.role === 'user')
          ? fromAuth.role : 'user'
    core.users.set(username, {
      ...fromAuth,
      role: coreRole,
      projects: next,
    })
  }

  /** actor 解析：优先 I1 verify，失败回退 core.me（requireUser 负责 401 响应）。 */
  const actorOf = (req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null => {
    const fromCore = svc.requireUser(req, res)
    if (!fromCore) return null
    const v = auth?.verify?.(tokenOf(req))
    return v ? { username: v.user_id, role: v.role } : fromCore
  }

  const writeLedger = (actor: string, action: string, target: string, detail: string): void => {
    if (!ledger || typeof ledger.entry !== 'function') return
    void ledger.entry({ actor, action, target, detail }).catch(() => { /* 记账失败不回滚业务动作 */ })
  }

  /** 把某用户名在该项目的 ACL 标记规则重写为指定档位（先清旧标记再写新）。 */
  const setMarker = async (project: string, username: string, perm: Perm): Promise<void> => {
    if (!acl || typeof acl.setRule !== 'function') return
    try {
      const old = await acl.listRules()
      for (const r of old) {
        if (r.project === project && r.path === markerPath(username)) await acl.removeRule(r.id)
      }
      await acl.setRule({
        project,
        path: markerPath(username),
        target: 'dir',
        role: 'user',
        action: perm === 'edit' ? 'edit' : 'view',
        allow: true,
      })
    } catch { /* I2 不可用：成员资格仍落在 users[].projects，不阻断主流程 */ }
  }

  const clearMarker = async (project: string, username: string): Promise<void> => {
    if (!acl || typeof acl.removeRule !== 'function') return
    try {
      const old = await acl.listRules()
      for (const r of old) {
        if (r.project === project && r.path === markerPath(username)) await acl.removeRule(r.id)
      }
    } catch { /* 同上 */ }
  }

  /** 项目管理员数：系统管理员全算；项目管理员仅算 projects 含该项目者。
   *  两套 role 值域均认（新 sys_admin/project_admin + 老 system_admin/admin）。 */
  const adminCount = (project: string, users: Map<string, UserLike>): number => {
    let n = 0
    for (const u of users.values()) {
      if (u.disabled) continue
      if (!isManager(u.role)) continue
      if (isSysAdmin(u.role) || (u.projects || []).includes(project)) n++
    }
    return n
  }

  /** 列出全部项目（无 I3 依赖：从用户 projects 归并 + core.allProjects 若可用）。 */
  const allProjects = async (): Promise<string[]> => {
    const names = new Set<string>()
    if (auth && auth.users) {
      for (const u of auth.users.values()) for (const p of u.projects || []) if (p) names.add(p)
    }
    const core = ctx.privhub as unknown as { allProjects?: () => Promise<string[]> }
    if (typeof core.allProjects === 'function') {
      try { for (const p of await core.allProjects()) names.add(p) } catch { /* 忽略 */ }
    }
    return [...names].sort()
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const actor = actorOf(req, res)
    if (!actor) return
    if (!isManager(actor.role)) return json(res, 403, { ok: false, error: '仅项目管理员 / 系统管理员可管理项目成员' })

    if (req.method === 'GET') {
      const url = new URL(req.url ?? '/', 'http://x')
      const wanted = (url.searchParams.get('project') || '').trim()
      const projects = await allProjects()
      /* 默认项目（F-P2-6）：不带 project 时优先取当前项目（前端显式传），
       * 否则退到首个「用户可见」项目。内部点目录（.pool 等扁平池）不是业务项目，
       * 不能作为默认——此前正是它排在 projects[0] 导致面板默认 .pool。
       * 若 wanted 是内部目录则忽略，退回可见项目。 */
      const isInternal = (n: string): boolean => n.startsWith('.')
      const visible = projects.filter((n) => !isInternal(n))
      const project = (!wanted || isInternal(wanted))
        ? (visible[0] || projects[0] || '')
        : wanted
      const users = auth?.users ?? new Map<string, UserLike>()
      const recs = (await loadMembers(ctx.storage))[project] || []
      const members = [...users.values()]
        .filter((u) => (u.projects || []).includes(project))
        .map((u) => {
          const rec = recs.find((r) => r.username === u.username)
          return {
            username: u.username,
            displayName: u.displayName || u.username,
            role: u.role || 'user',
            perm: rec ? rec.perm : ('view' as Perm),
            isManager: isManager(u.role),
          }
        })
        .sort((a, b) => (a.isManager === b.isManager ? a.username.localeCompare(b.username) : (a.isManager ? -1 : 1)))
      return json(res, 200, {
        ok: true,
        project,
        projects,
        members,
        admins: adminCount(project, users),
        canManage: true,
      })
    }

    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    if (!auth || !auth.users) return json(res, 503, { ok: false, error: '身份服务（I1）未就绪' })

    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const project = String(body.project ?? '').trim()
    const username = String(body.username ?? '').trim()
    const action = String(body.action ?? '')
    if (!project || !svc.isValidProjectName(project)) return json(res, 400, { ok: false, error: '项目名无效' })
    const target = auth.users.get(username)
    if (!target) return json(res, 404, { ok: false, error: '用户不存在' })

    const file = await loadMembers(ctx.storage)
    const list = file[project] || (file[project] = [])
    const inProject = (target.projects || []).includes(project)
    const targetIsManager = isManager(target.role) && (isSysAdmin(target.role) || inProject)

    if (action === 'add') {
      if (!inProject) {
        const next = [...(target.projects || []), project]
        target.projects = [...new Set(next)]
        if (typeof auth.saveUsers === 'function') await auth.saveUsers()
        syncProjectsToCore(username, target.projects)
      }
      const perm: Perm = body.perm === 'edit' ? 'edit' : 'view'
      const rec = list.find((r) => r.username === username)
      if (rec) { rec.perm = perm; rec.addedAt = Date.now(); rec.addedBy = actor.username }
      else list.push({ username, perm, addedAt: Date.now(), addedBy: actor.username })
      await saveMembers(ctx, file)
      await setMarker(project, username, perm)
      writeLedger(actor.username, 'project:member-add', project, username + ' perm=' + perm)
      return json(res, 200, { ok: true, project, username, perm })
    }

    if (action === 'perm') {
      if (!inProject) return json(res, 409, { ok: false, error: '该用户不在项目中，请先加入' })
      const perm: Perm = body.perm === 'edit' ? 'edit' : 'view'
      const rec = list.find((r) => r.username === username)
      if (rec) { rec.perm = perm; rec.addedAt = Date.now(); rec.addedBy = actor.username }
      else list.push({ username, perm, addedAt: Date.now(), addedBy: actor.username })
      await saveMembers(ctx, file)
      await setMarker(project, username, perm)
      writeLedger(actor.username, 'project:member-perm', project, username + ' perm=' + perm)
      return json(res, 200, { ok: true, project, username, perm })
    }

    if (action === 'remove') {
      if (!inProject) return json(res, 409, { ok: false, error: '该用户不在项目中' })
      /* 防孤儿（P2-23）：移除管理员后项目将失去全部管理员 → 拒绝。 */
      if (targetIsManager && adminCount(project, auth.users) <= 1) {
        return json(res, 409, {
          ok: false,
          error: '拒绝移除：' + project + ' 将失去全部项目管理员。请先把另一位成员设为管理员，再移除该用户。',
        })
      }
      target.projects = (target.projects || []).filter((p) => p !== project)
      if (typeof auth.saveUsers === 'function') await auth.saveUsers()
      syncProjectsToCore(username, target.projects)
      file[project] = list.filter((r) => r.username !== username)
      await saveMembers(ctx, file)
      await clearMarker(project, username)
      writeLedger(actor.username, 'project:member-remove', project, username)
      return json(res, 200, { ok: true, project, username, removed: true })
    }

    return json(res, 400, { ok: false, error: 'action 必须是 add / perm / remove' })
  }

  svc.route('/privhub/api/shell/project-members', handler, 'shell-project-members')
}
