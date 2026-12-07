/**
 * PrivHub 核心冒烟回归（O4）
 *
 * 覆盖主干链路：登录 → 项目 → 新建目录 → 上传 → 列表 → 预览 → 下载 →
 * 重命名 → 移动 → 删除 → 回收站列表 → 恢复 → 彻底删除 → 审计 → 权限。
 *
 * 运行前需先启动隔离测试实例（端口 3190），测试数据落在测试根目录内。
 * 所有测试产物统一使用 `_smoke_` 前缀，结束后清理。
 *
 * @module tests/smoke
 */

import {
  createSuite, ok, eq, includes,
  login, loginOk, uploadFile, listDir, safeDelete, purgeTrashOfProject,
  GET, POST,
} from './lib.mjs'

const PROJECT = process.env.PRIVHUB_TEST_PROJECT || '公共'
const PFX = '_smoke_'

export function build() {
  const s = createSuite('核心冒烟（smoke）')
  let admin = ''
  let user1 = ''
  const created = [] // { project, path } 供清理

  s.test('未登录访问受保护接口返回 401', async () => {
    const r = await GET('/privhub/api/list?project=' + encodeURIComponent(PROJECT))
    eq(r.status, 401, '未登录应 401')
  })

  s.test('错误密码登录被拒', async () => {
    const r = await login('admin', 'definitely-wrong-password')
    ok(r.status === 401, '错误密码应 401，实际 ' + r.status)
  })

  s.test('管理员登录成功', async () => {
    admin = await loginOk('admin', 'admin123')
    ok(admin.length >= 32, 'token 长度异常')
  })

  s.test('普通用户登录成功', async () => {
    user1 = await loginOk('user1', 'user123')
    ok(user1.length >= 32, 'token 长度异常')
  })

  s.test('/me 返回当前用户', async () => {
    const r = await GET('/privhub/api/me', { token: admin })
    ok(r.json && r.json.ok, 'me 失败')
    eq(r.json.user.username, 'admin', '用户名')
    /* 2026-11-27：I1 新值域 sys_admin/project_admin，兼容老值 admin/system_admin */
    ok(['sys_admin', 'system_admin', 'project_admin', 'admin'].includes(r.json.user.role),
      '角色应为管理层，实际 ' + r.json.user.role)
  })

  s.test('项目列表可见', async () => {
    const r = await GET('/privhub/api/projects', { token: admin })
    ok(r.json && r.json.ok, 'projects 失败')
    ok(r.json.projects.includes(PROJECT), '应包含项目 ' + PROJECT)
  })

  s.test('新建文件夹', async () => {
    const name = PFX + 'dir'
    created.push({ project: PROJECT, path: name })
    const r = await POST('/privhub/api/mkdir', { token: admin, body: { project: PROJECT, name } })
    ok(r.json && r.json.ok, 'mkdir 失败：' + r.text.slice(0, 120))
  })

  s.test('上传文件到子目录', async () => {
    const r = await uploadFile(admin, PROJECT, PFX + 'dir', PFX + 'a.txt', 'hello-privhub')
    ok(r.json && r.json.ok, 'upload 失败：' + r.text.slice(0, 120))
    eq(r.json.size, 'hello-privhub'.length, '落盘大小')
  })

  s.test('列表能看到新文件', async () => {
    const entries = await listDir(admin, PROJECT, PFX + 'dir')
    const hit = entries.find((e) => e.name === PFX + 'a.txt')
    ok(hit, '列表中未找到上传的文件')
    ok(!hit.isDir, '应为文件')
  })

  s.test('预览返回文件内容', async () => {
    const q = new URLSearchParams({ project: PROJECT, path: PFX + 'dir/' + PFX + 'a.txt' })
    const r = await GET('/privhub/api/preview?' + q.toString(), { token: admin })
    ok(r.json && r.json.ok, 'preview 失败')
    eq(r.json.type, 'text', '预览类型')
    eq(r.json.data, 'hello-privhub', '预览内容')
  })

  s.test('下载返回原始字节', async () => {
    const q = new URLSearchParams({ project: PROJECT, path: PFX + 'dir/' + PFX + 'a.txt' })
    const r = await GET('/privhub/api/download?' + q.toString(), { token: admin })
    eq(r.status, 200, '下载状态')
    eq(r.buffer.toString('utf8'), 'hello-privhub', '下载内容')
  })

  s.test('重命名生效', async () => {
    const r = await POST('/privhub/api/rename', {
      token: admin,
      body: { project: PROJECT, path: PFX + 'dir/' + PFX + 'a.txt', newName: PFX + 'b.txt' },
    })
    ok(r.json && r.json.ok, 'rename 失败：' + r.text.slice(0, 120))
    const entries = await listDir(admin, PROJECT, PFX + 'dir')
    ok(entries.some((e) => e.name === PFX + 'b.txt'), '新名未出现')
    ok(!entries.some((e) => e.name === PFX + 'a.txt'), '旧名仍存在')
  })

  s.test('移动文件到项目根', async () => {
    const r = await POST('/privhub/api/move', {
      token: admin,
      body: { project: PROJECT, from: PFX + 'dir/' + PFX + 'b.txt', toDir: '' },
    })
    ok(r.json && r.json.ok, 'move 失败：' + r.text.slice(0, 120))
    created.push({ project: PROJECT, path: PFX + 'b.txt' })
  })

  s.test('删除文件进入回收站', async () => {
    const r = await POST('/privhub/api/delete', { token: admin, body: { project: PROJECT, path: PFX + 'b.txt' } })
    ok(r.json && r.json.ok, 'delete 失败：' + r.text.slice(0, 120))
    const t = await GET('/privhub/api/trash-list', { token: admin })
    ok(t.json && t.json.ok, 'trash-list 失败')
    const hit = (t.json.trash || []).find((x) => x.name === PFX + 'b.txt' && x.project === PROJECT)
    ok(hit, '回收站中未找到刚删除的文件')
    ok(hit.deletedBy === 'admin', 'deletedBy 应为 admin')
  })

  s.test('回收站恢复文件', async () => {
    const t = await GET('/privhub/api/trash-list', { token: admin })
    const hit = (t.json.trash || []).find((x) => x.name === PFX + 'b.txt' && x.project === PROJECT)
    ok(hit, '回收站条目丢失')
    const r = await POST('/privhub/api/trash-restore', { token: admin, body: { id: hit.id } })
    ok(r.json && r.json.ok, 'restore 失败：' + r.text.slice(0, 120))
    const entries = await listDir(admin, PROJECT)
    ok(entries.some((e) => e.name === PFX + 'b.txt'), '恢复后文件未出现')
  })

  s.test('删除并彻底清除', async () => {
    await POST('/privhub/api/delete', { token: admin, body: { project: PROJECT, path: PFX + 'b.txt' } })
    const t = await GET('/privhub/api/trash-list', { token: admin })
    const hit = (t.json.trash || []).find((x) => x.name === PFX + 'b.txt' && x.project === PROJECT)
    ok(hit, '回收站条目丢失')
    const r = await POST('/privhub/api/trash-purge', { token: admin, body: { id: hit.id } })
    ok(r.json && r.json.ok, 'purge 失败：' + r.text.slice(0, 120))
    const t2 = await GET('/privhub/api/trash-list', { token: admin })
    ok(!(t2.json.trash || []).some((x) => x.id === hit.id), '彻底删除后条目仍在')
  })

  s.test('越权访问其它项目返回 403', async () => {
    const r = await GET('/privhub/api/list?project=' + encodeURIComponent('B项目'), { token: user1 })
    eq(r.status, 403, 'user1 访问 B项目 应 403')
  })

  s.test('路径穿越被拒绝', async () => {
    const r = await GET('/privhub/api/list?project=' + encodeURIComponent(PROJECT) + '&path=../../data', { token: admin })
    ok(r.status === 200, '请求应被正常处理')
    ok(r.json && r.json.ok, '应返回 ok 但内容为空')
    eq((r.json.entries || []).length, 0, '穿越路径不应列出内容')
  })

  s.test('使用说明路由：未登录 401，登录可读', async () => {
    const anon = await GET('/privhub/api/help')
    eq(anon.status, 401, '未登录读说明应 401')
    const r = await GET('/privhub/api/help', { token: admin })
    ok(r.json && r.json.ok, '登录后可读说明列表：' + r.text.slice(0, 120))
    ok(Array.isArray(r.json.docs), 'docs 应为数组')
  })

  s.test('使用说明路由：拒绝路径穿越与不存在的文件', async () => {
    const bad = await GET('/privhub/api/help?doc=' + encodeURIComponent('../secret.md'), { token: admin })
    eq(bad.status, 400, '含路径分隔的文件名应 400')
    const none = await GET('/privhub/api/help?doc=__no_such__.md', { token: admin })
    eq(none.status, 404, '不存在的说明文件应 404')
  })

  s.test('管理员可查询审计日志', async () => {
    const r = await GET('/privhub/api/audit?limit=50', { token: admin })
    ok(r.json && r.json.ok, 'audit 失败：' + r.text.slice(0, 120))
    ok(Array.isArray(r.json.entries), 'entries 应为数组')
    ok(r.json.entries.length > 0, '审计应有记录')
  })

  s.test('普通用户不能查询审计日志', async () => {
    const r = await GET('/privhub/api/audit', { token: user1 })
    eq(r.status, 403, 'user1 查审计应 403')
  })

  s.test('文件名非法时上传被拒', async () => {
    const q = new URLSearchParams({ project: PROJECT, name: 'bad/name.txt' })
    const r = await POST('/privhub/api/upload?' + q.toString(), { token: admin, raw: 'x' })
    eq(r.status, 400, '非法文件名应 400')
  })

  /* 标签 HTTP 面（P1 回归）：`/privhub/api/meta/tags` 此前唯一注册者在
   * `_deprecated-review/privhub-files-tags`，路由整条 404，前端标签面板静默失败。
   * 路由已补进 privhub-svc-meta；这里钉住「404 → 200」以及最小权限契约。 */
  s.test('标签路由：读写往返 + 越权/未登录/坏路径', async () => {
    const path = PFX + 'dir/' + PFX + 'tag.txt'
    const up = await uploadFile(admin, PROJECT, PFX + 'dir', PFX + 'tag.txt', 'tag-target')
    ok(up.json && up.json.ok, '上传标签用例文件失败：' + up.text.slice(0, 120))

    // 未登录：401（不是 404 —— 404 说明路由根本没注册）
    const anon = await GET('/privhub/api/meta/tags?' + new URLSearchParams({ project: PROJECT, path }))
    eq(anon.status, 401, '未登录读标签应 401（404 即路由缺失）')

    // 读：新文件标签为空数组
    const read0 = await GET('/privhub/api/meta/tags?' + new URLSearchParams({ project: PROJECT, path }), { token: admin })
    eq(read0.status, 200, '读标签应 200：' + read0.text.slice(0, 160))
    ok(read0.json && read0.json.ok && Array.isArray(read0.json.tags), 'tags 应为数组')

    // 写：整体替换 → 回读一致
    const write = await POST('/privhub/api/meta/tags', { token: admin, body: { project: PROJECT, path, tags: ['回归', '标签'] } })
    eq(write.status, 200, '写标签应 200：' + write.text.slice(0, 160))
    ok(write.json && write.json.ok, '写标签失败：' + write.text.slice(0, 160))
    eq((write.json.tags || []).join(','), '回归,标签', '写入后应回显标签')

    // 清空：空数组即清除
    const clear = await POST('/privhub/api/meta/tags', { token: admin, body: { project: PROJECT, path, tags: [] } })
    ok(clear.json && clear.json.ok && (clear.json.tags || []).length === 0, '空数组应清除标签')

    // 越权：user1 不在 B项目 → 403
    const denied = await GET('/privhub/api/meta/tags?' + new URLSearchParams({ project: 'B项目', path }), { token: user1 })
    eq(denied.status, 403, '无权项目读标签应 403')

    // 三级权限口径（蓝图映射表）：打标签属 🟢员工级「项目内文件操作」，
    // 普通员工对自己有权访问的项目必须能读写 —— 不能悄悄收紧成管理员专属。
    const empWrite = await POST('/privhub/api/meta/tags', { token: user1, body: { project: PROJECT, path, tags: ['员工标签'] } })
    eq(empWrite.status, 200, '员工在自己项目内打标签应 200：' + empWrite.text.slice(0, 160))
    ok(empWrite.json && empWrite.json.ok && (empWrite.json.tags || []).includes('员工标签'), '员工标签应写入成功')
    const empClear = await POST('/privhub/api/meta/tags', { token: user1, body: { project: PROJECT, path, tags: [] } })
    ok(empClear.json && empClear.json.ok && (empClear.json.tags || []).length === 0, '员工可清空自己项目的标签')

    // 坏路径：空路径 / 穿越 → 400
    const empty = await POST('/privhub/api/meta/tags', { token: admin, body: { project: PROJECT, path: '', tags: ['x'] } })
    eq(empty.status, 400, '空路径写标签应 400')
    const escape = await POST('/privhub/api/meta/tags', { token: admin, body: { project: PROJECT, path: '../escape.txt', tags: ['x'] } })
    eq(escape.status, 400, '穿越路径写标签应 400')

    // 收尾：标签已清空，文件随后由清理用例删掉
  })

  // 清理
  s.test('清理测试产物', async () => {
    for (const c of created) await safeDelete(admin, c.project, c.path)
    await purgeTrashOfProject(admin, PROJECT)
    const entries = await listDir(admin, PROJECT)
    const leftovers = entries.filter((e) => e.name.startsWith(PFX))
    ok(leftovers.length === 0, '仍有测试残留：' + leftovers.map((e) => e.name).join(','))
  })

  return s
}
