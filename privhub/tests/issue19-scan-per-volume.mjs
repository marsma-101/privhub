/**
 * issue#19 回归（扫描归库三缺口）—— 隔离实例 3212（3190+，硬禁 3180/3181）
 *
 * A. 按卷累加扫描结果：resultsByVolume 附加字段保留每个卷各自的扫描结果与逐文件明细；
 *    lastResult / lastVolumeId / result 原口径一字不变。
 * B. 常规扫描 sha256：scanVolume 接入 computeSha，新录入条目带真实明文 sha256；
 *    /storeinfo/entries 回传 sha256；不做全库事后补算、不扫 .pool（bp-3C §7.2/7.3）。
 * C. 前端扫描归库面板：按卷独立块 + 逐文件「扫到／没扫到（含 sha256 有无）」展开，
 *    不含 [删除条目]/[登记条目] 写按钮。
 *
 * 运行：node --import tsx/esm tests/issue19-scan-per-volume.mjs
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const HTTP_ROOT = join(HERE, '.testroot-issue19')
const PORT = 3212
const BASE = `http://127.0.0.1:${PORT}`
process.env.PRIVHUB_TEST_BASE = BASE
const VOL_A = 'V' + '19a'.padEnd(32, '0')
const VOL_B = 'V' + '19b'.padEnd(32, '0')
const sha = (s) => createHash('sha256').update(s).digest('hex')

let pass = 0
let fail = 0
const failures = []
const okc = (cond, msg) => {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeRoot(root) {
  for (let i = 0; i < 8; i++) {
    try { rmSync(root, { recursive: true, force: true }); break } catch { /* 等句柄释放 */ }
  }
  for (const d of ['data', 'data-files/公共', 'vol-a/公共', 'vol-a/.pool', 'vol-b/公共']) {
    mkdirSync(join(root, d), { recursive: true })
  }
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    symlinkSync(join(ROOT, d), join(root, d), 'junction')
  }
  writeFileSync(join(root, 'data', 'volumes.json'), JSON.stringify({
    version: 1,
    volumes: [
      { id: VOL_A, label: '甲卷', root: join(root, 'vol-a'), role: 'any', highWatermark: 10, enabled: true, createdAt: 1 },
      { id: VOL_B, label: '乙卷', root: join(root, 'vol-b'), role: 'any', highWatermark: 10, enabled: true, createdAt: 1 },
    ],
    defaultVolumeId: null, homeVolumeId: null, minTieringBytes: 0, tieringEnabled: true,
  }, null, 2), 'utf8')
  writeFileSync(join(root, 'vol-a', '公共', '甲文件.txt'), 'AAA-content-19\n', 'utf8')
  writeFileSync(join(root, 'vol-a', '.pool', 'M不应被常规扫描.bin'), 'pool-bytes', 'utf8')
  writeFileSync(join(root, 'vol-b', '公共', '乙文件.txt'), 'BBB-content-19\n', 'utf8')
  writeFileSync(join(root, 'data-files', '公共', '默认卷文件.txt'), 'DDD-content-19\n', 'utf8')
}

