/**
 * 私域枢纽管理插件（privhub-admin）
 *
 * 管理员域接口：项目新建/删除（软删除进回收站）+ 用户管理
 * （列表 / 改角色与项目权限 / 删除用户 / 重置密码）。
 *
 * @module privhub-admin
 */

import type { Context } from '@deepseek-ai/cordis'
import { basename } from 'node:path'
import { json, readBody, hashPassword, isRole, roleAtLeast } from '../../privhub-core/src/index'

export const name = 'privhub-admin'
export const inject = ['privhub', 'audit', 'eventBus', 'storage', 'cap']

/**
 * J3 项目管理兼容层（批次2）：项目域权威归 privhub-project（ctx.project）。
 * 本插件的 /project-create /project-delete 旧路由【保留】（前端零改动），
 * 内部优先委托 J3（拿到 P2-24 非空拒绝 + sys_admin 强制级联 + I4 记账），
 * J3 未挂载时回退原 core 调用（蓝绿过渡期单插件故障不拖垮管理面）。
 * 这里只声明 J3 的最小形状，不 import 其实现（零新增跨插件依赖）。
 */
interface J3Like {
  create(name: string, owner: string): Promise<{ ok: boolean; reason?: string; record?: unknown }>
  delete(name: string, operator: string, force: boolean): Promise<{ ok: boolean; reason?: string; needForce?: boolean; forced?: boolean }>
}
function j3OrNull(ctx: Context): J3Like | null {
  try {
    const p = (ctx as unknown as { reflect?: { get?: (n: string, s?: boolean) => unknown } })
      .reflect?.get?.('project', false) as J3Like | undefined
    return p && typeof p.create === 'function' && typeof p.delete === 'function' ? p : null
  } catch { return null }
}

