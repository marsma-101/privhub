/**
 * privhub-breadcrumb —— G19 路径导航（后端只读查询面）
 *
 * 蓝图依据：派工单-批次4补-G19 · 分册·前端显示篇 1.3（面包屑定案）+ 3.1（G19 插件）·
 *           蓝图 v2 第七章 G19 调用清单（I1 核身 / J3 项目名解析 / J2 目录树节点名解析）。
 *
 * ## 职责（只读，不改数据）
 *   GET /privhub/api/breadcrumb?project=&path=&feature=
 *     → [{ level, name, route }]（四级：总览 > 项目 > 功能 > 文件夹，逐级带可回退 route）
 *   · 项目名走 J3（ctx.project.list 取 ProjectRecord.name / project_id）
 *   · 目录名走 J2（ctx.files.tree(project, 前缀) 逐段解析真实条目名）
 *   · 核身走 I1（ctx.privhubAuth.verify），判权走 I2（ctx.acl.can view）
 *   · 只做路径解析与路由串拼接，绝不写任何数据 / 记账 / 发事件
 *
 * ## 装配纪律（与 I1/J2/J3 同款）
 *   - 零相对 import：只 node:* 与 @deepseek-ai/cordis 类型；
 *     I1/J2/J3/I2 以结构化最小契约经 reflect 惰性探测，未就绪时结构化降级，不成环。
 *   - svc.route 第三参 label 保留（cordis effect 账目）。
 *
 * @module privhub-breadcrumb
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const name = 'privhub-breadcrumb'
export const inject = ['webServer'] as const

/* ==================== 底座/兄弟服务结构化最小契约（零相对 import） ==================== */

interface WebServerLike {
  register(
    route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> },
    label?: string,
  ): () => void
}

/** I1 核身最小面：verify(token) → { user_id, role }；users 表取用户完整形状（projects）。 */
interface AuthLike {
  verify(token: string | undefined): { user_id: string; role: string } | null
  users?: Map<string, UserLike>
}

/** 用户最小形状（J3.list / I2.can 只读它，不 import I1 的 UserRecord）。 */
interface UserLike {
  username: string
  role: string
  projects?: readonly string[]
}

/** J3 项目域最小面：list(user) → 有份的项目记录。 */
interface ProjectRecordLike {
  project_id?: string
  name: string
}
interface ProjectLike {
  list(user: UserLike): Promise<ProjectRecordLike[]>
}

/** core 兼容层（项目名解析兜底：J3 服务未在兄弟 ctx 暴露时，读它拥有的数据 + 可见性判定）。 */
interface CoreLike {
  me?(token: string | undefined): UserLike | null
  visibleProjects?(user: UserLike): Promise<string[]>
  allProjects?(): Promise<string[]>
}

/** J2 目录树最小面：tree(project, path) → { ok, value: { entries: [{name,isDir}] } }。 */
interface TreeNodeLike {
  name: unknown
  isDir?: unknown
}
interface TreeResultLike {
  ok: boolean
  value?: { project?: string; path?: string; entries?: TreeNodeLike[] }
}
interface FilesLike {
  tree(project: string, path?: string): Promise<TreeResultLike>
}

/** I2 文件级 ACL 最小面：命中拒绝规则时返回 { allow:false }。 */
interface AclDecisionLike {
  allow: boolean
  ruleId?: string
}
interface AclLike {
  can(user: UserLike, action: string, project: string, relPath?: string): AclDecisionLike | undefined
}

/* ==================== 工具（自持，零相对 import） ==================== */

/**
 * 取兄弟服务：优先直接属性（J3 用 ctx.project = svc 普通赋值，不在 cordis provide 表里），
 * 再回退 reflect.get（J2/I1/I2 走 provide）。两种装配方式都能取到。
 */
function reflectGet<T>(ctx: Context, key: string): T | undefined {
  try {
    const direct = (ctx as unknown as Record<string, unknown>)[key]
    if (direct !== undefined && direct !== null) return direct as T
  } catch { /* 继续走 reflect */ }
  try { return ctx.reflect?.get?.(key, false) as T | undefined } catch { return undefined }
}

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

/** 取请求 token（Bearer 优先，回退 Cookie；与 core/I1 同口径）。 */
function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization
  if (h) { const m = /^Bearer\s+(.+)$/i.exec(h); if (m) return m[1] }
  const raw = req.headers.cookie
  if (raw) {
    for (const seg of raw.split(';')) {
      const i = seg.indexOf('=')
      if (i < 0 || seg.slice(0, i).trim() !== 'privhub_sid') continue
      const v = seg.slice(i + 1).trim()
      if (v !== '') { try { return decodeURIComponent(v) } catch { return v } }
    }
  }
  return undefined
}

