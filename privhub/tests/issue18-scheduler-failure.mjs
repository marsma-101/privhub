/**
 * issue#18 回归（backup:run 空壳僵尸 —— 每 60 分钟自动发起一次，挡 drain 无法切换）
 *
 * A. 进程内真身（故障注入）：
 *    · jobOpen / jobAtom / jobClose 失败一律记入 ledgerErrors，runBackup 不再假装 ok:true；
 *    · 失败告警 g8:job-open-failed / g8:job-atom-failed / g8:job-close-failed 留痕；
 *    · runBackup 不再提前推进 lastRunAt（由调度器按真实结果统一记账）；
 *    · 调度器：失败推进 lastRunAt 防 60s 风暴、退避、连续失败 3 次暂停 6h、暂停期不产新空壳、
 *      恢复成功后清零。
 * B. HTTP 端到端（隔离实例 3209，PRIVHUB_STANDBY=1）：
 *    · /backup/schedule 与 /gitbackup/status 暴露连续失败/暂停/最近失败/git 探测原因；
 *    · #17 的 drain/close 空壳豁免与前端可点收口不回退；失败任务可见。
 *
 * 端口 3209（3190+，硬禁 3180/3181/3301/3302）。需 tsx 运行：
 *   node --import tsx/esm tests/issue18-scheduler-failure.mjs
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync, existsSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3209
const BASE = `http://127.0.0.1:${PORT}`
process.env.PRIVHUB_TEST_BASE = BASE
const UNIT_ROOT = join(HERE, '.testroot-issue18-unit')
const HTTP_ROOT = join(HERE, '.testroot-issue18')
const MIN = 60 * 1000
const HOUR = 60 * MIN

let pass = 0
let fail = 0
const failures = []
const okc = (cond, msg) => {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readState = (root) => JSON.parse(readFileSync(join(root, 'data', 'git-backup', 'schedule-state.json'), 'utf8'))

function makeRoot(root) {
  for (let i = 0; i < 8; i++) {
    try { rmSync(root, { recursive: true, force: true }); break } catch { /* 等句柄释放 */ }
  }
  mkdirSync(join(root, 'data', 'ledger'), { recursive: true })
  mkdirSync(join(root, 'data', 'git-backup'), { recursive: true })
  mkdirSync(join(root, 'data-files', '公共'), { recursive: true })
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    symlinkSync(join(ROOT, d), join(root, d), 'junction')
  }
}

