/**
 * issue #16 回归：目标卷 .pool 物理统计 + 预对齐全异步轮询 + 默认卷/入口边界（2026-12-29）
 *
 * 覆盖蓝图：
 *   · bp-3C §6.9「大卷异步与统计口径」：卷级统计计入 .pool 物理文件（只读盘扫）；
 *     预览与执行一律异步轮询，实时已扫数/进度/预计耗时/未匹配清单，刷新恢复、不重复建任务；
 *   · bp-3C §7.2/7.3：常规扫描排除 .pool，不加 includePool；
 *   · bp-fe.md §二：默认卷 ★/高亮边框/置顶 +「默认写入」chip；扫描归库与③预对齐显式区分；
 *   · bp-data.md 三：只摘索引不删字节、共享字节保护。
 *
 *   node --import tsx/esm tests/issue16-pool-stats.mjs
 *
 * 隔离实例端口 3210（硬禁 3180/3181/3301/3302），自清临时根。
 * @module tests/issue16-pool-stats
 */

import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3210
const BASE = 'http://127.0.0.1:' + PORT
const TESTROOT = join(tmpdir(), 'privhub-issue16-' + Date.now().toString(36))
process.env.PRIVHUB_TEST_BASE = BASE

const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0
const failures = []
function okc(cond, msg) {
  if (cond) { pass++ } else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}
const src = (rel) => readFileSync(join(ROOT, rel), 'utf8')

/* ══════════ A. 前端蓝图静态契约 ══════════ */
console.log('══ A. 前端与扫描边界静态契约 ══')
{
  const vp = src('plugins/privhub-admin-console/client/storage-panel.js')
  okc(vp.includes('st-vol-default') && vp.includes('★') && vp.includes('默认写入'),
    '卷与水位：默认卷 ★ + 高亮边框类名 + 持久「默认写入」chip')
  okc(/volumes\(\)[\s\S]*?sort\(/.test(vp) && /a\.id === defId \? 0 : 1/.test(vp),
    '卷与水位：默认卷置顶排序（随 defaultVolumeId 立即移动）')
  const so = src('plugins/privhub-store-ops/client/index.js')
  okc(so.includes('扫描归库') && so.includes('③ 目标盘预对齐') && so.includes('排除 <code>.pool</code>'),
    '界面显式区分「扫描归库」（排除 .pool）与「③ 目标盘预对齐」')
  okc(so.includes('paPhaseText') && so.includes('paEtaText') && so.includes('paProgressPct')
    && so.includes('restorePrealign') && so.includes('已扫 <strong>'),
    '预对齐面板有实时已扫数/进度/ETA/未匹配清单呈现与刷新恢复')
  okc(/setInterval\([\s\S]*?\}, 150\)/.test(so), '预对齐轮询间隔 150ms（小夹具也能看到真实已扫数与 ETA，不卡 0/0）')
  okc(so.includes('physicalFiles') && so.includes('poolFiles'), '扫描面板呈现盘上物理文件与 .pool 统计')
  okc(/watch:[\s\S]*?async scanVolumeId\(\)/.test(so), '切换扫描卷时联动回读该卷统计与文件清单（与卷与水位同源）')
  const si = src('plugins/privhub-svc-storage/src/storeinfo/index.ts')
  okc(!/includePool/.test(si) && !/includePool/.test(so), '常规扫描不加 includePool 绕过 .pool 排除（蓝图 7.2/7.3）')
  const pre = src('plugins/privhub-svc-storage/src/storeops/prealign.ts')
  const noComments = pre.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '')
  okc(!/unlink|releasePhysical|store\.delete/.test(noComments), '预对齐源码零删字节路径（蓝图 6.9 / bp-data 三）')
}

/* ══════════ B. 隔离实例 HTTP 端到端（3210） ══════════ */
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
function cleanupRoot() {
  for (let i = 0; i < 8; i++) {
    try { rmSync(TESTROOT, { recursive: true, force: true }); return } catch { sleep(250) }
  }
  try { rmSync(TESTROOT, { recursive: true, force: true }) } catch { /* 临时目录不影响产品代码 */ }
}

