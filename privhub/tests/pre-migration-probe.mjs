/**
 * 迁移前探测留痕（主人 2026-12-18 15:45 需求）针对性回归。
 *
 * 覆盖四条准出对应的新增行为：
 *   ① 重复检测展示：GET /storeinfo/duplicates 基于内容指纹列出重复组（不依赖 RAG）；
 *      个人空间条目排除（隐私边界）；只读不搬字节。
 *   ② 保留规则设置入口：前端有可设规则 + 搬移确认文案带上规则与保留卷。
 *   ③ 迁移前检查聚合：存储中心有第 5 个「迁移前检查」标签，一屏汇总。
 *   ④ 查重入口可用：文件侧栏查重按钮无 "未启用即禁用"，且有非 RAG 兜底说明。
 *
 * 自包含：起 3201 隔离实例（3190+，绝不碰 3180/3181 真数据）。
 *
 *   node tests/pre-migration-probe.mjs
 *
 * @module tests/pre-migration-probe
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3201
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-preprobe')

process.env.PRIVHUB_TEST_BASE = BASE
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')

let pass = 0
let fail = 0
const failures = []
function okc(cond, msg) {
  if (cond) { pass++ } else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}
const has = (text, re) => re.test(String(text || ''))

/* ================= 静态源码断言（先于实例，失败也能定位） ================= */
console.log('── 静态：前端与后端接线 ──')
const STOREINFO_SRC = readFileSync(join(ROOT, 'plugins/privhub-svc-storage/src/storeinfo/index.ts'), 'utf8')
const CENTER_SRC = readFileSync(join(ROOT, 'plugins/privhub-admin-console/client/storage-center.js'), 'utf8')
const STOREOPS_SRC = readFileSync(join(ROOT, 'plugins/privhub-store-ops/client/index.js'), 'utf8')
const SIDE_SRC = readFileSync(join(ROOT, 'plugins/privhub-files-explorer-v3/client/side.js'), 'utf8')

okc(has(STOREINFO_SRC, /\/privhub\/api\/storeinfo\/duplicates/),
  '后端注册只读重复清单路由 /storeinfo/duplicates')
okc(has(STOREINFO_SRC, /personal|visibility/),
  '重复清单按个人空间隐私边界过滤')
okc(has(CENTER_SRC, /id:\s*'precheck'/) && has(CENTER_SRC, /迁移前检查/),
  '存储中心新增「迁移前检查」聚合标签')
for (const word of ['重复', '保留规则', '地址需校正', '可搬预览']) {
  okc(has(CENTER_SRC, new RegExp(word)), `迁移前检查报告含「${word}」区`)
}
okc(has(CENTER_SRC, /privhub_precheck_keep_rule/),
  '保留规则落本地存储，与迁移面板共享')
okc(has(STOREOPS_SRC, /privhub_precheck_keep_rule/),
  '迁移面板读取同一份保留规则')
okc(has(STOREOPS_SRC, /保留规则/) && has(STOREOPS_SRC, /保留哪/),
  '迁移面板展示保留规则/保留哪份')
okc(has(STOREOPS_SRC, /soConfirm\(\{[\s\S]*?保留规则[\s\S]*?\}\)/),
  '搬移确认框带上保留规则（用户明确确认，不静默）')
okc(!has(SIDE_SRC, /:disabled="!hasRag"/),
  '查重按钮不再因未启用 AI 工具而永久灰掉')
okc(has(SIDE_SRC, /未启用/) && has(SIDE_SRC, /迁移前检查/),
  '查重按钮无 RAG 时给明确说明 + 可用替代（迁移前检查）')

/* ================= 造隔离夹具 ================= */
rmSync(TESTROOT, { recursive: true, force: true })
const DATA_FILES = join(TESTROOT, 'data-files')
const SAME = 'SAME-CONTENT-FOR-PRECHECK-20261218\n'
mkdirSync(join(DATA_FILES, '公共'), { recursive: true })
mkdirSync(join(DATA_FILES, 'A项目'), { recursive: true })
mkdirSync(join(DATA_FILES, 'B项目'), { recursive: true })
writeFileSync(join(DATA_FILES, 'A项目', '同一份.txt'), SAME, 'utf8')
writeFileSync(join(DATA_FILES, 'B项目', '同一份.txt'), SAME, 'utf8')
writeFileSync(join(DATA_FILES, 'A项目', '唯一.txt'), 'DIFFERENT-CONTENT\n', 'utf8')
for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
}