const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')
function startServer() {
  const env = {
    ...process.env,
    PRIVHUB_ROOT: HTTP_ROOT,
    PRIVHUB_TEST_ROOT: HTTP_ROOT,
    PRIVHUB_DATA_ROOT: HTTP_ROOT,
    PRIVHUB_DATA_FILES: join(HTTP_ROOT, 'data-files'),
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

async function scanAndWait(token, volumeId) {
  const p = await POST('/privhub/api/storeinfo/scan', { token, body: { volumeId } })
  if (p.status !== 202 || !p.json?.started) return { p, st: null }
  for (let i = 0; i < 120; i++) {
    const q = '?volumeId=' + encodeURIComponent(volumeId === null || volumeId === undefined ? '' : volumeId)
    const s = await GET('/privhub/api/storeinfo/status' + q, { token })
    if (s.json?.ok && s.json?.run && !s.json.run.running && s.json.run.lastFinishedAt) return { p, st: s.json }
    await sleep(100)
  }
  return { p, st: null }
}

async function main() {
  console.log('\n══ A/B. 按卷累加扫描结果 + 常规扫描 sha256 + entries 回传（隔离 3212）══')
  makeRoot(HTTP_ROOT)
  let child = null
  try {
    child = startServer()
    okc(await waitForServer(40000), '隔离实例 3212 起得来')
    const token = await loginOk('admin', 'admin123')
    okc(!!token, 'admin 登录')

    const a = await scanAndWait(token, VOL_A)
    const runA = a.st?.run
    okc(!!runA && !runA.lastError && runA.lastVolumeId === VOL_A && runA.lastResult?.scanned === 1,
      '甲卷首次扫描完成，既有 lastVolumeId/lastResult 口径不变（实测 ' + JSON.stringify({ lastVolumeId: runA?.lastVolumeId, scanned: runA?.lastResult?.scanned }) + '）')
    const ba = runA?.resultsByVolume?.[VOL_A]
    okc(!!ba && ba.scanned === 1 && Array.isArray(ba.files) && ba.files.length === 1,
      'resultsByVolume[甲卷] 累加结果并带逐文件明细（实测 ' + JSON.stringify(ba?.files?.map((f) => f.virtualPath)) + '）')
    okc(ba?.files?.[0]?.sha256 === sha('AAA-content-19\n') && ba.files[0].kind === 'created',
      '常规扫描新录入带明文 sha256（实测 ' + String(ba?.files?.[0]?.sha256?.slice(0, 12)) + '）')
    okc(!(ba?.files || []).some((f) => f.virtualPath.includes('不应被常规扫描')) && ba?.scanned === 1,
      '常规扫描仍排除 .pool（bp-3C §7.2/7.3 不回退）')

    const b = await scanAndWait(token, VOL_B)
    const runB = b.st?.run
    okc(!!runB && runB.lastVolumeId === VOL_B && runB.lastResult?.scanned === 1,
      '切到乙卷扫描完成，lastVolumeId 切到乙卷（既有口径）')
    okc(runB?.resultsByVolume?.[VOL_A]?.files?.[0]?.sha256 === sha('AAA-content-19\n')
      && runB?.resultsByVolume?.[VOL_B]?.files?.[0]?.sha256 === sha('BBB-content-19\n'),
      '问题4：切卷后甲卷扫描结果仍保留，乙卷结果独立累加（键 ' + Object.keys(runB?.resultsByVolume || {}).join(',') + '）')

    const d = await scanAndWait(token, null)
    const keys = Object.keys(d.st?.run?.resultsByVolume || {})
    okc(keys.includes('') && keys.includes(VOL_A) && keys.includes(VOL_B),
      '默认卷扫描后三个卷的结果并存（' + keys.join(' / ') + '）')

    const entA = await GET('/privhub/api/storeinfo/entries?volumeId=' + VOL_A + '&limit=100', { token })
    const rowA = (entA.json?.entries || []).find((e) => e.virtualPath === '甲文件.txt')
    okc(rowA && rowA.sha256 === sha('AAA-content-19\n'),
      'storeinfo/entries 回传甲卷 sha256（实测 ' + String(rowA?.sha256?.slice(0, 12)) + '）')
    const entB = await GET('/privhub/api/storeinfo/entries?volumeId=' + VOL_B + '&limit=100', { token })
    const rowB = (entB.json?.entries || []).find((e) => e.virtualPath === '乙文件.txt')
    okc(rowB && rowB.sha256 === sha('BBB-content-19\n'),
      'storeinfo/entries 回传乙卷 sha256（实测 ' + String(rowB?.sha256?.slice(0, 12)) + '）')
    const entDef = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=100', { token })
    const rowDef = (entDef.json?.entries || []).find((e) => e.virtualPath === '默认卷文件.txt')
    okc(rowDef && rowDef.sha256 === sha('DDD-content-19\n'),
      'storeinfo/entries 回传默认卷 sha256')
    okc((await GET('/privhub/api/storeinfo/entries?volumeId=' + VOL_A + '&limit=100')).status === 401,
      'entries 鉴权不回退（未登录 401）')
    okc((await POST('/privhub/api/storeinfo/scan', { token: null, body: { volumeId: VOL_A } })).status === 401,
      'scan 鉴权不回退（未登录 401）')

    console.log('\n══ C. 前端扫描归库面板静态契约 ══')
    const panel = readFileSync(join(ROOT, 'plugins', 'privhub-store-ops', 'client', 'index.js'), 'utf8')
    okc(panel.includes('resultsByVolume') && panel.includes('scanVolumeBlocks') && panel.includes('data-role="scan-results-by-volume"'),
      '前端按卷独立块展示（消费 resultsByVolume，切卷不丢旧卷结果）')
    okc(panel.includes('data-role="scan-file-details"') && panel.includes('data-role="scan-found-list"')
      && panel.includes('data-role="scan-missing-list"') && panel.includes('有指纹') && panel.includes('无指纹'),
      '四数字卡外增加逐文件「扫到／没扫到（含 sha256 有无）」明细展开')
    okc(panel.includes('③ 目标盘预对齐') && !panel.includes('删除条目') && !panel.includes('登记条目'),
      '白话引导预对齐四类明细口径，不含 [删除条目]/[登记条目] 写按钮')
    okc(panel.includes('scanVolumeId()') && panel.includes('resultsByVolume'),
      '切换扫描卷 watch 后仍从同一 resultsByVolume 渲染全部卷')
  } finally { await stopServer(child) }
  for (let i = 0; i < 8; i++) { try { rmSync(HTTP_ROOT, { recursive: true, force: true }); break } catch { /* 等句柄释放 */ } }
  console.log(`\n${'='.repeat(64)}`)
  console.log(`  issue#19 扫描归库三缺口回归：${pass} 通过 / ${fail} 失败`)
  for (const f of failures) console.log('  ❌ ' + f)
  console.log('='.repeat(64))
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); fail++ }).finally(() => {
  process.exit(fail === 0 ? 0 : 1)
})