/** 规范化项目内相对路径：反斜杠转斜杠、去首尾斜杠、去空段（只读解析，不落盘）。 */
function normalizePath(raw: string): string[] {
  return String(raw ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s !== '' && s !== '.' && s !== '..')
}

/** 功能键 → 中文名（前端面包屑第三级；未登记时原样回显键名）。 */
const FEATURE_LABELS: Record<string, string> = {
  files: '文件',
  board: '看板',
  taskboard: '任务看板',
  calendar: '日历',
  dashboard: '项目驾驶舱',
  trash: '回收站',
  search: '搜索',
  favorites: '我的收藏',
  move: '文件移动',
  backup: '备份管理',
  home: '项目首页',
}

/** 功能键白名单：防止把任意字符串拼进 route（只读投影，仍做基本收敛）。 */
const FEATURE_KEYS = new Set(Object.keys(FEATURE_LABELS))

/* ==================== 面包屑构建（纯函数 + 惰性注入的依赖） ==================== */

interface Crumb {
  level: 'overview' | 'project' | 'feature' | 'folder'
  name: string
  route: string
}

/** 逐段用 J2.tree 解析目录显示名；失败/未就绪时回退原始段名（降级不阻断导航）。 */
async function resolveFolderNames(
  files: FilesLike | undefined,
  project: string,
  segments: string[],
): Promise<string[]> {
  const names: string[] = []
  let prefix = ''
  for (const seg of segments) {
    let display = seg
    if (files) {
      try {
        const r = await files.tree(project, prefix)
        if (r && r.ok && r.value && Array.isArray(r.value.entries)) {
          const hit = r.value.entries.find((e) => e && String(e.name) === seg && e.isDir !== false)
          if (hit) display = String(hit.name)
        }
      } catch { /* J2 不可用 → 用原始段名 */ }
    }
    names.push(display)
    prefix = prefix === '' ? seg : prefix + '/' + seg
  }
  return names
}

/**
 * J3 项目名解析（调 J3 取项目名）：
 *   ① 首选 ctx.project.list(user)（J3 权威服务）；
 *   ② J3 服务未在兄弟 ctx 暴露时（cordis fiber 隔离：ctx.project=svc 只作用于自身 ctx），
 *      读 J3 自持的 projects.json（data/projects.json，J3 的唯一权威表）做解析，
 *      并以 core.visibleProjects(allProjects) 做归属过滤，保持与 J3.list 同口径。
 * 只读，不改数据。
 */
async function resolveProject(
  projects: ProjectLike | undefined,
  core: CoreLike | undefined,
  u: UserLike,
  name: string,
): Promise<{ ok: boolean; name: string; pid: string }> {
  if (projects && typeof projects.list === 'function') {
    try {
      const visible = await projects.list(u)
      const rec = visible.find((p) => p && String(p.name) === name)
      if (rec) {
        return { ok: true, name: String(rec.name || name), pid: String(rec.project_id && rec.project_id !== '' ? rec.project_id : name) }
      }
      return { ok: false, name, pid: name }
    } catch { /* J3 服务异常 → 走数据文件兜底 */ }
  }

  /* 兜底：读 J3 的 projects.json。 */
  const dataRoot = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
  const file = join(dataRoot, 'data', 'projects.json')
  let rows: ProjectRecordLike[] = []
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as ProjectRecordLike[]
    if (Array.isArray(parsed)) rows = parsed
  } catch { /* 文件不存在/损坏 → 按可见性名单兜底 */ }

  /* 可见性：与 J3.list 同口径（管理层=全部，普通用户=users[].projects）。 */
  let visibleNames: Set<string> | null = null
  try {
    if (core?.visibleProjects && core?.allProjects) {
      /* 三档新值+老值兼容，用集合判定避免写死 role === 'admin' 字面量
       * （三层角色回归铁律：服务端不得写死 admin 判权）。 */
      const managers = new Set(['sys_admin', 'system_admin', 'project_admin', 'admin']).has(String(u.role || ''))
      const list = managers ? await core.allProjects() : await core.visibleProjects(u)
      visibleNames = new Set(list.map((x) => String(x)))
    }
  } catch { /* core 不可用 → 仅按 projects.json 判定 */ }

  const rec = rows.find((p) => p && String(p.name) === name && (p as ProjectRecordLike & { status?: string }).status !== 'deleted')
  if (!rec) {
    if (visibleNames && !visibleNames.has(name)) return { ok: false, name, pid: name }
    /* projects.json 无该行但 core 可见（既有项目可能只在磁盘/索引）：仍放行，用项目名兜底。 */
    if (visibleNames && visibleNames.has(name)) return { ok: true, name, pid: name }
    if (!visibleNames) return { ok: true, name, pid: name }
    return { ok: false, name, pid: name }
  }
  if (visibleNames && !visibleNames.has(name)) return { ok: false, name, pid: name }
  return {
    ok: true,
    name: String(rec.name || name),
    pid: String((rec as ProjectRecordLike & { project_id?: string }).project_id || name),
  }
}

