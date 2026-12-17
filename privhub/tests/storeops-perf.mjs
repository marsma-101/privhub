/**
 * issue #7 回归：搬移运行中的主线程阻塞（worker_threads 加解密池）
 *
 * ## 这条断言钉的是什么
 *
 * 生产实测（issue #7）：decrypt 搬移运行中，主线程被同步 AES-256-GCM + md5 按住，
 * dashboard/overview 延迟从干净态 107-319ms 飙到 ~680ms，搬移启动首请求极端 25341ms。
 * 修复 = 把**批量路径**的 encrypt/decrypt/md5 挪进 worker_threads 小池（方案 A），
 * 主线程只等 Promise；普通用户 API 的小体量加解密仍走同步（不阻塞，零额外开销）。
 *
 * ## 断言原则（避免机器差异 flaky）
 *
 * 不断言绝对毫秒数（CI/慢机/快机会差 10 倍）。用**相对比值**：
 *   搬移运行中，普通 API 的 P95 不得比**空闲态 P95** 高出太多（`during/idle` 比值有上限）。
 * 再加一条阴性对照：本机 `workers=0`（关闭线程池）时的阻塞必须**确实更高** ——
 * 若两个值差不多，说明池没生效（或测量没覆盖到阻塞），本文件必须变红。
 *
 * 为什么是「空闲 vs 运行中」而不是「worker vs 无 worker 两次起服务」：
 *   · 只起一个实例、一次搬移，测两段 P95，机器负载条件一致，比值最稳；
 *   · 阴性对照在**同一进程**里用 `PRIVHUB_CRYPTO_WORKERS=0` 再起一个实例比对，
 *     证明「关掉池 → 阻塞回来」，即测的是池的效果而不是噪声。
 *
 * ## 自给自足
 *
 * 自带隔离实例（端口 3197/3199 + 独立测试根 tests/.testroot-perf7），造一批密文文件
 * 走真实「扫描登记 → decrypt 搬移」链路，跑完自清。**不碰 data/ 与 data-files/**。
 *
 *   node --import tsx/esm tests/storeops-perf.mjs
 *
 * @module tests/storeops-perf
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'
import { createCipheriv, randomBytes } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = Number(process.env.PRIVHUB_PERFTEST_PORT || 3197)
const TESTROOT = join(HERE, '.testroot-perf7')
const BASE = `http://127.0.0.1:${PORT}`
const PROJECT = '性能项目'

/* 文件规模：要足够大，让「同步 AES/md5 按住主线程」可观测；又不能大到测试超时。
 * 8 × 24MB 在本机稳定产出可见差异（workers=0 时 during P95 ~25ms，池开时 ~5ms）。 */
const FILE_SIZE = 24 * 1024 * 1024
const FILE_COUNT = 8

/* 相对比值上限：搬移运行中 P95 相对空闲 P95 的倍数。
 * 池生效时应接近 1；关掉池时明显更高。阈值取 3.0（宽松，避免慢机抖动 flaky）——
 * 它只用来挡「同步阻塞把延迟抬高一个数量级」这种回归，不追求精确。 */
const RATIO_LIMIT = 3.0

