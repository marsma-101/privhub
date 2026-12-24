/**
 * issue#13 回归（蓝图 bp-3D §6.2 / §6.3）
 *
 * A. jobClose 必收口（行为测试，非源码 grep）：
 *    · G7 orchestrator：注入「前置抛错」→ 断言 jobClose 仍以 failed 收口；
 *      注入「jobClose 自身失败」→ 断言写 g7:job-close-failed 告警（不空吞）。
 *    · G20 migration：注入 jobClose 失败 → 断言写 g20:job-close-failed 告警；
 *      注入 jobOpen 失败 → 断言写 g20:job-open-failed 告警（不留孤儿）。
 * B. drain 超时 + 人工出口（真实 I4 数据路径，隔离实例 3205）：
 *    预置一个 48h 前的 running 任务 + 一个新鲜 running 任务 →
 *    /status/drain 断言 pending 只数新鲜、stale=1；对新鲜任务 close 得到 409（安全门禁），
 *    对僵尸 close 成功并以 failed 终态；非超管 403。
 *
 * 端口 3205（3190+，绝不碰 3180/3181）。本文件需 tsx 运行（import() 真身 .ts）。
 *   node --import tsx/esm tests/issue13-close-drain.mjs
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3205
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-issue13')
const DAY = 24 * 3600 * 1000

let pass = 0
let fail = 0
const failures = []
const okc = (cond, msg) => {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}

/* ==================== A. 进程内行为测试（fault injection） ==================== */
async function unitTests() {
  console.log('\n══ A. jobClose 收口行为测试（进程内真身 + 故障注入）══')
  /* 隔离：G20 MigrationEngine 构造期会读 data/migration-*.json，指向测试根，绝不碰生产数据根。 */
  process.env.PRIVHUB_DATA_ROOT = TESTROOT

  /* --- G7 orchestrator --- */
  const { StoreOpsOrchestrator } = await import('../plugins/privhub-svc-storage/src/storeops/orchestrator.ts')

  // 场景1：buildMirror 前置抛错 → finally 仍 jobClose(failed)
  {
    const calls = []
    const ledger = {
      entry: async (e) => { calls.push(['entry', e.action, e.detail]); return {} },
      jobOpen: async () => 'J-G7-A', jobAtom: async () => {},
      jobClose: async (id, st) => { calls.push(['close', id, st.status, st.error]); return true },
    }
    const deps = {
      ledger, eventBus: null,
      volumes: { defaultRoot: null, get: () => null, setDefault: async () => ({ ok: true }) },
      fileindex: { all: () => [], resolvePhysical: () => null },
    }
    const orch = new StoreOpsOrchestrator({}, () => deps)
    orch.buildMirror = async () => { throw new Error('注入：buildMirror 前置抛错') }
    const input = { actor: 'cc', mode: 'decrypt', targetVolumeId: null, setDefault: false, gapMs: 0 }
    await orch.executeBatch(deps, 'J-G7-A', [], input)
    const closed = calls.find((c) => c[0] === 'close')
    okc(!!closed && closed[2] === 'failed' && /批次异常/.test(closed[3] || ''),
      'G7：前置抛错仍 jobClose(failed)（收口在 finally，实测 ' + JSON.stringify(closed) + '）')
  }

  // 场景2：jobClose 自身失败 → 写 g7:job-close-failed 告警，不静默
  {
    const calls = []
    const ledger = {
      entry: async (e) => { calls.push(['entry', e.action, e.detail]); return {} },
      jobOpen: async () => 'J-G7-B', jobAtom: async () => {},
      jobClose: async () => { throw new Error('注入：jobClose 落盘失败') },
    }
    const deps = {
      ledger, eventBus: null,
      volumes: { defaultRoot: null, get: () => null, setDefault: async () => ({ ok: true }) },
      fileindex: { all: () => [], resolvePhysical: () => null },
    }
    const orch = new StoreOpsOrchestrator({}, () => deps)
    const input = { actor: 'cc', mode: 'decrypt', targetVolumeId: null, setDefault: false, gapMs: 0 }
    await orch.executeBatch(deps, 'J-G7-B', [], input)
    const alert = calls.find((c) => c[0] === 'entry' && c[1] === 'g7:job-close-failed')
    okc(!!alert && /jobClose 失败/.test(alert[2] || ''),
      'G7：jobClose 失败写 g7:job-close-failed 告警（不空吞，实测 ' + JSON.stringify(alert?.[1] ?? null) + '）')
  }

  /* --- G20 migration --- */
  const { MigrationEngine } = await import('../plugins/privhub-g20-migration/src/migration.ts')
  const tmpPool = join(TESTROOT, 'g20pool')
  mkdirSync(tmpPool, { recursive: true })
  const srcFile = join(tmpPool, 'src-sample.txt')
  writeFileSync(srcFile, 'g20 jobclose regression\n', 'utf8')

  const makeG20 = (jobOpenImpl, jobCloseImpl) => {
    const calls = []
    const ledger = {
      entry: async (e) => { calls.push(['entry', e.action, e.detail]); return {} },
      jobOpen: jobOpenImpl, jobAtom: async () => {},
      jobClose: jobCloseImpl,
    }
    const services = {
      fileindex: {
        api: {
          allocName: () => ({ ok: true, value: { physicalName: 'MTEST000001', candidate: 1, date: '20261221' } }),
          register: () => ({ ok: true, value: { snowflake_id: 'S-G20-1' } }),
        },
        all: () => [],
      },
      storage: { readBuffer: async () => Buffer.alloc(0), writeBuffer: async () => {} },
      crypto: { decryptAsync: async () => Buffer.alloc(0) },
      volumes: { poolDirOf: () => tmpPool },
      ledger,
    }
    const ctx = { reflect: { get: (k) => services[k] ?? null } }
    const engine = new MigrationEngine(ctx)
    engine.persist = async () => {} // 隔离：不写真实状态文件
    return { engine, calls }
  }
  const mkEntry = () => ({
    seq: 1, key: 'k1', sourcePath: srcFile, sourceName: 'src-sample.txt', classes: [],
    size: 22, sourceMd5: 'x', project: '公共', logicalPath: 'src-sample.txt',
    status: 'pending', retries: 0, createdAt: Date.now(), updatedAt: Date.now(),
    physicalName: 'MTEST000001',
  })

  // 场景3：G20 jobClose 失败 → 告警
  {
    const { engine, calls } = makeG20(
      async () => 'J-G20-A',
      async () => { throw new Error('注入：G20 jobClose 失败') },
    )
    const e = mkEntry()
    // migrateEntry 是私有方法，运行时可按属性调用（TS private 仅编译期约束）
    await engine.migrateEntry(e, 'cc')
    const alert = calls.find((c) => c[0] === 'entry' && c[1] === 'g20:job-close-failed')
    okc(!!alert && /jobClose 失败/.test(alert[2] || ''),
      'G20：jobClose 失败写 g20:job-close-failed 告警（不空吞，实测 ' + JSON.stringify(alert?.[1] ?? null) + '）')
  }

  // 场景4：G20 jobOpen 失败 → 告警（不留孤儿）
  {
    const { engine, calls } = makeG20(
      async () => { throw new Error('注入：G20 jobOpen 失败') },
      async () => true,
    )
    const e = mkEntry()
    await engine.migrateEntry?.(e, 'cc')
    const alert = calls.find((c) => c[0] === 'entry' && c[1] === 'g20:job-open-failed')
    okc(!!alert && /jobOpen 失败/.test(alert[2] || ''),
      'G20：jobOpen 失败写 g20:job-open-failed 告警（不留孤儿，实测 ' + JSON.stringify(alert?.[1] ?? null) + '）')
  }

  /* --- 阿测①（2026-12-23）：3 处其它账本调用点 jobClose 失败不得空吞 --- */
  // 场景5：J2 privhub-files FileService.jobClose 失败 → 告警
  {
    const calls = []
    const ledger = {
      entry: async (e) => { calls.push(['entry', e.action, e.detail]); return {} },
      jobClose: async () => { throw new Error('注入：J2 jobClose 失败') },
    }
    const ctx = { reflect: { get: (k) => (k === 'ledger' ? ledger : undefined) } }
    const { FileService } = await import('../plugins/privhub-files/src/index.ts')
    const svc = new FileService(ctx)
    await svc.jobClose('J-J2-A', 'done')
    const alert = calls.find((c) => c[0] === 'entry' && c[1] === 'g1:job-close-failed')
    okc(!!alert && /g1:jobClose 失败/.test(alert[2] || ''),
      'J2：jobClose 失败写 g1:job-close-failed 告警（不空吞，实测 ' + JSON.stringify(alert?.[1] ?? null) + '）')
  }

  // 场景6：G1 privhub-files-explorer-v3 G1Orchestrator.jobClose 失败 → 告警
  {
    const calls = []
    const ledger = {
      entry: async (e) => { calls.push(['entry', e.action, e.detail]); return {} },
      jobClose: async () => { throw new Error('注入：G1 jobClose 失败') },
    }
    const { G1Orchestrator } = await import('../plugins/privhub-files-explorer-v3/src/index.ts')
    const orch = new G1Orchestrator({}, undefined, undefined, ledger, undefined)
    await orch.jobClose('J-G1-A', 'done')
    const alert = calls.find((c) => c[0] === 'entry' && c[1] === 'g1:job-close-failed')
    okc(!!alert && /g1:jobClose 失败/.test(alert[2] || ''),
      'G1：jobClose 失败写 g1:job-close-failed 告警（不空吞，实测 ' + JSON.stringify(alert?.[1] ?? null) + '）')
  }

  // 场景7：G8 privhub-git-backup runBackup 正常/异常两条收口路径 jobClose 失败 → 告警
  {
    const savedFiles = process.env.PRIVHUB_DATA_FILES
    process.env.PRIVHUB_DATA_FILES = join(TESTROOT, 'g8files')
    mkdirSync(process.env.PRIVHUB_DATA_FILES, { recursive: true })
    const { runBackup } = await import('../plugins/privhub-git-backup/src/orchestrator.ts')
    /* 恢复 env：B 段会重建 TESTROOT 并起隔离服务，不能继承 g8files 这个一次性目录。 */
    if (savedFiles === undefined) delete process.env.PRIVHUB_DATA_FILES
    else process.env.PRIVHUB_DATA_FILES = savedFiles
    for (const mode of ['done', 'failed']) {
      const calls = []
      const ledger = {
        entry: async (e) => { calls.push(['entry', e.action, e.detail]); return {} },
        jobOpen: async () => 'J-G8-' + mode,
        jobAtom: async () => {},
        jobClose: async () => { throw new Error('注入：G8 jobClose 失败') },
      }
      const services = {
        ledger,
        storage: { readText: async () => { throw new Error('无设置文件') } },
        backup: mode === 'done'
          ? { snapshot: async () => ({ id: 'SNAP-1', project: '*' }), list: async () => [] }
          : { snapshot: async () => { throw new Error('注入：备份失败') }, list: async () => [] },
      }
      const ctx = { reflect: { get: (k) => services[k] ?? undefined }, logger: { error: () => {}, warn: () => {} } }
      await runBackup(ctx, { actor: 'cc', source: 'manual' })
      const alert = calls.find((c) => c[0] === 'entry' && c[1] === 'g8:job-close-failed')
      okc(!!alert && /g8:jobClose 失败/.test(alert[2] || ''),
        'G8（' + mode + '）：jobClose 失败写 g8:job-close-failed 告警（不空吞，实测 ' + JSON.stringify(alert?.[1] ?? null) + '）')
    }
  }
}