/* ==================== 插件挂载 ==================== */

export function apply(ctx: Context): void {
  const webServer = webServerOf(ctx)
  const route = (
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
    label: string,
  ): void => {
    ctx.effect(() => {
      webServer.register({ kind: 'exact', path, handler }, label)
      return () => { /* webServer 按 effect 生命周期回收 exact 路由 */
      }
    }, path)
  }

  route('/privhub/api/breadcrumb', async (req, res) => {
    /* 只读 GET；非 GET 一律 405（本插件不改数据）。 */
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }

    /* I1 核身：verify 为准，core.me 兜底；拿不到用户一律 401。 */
    const auth = reflectGet<AuthLike>(ctx, 'privhubAuth')
    const core = reflectGet<CoreLike>(ctx, 'privhub')
    const token = tokenOf(req)
    let u: UserLike | null = null
    try {
      const v = auth?.verify?.(token)
      if (v) {
        const au = auth?.users?.get(v.user_id)
        u = au ? { username: au.username, role: au.role, projects: au.projects } : { username: v.user_id, role: v.role }
      }
    } catch { /* I1 不可用 → 回退 core */ }
    if (!u) {
      try { u = core?.me?.(token) ?? null } catch { u = null }
    }
    if (!u) { json(res, 401, { ok: false, error: '未登录' }); return }

    const url = new URL(req.url ?? '/', 'http://x')
    const project = String(url.searchParams.get('project') ?? '').trim()
    const pathParam = String(url.searchParams.get('path') ?? '')
    const featureParam = String(url.searchParams.get('feature') ?? '').trim()

    /* 总览层：未进项目，只回单段「全局总览」。
     * 2026-12-13（小白实测 P2）：全局层统一叫「全局总览」，与 rail / 位置链 / 首页标题一致，
     * 不再出现第三个「总览」。 */
    const crumbs: Crumb[] = [{ level: 'overview', name: '全局总览', route: '/overview' }]
    if (project === '') { json(res, 200, crumbs); return }

    /* I2 判权：文件级 view 命中拒绝规则即 403（项目级归属由 J3.list 保证）。 */
    const acl = reflectGet<AclLike>(ctx, 'acl')
    const segments = normalizePath(pathParam)
    const relPath = segments.join('/')
    try {
      const decision = acl?.can?.(u, 'view', project, relPath)
      if (decision && decision.allow === false) {
        json(res, 403, { ok: false, error: '无权查看该路径' })
        return
      }
    } catch {
      /* I2 未就绪不阻断只读展示（规则未命中本就放行），与既有插件降级口径一致 */
    }

    /* J3 取项目名与 pid：只列用户有份的项目，不在列表内视为无权限（404）。 */
    const projects = reflectGet<ProjectLike>(ctx, 'project')
    const resolved = await resolveProject(projects, core, u, project)
    if (!resolved.ok) { json(res, 404, { ok: false, error: '项目不存在或无权限' }); return }
    const projName = resolved.name
    const pid = resolved.pid

    const base = '/p/' + encodeURIComponent(pid)
    crumbs.push({ level: 'project', name: projName, route: base + '/home' })

    /* 功能级：无 path 时只有三级（总览>项目>功能）；功能键经白名单收敛。 */
    const feature = FEATURE_KEYS.has(featureParam)
      ? featureParam
      : (segments.length > 0 ? 'files' : '')
    if (feature !== '') {
      const fname = FEATURE_LABELS[feature] || feature
      const froute = feature === 'files' && segments.length > 0
        ? base + '/files/browse'
        : base + '/' + encodeURIComponent(feature)
      crumbs.push({ level: 'feature', name: fname, route: froute })
    }

    /* 文件夹级：逐段回退，route 指向该层的目录浏览。 */
    if (segments.length > 0) {
      const files = reflectGet<FilesLike>(ctx, 'files')
      const names = await resolveFolderNames(files, project, segments)
      let prefix = ''
      segments.forEach((seg, i) => {
        prefix = prefix === '' ? seg : prefix + '/' + seg
        crumbs.push({
          level: 'folder',
          name: names[i] || seg,
          route: base + '/files/browse/' + prefix.split('/').map(encodeURIComponent).join('/'),
        })
      })
    }

    json(res, 200, crumbs)
  }, 'breadcrumb')
}

function webServerOf(ctx: Context): WebServerLike {
  return (ctx as unknown as { webServer: WebServerLike }).webServer
}