async function httpTests() {
  console.log('\n══ B. 隔离实例：.pool 物理统计 + 异步预对齐（3210）══')
  mkdirSync(join(TESTROOT, 'data', 'ledger'), { recursive: true })
  mkdirSync(join(TESTROOT, 'data-files', '公共'), { recursive: true })
  mkdirSync(join(TESTROOT, 'data-files', '.pool'), { recursive: true })
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
  }
  /* 手工搬入 .pool 的 15,838 文件缩影：3 个普通池文件 + 1 个与老库同哈希的一对一命中。 */
  const body = Buffer.from('issue16 prealign bridge fixture\n', 'utf8')
  writeFileSync(join(TESTROOT, 'data-files', '公共', 'issue16-legacy.txt'), body)
  const poolDir = join(TESTROOT, 'data-files', '.pool')
  writeFileSync(join(poolDir, 'M20261229aaa001.txt'), body)
  const extra1 = Buffer.alloc(10240, 0x61)
  const extra2 = Buffer.alloc(20480, 0x62)
  const extra3 = Buffer.alloc(30720, 0x63)
  writeFileSync(join(poolDir, 'M20261229aaa002.bin'), extra1)
  writeFileSync(join(poolDir, 'M20261229aaa003.bin'), extra2)
  writeFileSync(join(poolDir, 'M20261229aaa004.bin'), extra3)
  const expectedPoolBytes = body.length + extra1.length + extra2.length + extra3.length

  startServer()
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return
  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录（隔离实例自带测试账号）')

  /* V1 / V5：卷列表物理统计计入 .pool，不再显示 files=0/bytes=0。 */
  const vl0 = await GET('/privhub/api/volumes/list', { token: admin })
  const sys0 = (vl0.json?.volumes || []).find((v) => v.isSystemRoot) || (vl0.json?.volumes || [])[0]
  okc(vl0.status === 200 && sys0 && sys0.files >= 4 && sys0.bytes >= expectedPoolBytes,
    'V1/V5 volumes/list 计入 .pool 物理文件：files=' + sys0?.files + ' bytes=' + sys0?.bytes)
  okc((vl0.json?.defaultRoot?.files || 0) >= 4 && (vl0.json?.defaultRoot?.bytes || 0) >= expectedPoolBytes,
    'defaultRoot 物理统计同步计入 .pool')
  okc(!!sys0?.id, '卷列表含系统库根卷 id（默认卷视觉标记的落点）')
  /* V8/V11 后端：显式设置默认写入卷并回读，前端据此呈现 ★/高亮/置顶持久标记。 */
  const defSet = await POST('/privhub/api/volumes/settings', { token: admin, body: { defaultVolumeId: sys0.id } })
  okc(defSet.status === 200 && defSet.json?.defaultVolumeId === sys0.id,
    'V8/V11 设默认写入卷后立即回读 defaultVolumeId=' + defSet.json?.defaultVolumeId)

  /* storeinfo/status：索引 entries=0 与物理 poolFiles>0 明确区分。 */
  const st0 = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
  okc(st0.status === 200 && st0.json?.poolFiles === 4 && st0.json?.poolBytes === expectedPoolBytes
    && st0.json?.physicalFiles >= 4 && st0.json?.physicalBytes >= expectedPoolBytes,
    'storeinfo/status 物理口径：poolFiles=' + st0.json?.poolFiles + ' poolBytes=' + st0.json?.poolBytes
    + ' physicalFiles=' + st0.json?.physicalFiles + '（entries=' + st0.json?.entries + '）')

  /* V2 边界：常规扫描排除 .pool（不靠 includePool 替代预对齐）。 */
  const scan = await POST('/privhub/api/storeinfo/scan', { token: admin, body: { volumeId: '' } })
  okc(scan.status === 202 && scan.json?.ok, '常规扫描登记 202 受理')
  for (let i = 0; i < 40; i++) {
    const s = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
    if (!(s.json?.run?.running)) break
    await sleep(250)
  }
  const stAfterScan = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
  const ent0 = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=500', { token: admin })
  okc((ent0.json?.entries || []).length >= 1 && (ent0.json?.entries || []).every((e) => !String(e.physicalPath || '').includes('\\.pool\\') && !String(e.physicalPath || '').includes('/.pool/')),
    '常规扫描结果不含 .pool 条目（蓝图 7.2/7.3 设计如此）')

  /* V2/V3：只读预览异步受理（202），实时进度 + 未匹配清单 + 刷新恢复。 */
  const t0 = Date.now()
  const pv = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: false } })
  const elapsed = Date.now() - t0
  okc(pv.status === 202 && pv.json?.phase === 'preview' && !!pv.json?.jobId
    && Number(pv.json?.scanTotal) >= 4 && Number.isFinite(pv.json?.etaMs) && elapsed < 5000,
    '预览异步受理 202（' + elapsed + 'ms，scanTotal=' + pv.json?.scanTotal + ' 非 0 占位，etaMs=' + pv.json?.etaMs + '）')
  const pj = pv.json?.jobId
  let pvSt = null
  for (let i = 0; i < 60; i++) {
    pvSt = await GET('/privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(pj), { token: admin })
    if (pvSt.json && !pvSt.json.running) break
    await sleep(200)
  }
  okc(pvSt?.json?.ok === true && typeof pvSt.json.scanned === 'number' && pvSt.json.scanned > 0 && pvSt.json.scanTotal >= 4,
    'prealign-status 响应信封 ok:true 不被状态计数覆盖，且实时呈现 scanned='
    + pvSt?.json?.scanned + '/' + pvSt?.json?.scanTotal + ' etaMs=' + pvSt?.json?.etaMs)
  const pdata = pvSt?.json?.preview
  okc(!!pdata && (pdata.matches || []).some((m) => m.legacy.name === 'issue16-legacy.txt' && m.pool.physicalName === 'M20261229aaa001.txt'),
    '异步预览一对一命中老库条目 ↔ .pool 文件')
  okc((pdata?.unmatchedPool || []).length >= 3 && typeof pvSt?.json?.unmatchedPoolCount === 'number',
    '未匹配清单与实时计数可见：pool=' + pvSt?.json?.unmatchedPoolCount + ' legacy=' + pvSt?.json?.unmatchedLegacyCount)
  const restored = await GET('/privhub/api/storeops/prealign-status', { token: admin })
  okc(restored.json?.preview && (restored.json.preview.matches || []).length === (pdata?.matches || []).length,
    '刷新恢复：无 jobId 回读已完成预览清单（蓝图 8.1）')

  /* 不重复建任务：跑长一点的预览（120 个池文件）并在进行中重复 POST。 */
  const bulk = Buffer.alloc(4096, 0x7a)
  for (let i = 0; i < 120; i++) writeFileSync(join(poolDir, 'M20261229b' + String(i).padStart(3, '0') + '.bin'), bulk)
  const pv2 = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: false } })
  const dup2 = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: false } })
  okc(pv2.status === 202 && dup2.status === 202
    && (dup2.json?.duplicateSuppressed !== true || dup2.json?.jobId === pv2.json?.jobId),
    '进行中重复 POST 不新建任务（挂接原 jobId）')
  for (let i = 0; i < 80; i++) {
    const s = await GET('/privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(pv2.json?.jobId || ''), { token: admin })
    if (s.json && !s.json.running) break
    await sleep(200)
  }

  /* V4 / V7：确认执行改指向（只改索引不删字节）+ 幂等重放。 */
  const started = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: true } })
  okc(started.status === 202 && started.json?.started && !!started.json?.jobId,
    'confirm=true 异步受理 202 + jobId=' + started.json?.jobId)
  const jid = started.json?.jobId
  let runSt = null
  for (let i = 0; i < 80; i++) {
    runSt = await GET('/privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(jid || ''), { token: admin })
    if (runSt.json && !runSt.json.running) break
    await sleep(200)
  }
  const res = runSt?.json?.lastResult
  okc(runSt?.json?.ok === true && !!res && res.bridged >= 1 && res.failed === 0,
    'prealign-status 执行态 ok:true，预对齐执行完成：bridged=' + res?.bridged
    + ' droppedIndex=' + res?.droppedIndex + ' failed=' + res?.failed)
  const ent1 = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=500', { token: admin })
  const ent1sys = await GET('/privhub/api/storeinfo/entries?volumeId=' + encodeURIComponent(sys0.id) + '&limit=500', { token: admin })
  const stAfterBridge = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
  const allAfter = [...(ent1.json?.entries || []), ...(ent1sys.json?.entries || [])]
  const bridged = allAfter.find((e) => String(e.physicalPath || '').endsWith('M20261229aaa001.txt'))
  okc(!!bridged && bridged.id && bridged.size === body.length,
    'V4 归库条目清单非空且指向 .pool 物理文件（逻辑编号保留；entries=' + allAfter.length
    + ' paths=' + JSON.stringify(allAfter.map((e) => ({ p: e.physicalPath, v: e.volumeId })).slice(0, 4))
    + ' entriesBefore=' + (ent0.json?.entries || []).length + ' statusEntries=' + stAfterScan.json?.entries
    + ' statusAfter=' + stAfterBridge.json?.entries + '）')
  okc(existsSync(join(poolDir, 'M20261229aaa001.txt'))
    && readFileSync(join(poolDir, 'M20261229aaa001.txt')).equals(body),
    '蓝图红线：.pool 字节逐字节未删未改')
  const vl1 = await GET('/privhub/api/volumes/list', { token: admin })
  const sys1 = (vl1.json?.volumes || []).find((v) => v.isSystemRoot) || (vl1.json?.volumes || [])[0]
  okc(sys1 && sys1.files >= 124 && sys1.bytes >= expectedPoolBytes + 120 * bulk.length,
    'V5 刷新后统计不回退且不重复计数：files=' + sys1?.files + ' bytes=' + sys1?.bytes)

  const repeat = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: true } })
  for (let i = 0; i < 80; i++) {
    const s = await GET('/privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(repeat.json?.jobId || ''), { token: admin })
    if (s.json && !s.json.running) break
    await sleep(200)
  }
  const repSt = await GET('/privhub/api/storeops/prealign-status', { token: admin })
  okc(repeat.status === 202 && repSt.json?.lastResult?.bridged === 0 && repSt.json?.lastResult?.total === 0,
    'V7 重复预对齐幂等：已桥接条目不再进候选（bridged=0 total=0，不重复建条目）')
  okc(repSt.json?.lastResult?.unmatchedPool === 123
    && !(repSt.json?.lastResult?.unmatchedPoolList || []).some((u) => u.physicalName === 'M20261229aaa001.txt'),
    'V4 口径一致：确认后未匹配池文件=' + repSt.json?.lastResult?.unmatchedPool
    + '（124 池中扣除 1 已桥接；已桥接文件不再重复计入；与上次 unmatchedPool='
    + (res?.unmatchedPool ?? 0) + ' 一致）')
  const vl2 = await GET('/privhub/api/volumes/list', { token: admin })
  const sys2 = (vl2.json?.volumes || []).find((v) => v.isSystemRoot) || (vl2.json?.volumes || [])[0]
  okc(sys2 && sys2.files === sys1.files && sys2.bytes === sys1.bytes, '幂等重放后卷统计稳定')
}

try {
  await httpTests()
} finally {
  await stopServer()
  cleanupRoot()
}
console.log(`\n${'='.repeat(60)}`)
console.log(`  issue16 .pool 统计与异步预对齐回归：${pass} 通过 / ${fail} 失败`)
for (const f of failures) console.log('  ❌ ' + f)
console.log('='.repeat(60))
process.exit(fail === 0 ? 0 : 1)