/* ==================== B. HTTP 端到端（真实 I4 数据路径） ==================== */
process.env.PRIVHUB_TEST_BASE = BASE
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let child = null
function startServer() {
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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

async function main() {
  console.log('══ issue#13 回归：收口 + drain 超时 ══')

  await unitTests()

  /* --- 造隔离根 + 预置 I4 jobs.jsonl（明文 JSONL，账本读侧兼容） --- */
  rmSync(TESTROOT, { recursive: true, force: true })
  mkdirSync(join(TESTROOT, 'data', 'ledger'), { recursive: true })
  mkdirSync(join(TESTROOT, 'data-files', '公共'), { recursive: true })
  const { symlinkSync } = await import('node:fs')
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
  }
  const now = Date.now()
  const jobsFile = join(TESTROOT, 'data', 'ledger', 'jobs.jsonl')
  const seed = [
    { id: 'jOld1', at: now - 48 * DAY, kind: 'job-open', jobId: 'J-ZOMBIE-OLD', actor: 'admin', action: 'g7:move', target: '老库' },
    { id: 'jFresh1', at: now - 60 * 1000, kind: 'job-open', jobId: 'J-FRESH-RUN', actor: 'admin', action: 'g7:move', target: '新任务' },
  ]
  writeFileSync(jobsFile, seed.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')

  console.log('\n══ B. drain 超时 + 人工出口（隔离实例 ' + PORT + '）══')
  startServer()
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return
  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  // 1. drain：新鲜任务计入 pending，僵尸单列 stale。
  //    系统启动可能自带 running 任务（如备份），故期望值从 /status/jobs 真实清单推导，不写死。
  const jobsBefore = await GET('/privhub/api/status/jobs?limit=200', { token: admin })
  const openJobs = (jobsBefore.json?.jobs || []).filter((j) => j.status === 'running')
  const expectStale = openJobs.filter((j) => now - Number(j.openedAt) > DAY).length
  const expectFresh = openJobs.length - expectStale
  const d1 = await GET('/privhub/api/status/drain', { token: admin })
  okc(d1.status === 200 && d1.json?.ok, 'GET /status/drain 200')
  okc(d1.json?.pending === expectFresh && d1.json?.drained === (expectFresh === 0),
    'drain：pending 只数新鲜任务=' + expectFresh + '（僵尸不计入），drained=' + (expectFresh === 0) + '（实测 pending=' + d1.json?.pending + '）')
  okc(d1.json?.stale === expectStale && expectStale >= 1 && (d1.json?.staleJobs || []).some((j) => j.jobId === 'J-ZOMBIE-OLD'),
    'drain：stale=' + expectStale + ' 且列出 J-ZOMBIE-OLD（实测 stale=' + d1.json?.stale + '）')
  okc(d1.json?.thresholdsMs === DAY, 'drain：回带超时阈值 24h（实测 ' + d1.json?.thresholdsMs + '）')

  // 2. 安全门禁：新鲜任务不许 close
  const badClose = await POST('/privhub/api/status/close', { token: admin, body: { job_id: 'J-FRESH-RUN', reason: '测试' } })
  okc(badClose.status === 409 && badClose.json?.ok === false,
    'close：新鲜任务被拒 409（不裸放行，实测 ' + badClose.status + '）')

  // 3. 人工收口僵尸 → 200 + failed 终态
  const goodClose = await POST('/privhub/api/status/close', { token: admin, body: { job_id: 'J-ZOMBIE-OLD', reason: 'cc 回归收口' } })
  okc(goodClose.status === 200 && goodClose.json?.ok === true && goodClose.json?.status === 'failed',
    'close：僵尸任务收口成功且 status=failed（实测 ' + goodClose.status + '）')
  const prog = await GET('/privhub/api/status/progress?job_id=J-ZOMBIE-OLD', { token: admin })
  okc(prog.json?.progress?.status === 'failed', 'progress：僵尸任务终态 failed（实测 ' + prog.json?.progress?.status + '）')

  // 4. 再次 close → 409（已终态）
  const again = await POST('/privhub/api/status/close', { token: admin, body: { job_id: 'J-ZOMBIE-OLD' } })
  okc(again.status === 409, 'close：已终态任务重复收口被拒 409（实测 ' + again.status + '）')

  // 5. drain 复验：僵尸归零（stale 从 expectStale 降 0），新鲜任务不受影响
  const d2 = await GET('/privhub/api/status/drain', { token: admin })
  const jobsAfter = await GET('/privhub/api/status/jobs?limit=200', { token: admin })
  const freshAfter = (jobsAfter.json?.jobs || []).filter((j) => j.status === 'running' && now - Number(j.openedAt) <= DAY)
  okc(d2.json?.stale === 0 && d2.json?.pending === freshAfter.length
    && freshAfter.length >= expectFresh && freshAfter.some((j) => j.jobId === 'J-FRESH-RUN'),
    'drain：收口后 stale=0、新鲜 pending 仍≥' + expectFresh + ' 且与实时 running 一致（实测 stale=' + d2.json?.stale + ' pending=' + d2.json?.pending + '）')

  // 6. 非超管 403
  const anonClose = await POST('/privhub/api/status/close', { body: { job_id: 'J-ZOMBIE-OLD' } })
  okc(anonClose.status === 401 || anonClose.status === 403, 'close：未登录被拒（实测 ' + anonClose.status + '）')
}

/** Windows junction 在进程退出瞬间可能短暂占用，重试清理（与其他自包含套件同款处理）。 */
function cleanupRoot() {
  for (let i = 0; i < 8; i++) {
    try { rmSync(TESTROOT, { recursive: true, force: true }); return } catch {
      // 释放 symlink 句柄需要一点时间
      const end = Date.now() + 250
      while (Date.now() < end) { /* busy wait，避免引入异步依赖 */ }
    }
  }
  try { rmSync(TESTROOT, { recursive: true, force: true }) } catch { /* 放弃：临时目录不影响产品代码 */ }
}

main().catch((e) => { console.error(e); fail++ }).finally(async () => {
  try { await stopServer() } catch { /* ignore */ }
  cleanupRoot()
  console.log(`\n${'='.repeat(60)}`)
  console.log(`  issue13 收口 + drain 回归：${pass} 通过 / ${fail} 失败`)
  for (const f of failures) console.log('  ❌ ' + f)
  console.log('='.repeat(60))
  process.exit(fail === 0 ? 0 : 1)
})
