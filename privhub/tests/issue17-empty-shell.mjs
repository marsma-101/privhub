/**
 * issue#17 回归（蓝图 bp-3D §6.2/§6.3、bp-ops §七）
 *
 * A. 进程内真身（故障注入）：
 *    · backup 引擎未就绪 → 不开 jobOpen，不产生 0 原子空壳，写 engine-not-ready 告警；
 *    · runBackup 必写首条 engine-ready 原子并在 finally 收口；
 *    · reconcileOrphanBackupJobs 只收口「>5 分钟 + backup:run + total=0 + atoms=[]」，
 *      宽限期内、已有原子、其它 action 一律不动。
 * B. HTTP 端到端（隔离实例 3208，PRIVHUB_STANDBY=1 冻结激活兜底，专测 drain/close 门禁）：
 *    · /status/drain 与 /update/drain 均不把 0 原子空壳计入 pending；
 *    · /status/close 允许 sys_admin 在 24h 前收口空壳，宽限期内/健康在途任务仍 409，鉴权不回退；
 *    · 24h 僵尸原路径保留。
 * C. 真实激活兜底（隔离实例 3209）：启动激活自动收口历史空壳，健康任务不动。
 *
 * 端口 3208/3209（3190+，硬禁 3180/3181/3301/3302）。需 tsx 运行：
 *   node --import tsx/esm tests/issue17-empty-shell.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT_A = 3208
const PORT_B = 3208 // 复用 3208（B 在 A 停止后启动；lib.mjs 的 BASE 固定指向 3208）
const CONTROL_PORT = 3299 // 桩控制层端口（3299 ≠ 3301/3302/3180/3181）
const BASE_A = `http://127.0.0.1:${PORT_A}`
const TESTROOT = join(HERE, '.testroot-issue17')
const STANDBY_ROOT = join(TESTROOT, 'standby')
const ACTIVE_ROOT = join(TESTROOT, 'active')
const MIN = 60 * 1000
const DAY = 24 * 3600 * 1000

let pass = 0
let fail = 0
const failures = []
const okc = (cond, msg) => {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}

function makeRoot(root) {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'data', 'ledger'), { recursive: true })
  mkdirSync(join(root, 'data-files', '公共'), { recursive: true })
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    symlinkSync(join(ROOT, d), join(root, d), 'junction')
  }
}
function seedLedger(root, jobs, atoms = []) {
  const dir = join(root, 'data', 'ledger')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'jobs.jsonl'), jobs.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'atoms.jsonl'), atoms.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
}
const jobOpen = (id, at, action, actor = 'system') =>
  ({ id: 'j-' + id, at, kind: 'job-open', jobId: id, actor, action, target: '*' })
const atom = (jobId, at, id = 'a-' + jobId) =>
  ({ id, at, kind: 'atom', jobId, action: 'backup:engine-ready', status: 'ok' })

/* ==================== A. 进程内真身（故障注入） ==================== */
async function unitTests() {
  console.log('\n══ A. G8 编排与空壳收口（进程内真身 + 故障注入）══')
  process.env.PRIVHUB_DATA_ROOT = TESTROOT
  process.env.PRIVHUB_DATA_FILES = join(TESTROOT, 'g8files')
  mkdirSync(join(TESTROOT, 'g8files'), { recursive: true })
  const { runBackup, reconcileOrphanBackupJobs, EMPTY_SHELL_GRACE_MS } =
    await import('../plugins/privhub-git-backup/src/orchestrator.ts')
  okc(EMPTY_SHELL_GRACE_MS === 5 * 60 * 1000, '空壳宽限期=5 分钟（实测 ' + EMPTY_SHELL_GRACE_MS + 'ms）')

  // A1：引擎未就绪 → 不开 jobOpen，留告警
  {
    const calls = []
    const ledger = {
      entry: async (e) => { calls.push(['entry', e.action, e.detail]); return {} },
      jobOpen: async () => { calls.push(['open']); return 'J-UNREADY' },
      jobAtom: async () => {},
      jobClose: async () => { calls.push(['close']); return true },
    }
    const ctx = { reflect: { get: (k) => (k === 'ledger' ? ledger : undefined) }, logger: { error: () => {}, warn: () => {} } }
    const r = await runBackup(ctx, { actor: 'system', source: 'auto' })
    okc(r.ok === false && !r.jobId && !calls.some((c) => c[0] === 'open') && !calls.some((c) => c[0] === 'close'),
      '引擎未就绪：不开 jobOpen、不留 running 空壳（实测 ' + JSON.stringify(r.error) + '）')
    okc(calls.some((c) => c[0] === 'entry' && c[1] === 'backup:engine-not-ready'),
      '引擎未就绪：写 backup:engine-not-ready 告警（实测 ' + JSON.stringify(calls) + '）')
  }

  // A2：ready()=false 的 BackupService → 同样不开总记录
  {
    let opened = false
    const ledger = {
      entry: async () => {}, jobOpen: async () => { opened = true; return 'J-NOGIT' },
      jobAtom: async () => {}, jobClose: async () => true,
    }
    const ctx = { reflect: { get: (k) => k === 'ledger' ? ledger : (k === 'backup' ? { ready: async () => false, snapshot: async () => null, list: async () => [] } : undefined) }, logger: {} }
    const r = await runBackup(ctx, { actor: 'system' })
    okc(!opened && r.ok === false && /git 不可用/.test(r.error || ''),
      'git 不可用：就绪闸门拦在 jobOpen 之前（实测 ' + String(r.error) + '）')
  }

  // A3：正常/失败路径必写首条原子并收口
  {
    const writes = []
    const ledger = {
      entry: async () => {},
      jobOpen: async () => 'J-G8-17',
      jobAtom: async (_id, a) => { writes.push(a.action) },
      jobClose: async (_id, st) => { writes.push('close:' + st.status); return true },
    }
    const ctx = {
      reflect: { get: (k) => k === 'ledger' ? ledger : (k === 'backup' ? { snapshot: async () => { throw new Error('注入：快照失败') }, list: async () => [] } : undefined) },
      logger: { error: () => {}, warn: () => {} },
    }
    const r = await runBackup(ctx, { actor: 'system' })
    okc(writes[0] === 'backup:engine-ready' && writes.includes('close:failed') && r.ok === false,
      '失败路径：首条原子 backup:engine-ready + 终态收口（实测 ' + JSON.stringify(writes) + '）')
  }

  // A4：激活兜底只收口 >5 分钟且 0 原子的 backup:run
  {
    const now = Date.now()
    const jobs = [
      { jobId: 'J-OLD-SHELL', openedAt: now - 20 * MIN, action: 'backup:run' },
      { jobId: 'J-GRACE-SHELL', openedAt: now - 1 * MIN, action: 'backup:run' },
      { jobId: 'J-HEALTHY-BAK', openedAt: now - 20 * MIN, action: 'backup:run' },
      { jobId: 'J-OTHER-ZERO', openedAt: now - 20 * MIN, action: 'g7:move' },
    ]
    const progress = {
      'J-OLD-SHELL': { status: 'running', total: 0, atoms: [] },
      'J-GRACE-SHELL': { status: 'running', total: 0, atoms: [] },
      'J-HEALTHY-BAK': { status: 'running', total: 2, atoms: [{}, {}] },
      'J-OTHER-ZERO': { status: 'running', total: 0, atoms: [] },
    }
    const closed = []
    const entries = []
    const ledger = {
      listIncomplete: async () => jobs,
      progress: async (id) => progress[id] ?? null,
      jobClose: async (id, st) => { closed.push([id, st.status, st.error]); return true },
      entry: async (e) => { entries.push(e.action); return {} },
    }
    const ctx = { reflect: { get: (k) => (k === 'ledger' ? ledger : undefined) }, logger: { error: () => {} } }
    const n = await reconcileOrphanBackupJobs(ctx)
    okc(n === 1 && closed.length === 1 && closed[0][0] === 'J-OLD-SHELL' && closed[0][1] === 'failed',
      '激活收口：仅 J-OLD-SHELL 收口为 failed（实测 ' + JSON.stringify(closed.map((c) => c[0])) + '）')
    okc(entries.includes('backup:orphan-closed'), '激活收口：写 backup:orphan-closed 审计留痕')
  }
}

