/**
 * R2 回归：jobOpen 必须配 jobClose —— 任务终态原子落定，无残留 running。
 *
 * 覆盖 3.8.3 欠账 R2 修复的两处六个入口：
 *   · privhub-files       create / save
 *   · explorer-v3         g1:upload(create) / g1:save(路由) / g1:delete / g1:chunk-upload
 * 本套件走 HTTP 实测 create/save/delete 与"故意失败"，用 /status/jobs 的
 * incomplete 清单（来源 I4.listIncomplete）断言 job 已 close，不留 running。
 *
 * 自包含：起 3199 端口隔离实例（3190+，不碰 3180/3181 真数据）。
 *   node tests/job-close.mjs
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3199
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-jobclose')

process.env.PRIVHUB_TEST_BASE = BASE
const { GET, POST, req, waitForServer, loginOk } = await import('./lib.mjs')

let pass = 0
let fail = 0
const failures = []
function okc(cond, msg) {
  if (cond) { pass++ } else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}

/* ---- 隔离数据根 ---- */
rmSync(TESTROOT, { recursive: true, force: true })
const DATA_FILES = join(TESTROOT, 'data-files')
mkdirSync(join(DATA_FILES, 'J2收口测试'), { recursive: true })
for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  rmSync(join(TESTROOT, d), { force: true })
  const { symlinkSync } = await import('node:fs')
  symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let child = null
function startServer() {
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', () => {})
  child.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d))
}
async function stopServer() {
  const c = child
  child = null
  if (!c) return
  const done = new Promise((r) => c.once('exit', r))
  c.kill()
  await Promise.race([done, sleep(3000)])
  if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
}

/** 未完成任务清单（本测试的核心信号：jobOpen 未 jobClose 会永久留在这里）。 */
async function incomplete(admin) {
  const r = await GET('/privhub/api/status/jobs?limit=200', { token: admin })
  if (!r.json?.ok) return null
  return r.json
}
function notRunning(st, action, msg) {
  const hits = (st?.jobs ?? []).filter((j) => j.action === action)
  okc(hits.length === 0, msg + '（在途 ' + action + ' 数 ' + hits.length + '）')
}

console.log(`── 运行时（隔离实例 ${PORT}）──`)
startServer()

async function main() {
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return
  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  const base = await incomplete(admin)
  okc(base !== null, '起始能读未完成任务清单（基线 incomplete=' + String(base?.incomplete) + '）')
  /* 基线里可能有系统自带任务（如 backup:run 定时备份）——它们不在 R2 缺陷面上，
   * 断言只针对本次修复的六个 action，用"相对基线不新增"判定，不要求全局为 0。 */
  const R2_ACTIONS = ['g1:upload', 'file:create', 'g1:save', 'file:save', 'g1:delete', 'g1:chunk-upload']
  const r2running = (st) => (st?.jobs ?? []).filter((j) => R2_ACTIONS.includes(j.action) && j.status === 'running')

  /* ---- 1. g1 上传成功（J2.create + g1.create 两处 job 都须收口）---- */
  console.log('\n── g1 上传成功 → job 收口 ──')
  const q = new URLSearchParams({ project: 'J2收口测试', path: '', name: 'r2-sample.md' })
  const up = await req('POST', '/privhub/api/g1/upload?' + q.toString(), {
    token: admin, raw: Buffer.from('# R2 样本\n', 'utf8'), headers: { 'content-type': 'application/octet-stream' },
  })
  okc(up.status === 200 && up.json?.ok && !!up.json?.value?.snowflake_id,
    'g1 上传成功（status=' + up.status + '，id=' + String(up.json?.value?.snowflake_id ?? '') + '）')
  const id = up.json?.value?.snowflake_id
  let st = await incomplete(admin)
  notRunning(st, 'g1:upload', 'g1 上传后 g1:upload 已收口')
  notRunning(st, 'file:create', 'g1 上传后 file:create 已收口')

  /* ---- 2. g1 保存成功（J2.save + g1/save 路由两处 job 都须收口）---- */
  console.log('\n── g1 保存成功 → job 收口 ──')
  const sq = new URLSearchParams({ project: 'J2收口测试', id: String(id) })
  const sv = await req('POST', '/privhub/api/g1/save?' + sq.toString(), {
    token: admin, raw: Buffer.from('# R2 样本（已改）\n', 'utf8'), headers: { 'content-type': 'application/octet-stream' },
  })
  okc(sv.status === 200 && sv.json?.ok, 'g1 保存成功（status=' + sv.status + '）')
  st = await incomplete(admin)
  notRunning(st, 'g1:save', 'g1 保存后 g1:save 已收口')
  notRunning(st, 'file:save', 'g1 保存后 file:save 已收口')

  /* ---- 3. 故意失败：保存带过期 expectedUpdatedAt → 423（失败分支也须收口）---- */
  console.log('\n── 保存失败路径 → job 以 failed 收口 ──')
  const badq = new URLSearchParams({ project: 'J2收口测试', id: String(id), expectedUpdatedAt: '1' })
  const bad = await req('POST', '/privhub/api/g1/save?' + badq.toString(), {
    token: admin, raw: Buffer.from('# 不该落盘\n', 'utf8'), headers: { 'content-type': 'application/octet-stream' },
  })
  okc(bad.status === 423 || bad.json?.ok === false, '过期乐观锁保存被拒（status=' + bad.status + '）')
  st = await incomplete(admin)
  notRunning(st, 'g1:save', '失败保存的 g1:save 也以 failed 收口（不留 running）')
  notRunning(st, 'file:save', '失败保存的 file:save 也以 failed 收口（不留 running）')

  /* ---- 4. g1 删除成功（g1.delete 一处 job 收口）---- */
  console.log('\n── g1 删除成功 → job 收口 ──')
  const del = await req('POST', '/privhub/api/g1/delete', { token: admin, body: { id: String(id), project: 'J2收口测试', path: '' } })
  okc(del.json?.ok === true, 'g1 删除成功（status=' + del.status + '，' + del.text.slice(0, 100) + '）')
  st = await incomplete(admin)
  notRunning(st, 'g1:delete', 'g1 删除后 g1:delete 已收口')

  /* ---- 5. 总未完成数回到基线（没有任何残留 running）---- */
  st = await incomplete(admin)
  const left = r2running(st)
  okc(left.length === 0, '全程结束六个目标 action 无残留 running（实测 ' + left.length + '）'
    + (left.length ? '；残留：' + JSON.stringify(left.map((j) => ({ action: j.action, target: j.target }))) : ''))
}

main().catch((e) => { console.error(e); fail++ }).finally(async () => {
  try { await stopServer() } catch { /* ignore */ }
  rmSync(TESTROOT, { recursive: true, force: true })
  console.log(`\n${'='.repeat(56)}`)
  console.log(`  job 收口回归（R2）：${pass} 通过 / ${fail} 失败`)
  for (const f of failures) console.log('  ❌ ' + f)
  console.log('='.repeat(56))
  process.exit(fail === 0 ? 0 : 1)
})
