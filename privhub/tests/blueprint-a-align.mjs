/**
 * 蓝图符合性 A 类对齐·隔离实测（2026-12-24）
 *
 * 独立隔离实例 3192 + 临时数据根，逐条验证 A 类（P0-10 / P1-10+P0-01 / P0-06 /
 * P0-07 / P1-04 / P1-11 / P1-03）的蓝图行为；不碰 3180/3181 与 secret.key。
 *
 *   cd privhub && node --import tsx/esm tests/blueprint-a-align.mjs
 */
import { spawn } from 'node:child_process'
import { mkdirSync, existsSync, symlinkSync, rmSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3192
const TEST_ROOT = join(tmpdir(), 'cc-align-probe-3192')
process.env.PRIVHUB_TEST_BASE = `http://127.0.0.1:${PORT}`
const lib = await import('./lib.mjs')
const { GET, POST, PATCH, waitForServer, ok, eq } = lib

function boot() {
  rmSync(TEST_ROOT, { recursive: true, force: true })
  mkdirSync(join(TEST_ROOT, 'data'), { recursive: true })
  for (const p of ['公共', 'A项目']) mkdirSync(join(TEST_ROOT, 'data-files', p), { recursive: true })
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    try { symlinkSync(join(ROOT, d), join(TEST_ROOT, d), 'junction') } catch { /* 已存在 */ }
  }
  return spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TEST_ROOT,
    env: { ...process.env, PRIVHUB_ROOT: TEST_ROOT, PRIVHUB_TEST_ROOT: TEST_ROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const src = (p) => readFileSync(join(ROOT, p), 'utf8')
let pass = 0
let fail = 0
function check(cond, label) {
  if (cond) { pass++; console.log('  ✅ ' + label) }
  else { fail++; console.log('  ❌ ' + label) }
}

const child = boot()
try {
  const alive = await waitForServer(60000)
  check(alive, '隔离实例 3192 就绪（临时数据根 ' + TEST_ROOT + '）')
  if (!alive) throw new Error('隔离实例未就绪')

  const login = async (username, password) => {
    const r = await POST('/privhub/api/login', { body: { username, password } })
    return r.json?.token || ''
  }
  const admin = await login('admin', 'admin123')
  check(!!admin, '系统管理员 admin 登录成功')

  console.log('\n── A1 · P0-10 蓝绿切槽顺序（bp-ops.md:92-104）──')
  const control = src('runtime/control.mjs')
  const iObserve = control.indexOf('startObserve(target.id, info.version, oldSlot)')
  const iObserveFn = control.indexOf('function startObserve(')
  const iStopAfterObserve = control.indexOf('await stopSlot(oldSlot)', iObserveFn)
  check(iObserve > control.indexOf('broadcastVersion(nextActive)'), '转接切与推送版本变更后才开观察窗口')
  check(iObserveFn > 0 && iStopAfterObserve > iObserveFn, '旧槽停机保留位于观察窗口正常结束分支（观察期内不停机）')

  console.log('\n── A2/A9 · P1-10 + P0-01 加密形态与全库明文总开关（bp-gen.md:31-45 / bp-3D.md:104-116）──')
  const s0 = await GET('/privhub/api/settings', { token: admin })
  check(s0.json?.settings?.allowSelfRegister === false, '初态 allowSelfRegister=false')
  check(s0.json?.effective?.plainAll === false, '初态 plainAll=false（混合态）')
  const noConfirm = await POST('/privhub/api/settings/plain-all', { token: admin, body: { enabled: true } })
  check(noConfirm.status === 400, '总开关缺二次确认 → 400')
  const on = await POST('/privhub/api/settings/plain-all', { token: admin, body: { enabled: true, confirm: true } })
  check(on.json?.ok === true && on.json?.plainAll === true, '管理控制台二次确认打开全库明文态：' + on.text.slice(0, 120))
  const s1 = await GET('/privhub/api/settings', { token: admin })
  check(s1.json?.effective?.plainAll === true && s1.json?.settings?.plainAll === true, '总开关生效值已落系统数据根（两槽共享）')
  const encMove = await POST('/privhub/api/storeops/move', { token: admin, body: { mode: 'encrypt' } })
  check(encMove.status === 410, 'storeops/move mode=encrypt 一律 410（两态均不产生新密文），实测 ' + encMove.status)
  const encTransform = await POST('/privhub/api/storeops/transform', { token: admin, body: { id: 'x', mode: 'encrypt' } })
  check(encTransform.status === 410, 'storeops/transform mode=encrypt 一律 410，实测 ' + encTransform.status)
  const mig = await POST('/privhub/api/storage/migrate', { token: admin, body: {} })
  check(mig.status === 410, 'storage/migrate 一律 410（不产生新密文），实测 ' + mig.status)
  const off = await POST('/privhub/api/settings/plain-all', { token: admin, body: { enabled: false, confirm: true } })
  check(off.json?.plainAll === false, '管理控制台二次确认关闭回混合态')
  check(!src('plugins/privhub-store-ops/client/index.js').includes('value="encrypt"'), '搬移 UI 已删除「加密成密文」单选')
  check(src('plugins/privhub-svc-storage/src/storeops/pipeline.ts').includes("const wantEncrypted = mode === 'keep' && sourceEncrypted"),
    'pipeline 不再把 mode=encrypt 转成新密文')

  console.log('\n── A3 · P0-06 身份认证七维（bp-be.md:40-54）──')
  const reg = await POST('/privhub/api/auth/register', { body: { username: 'newuser', password: 'test123456', displayName: '测试员' } })
  check(reg.status === 403, '默认不开放自助注册 → 403，实测 ' + reg.status)
  check(!src('plugins/privhub-auth/client/index.js').includes('申请注册'), '登录页无「申请注册」入口')
  await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: true } })
  const weak = await POST('/privhub/api/auth/register', { body: { username: 'weakuser', password: '123456', displayName: '弱口令' } })
  check(weak.status === 400, '弱口令 123456 注册 → 400，实测 ' + weak.status)
  const shortUser = await POST('/privhub/api/auth/register', { body: { username: 'ab', password: 'test123456', displayName: '短账号' } })
  check(shortUser.status === 400, '2 位账号名 → 400，实测 ' + shortUser.status)
  for (let i = 0; i < 5; i++) await POST('/privhub/api/login', { body: { username: 'admin', password: 'wrong-pass' } })
  const locked = await POST('/privhub/api/login', { body: { username: 'admin', password: 'admin123' } })
  check(locked.status === 429, '5 次错密后即使密码正确也拒绝 → 429，实测 ' + locked.status)
  check(src('plugins/privhub-auth/src/index.ts').includes('15 * 60 * 1000'), '锁定 15 分钟（900000ms）')
  const unlock = await POST('/privhub/api/auth/unlock', { token: admin, body: { username: 'admin' } })
  check(unlock.json?.unlocked === true, '系统管理员手动解禁成功')
  const reLogin = await login('admin', 'admin123')
  check(!!reLogin, '解禁后可正常登录')
  await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: false } })

  console.log('\n── A4 · P0-07 看板状态机（bp-fe.md:229-249）──')
  const c = await POST('/privhub/api/taskboard/cards', { token: admin, body: { project: 'A项目', title: 'A4 状态机' } })
  const cid = c.json?.card?.id
  check(!!cid, '建卡成功')
  const skip = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: 'A项目', id: cid, toColumnId: 'col_done' } })
  check(skip.status === 400, 'todo→done 跳列被拒 → 400，实测 ' + skip.status)
  const stale = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: 'A项目', id: cid, toColumnId: 'col_doing', expectedUpdatedAt: 1 } })
  check(stale.status === 409, '过期更新时间并发流转被拒 → 409，实测 ' + stale.status)
  for (const col of ['col_doing', 'col_review', 'col_done']) {
    await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: 'A项目', id: cid, toColumnId: col } })
  }
  const back = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: 'A项目', id: cid, toColumnId: 'col_review' } })
  check(back.status === 400, 'done→review 回退被拒 → 400，实测 ' + back.status)
  const editDone = await PATCH('/privhub/api/taskboard/cards', { token: admin, body: { project: 'A项目', id: cid, title: '改' } })
  check(editDone.status === 403, '已完成卡片不可编辑 → 403，实测 ' + editDone.status)

  console.log('\n── A6 · P1-04 日历单向联动与退避（bp-fe.md:251-268）──')
  const cal = src('plugins/privhub-task-calendar/client/index.js')
  check(!cal.includes('/privhub/api/taskboard/cards') && !cal.includes('patchDate('), '日历客户端不再反向 PATCH 看板截止日')
  check(cal.includes('[1000, 4000, 10000, 30000]'), '重连退避 1/4/10/30s 封顶')
  check(cal.includes('resyncSnapshot('), '重连成功强制快照对账保留')

  console.log('\n── A7 · P1-11 卷角色独立标记与卸载前置（bp-3D.md:22-35）──')
  const vc = await import('../plugins/privhub-svc-storage/src/volumes/volumes-core.ts')
  check(vc.validateVolumeRoles(['hot', 'owner']) === null, 'hot+owner 可共存')
  check(!!vc.validateVolumeRoles(['hot', 'backup']) && !!vc.validateVolumeRoles(['owner', 'backup']), 'hot+backup / owner+backup 互斥')
  check(vc.isBackupVolume({ roles: ['backup'] }) === true, 'isBackupVolume 识别 roles 独立标记')
  const vroot = join(TEST_ROOT, 'vol-a7')
  mkdirSync(vroot, { recursive: true })
  const badRoles = await POST('/privhub/api/volumes/add', { token: admin, body: { root: vroot, label: '非法角色', roles: ['hot', 'backup'] } })
  check(badRoles.status === 400, '/volumes/add hot+backup → 400，实测 ' + badRoles.status)
  const forceOff = await POST('/privhub/api/volumes/remove', { token: admin, body: { id: 'V0000000000000000000000000000000', force: true } })
  check(forceOff.status === 400 && String(forceOff.json?.error || '').includes('不提供强制卸载'), 'force=true 强制卸载被拒')
  const vl = await GET('/privhub/api/volumes/list', { token: admin })
  const sysVol = (vl.json?.volumes || []).find((v) => v.id === 'V0000000000000000000000000000000')
  check(!!sysVol, '系统库根卷在册')

  console.log('\n── A8 · P1-03 权限开放态对照表（bp-gen.md:118-133）──')
  const cap = await GET('/privhub/api/cap/list', { token: admin })
  const navSearch = (cap.json?.features || cap.json?.list || []).find?.((f) => f.id === 'nav.search')
  check(!src('plugins/privhub-svc-cap/src/core.ts').includes("id: 'nav.search', group: '导航', title: '搜索入口', desc: '左栏「搜索」入口', userDefault: 'read'"),
    '搜索已移出员工级默认授权')
  const routes = src('plugins/privhub-admin-console/client/routes.js')
  check((routes.match(/deferred: true/g) || []).length >= 3, '审计台 / 目录级 ACL / 智能体密钥标 deferred（主导航隐藏）')
  check(routes.includes('本期未接入'), '待接入三项给「本期未接入」空态')

  console.log('\n── A5 · P0-08 备份与恢复代码侧可达部分（bp-ops.md:146-159）──')
  check(s0.json?.settings?.backupIntervalMin === 1440, '默认每日一次（1440 分钟），实测 ' + s0.json?.settings?.backupIntervalMin)
  check(s0.json?.settings?.backupKeepCount === 30, '默认保留 30 份，实测 ' + s0.json?.settings?.backupKeepCount)
  const restoreNoConfirm = await POST('/privhub/api/backup/restore', { token: admin, body: { point: 'abcdef1234', project: 'A项目' } })
  check(restoreNoConfirm.status === 400, '恢复缺二次确认 → 400，实测 ' + restoreNoConfirm.status)
  const gbStatus = await GET('/privhub/api/gitbackup/status', { token: admin })
  check(gbStatus.json?.maintenance?.active === false, '维护态默认关闭，状态可见')
  const damaged = (await import('../plugins/privhub-git-backup/src/index.ts')).isDamagedSnapshot({ damaged: true })
  check(damaged === true, '损坏快照判定函数可用（不入可恢复列表）')

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  process.exitCode = fail === 0 ? 0 : 1
} finally {
  try { child.kill('SIGTERM') } catch { /* 忽略 */ }
  await new Promise((r) => setTimeout(r, 500))
  try { child.kill('SIGKILL') } catch { /* 忽略 */ }
  rmSync(TEST_ROOT, { recursive: true, force: true })
}