/* ==================== B/C. HTTP 端到端 ==================== */
process.env.PRIVHUB_TEST_BASE = BASE_A
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await sleep(200)
  }
  return null
}
/** 最小控制层读桩：仅回 /control/status=ready，让 /update/drain 走真实 drainState()。 */
function startControlStub() {
  const s = createServer((req, res) => {
    const body = JSON.stringify({ ok: true, deployment: 'ready', active: { slot: 'blue', version: '3.8.15' } })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  return new Promise((resolve) => s.listen(CONTROL_PORT, '127.0.0.1', () => resolve(s)))
}
function startServer(root, port, standby = false, managed = false) {
  const env = {
    ...process.env,
    PRIVHUB_ROOT: root,
    PRIVHUB_TEST_ROOT: root,
    PRIVHUB_DATA_ROOT: root,
    PRIVHUB_DATA_FILES: join(root, 'data-files'),
  }
  if (standby) env.PRIVHUB_STANDBY = '1'
  else delete env.PRIVHUB_STANDBY
  if (managed) {
    env.PRIVHUB_CONTROL_TOKEN = 'issue17-stub-token-1234567890'
    env.PRIVHUB_CONTROL_PORT = String(CONTROL_PORT)
  } else {
    delete env.PRIVHUB_CONTROL_TOKEN
    delete env.PRIVHUB_CONTROL_PORT
  }
  const child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(port)], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d))
  return child
}
async function stopServer(child) {
  if (!child) return
  const done = new Promise((r) => child.once('exit', r))
  child.kill()
  await Promise.race([done, sleep(3000)])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

function cleanupRoot() {
  for (let i = 0; i < 8; i++) {
    try { rmSync(TESTROOT, { recursive: true, force: true }); return } catch {
      const end = Date.now() + 250
      while (Date.now() < end) { /* 等 junction 句柄释放 */ }
    }
  }
  try { rmSync(TESTROOT, { recursive: true, force: true }) } catch { /* 不影响产品代码 */ }
}

async function main() {
  console.log('══ issue#17 回归：0 原子空壳 / drain / close ══')
  await unitTests()

  /* ---- B. 待命槽冻结激活：专测 drain 与 close 门禁 ---- */
  makeRoot(STANDBY_ROOT)
  const now = Date.now()
  seedLedger(STANDBY_ROOT, [
    jobOpen('J-ISSUE17-SHELL', now - 20 * MIN, 'backup:run', 'system'),        // >5min 0 原子空壳
    jobOpen('J-ISSUE17-GRACE', now - 1 * MIN, 'backup:run', 'system'),         // 宽限期内 0 原子
    jobOpen('J-ISSUE17-HEALTHY', now - 2 * MIN, 'g7:move', 'admin'),           // 有原子的健康任务
    jobOpen('J-ISSUE17-STALE', now - 48 * 3600 * 1000, 'g7:move', 'admin'),    // >24h 僵尸
  ], [atom('J-ISSUE17-HEALTHY', now - 2 * MIN)])

  console.log('\n══ B. drain / close 门禁（隔离实例 ' + PORT_A + '，standby）══')
  let childA = null
  let control = null
  try {
    control = await startControlStub()
    childA = startServer(STANDBY_ROOT, PORT_A, true, true)
    const alive = await waitForServer(60000)
    okc(alive, '隔离实例 A 起得来')
    if (!alive) return
    const admin = await loginOk('admin', 'admin123')
    okc(!!admin, 'admin 登录')
    const headers = { token: admin }

    const d1 = await GET('/privhub/api/status/drain', headers)
    const ids = (d1.json?.emptyShells || []).map((x) => x.jobId)
    okc(d1.status === 200 && d1.json?.drained === false && d1.json?.pending === 2,
      'status/drain：空壳不阻塞，pending=2（宽限期内备份 + 健康 g7:move；实测 ' + d1.json?.pending + '）')
    okc(ids.includes('J-ISSUE17-SHELL') && !ids.includes('J-ISSUE17-GRACE'),
      'status/drain：emptyShells 只列 J-ISSUE17-SHELL（实测 ' + JSON.stringify(ids) + '）')
    okc(d1.json?.stale === 1 && d1.json?.thresholdsMs === DAY,
      'status/drain：24h 僵尸口径不变（stale=' + d1.json?.stale + '）')

    const ud1 = await GET('/privhub/api/update/drain', headers)
    const uids = (ud1.json?.emptyShells || []).map((x) => x.jobId)
    okc(ud1.status === 200 && ud1.json?.drained === false && ud1.json?.pending === 2 && uids.includes('J-ISSUE17-SHELL'),
      'update/drain：蓝绿切换排空同样不把空壳算 pending（实测 pending=' + ud1.json?.pending + '）')

    const closeShell = await POST('/privhub/api/status/close', { ...headers, body: { job_id: 'J-ISSUE17-SHELL', reason: 'issue17 回归' } })
    okc(closeShell.status === 200 && closeShell.json?.ok === true && closeShell.json?.status === 'failed' && closeShell.json?.emptyShell === true,
      'close：24h 前可手动收口 0 原子空壳（实测 ' + closeShell.status + '）')
    const progShell = await GET('/privhub/api/status/progress?job_id=J-ISSUE17-SHELL', headers)
    okc(progShell.json?.progress?.status === 'failed' && /0 原子空跑任务/.test(progShell.json?.progress?.error || ''),
      'progress：空壳终态 failed 且错误原因可读（实测 ' + progShell.json?.progress?.status + '）')

    const closeGrace = await POST('/privhub/api/status/close', { ...headers, body: { job_id: 'J-ISSUE17-GRACE' } })
    okc(closeGrace.status === 409 && /拒绝收口健康在途任务/.test(closeGrace.json?.error || ''),
      'close：宽限期内刚开的备份仍 409（健康在途保护，实测 ' + closeGrace.status + '）')
    const closeHealthy = await POST('/privhub/api/status/close', { ...headers, body: { job_id: 'J-ISSUE17-HEALTHY' } })
    okc(closeHealthy.status === 409, 'close：有原子的健康在途任务仍 409（实测 ' + closeHealthy.status + '）')
    const closeStale = await POST('/privhub/api/status/close', { ...headers, body: { job_id: 'J-ISSUE17-STALE', reason: '24h 僵尸' } })
    okc(closeStale.status === 200 && closeStale.json?.emptyShell === false,
      'close：既有 >24h 僵尸收口路径保留（实测 ' + closeStale.status + '）')
    const anon = await POST('/privhub/api/status/close', { body: { job_id: 'J-ISSUE17-GRACE' } })
    okc(anon.status === 401 || anon.status === 403, 'close：鉴权门禁不回退（未登录 ' + anon.status + '）')

    const d2 = await GET('/privhub/api/status/drain', headers)
    const ud2 = await GET('/privhub/api/update/drain', headers)
    okc(d2.json?.drained === false && d2.json?.pending === 2 && d2.json?.stale === 0 && (d2.json?.emptyShellCount ?? 0) === 0,
      '收口后空壳归零，宽限期内与健康在途任务仍挡 drain（实测 ' + JSON.stringify({ drained: d2.json?.drained, pending: d2.json?.pending, stale: d2.json?.stale }) + '）')
    okc(ud2.json?.drained === false && ud2.json?.pending === 2 && ud2.json?.stale === 0 && (ud2.json?.emptyShells || []).length === 0,
      '收口后 update/drain 空壳归零、健康门禁不回退（实测 pending=' + ud2.json?.pending + '）')
  } finally {
    await stopServer(childA)
    if (control) await new Promise((r) => control.close(r))
  }

  /* ---- C. 正常激活：启动自动收口历史空壳 ---- */
  makeRoot(ACTIVE_ROOT)
  seedLedger(ACTIVE_ROOT, [
    jobOpen('J-ISSUE17-RECON', now - 20 * MIN, 'backup:run', 'system'),
    jobOpen('J-ISSUE17-RECON-OK', now - 20 * MIN, 'backup:run', 'system'),
  ], [atom('J-ISSUE17-RECON-OK', now - 20 * MIN)])
  console.log('\n══ C. 激活兜底自动收口（隔离实例 ' + PORT_B + '）══')
  let childB = null
  try {
    childB = startServer(ACTIVE_ROOT, PORT_B, false)
    const alive = await waitForServer(60000)
    okc(alive, '隔离实例 B 起得来')
    if (!alive) return
    const admin = await loginOk('admin', 'admin123')
    okc(!!admin, 'admin 登录（实例 B）')
    const headers = { token: admin }
    const p1 = await until(async () => {
      const r = await GET('/privhub/api/status/progress?job_id=J-ISSUE17-RECON', headers)
      return r.json?.progress?.status === 'failed' ? r : null
    })
    okc(!!p1 && /0 原子空跑/.test(p1.json?.progress?.error || ''),
      '启动激活：历史 0 原子空壳自动收口为 failed（实测 ' + (p1?.json?.progress?.status ?? 'running') + '）')
    const p2 = await GET('/privhub/api/status/progress?job_id=J-ISSUE17-RECON-OK', headers)
    okc(p2.json?.progress?.status === 'running',
      '启动激活：已有原子的健康备份不被误收口（实测 ' + p2.json?.progress?.status + '）')
    const audit = await GET('/privhub/api/audit?limit=200', headers)
    const text = JSON.stringify(audit.json ?? {})
    okc(text.includes('backup:orphan-closed'), '启动激活：backup:orphan-closed 留痕可查')
  } finally { await stopServer(childB) }
}

main().catch((e) => { console.error(e); fail++ }).finally(() => {
  cleanupRoot()
  console.log(`\n${'='.repeat(60)}`)
  console.log(`  issue#17 0 原子空壳回归：${pass} 通过 / ${fail} 失败`)
  for (const f of failures) console.log('  ❌ ' + f)
  console.log('='.repeat(60))
  process.exit(fail === 0 ? 0 : 1)
})