/* ==================== A. 进程内真身（故障注入） ==================== */
async function unitTests() {
  console.log('\n══ A. G8 记账失败面与调度器失败策略（进程内真身 + 可控时钟）══')
  process.env.PRIVHUB_DATA_ROOT = UNIT_ROOT
  process.env.PRIVHUB_DATA_FILES = join(UNIT_ROOT, 'data-files')
  writeFileSync(join(UNIT_ROOT, 'data', 'settings.json'), JSON.stringify({ backupIntervalMin: 60 }), 'utf8')
  const orch = await import('../plugins/privhub-git-backup/src/orchestrator.ts')
  const { runBackup, startScheduler, recordScheduleOutcome, MAX_CONSECUTIVE_FAILURES, FAILURE_BACKOFF_MS, FAILURE_PAUSE_MS } = orch
  okc(MAX_CONSECUTIVE_FAILURES === 3 && FAILURE_BACKOFF_MS === 10 * MIN && FAILURE_PAUSE_MS === 6 * HOUR,
    '失败策略常量：连续 3 次 / 退避 10 分钟 / 暂停 6 小时')

  const baseBackup = { snapshot: async () => ({ id: 'SNAP-OK', project: '*' }), list: async () => [] }
  const servicesOf = (ledger) => ({
    ledger,
    storage: { readText: async () => JSON.stringify({ backupIntervalMin: 60 }) },
    backup: baseBackup,
  })
  const ctxOf = (ledger) => ({ reflect: { get: (k) => servicesOf(ledger)[k] }, logger: { error: () => {}, warn: () => {} } })

  // A1：jobOpen 失败 → 不假装 ok:true + g8:job-open-failed 告警
  {
    const entries = []
    const ledger = {
      entry: async (e) => { entries.push(e.action); return {} },
      jobOpen: async () => { throw new Error('注入：jobOpen 落盘失败') },
      jobAtom: async () => {}, jobClose: async () => true,
    }
    const r = await runBackup(ctxOf(ledger), { actor: 'system' })
    okc(r.ok === false && /g8:jobOpen 失败/.test(r.error || ''),
      'jobOpen 失败：runBackup 返回 ok:false 且带原因（实测 ' + JSON.stringify(r.error) + '）')
    okc(entries.includes('g8:job-open-failed'), 'jobOpen 失败：写 g8:job-open-failed 告警')
  }

  // A2：jobAtom 失败 → 不假装 ok:true + g8:job-atom-failed 告警 + jobClose 仍收口
  {
    const entries = []
    const closes = []
    const ledger = {
      entry: async (e) => { entries.push(e.action); return {} },
      jobOpen: async () => 'J-18-ATOM',
      jobAtom: async () => { throw new Error('注入：jobAtom 落盘失败') },
      jobClose: async (_id, st) => { closes.push(st.status); return true },
    }
    const r = await runBackup(ctxOf(ledger), { actor: 'system' })
    okc(r.ok === false && /I4 账本写入失败/.test(r.error || '') && /g8:jobAtom 失败/.test(r.error || ''),
      'jobAtom 失败：runBackup 返回 ok:false 且带 I4 账本写入失败（实测 ' + JSON.stringify(r.error) + '）')
    okc(entries.includes('g8:job-atom-failed'), 'jobAtom 失败：写 g8:job-atom-failed 告警')
    okc(closes.includes('done'), 'jobAtom 失败：仍调用 jobClose(done) 收口，不留 running 空壳')
  }

  // A3：jobClose 失败（快照本身成功）→ 绝不 ok:true + g8:job-close-failed 告警
  {
    const entries = []
    const ledger = {
      entry: async (e) => { entries.push(e.action); return {} },
      jobOpen: async () => 'J-18-CLOSE',
      jobAtom: async () => {},
      jobClose: async () => { throw new Error('注入：jobClose 落盘失败') },
    }
    const r = await runBackup(ctxOf(ledger), { actor: 'system' })
    okc(r.ok === false && /g8:jobClose 失败/.test(r.error || ''),
      'jobClose 失败：快照成功也不假装 ok:true（实测 ' + JSON.stringify(r.error) + '）')
    okc(entries.includes('g8:job-close-failed'), 'jobClose 失败：写 g8:job-close-failed 告警（issue#13 不回退）')
  }

  // A4：引擎未就绪 → 不开 jobOpen，且 runBackup 不推进 lastRunAt
  {
    const stateFile = join(UNIT_ROOT, 'data', 'git-backup', 'schedule-state.json')
    rmSync(stateFile, { force: true })
    let opened = false
    const ledger = {
      entry: async () => {}, jobOpen: async () => { opened = true; return 'J-18-UNREADY' },
      jobAtom: async () => {}, jobClose: async () => true,
    }
    const ctx = {
      reflect: { get: (k) => (k === 'ledger' ? ledger : (k === 'storage' ? { readText: async () => '{}' } : undefined)) },
      logger: { error: () => {}, warn: () => {} },
    }
    const r = await runBackup(ctx, { actor: 'system' })
    okc(r.ok === false && !opened && !existsSync(stateFile),
      '引擎未就绪：不开 jobOpen、不写 schedule-state.json（lastRunAt 由调度器统一管）')
  }

  // A5：可控时钟驱动 startScheduler，实测 60s 风暴 / 3 次暂停 / 恢复清零
  {
    const realNow = Date.now
    const stateFile = join(UNIT_ROOT, 'data', 'git-backup', 'schedule-state.json')
    rmSync(stateFile, { force: true })
    let clock = 1798700000000
    Date.now = () => clock
    const logs = []
    let calls = 0
    let outcome = { ok: false, error: '注入：git 不可用' }
    const ctx = {
      reflect: { get: (k) => (k === 'storage' ? { readText: async () => JSON.stringify({ backupIntervalMin: 60 }) } : undefined) },
      logger: { error: (m) => logs.push(m), warn: () => {} },
    }
    const scheduler = startScheduler(ctx, {
      tick: async () => { calls++; return outcome },
    })
    try {
      scheduler.activate()
      for (let i = 0; i < 40 && !existsSync(stateFile); i++) await sleep(25)
      okc(existsSync(stateFile), '激活首轮失败：schedule-state.json 已落盘')
      let s = readState(UNIT_ROOT)
      okc(s.lastRunAt === clock && s.consecutiveFailures === 1 && s.pausedUntil === 0 && /git 不可用/.test(s.lastError),
        '首次失败：lastRunAt 推进到当前时刻、consecutiveFailures=1、未暂停（实测 ' + JSON.stringify(s) + '）')
      okc(s.backoffUntil === clock + FAILURE_BACKOFF_MS, '首次失败：退避截止=now+10 分钟')

      // 每 60 秒连续 tick 5 次：早退失败不退化为 60s 重试风暴
      for (let i = 0; i < 5; i++) { clock += MIN; await scheduler.tick() }
      okc(calls === 1, '60 秒巡检 5 次：早退失败没有退化成 60s 风暴（实测调用 ' + calls + ' 次）')

      // 每 60 分钟推进：第 2、3 次失败
      clock += HOUR; await scheduler.tick()
      clock += HOUR; await scheduler.tick()
      s = readState(UNIT_ROOT)
      const info = await scheduler.info()
      okc(calls === 3 && s.consecutiveFailures === 3 && s.pausedUntil === clock + FAILURE_PAUSE_MS && info.paused === true,
        '连续 3 次失败：自动暂停 6 小时、paused=true（实测 pausedUntil=' + info.pausedUntil + '）')
      okc(logs.some((m) => /连续 3 次自动备份失败/.test(m)), '连续失败暂停：结构化 error 日志可见')

      // 暂停期内每 60 分钟 tick 4 次：不再产新空壳
      for (let i = 0; i < 4; i++) { clock += HOUR; await scheduler.tick() }
      okc(calls === 3, '暂停期内 4 个 60 分钟刻度：不再发起新 backup:run（实测调用 ' + calls + ' 次）')

      // 暂停结束后恢复成功：清零失败计数与暂停态
      clock = s.pausedUntil + MIN
      outcome = { ok: true }
      await scheduler.tick()
      s = readState(UNIT_ROOT)
      okc(calls === 4 && s.consecutiveFailures === 0 && s.pausedUntil === 0 && s.lastError === '' && s.lastRunAt === clock,
        '暂停后恢复成功：失败计数/暂停/最近失败全部清零，lastRunAt 推进（实测 ' + JSON.stringify(s) + '）')
    } finally {
      Date.now = realNow
      scheduler.stop()
    }
  }

  // A6：recordScheduleOutcome 兼容旧 schedule-state.json（只有 lastRunAt）—— 用全新模块实例验证冷启动
  {
    const realNow = Date.now
    const stateFile = join(UNIT_ROOT, 'data', 'git-backup', 'schedule-state.json')
    writeFileSync(stateFile, JSON.stringify({ lastRunAt: 1 }), 'utf8')
    const fresh = await import('../plugins/privhub-git-backup/src/orchestrator.ts?issue18-cold')
    await fresh.recordScheduleOutcome({ logger: { error: () => {} } }, false, '注入：旧状态兼容')
    const s = readState(UNIT_ROOT)
    okc(s.lastRunAt > 0 && Math.abs(s.lastRunAt - realNow()) < 2000 && s.consecutiveFailures === 1 && s.pausedUntil === 0,
      '旧 schedule-state.json（仅 lastRunAt）平滑升级为完整失败状态（实测 ' + JSON.stringify(s) + '）')
    Date.now = realNow
  }
}