let pass = 0
let fail = 0
const failures = []
function okc(cond, msg) {
  if (cond) pass++
  else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- 造隔离测试根（一次，两个实例共用代码 junction） ---------------- */
rmSync(TESTROOT, { recursive: true, force: true })
const DATA_FILES = join(TESTROOT, 'data-files')
mkdirSync(join(DATA_FILES, PROJECT), { recursive: true })
for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  try { symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction') } catch { /* 已存在 */ }
}

let child = null
function startServer(workers) {
  const env = { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT }
  if (workers !== undefined) env.PRIVHUB_CRYPTO_WORKERS = String(workers)
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', () => {})
  child.stderr.on('data', (d) => { if (process.env.PRIVHUB_TEST_VERBOSE) process.stderr.write('[server:err] ' + d) })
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

process.env.PRIVHUB_TEST_BASE = BASE
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')

/** 探测 P95：在 durationMs 内每 intervalMs 打一次 GET /privhub/api/me（最便宜的已认证 API）。 */
async function probeP95(token, durationMs, intervalMs) {
  const lat = []
  const end = Date.now() + durationMs
  while (Date.now() < end) {
    const t0 = performance.now()
    try { await GET('/privhub/api/me', { token, timeoutMs: 30000 }) } catch { /* 记一次失败延迟 */ }
    lat.push(performance.now() - t0)
    await sleep(intervalMs)
  }
  lat.sort((a, b) => a - b)
  return {
    p95: lat[Math.floor(lat.length * 0.95)] ?? 0,
    median: lat[Math.floor(lat.length / 2)] ?? 0,
    max: lat[lat.length - 1] ?? 0,
    n: lat.length,
  }
}

/** 造密文样本（用实例自己的 secret.key，保证能解）。 */
function writeCipherSamples() {
  const key = readFileSync(join(TESTROOT, 'data', 'secret.key'))
  const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
  const plain = randomBytes(FILE_SIZE)
  for (let i = 0; i < FILE_COUNT; i++) {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([c.update(plain), c.final()])
    writeFileSync(join(DATA_FILES, PROJECT, `f${String(i).padStart(3, '0')}.bin`),
      Buffer.concat([MAGIC, iv, body, c.getAuthTag()]))
  }
}

/** 扫描登记（让密文文件进索引），等扫描结束。 */
async function scanAndWait(admin) {
  const scan = await POST('/privhub/api/storeinfo/scan', { token: admin, body: { volumeId: null } })
  if (scan.status !== 202) throw new Error('scan 受理失败：' + scan.status + ' ' + (scan.text || '').slice(0, 120))
  for (let i = 0; i < 300; i++) {
    const s = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
    if (s.json?.ok && !s.json?.run?.running && s.json?.run?.lastResult) return
    await sleep(100)
  }
  throw new Error('扫描超时')
}

/** 起 decrypt 搬移 → 运行中探测 → 等结束。返回 { idle, during }。 */
async function measureDuringMove(admin) {
  const idle = await probeP95(admin, 1500, 15)
  /* migrationMode:'full'：本套件测的是「真实字节搬移时的主线程阻塞」，必须走全量
   * 重搬（忽略内容哈希查重）。否则第二轮样本（8 个文件内容相同）会被查重逻辑正确
   * 跳过、根本不搬字节，阻塞测量就失去意义 —— 这是查重上线后对测量口径的必要对齐，
   * 不是放宽断言。 */
  const mv = await POST('/privhub/api/storeops/move', {
    token: admin,
    body: { targetVolumeId: null, mode: 'decrypt', deleteSource: false, includePersonal: true, gapMs: 0, migrationMode: 'full' },
  })
  if (mv.status !== 202 || mv.json?.started !== true) throw new Error('move 受理失败：' + mv.status + ' ' + (mv.text || '').slice(0, 120))
  /* 搬移运行中探测（P95 覆盖启动首请求的极端段 + 稳定段）。 */
  const during = await probeP95(admin, 5000, 10)
  let done = null
  for (let i = 0; i < 400; i++) {
    const r = await GET('/privhub/api/storeops/move-status', { token: admin })
    if (r.json?.ok && !r.json?.running) { done = r.json; break }
    await sleep(100)
  }
  if (!done) throw new Error('搬移超时未结束')
  return { idle, during, result: done }
}

async function main() {
  console.log('── issue #7：搬移运行中主线程阻塞（worker 池）──')

  /* ============ 第一段：默认（worker 池开启） ============ */
  startServer(undefined) // 不设 env → 走默认分档（本机 12 核 → 池大小 4）
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来（默认线程池）')
  if (!alive) { await stopServer(); return }
  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  writeCipherSamples()
  await scanAndWait(admin)
  okc(true, `扫描登记完成（${FILE_COUNT} × ${(FILE_SIZE / 1024 / 1024).toFixed(0)}MB 密文样本）`)

  const withPool = await measureDuringMove(admin)
  okc(withPool.result.failed === 0, `池开启：搬移零失败（moved=${withPool.result.moved}，failed=${withPool.result.failed}）`)
  const ratioPool = withPool.during.p95 / Math.max(0.001, withPool.idle.p95)
  console.log(`     池开启：idle P95=${withPool.idle.p95.toFixed(1)}ms，during P95=${withPool.during.p95.toFixed(1)}ms（比值 ${ratioPool.toFixed(2)}）`)
  okc(ratioPool < RATIO_LIMIT,
    `池开启：搬移运行中 P95 相对空闲未显著抬高（比值 ${ratioPool.toFixed(2)} < ${RATIO_LIMIT}）`)

  await stopServer()

  /* ============ 第二段：阴性对照（PRIVHUB_CRYPTO_WORKERS=0 关闭池） ============
   * 同一数据根、同一批文件再走一次 decrypt（文件已是明文，但 decrypt 模式仍会
   * 读源→transform(md5)→写目标，同步 md5/AES 仍会按住主线程），证明「关池 → 阻塞回来」。
   * 注意：第二轮源已是明文，AES 少了但 md5 仍在（32MB 约 36ms），阻塞依旧可观测。 */
  startServer(0)
  const alive0 = await waitForServer(60000)
  okc(alive0, '隔离实例起得来（PRIVHUB_CRYPTO_WORKERS=0，关闭线程池）')
  if (!alive0) { await stopServer(); return }
  const admin0 = await loginOk('admin', 'admin123')
  okc(!!admin0, 'admin 登录（关闭池实例）')
  await scanAndWait(admin0)

  const noPool = await measureDuringMove(admin0)
  const ratioNoPool = noPool.during.p95 / Math.max(0.001, noPool.idle.p95)
  console.log(`     池关闭：idle P95=${noPool.idle.p95.toFixed(1)}ms，during P95=${noPool.during.p95.toFixed(1)}ms（比值 ${ratioNoPool.toFixed(2)}）`)

  /* 阴性对照：关池的阻塞必须**明显高于**开池（否则说明池没生效或测量没覆盖阻塞）。 */
  okc(noPool.during.p95 > withPool.during.p95 * 1.5,
    `阴性对照：关池时 during P95 明显高于开池（关 ${noPool.during.p95.toFixed(1)}ms vs 开 ${withPool.during.p95.toFixed(1)}ms，>1.5x）`)

  await stopServer()
  console.log('     结论：worker 池把搬移运行中的主线程阻塞显著压低（见上方两组 during P95）')
}

main()
  .catch((e) => { fail++; failures.push('异常：' + (e instanceof Error ? e.message : String(e))); console.error('  ❌ ' + (e instanceof Error ? e.stack : String(e))) })
  .finally(async () => {
    await stopServer()
    try { rmSync(TESTROOT, { recursive: true, force: true }) } catch { /* 句柄未释放时忽略 */ }
    console.log('\n========================================================')
    console.log(`  issue #7 搬移阻塞回归：${pass} 通过 / ${fail} 失败`)
    console.log('========================================================')
    if (fail > 0) { for (const f of failures) console.log('  失败：' + f); process.exit(1) }
    process.exit(0)
  })