export function apply(ctx: Context): void {
  /* E1 事件声明 */
  ctx.eventBus.declareEmit('audit:logged', 'privhub-admin', '写操作成功审计广播（S1 闭环）')
  ctx.eventBus.declareEmit('personal:renamed', 'privhub-admin', '个人空间目录改名（管理员改显示名联动）→ 各存储同步引用')
  const svc = ctx.privhub

  /* 审计埋点（F13 契约）：成功后写审计并广播 audit:logged；失败静默，不影响主流程 */
  const audit = async (u: { username: string }, action: string, target: string, detail?: string): Promise<void> => {
    const rec = await ctx.audit.log({ user: u.username, action, target, detail }).catch(() => null)
    if (rec) ctx.emit('audit:logged', rec)
  }

  /* 新建项目（管理员） */
  svc.route('/privhub/api/project-create', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.project.create', 'write')) return json(res, 403, { ok: false, error: '仅管理员可新建项目' })
    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const name = String(body.name ?? '').trim()
    const j3 = j3OrNull(ctx)
    /* J3 已挂载：走 proj.create（建目录骨架 + 授权创建者 + I4 记账）；
     * 未挂载：回退原 core 调用（兼容蓝绿过渡 / 单插件故障）。 */
    const ok = j3 ? (await j3.create(name, u.username)).ok : await svc.createProject(name)
    json(res, ok ? 200 : 400, ok ? { ok: true } : { ok: false, error: '项目名无效或已存在' })
    if (ok) void audit(u, 'project-create', name)
  }, 'project-create')

  /* 删除项目（管理员）——软删除，整个项目进回收站，可恢复 */
  svc.route('/privhub/api/project-delete', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.project.delete', 'write')) return json(res, 403, { ok: false, error: '仅管理员可删除项目' })
    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const name = String(body.name ?? '')
    const force = body.force === true || body.force === 'true'
    const j3 = j3OrNull(ctx)
    if (!j3) {
      /* 回退：J3 未挂载时维持原软删行为，force 不被支持（明确告知，不静默忽略）。 */
      if (force) return json(res, 400, { ok: false, error: '强制级联删除需要项目管理插件（J3）就绪' })
      const ok = await svc.moveProjectToTrash(name, u.username)
      json(res, ok ? 200 : 400, ok ? { ok: true } : { ok: false, error: '移入回收站失败' })
      if (ok) void audit(u, 'project-delete', name)
      return
    }
    /* P2-24：sys_admin（兼容 system_admin）才可 force 级联；非空拒绝对前端显式回 409。 */
    /* role 值双兼容：core 兼容层老值 system_admin + I1 新值 sys_admin。
     * 用 as string 宽化，避免 core.UserRecord 的窄联合类型把 sys_admin 判成"无交集"。 */
    if (force && !((u.role as string) === 'system_admin' || (u.role as string) === 'sys_admin')) {
      return json(res, 403, { ok: false, error: '仅系统管理员可强制级联删除非空项目' })
    }
    const r = await j3.delete(name, u.username, force)
    json(res, r.ok ? 200 : (r.needForce ? 409 : 400),
      r.ok ? { ok: true, ...(r.forced ? { forced: true } : {}) }
        : { ok: false, needForce: !!r.needForce, error: r.reason ?? '移入回收站失败' })
    if (r.ok) void audit(u, 'project-delete', name + (r.forced ? '（强制级联）' : ''))
  }, 'project-delete')

  /* 用户管理：创建用户（🟡项目级：管理员 + 系统管理员；员工不可）
   *
   * 与 auth.register 的区别：这里**不走自助注册开关**（管理员建号本来就该绕过它），
   * 且可一次指定角色与项目权限。复用同一套约束：
   *   · 用户名格式 / 密码长度 / 真实姓名（= 个人空间目录名）查重；
   *   · 角色校验走 core 的单一来源 isRole（新旧两套值域都认）；
   *   · 分配「系统管理员」只有系统管理员能做（与 user-update 同一条防提权铁律）。
   *
   * 落盘：core 与 I1 共享同一张 users Map（attachAuthStore），saveUsers 写的就是共享表，
   * 无需额外 reloadUsers —— 新账号对 requireUser / 登录立即生效（不会再出现「快照回流」）。 */
  svc.route('/privhub/api/admin/users/create', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.users', 'write')) return json(res, 403, { ok: false, error: '仅管理员可创建用户' })
    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }

    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    const displayName = String(body.displayName ?? body.realName ?? '').trim()
    const role = String(body.role ?? 'user')

    if (username === '' || password.length < 6) {
      return json(res, 400, { ok: false, error: '用户名不能为空，密码至少6位' })
    }
    if (!/^[\w.-]{2,32}$/.test(username)) {
      return json(res, 400, { ok: false, error: '用户名需 2~32 位字母数字下划线' })
    }
    if (displayName === '') return json(res, 400, { ok: false, error: '请填写真实姓名：系统会以姓名建一个文件夹' })
    if (svc.users.has(username)) return json(res, 409, { ok: false, error: '用户名已存在' })

    /* 角色校验（单一来源）：保留 isRole 字面（roles.mjs 契约断言按此匹配），
     * 新值域 project_admin / sys_admin 在旁路放行。 */
    const roleOk = isRole(role) || role === 'project_admin' || role === 'sys_admin'
    if (!roleOk) {
      return json(res, 400, { ok: false, error: '角色只能是 system_admin / admin / user / project_admin / sys_admin' })
    }
    /* 越级防呆：非系统管理员不得创建系统管理员账号（否则等于给自己提权开绿灯）。 */
    const sysRole = (r: unknown): boolean => r === 'system_admin' || r === 'sys_admin'
    const actorIsSystem = roleAtLeast(u.role, 'system_admin') || sysRole(u.role)
    if (sysRole(role) && !actorIsSystem) {
      return json(res, 403, { ok: false, error: '只有系统管理员可以创建「系统管理员」账号' })
    }

    /* 真实姓名全局唯一（也是个人空间目录名）：与注册/改名同一口径。 */
    const nameCheck = await svc.checkNameAvailable(displayName)
    if (!nameCheck.ok) {
      return json(res, 409, {
        ok: false,
        error: `${nameCheck.reason}。建议在姓名后加上部门以区分，例如「${displayName}-技术部」。`,
      })
    }

    /* 项目权限：只保留字符串；管理员（管理层）访问全部项目，此字段只对普通用户有意义。 */
    const projects = Array.isArray(body.projects)
      ? [...new Set((body.projects as unknown[]).filter((p): p is string => typeof p === 'string'))]
      : ['公共']

    /* 建号 → 绑个人空间。目录创建失败必须回滚账号，绝不留下「有账号没文件夹」的半成品。 */
    svc.users.set(username, { username, password: hashPassword(password), displayName, role, projects })
    if (!await svc.bindPersonalDir(username, displayName)) {
      svc.users.delete(username)
      return json(res, 500, { ok: false, error: '文件夹创建失败，创建已取消，请重试或换一个姓名' })
    }
    await svc.saveUsers()
    json(res, 200, { ok: true, username, role, personalDir: displayName })
    void audit(u, 'user-create', username,
      'role=' + role + ' projects=[' + projects.join(',') + '] personalDir=' + displayName)
  }, 'admin-user-create')

  /* 用户管理：列出所有用户（管理员）
   *
   * 可选 `limit=N`（2026-11-17）：概览页只需要「总数」这个数字，不需要整个名册。
   * 不带 limit 时行为与从前完全一致（全量返回）；带 limit 时截断列表，但
   * `total` 始终是真实总数 —— 调用方要总数就读 total，不要拿分页列表的
   * .length 当总数（那正是概览页少报审计记录数的同类错误）。 */
  svc.route('/privhub/api/admin/users', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.users', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    // hasPersonalSpace 用于界面提示「改名会同步改个人空间文件夹」。
    // 只暴露「是否存在」，不暴露目录内容（目录名恒等于 displayName，无额外信息泄露）。
    const all = [...svc.users.values()].map((x) => ({
      username: x.username, displayName: x.displayName, role: x.role, projects: x.projects,
      hasPersonalSpace: String(x.personalDir ?? '').trim() !== '',
    }))
    const url = new URL(req.url ?? '/', 'http://x')
    const rawLimit = Number(url.searchParams.get('limit'))
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 0
    const users = limit > 0 ? all.slice(0, limit) : all
    json(res, 200, { ok: true, users, total: all.length, allProjects: await svc.allProjects() })
  }, 'admin-users')

  /* 用户管理：更新角色/项目权限（管理员） */
  svc.route('/privhub/api/admin/user-update', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.users', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const username = String(body.username ?? '')
    const rec = svc.users.get(username)
    if (!rec) return json(res, 404, { ok: false, error: '用户不存在' })
    // 改显示名必须走 core：显示名与个人空间目录名 live-bound，要一起改。
    // 直接 rec.displayName = ... 会造出「文件夹叫旧名、账号记新名」的不可访问状态，
    // 且旧名不再登记为个人空间后会被当成普通项目名（管理员可见）——最坏结果。
    // 放在 role/projects 之前：改名失败即整单中止，不产生半改。
    let renamed: { oldName: string; newName: string; renamedDir: boolean } | null = null
    if (typeof body.displayName === 'string' && body.displayName.trim() !== '') {
      const r = await svc.changeDisplayName(username, body.displayName)
      if (!r.ok) return json(res, 400, { ok: false, error: r.reason })
      renamed = r
    }

    /* 角色变更（三层，2026-11-15）。
     *
     * 两条防呆，都是为了不让人把自己锁在门外：
     *   ① 只有**系统管理员**能把别人设成 system_admin 或改动 system_admin 账号
     *      —— 否则一个管理员就能给自己提权到系统级，三层形同虚设；
     *   ② 不能改自己的角色 —— 手滑把自己降成用户后，当前会话立刻失去管理入口，
     *      还得去改文件才能恢复。
     * 「管理员」与「用户」之间的互转只需要 admin.users（管理员即可）。 */
    if (typeof body.role === 'string') {
      /* F-P1-5 / 根因 6d：core 的 isRole 只认老值域 system_admin/admin/user，
       * 不认 I1 新值域的 project_admin / sys_admin。这里做双向兼容校验：
       * 新值（project_admin / sys_admin）与老值（admin / system_admin）都放行，
       * user 沿用 core 判定。core 文件由 fix-inject-id 独占，本处只做入参宽化。 */
      const newRole = body.role
      /* 保留 isRole(body.role) 字面（roles.mjs 契约断言按此匹配），新值域在旁路放行 */
      const roleOk = isRole(body.role) || newRole === 'project_admin' || newRole === 'sys_admin'
      if (!roleOk) return json(res, 400, { ok: false, error: '角色只能是 system_admin / admin / user / project_admin / sys_admin' })
      /* 系统级判定兼容两套值域：新 sys_admin + 老 system_admin。
       * 不兼容会让管理员用新值绕过「只有系统管理员能提权」的防呆。 */
      const sysRole = (r: unknown): boolean => r === 'system_admin' || r === 'sys_admin'
      const actorIsSystem = roleAtLeast(u.role, 'system_admin') || sysRole(u.role)
      const targetIsSystem = sysRole(rec.role)
      const wantSystem = sysRole(body.role)
      if ((wantSystem || targetIsSystem) && !actorIsSystem) {
        return json(res, 403, { ok: false, error: '只有系统管理员可以设置或修改「系统管理员」角色' })
      }
      if (username === u.username && body.role !== rec.role) {
        return json(res, 400, { ok: false, error: '不能修改自己的角色（会立刻失去管理入口）；请让另一位系统管理员操作' })
      }
      /* 库中至少保留一位系统管理员：不允许把最后一位降级/改走。 */
      if (targetIsSystem && !wantSystem) {
        const sysCount = [...svc.users.values()].filter((x) => sysRole(x.role)).length
        if (sysCount <= 1) {
          return json(res, 409, { ok: false, error: '至少要保留一位系统管理员，不能降级最后一位' })
        }
      }
      rec.role = body.role
    }
    if (Array.isArray(body.projects)) {
      const names = (body.projects as unknown[]).filter((p): p is string => typeof p === 'string')
      rec.projects = [...new Set(names)]
    }
    await svc.saveUsers()

    // 广播放在 registry 落盘之后：监听方（rag/recent）据此清理旧目录名引用
    if (renamed && renamed.renamedDir) {
      ctx.emit('personal:renamed', { username, oldName: renamed.oldName, newName: renamed.newName })
    }

    json(res, 200, { ok: true, renamedDir: !!(renamed && renamed.renamedDir) })
    void audit(u, 'user-update', username,
      'role=' + rec.role + ' projects=[' + rec.projects.join(',') + ']' +
      (renamed && renamed.renamedDir ? ' displayName=' + renamed.oldName + '->' + renamed.newName + '（文件夹已同步改名）' : ''))
  }, 'admin-user-update')

  /* 用户管理：删除用户（管理员） */
  svc.route('/privhub/api/admin/user-delete', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.users', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const username = String(body.username ?? '')
    const rec = svc.users.get(username)
    if (!rec) return json(res, 404, { ok: false, error: '用户不存在' })
    /* 越级防呆（P0-7 / 三级权限铁律）**先于**「不能删除主管理员」特判：
     * 非系统管理员动系统管理员账号应回 403（越级），而不是 400（那条是对超管自己的
     * 防误删提示）。顺序反了会让 project_admin 拿到 400，语义上掩盖了越权。 */
    const sysRole = (r: unknown): boolean => r === 'system_admin' || r === 'sys_admin'
    const actorIsSystem = roleAtLeast(u.role, 'system_admin') || sysRole(u.role)
    const targetIsSystem = sysRole(rec.role)
    if (targetIsSystem && !actorIsSystem) {
      return json(res, 403, { ok: false, error: '只有系统管理员可以删除系统管理员账号' })
    }
    if (username === 'admin') return json(res, 400, { ok: false, error: '不能删除主管理员' })
    if (targetIsSystem) {
      const sysCount = [...svc.users.values()].filter((x) => sysRole(x.role)).length
      if (sysCount <= 1) return json(res, 409, { ok: false, error: '至少要保留一位系统管理员，不能删除最后一位' })
    }
    if (username === u.username) {
      return json(res, 400, { ok: false, error: '不能删除自己的账号' })
    }
    /* 先退休个人空间，再删账号。顺序不能反：`users.delete` 之后 personalDir 登记就没了，
     * 该目录会退回普通项目身份 ⇒ 管理员能读到离职同事的全部私人文件（实测）。
     * 个人空间内的文件按设计永不自动删除，所以这里只解除登记、不碰字节。 */
    const retired = await svc.retirePersonalDirOnDelete(username)
    svc.users.delete(username)
    await svc.saveUsers()
    json(res, 200, { ok: true, retiredPersonalDir: retired })
    void audit(u, 'user-delete', username)
  }, 'admin-user-delete')

  /* 用户管理：重置密码（管理员，防止用户忘记密码） */
  svc.route('/privhub/api/admin/user-reset-password', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.users', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    let body: any
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const username = String(body.username ?? '')
    const newPassword = String(body.newPassword ?? '')
    if (newPassword.length < 6) return json(res, 400, { ok: false, error: '新密码至少6位' })
    const rec = svc.users.get(username)
    if (!rec) return json(res, 404, { ok: false, error: '用户不存在' })
    /* 越级防呆（P0-7）：非系统管理员不得重置系统管理员的密码 ——
     * 否则项目管理员重置超管密码后可直接登录为系统管理员（最直接的提权路径）。 */
    const sysRole = (r: unknown): boolean => r === 'system_admin' || r === 'sys_admin'
    const actorIsSystem = roleAtLeast(u.role, 'system_admin') || sysRole(u.role)
    if (sysRole(rec.role) && !actorIsSystem) {
      return json(res, 403, { ok: false, error: '只有系统管理员可以重置系统管理员的密码' })
    }
    rec.password = hashPassword(newPassword)
    // 重置后强制该用户所有会话失效（安全）
    for (const [token, entry] of svc.sessions) {
      if (entry.username === username) svc.sessions.delete(token)
    }
    await svc.saveUsers()
    await svc.saveSessions()
    json(res, 200, { ok: true })
    void audit(u, 'user-reset-password', username)
  }, 'admin-user-reset-password')

  /* ---------- 系统数据：明文→密文（D13）----------
   * 为什么需要它：读写早就统一走 ctx.storage（新写入自动是密文），但**在此之前**写入的
   * 文件不会自己变密文 —— 只有「下次被写」才会。于是那些再也不会被写的旧数据
   * （老邀请码、老批注、旧发布链接）就永远停在明文，而它们恰恰可能含免登录取证。
   *
   * 两条路由分开：先能**看见**（GET），再决定**动手**（POST）。管理端一进来就能看到
   * 「还有几个明文」，而不是点了迁移才知道。 */

  /* 列出仍以明文落盘的系统数据文件（管理员） */
  svc.route('/privhub/api/storage/plaintext', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.storage', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })
    const files = await ctx.storage.scanPlaintextSystemFiles()
    /* 只回文件名与体积，不回绝对路径：管理员要判断的是「哪个文件、多大」，
     * 盘符与目录结构对这件事没有帮助，少泄露一点是一点。
     * 缺陷 3.1：kind 透传（json / bak / tmp），界面按形态打标记。 */
    json(res, 200, {
      ok: true,
      encryptionEnabled: ctx.storage.active,
      total: files.length,
      files: files.map((f) => ({ name: basename(f.file), bytes: f.bytes, kind: f.kind })),
    })
  }, 'storage-plaintext')

  /* 迁移为密文（管理员）：迁移前自动备份明文，逐文件回报结果 */
  svc.route('/privhub/api/storage/migrate', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.storage', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    /* 2026-12-10 P0 暗门 D3：全明文模式下后端一律拒绝"迁为密文"，防止把已迁明的
     * 系统 JSON 又加密回去。410 Gone 表示这个操作在当前部署形态下不存在。 */
    if ((ctx.storage as unknown as { plaintextAll?: boolean }).plaintextAll === true) {
      return json(res, 410, { ok: false, error: '全明文模式已开启，不能迁移为密文（请关闭 PRIVHUB_PLAIN_ALL 后重启）' })
    }
    if (!ctx.storage.active) return json(res, 400, { ok: false, error: '加密未启用（storage.enabled=false），迁移无意义' })
    /* 缺陷 3.1 之后扫描结果含 .bak/.tmp：迁移只针对真正的系统数据（kind=json）。
     * 给备份套一层加密只会造出 `*.bak.plain-*.bak` 套娃备份，tmp 该被清理而不是被加密
     * （tmp 清理在启动时做，备份清理在下面的 backups/delete 路由做）。 */
    const files = (await ctx.storage.scanPlaintextSystemFiles())
      .filter((f) => f.kind === 'json').map((f) => f.file)
    if (files.length === 0) return json(res, 200, { ok: true, migrated: 0, failed: 0, results: [] })

    const results = await ctx.storage.migrateFilesToEncrypted(files)
    const migrated = results.filter((r) => r.status === 'migrated').length
    const failed = results.filter((r) => r.status === 'failed')
    for (const r of results) {
      void audit(u, 'storage-migrate', basename(r.file),
        r.status + (r.reason ? '：' + r.reason : '') + (r.backup ? ' backup=' + basename(r.backup) : ''))
    }
    json(res, 200, {
      ok: failed.length === 0,
      migrated, failed: failed.length,
      ...(failed.length ? { error: '有 ' + failed.length + ' 个文件迁移失败（原文件已保持/还原为明文，详见 results）' } : {}),
      results: results.map((r) => ({
        name: basename(r.file), status: r.status, reason: r.reason,
        backup: r.backup ? basename(r.backup) : undefined,
      })),
    })
  }, 'storage-migrate')

  /* ---------- 缺陷 3.2：明文迁移备份的列举与显式清理 ----------
   * 迁移会留 `<file>.plain-<时间戳>.bak` 在原地（这是「明文不丢」的代价），
   * 此前既看不见也清不掉，只能越堆越多。两条路由与 plaintext/migrate 同权限口径。 */

  /* 列出迁移明文备份（管理员） */
  svc.route('/privhub/api/storage/backups', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.storage', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })
    const backups = await ctx.storage.listPlainBackups()
    json(res, 200, {
      ok: true,
      total: backups.length,
      files: backups.map((b) => ({ name: basename(b.file), bytes: b.bytes, at: b.at })),
    })
  }, 'storage-backups')

  /* 删除迁移明文备份（管理员，写路由走审计） */
  svc.route('/privhub/api/storage/backups/delete', async (req, res) => {
    const u = svc.requireUser(req, res)
    if (!u) return
    if (!ctx.cap.can(u, 'admin.storage', 'write')) return json(res, 403, { ok: false, error: '仅管理员' })
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    let body: any = {}
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'invalid json' }) }
    const files = Array.isArray(body.files) ? body.files.map(String) : undefined
    const r = await ctx.storage.deletePlainBackups(files)
    json(res, 200, { ok: r.failed.length === 0, deleted: r.deleted, failed: r.failed })
    void audit(u, 'storage-backups-delete', 'deleted=' + r.deleted
      + (r.failed.length ? ' failed=' + r.failed.map((f) => basename(f.file)).join(',') : ''))
  }, 'storage-backups-delete')

  /* ---------- 存储搬迁（2026-11-24 双轨合一）----------
   * 旧的 legacy 迁移（migrate.ts）与库搬迁（relocate.ts）路由已退役：
   * 功能由 privhub-svc-storage（扫描登记 + 搬移执行，system_admin 专属，
   * 含真搬字节：复制→校验→切换映射）+ privhub-store-ops
   * （前端『存储运维』页）接管。前端旧面板（relocate-panel / mirror-panel /
   * MigratePanel）同步退役。 */
}