/* ==================== B. HTTP 端到端（隔离实例 3209） ==================== */
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')
function startServer() {
  const env = {
    ...process.env,
    PRIVHUB_ROOT: HTTP_ROOT,
    PRIVHUB_TEST_ROOT: HTTP_ROOT,
    PRIVHUB_DATA_ROOT: HTTP_ROOT,
    PRIVHUB_DATA_FILES: join(HTTP_ROOT, 'data-files'),
    PRIVHUB_STANDBY: '1',
  }
  delete env.PRIVHUB_TEST_BASE
  return spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: HTTP_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
}
async function stopServer(child) {
  if (!child) return
  const done = new Promise((r) => child.once('exit', r))
  child.kill()
  await Promise.race([done, sleep(3000)])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

async function httpTests() {
  console.log('\n══ B. /backup/schedule 与 /gitbackup/status 可观测 + #17 不回退（隔离 3209）══')
  makeRoot(HTTP_ROOT)
  const now = Date.now()
  const jobOpen = (id, at, action, actor = 'system') =>
    ({ id: 'j-' + id, at, kind: 'job-open', jobId: id, actor, action, target: '*' })
  writeFileSync(join(HTTP_ROOT, 'data', 'ledger', 'jobs.jsonl'), [
    jobOpen('J-ISSUE18-VERIFY-SHELL', now - 20 * MIN, 'backup:run', 'system'),
    jobOpen('J-ISSUE18-VERIFY-FAILED', now - 10 * MIN, 'backup:run', 'system'),
    { id: 'j-close-18', at: now - 9 * MIN, kind: 'job-close', jobId: 'J-ISSUE18-VERIFY-FAILED', status: 'failed', error: '注入：备份失败' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  writeFileSync(join(HTTP_ROOT, 'data', 'ledger', 'atoms.jsonl'), [
    { id: 'a-18', at: now - 9 * MIN, kind: 'atom', jobId: 'J-ISSUE18-VERIFY-FAILED', action: 'backup:snapshot', status: 'fail', error: '注入：快照失败' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  /* issue#18 小白 REVISE：g8:* 告警写入 audit.jsonl，供 /status/jobs 附加字段透出。 */
  writeFileSync(join(HTTP_ROOT, 'data', 'audit.jsonl'), [
    { id: 'e-g8-1', at: now - 9 * MIN, kind: 'entry', user: 'system', action: 'g8:job-close-failed', target: 'J-ISSUE18-VERIFY-FAILED', detail: 'g8:jobClose 失败（任务可能残留 running）: 注入：快照失败' },
    { id: 'e-g8-2', at: now - 8 * MIN, kind: 'entry', user: 'system', action: 'backup:engine-not-ready', target: '*', detail: 'g8:engine-not-ready 注入：git 不可用' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  writeFileSync(join(HTTP_ROOT, 'data', 'git-backup', 'schedule-state.json'), JSON.stringify({
    lastRunAt: now - 2 * HOUR,
    consecutiveFailures: 3,
    backoffUntil: now - HOUR,
    pausedUntil: now + 6 * HOUR,
    lastFailureAt: now - 2 * HOUR,
    lastError: '注入：git 不可用（#18 验收夹具）',
  }, null, 2), 'utf8')

  process.env.PRIVHUB_TEST_BASE = BASE
  let child = null
  try {
    child = startServer()
    okc(await waitForServer(40000), '隔离实例 3209 起得来')
    const admin = await loginOk('admin', 'admin123')
    const headers = { token: admin }
    okc(!!admin, 'admin 登录')

    const gs = await GET('/privhub/api/gitbackup/status', headers)
    okc(gs.json?.ok === true && gs.json?.gitAvailable === true && typeof gs.json?.gitProbeAt === 'number',
      'gitbackup/status：gitAvailable/gitProbeAt 可读（实测 ' + JSON.stringify({ gitAvailable: gs.json?.gitAvailable, gitProbeAt: gs.json?.gitProbeAt }) + '）')
    okc(gs.json?.consecutiveFailures === 3 && gs.json?.paused === true && gs.json?.pausedUntil > now && /git 不可用/.test(gs.json?.lastError || ''),
      'gitbackup/status：暴露连续失败/暂停/最近失败（与调度器同源）')

    const sc = await GET('/privhub/api/backup/schedule', headers)
    const sched = sc.json?.schedule
    okc(sc.json?.ok === true && sched?.consecutiveFailures === 3 && sched?.paused === true
      && sched?.nextRunAt === gs.json?.pausedUntil && sched?.intervalMin === 60 && sched?.keep === 30,
      'backup/schedule：新增失败与暂停字段可观测，既有字段 intervalMin/keep 不变（实测 ' + JSON.stringify(sched) + '）')
    okc((await GET('/privhub/api/backup/schedule')).status === 401, 'backup/schedule：未登录 401（鉴权不回退）')

    const d = await GET('/privhub/api/status/drain', headers)
    okc(d.json?.drained === true && d.json?.pending === 0 && (d.json?.emptyShells || []).some((x) => x.jobId === 'J-ISSUE18-VERIFY-SHELL'),
      'issue#17 不回退：0 原子空壳不阻塞 drain 且单列 emptyShells（实测 ' + JSON.stringify(d.json?.emptyShells?.map((x) => x.jobId)) + '）')
    okc(!/POST \/privhub\/api\/status\/close/.test(d.json?.hint || '') && /人工收口空跑/.test(d.json?.hint || '')
      && !/无未完成任务/.test(d.json?.hint || ''),
      '小白 REVISE：drain 提示条不再甩裸接口路径、不与卡片「1 未完成任务」矛盾（实测 ' + String(d.json?.hint) + '）')
    const sj = await GET('/privhub/api/status/jobs?limit=20', headers)
    okc((sj.json?.failedJobs || []).some((x) => x.jobId === 'J-ISSUE18-VERIFY-FAILED' && /注入：备份失败/.test(x.error || '')),
      '小白 REVISE：/status/jobs 透出已收口失败任务与中文原因（实测 ' + JSON.stringify((sj.json?.failedJobs || []).map((x) => x.jobId)) + '）')
    okc((sj.json?.alerts || []).some((x) => /^g8:/.test(x.action || '')) && (sj.json?.alerts || []).some((x) => x.action === 'backup:engine-not-ready'),
      '小白 REVISE：/status/jobs 透出 g8:* 告警与备份引擎告警（实测 ' + JSON.stringify((sj.json?.alerts || []).map((x) => x.action)) + '）')
    okc((sj.json?.jobs || []).length === 1 && (sj.json?.jobs || [])[0]?.jobId === 'J-ISSUE18-VERIFY-SHELL',
      '既有口径不回退：/status/jobs 的 jobs[] 仍只列未完成任务')
    const prog = await GET('/privhub/api/status/progress?job_id=J-ISSUE18-VERIFY-FAILED', headers)
    okc(prog.json?.progress?.status === 'failed' && prog.json?.progress?.failed === 1 && /注入：备份失败/.test(prog.json?.progress?.error || ''),
      '失败任务在状态看板进度接口可见（failed + fail 原子，不是空壳；实测 ' + JSON.stringify(prog.json?.progress?.status) + '）')
    const cl = await POST('/privhub/api/status/close', { token: admin, body: { job_id: 'J-ISSUE18-VERIFY-SHELL', reason: 'issue#18 HTTP 回归' } })
    okc(cl.status === 200 && cl.json?.emptyShell === true, 'issue#17 不回退：管理员可人工收口空壳（实测 ' + cl.status + '）')
    const d2 = await GET('/privhub/api/status/drain', headers)
    okc((d2.json?.emptyShells || []).length === 0, '收口后 emptyShells 归零')
  } finally { await stopServer(child) }
}

async function main() {
  makeRoot(UNIT_ROOT)
  await unitTests()
  await httpTests()
}

main().catch((e) => { console.error(e); fail++ }).finally(() => {
  for (const r of [UNIT_ROOT, HTTP_ROOT]) {
    for (let i = 0; i < 8; i++) { try { rmSync(r, { recursive: true, force: true }); break } catch { /* 等句柄释放 */ } }
  }
  console.log(`\n${'='.repeat(64)}`)
  console.log(`  issue#18 调度器失败策略回归：${pass} 通过 / ${fail} 失败`)
  for (const f of failures) console.log('  ❌ ' + f)
  console.log('='.repeat(64))
  process.exit(fail === 0 ? 0 : 1)
})