console.log(`── 运行时（隔离实例 ${PORT}）──`)
const child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
  cwd: TESTROOT,
  env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', () => {})
child.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return
  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  /* 先扫描登记（既有只读入口），夹具文件才进花名册、才能算指纹。 */
  const scan = await POST('/privhub/api/storeinfo/scan', { token: admin, body: { volumeId: null } })
  okc(scan.status === 202 && scan.json?.started === true, '扫描登记受理（202）')
  let st = null
  for (let i = 0; i < 200; i++) {
    const r = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
    if (r.json?.ok && !r.json?.run?.running && r.json?.run?.lastResult) { st = r.json; break }
    await sleep(100)
  }
  okc(!!st && st.run?.lastResult?.created >= 3, `扫描登记完成（新建 ${st?.run?.lastResult?.created ?? '—'}）`)

  /* 建哈希指纹表（只读探测的既有入口，不搬字节）。 */
  const build = await POST('/privhub/api/index/hash/build', { token: admin, body: {} })
  okc(build.status === 202 && build.json?.started === true, '哈希指纹表建表受理（202）')
  let hs = null
  for (let i = 0; i < 200; i++) {
    const r = await GET('/privhub/api/index/hash/status', { token: admin })
    if (r.json?.ok && !r.json?.building && r.json?.progress?.done > 0) { hs = r.json; break }
    await sleep(100)
  }
  okc(!!hs && hs.totalHashes > 0, `指纹表建成（哈希桶 ${hs?.totalHashes ?? '—'}）`)

  /* ① 重复清单：内容相同的两份要成一组，唯一文件不入组。 */
  const dup = await GET('/privhub/api/storeinfo/duplicates', { token: admin })
  okc(dup.status === 200 && dup.json?.ok === true, `重复清单可读（HTTP ${dup.status}）`)
  const groups = dup.json?.groups || []
  const pair = groups.find((g) => Array.isArray(g.entries)
    && g.entries.some((e) => e.virtualPath === '同一份.txt' && e.project === 'A项目')
    && g.entries.some((e) => e.virtualPath === '同一份.txt' && e.project === 'B项目'))
  okc(!!pair && pair.count === 2, '跨项目同内容两份识别为一组（几组/每组几份可见）')
  okc(pair?.entries?.every((e) => e.virtualPath && e.project && e.size > 0) === true,
    '重复组逐条带位置/项目/大小（可逐条核对）')
  okc(!groups.some((g) => (g.entries || []).some((e) => e.virtualPath === '唯一.txt')),
    '唯一文件不误报为重复')

  /* 只读纪律：探测前后字节不动。 */
  okc(readFileSync(join(DATA_FILES, 'A项目', '同一份.txt'), 'utf8') === SAME
    && readFileSync(join(DATA_FILES, 'B项目', '同一份.txt'), 'utf8') === SAME,
    '重复清单只读：源文件字节未被搬动/改写')

  /* 权限：普通用户 403（与 storeinfo 同口径）。 */
  const reg = await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: true } })
  okc(reg.json?.ok === true, '临时开启自助注册（为造普通用户）')
  const created = await POST('/privhub/api/register', {
    body: { username: 'probe_u', password: 'test123456', displayName: '探测普通用户' },
  })
  await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: false } }).catch(() => null)
  const userTok = await loginOk('probe_u', 'test123456')
  const asUser = await GET('/privhub/api/storeinfo/duplicates', { token: userTok })
  okc(asUser.status === 403, `普通用户读重复清单 403（实际 ${asUser.status}）`)
  okc(created.json?.ok === true, '普通用户注册成功（用于权限断言）')
}

await main().catch((e) => { fail++; failures.push('异常：' + (e?.message || e)); console.error(e) })
await sleep(300)
try { child.kill(); await Promise.race([new Promise((r) => child.once('exit', r)), sleep(1500)]) } catch { /* 忽略 */ }
try { rmSync(TESTROOT, { recursive: true, force: true }) } catch { /* 忽略 */ }

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) { console.error('失败项：\n - ' + failures.join('\n - ')); process.exit(1) }
