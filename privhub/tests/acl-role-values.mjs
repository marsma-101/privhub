/**
 * ACL 角色值域回归（roleMatches 认新值）
 *
 * 背景（2026-12-03 P1-3）：ACL 规则以 role 字符串存盘，历史规则写的多半是
 * 老值 `admin` / `user`；而 I1 登录返回的是新值 `project_admin` / `sys_admin`。
 * 若 roleMatches 仍按字符串精确相等判定，老 deny 规则对 project_admin 会**全部
 * 悄悄失效** —— 明明配了拒绝，文件又露出来（安全方向上的回归）。
 *
 * 断言盯行为：
 *   · 配一条老值 `admin` 的 deny 规则 → project_admin 访问被拒（403）；
 *   · 规则写 `user` 的 deny → 普通用户被拒，而管理层（project_admin）不命中；
 *   · 规则写 `sys_admin` → 只匹配超管（不误伤 project_admin）。
 *
 *   node tests/acl-role-values.mjs（需目标服务在跑，由 run-all 驱动）
 *
 * @module tests/acl-role-values
 */

import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createSuite, ok, eq, GET, POST, DEL, loginOk, uploadFile } from './lib.mjs'

const PFX = '_aclv_'
const PROJECT = process.env.PRIVHUB_TEST_PROJECT || '公共'

export function build() {
  const s = createSuite('ACL 角色值域（acl-role-values）')
  let admin = ''
  let pa = ''            // project_admin token
  let user = ''          // 普通用户 token
  const uname = PFX + 'pa' + Math.random().toString(36).slice(2, 7)
  const pdir = 'ACL角色测试' + uname.slice(PFX.length)
  const fname = PFX + 'target.txt'
  let created = false

  const rulesOf = async (project) => {
    const r = await GET('/privhub/api/acl/rules', { token: admin })
    return (r.json?.rules || []).filter((x) => x.project === project)
  }
  const clearRules = async (project) => {
    for (const r of await rulesOf(project)) {
      await DEL('/privhub/api/acl/rules', { token: admin, body: { id: r.id } }).catch(() => null)
    }
  }

  s.test('准备：登录 + 建 project_admin 账号 + 样本文件', async () => {
    admin = await loginOk('admin', 'admin123')
    user = await loginOk('user1', 'user123')
    const before = await GET('/privhub/api/settings', { token: admin })
    const orig = before.json?.settings?.allowSelfRegister
    try {
      await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: true } })
      const mk = await POST('/privhub/api/register', { body: { username: uname, password: 'test123456', displayName: pdir } })
      created = !!(mk.json && mk.json.ok)
      if (created) {
        await POST('/privhub/api/admin/user-update', { token: admin, body: { username: uname, role: 'project_admin' } })
        pa = await loginOk(uname, 'test123456')
      }
    } finally {
      await POST('/privhub/api/settings', {
        token: admin,
        body: { allowSelfRegister: typeof orig === 'boolean' ? orig : false },
      }).catch(() => null)
    }
    ok(created && pa, 'project_admin 账号就绪')
    /* project_admin 需要能看到 PROJECT 才能被 ACL 拦（管理层本就可见全部项目） */
    const up = await uploadFile(admin, PROJECT, '', fname, 'acl-role-probe')
    ok(up.json && up.json.ok, '上传样本文件：' + up.text.slice(0, 120))
    await clearRules(PROJECT)
  })

  s.test('老值 admin deny 规则对 project_admin 生效（核心：认新值）', async () => {
    try {
      const p = await POST('/privhub/api/acl/policy', {
        token: admin, body: { project: PROJECT, path: '', role: 'admin', mode: 'deny' },
      })
      ok(p.json && p.json.ok, '写入 admin deny 规则：' + p.text.slice(0, 120))
      const r = await GET('/privhub/api/list?' + new URLSearchParams({ project: PROJECT }), { token: pa })
      eq(r.status, 403, `project_admin 命中 admin deny 应 403（实际 ${r.status}）`)
    } finally {
      await clearRules(PROJECT)
    }
    const after = await GET('/privhub/api/list?' + new URLSearchParams({ project: PROJECT }), { token: pa })
    eq(after.status, 200, `规则清空后 project_admin 恢复 200（实际 ${after.status}）`)
  })

  s.test('老值 user deny 规则：普通用户被拒，project_admin 不命中', async () => {
    try {
      const p = await POST('/privhub/api/acl/policy', {
        token: admin, body: { project: PROJECT, path: '', role: 'user', mode: 'deny' },
      })
      ok(p.json && p.json.ok, '写入 user deny 规则：' + p.text.slice(0, 120))
      const ru = await GET('/privhub/api/list?' + new URLSearchParams({ project: PROJECT }), { token: user })
      eq(ru.status, 403, `普通用户命中 user deny 应 403（实际 ${ru.status}）`)
      const rp = await GET('/privhub/api/list?' + new URLSearchParams({ project: PROJECT }), { token: pa })
      eq(rp.status, 200, `project_admin 不应命中 user deny（实际 ${rp.status}）`)
    } finally {
      await clearRules(PROJECT)
    }
  })

  s.test('sys_admin 规则只匹配超管，不误伤 project_admin', async () => {
    try {
      const p = await POST('/privhub/api/acl/policy', {
        token: admin, body: { project: PROJECT, path: '', role: 'sys_admin', mode: 'deny' },
      })
      ok(p.json && p.json.ok, '写入 sys_admin deny 规则：' + p.text.slice(0, 120))
      const rp = await GET('/privhub/api/list?' + new URLSearchParams({ project: PROJECT }), { token: pa })
      eq(rp.status, 200, `project_admin 不应命中 sys_admin deny（实际 ${rp.status}）`)
    } finally {
      await clearRules(PROJECT)
    }
  })

  s.test('清理：删除样本文件与测试账号', async () => {
    await POST('/privhub/api/delete', { token: admin, body: { project: PROJECT, path: fname } }).catch(() => null)
    const t = await GET('/privhub/api/trash-list', { token: admin }).catch(() => null)
    for (const it of (t?.json?.trash || [])) {
      if (it.name === fname) await POST('/privhub/api/trash-purge', { token: admin, body: { id: it.id } }).catch(() => null)
    }
    await POST('/privhub/api/admin/user-delete', { token: admin, body: { username: uname } }).catch(() => null)
    /* 删用户不删个人空间目录（设计如此），测试自行清理，避免下次注册查重失败。 */
    const root = process.env.PRIVHUB_TEST_ROOT || ''
    if (root) { try { rmSync(join(root, 'data-files', pdir), { recursive: true, force: true }) } catch { /* 忽略 */ } }
    ok(true, '已清理')
  })

  return s
}
