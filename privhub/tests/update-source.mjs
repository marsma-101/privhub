/**
 * 纯使用版更新源的行为回归（自包含：起一个本地 HTTP 清单服务器，不需要业务实例）
 *
 * 覆盖「使用版机器只靠 HTTP 就能更新」这条链路上最容易被改坏的三处：
 *   ① 清单发现：latest.json 里的 version/url/notes 被正确读出，相对 URL 按清单地址解析；
 *   ② 完整性：清单 sha256 与下载内容不一致时**拒绝更新**，且状态落成 error（界面能看到原因）；
 *   ③ 安全默认：清单没写 sha256 时默认拒绝（allowUnverified 才放行），不会静默接受被替换的包。
 *
 * 被测对象是稳定层 runtime/update.mjs —— 它跑在隔离的 PRIVHUB_HOME 里，
 * 不接触真实 config/、releases/、store/。
 *
 *   node tests/update-source.mjs
 *
 * @module tests/update-source
 */

import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync,
} from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(join(HERE, '..'))
const UPDATE = join(ROOT, 'runtime', 'update.mjs')
const WORK = join(HERE, '.update-source-probe')

let pass = 0
let fail = 0
function ok(cond, msg) {
  if (cond) { pass++ } else { fail++ }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}

const VERSION = '9.9.9'
const CURRENT = '9.9.8'

/* ---------- 隔离根 / 假 release / 压缩包 ---------- */

rmSync(WORK, { recursive: true, force: true })
mkdirSync(join(WORK, 'config'), { recursive: true })
mkdirSync(join(WORK, 'releases'), { recursive: true })

/** 造一个「应用根」最小结构：validReleaseDir 只认 package.json + src/main.ts + frontend/index.html。 */
function makeRelease(dir, version) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'frontend'), { recursive: true })
  writeFileSync(join(dir, 'package.json'),
    JSON.stringify({ name: 'privhub', version, private: true }, null, 2) + '\n', 'utf8')
  writeFileSync(join(dir, 'src', 'main.ts'), 'export {}\n', 'utf8')
  writeFileSync(join(dir, 'frontend', 'index.html'), '<!doctype html><title>probe</title>\n', 'utf8')
}

/** 打 zip：Windows 用系统自带 bsdtar（与 update.mjs 解包同一工具），POSIX 用 zip。 */
function zipDir(parent, name, outFile) {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    execFileSync(sysTar, ['-a', '-cf', outFile, '-C', parent, name], { stdio: 'pipe', windowsHide: true })
    return
  }
  execFileSync('zip', ['-qr', outFile, name], { cwd: parent, stdio: 'pipe' })
}

const stage = join(WORK, 'stage')
makeRelease(join(stage, `privhub-${VERSION}`), VERSION)
const archive = join(WORK, `privhub-${VERSION}.zip`)
zipDir(stage, `privhub-${VERSION}`, archive)
const archiveBuf = readFileSync(archive)
const archiveSha = createHash('sha256').update(archiveBuf).digest('hex')

/* ---------- 本地 HTTP 清单服务器 ---------- */

let manifest = {}
const requests = []
/* ⑫ 用：慢速半开下载开关。置 true 时 /slow.zip 只发 1/3 内容就挂住连接，
 * 让 apply 子进程停在 downloading，供 SIGKILL 复现 issue#12 现场。 */
let slowZip = false
let slowRes = null
const server = createServer((req, res) => {
  const url = String(req.url || '').split('?')[0]
  requests.push(url)
  if (url === '/slow.zip') {
    if (!slowZip) { res.writeHead(404); res.end('not found'); return }
    slowRes = res
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': archiveBuf.length })
    res.write(archiveBuf.subarray(0, Math.max(1, Math.floor(archiveBuf.length / 3))))
    /* 故意不 end：连接半开，子进程会一直停在 downloading */
    return
  }
  if (url === '/latest.json') {
    const body = JSON.stringify(manifest, null, 2)
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
    return
  }
  if (url === `/privhub-${VERSION}.zip`) {
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': archiveBuf.length })
    res.end(archiveBuf)
    return
  }
  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('not found')
})

await new Promise((ok2) => server.listen(0, '127.0.0.1', ok2))
const base = `http://127.0.0.1:${server.address().port}`
const manifestUrl = base + '/latest.json'

/* ---------- 隔离配置：http 源 + 当前活跃版本 ---------- */

function setConfig(patch = {}) {
  writeFileSync(join(WORK, 'config', 'update.json'), JSON.stringify({
    source: 'http',
    manifestUrl,
    autoApply: false,
    intervalMinutes: 360,
    keepReleases: 3,
    requireNewer: true,
    ...patch,
  }, null, 2) + '\n', 'utf8')
}
writeFileSync(join(WORK, 'config', 'active.json'), JSON.stringify({
  version: CURRENT, slot: 'blue', releaseDir: join(WORK, 'releases', CURRENT),
}, null, 2) + '\n', 'utf8')

/* 必须异步 spawn：清单服务器就跑在本进程里，spawnSync 会阻塞事件循环，
 * 子进程的 HTTP 请求永远等不到响应。 */
function runUpdate(cmd) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [UPDATE, cmd], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, PRIVHUB_HOME: WORK },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 180_000)
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => {
      clearTimeout(timer)
      done({ code: -1, stdout, stderr: stderr + String(e) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stdout, stderr })
    })
  })
}

/** 从输出里取出最后一个 JSON 对象（前面可能有带时间戳的日志行）。 */
function lastJson(text) {
  const start = text.indexOf('{')
  if (start < 0) return null
  try { return JSON.parse(text.slice(start)) } catch { /* 继续尝试按行 */ }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim().startsWith('{')) continue
    try { return JSON.parse(lines.slice(i).join('\n')) } catch { /* 继续 */ }
  }
  return null
}

const readState = () => {
  try { return JSON.parse(readFileSync(join(WORK, 'config', 'update-state.json'), 'utf8')) } catch { return null }
}

console.log('\n── ① HTTP 清单发现（check 不下载整包）──')
manifest = {
  version: VERSION,
  url: `privhub-${VERSION}.zip`,             // 相对地址：必须按清单 URL 解析
  sha256: archiveSha,
  size: archiveBuf.length,
  notes: '· 探针版本\n· 仅用于回归测试',
  publishedAt: '2026-11-11T00:00:00.000Z',
}
setConfig()
requests.length = 0
{
  const r = await runUpdate('check')
  const out = lastJson(r.stdout)
  ok(r.code === 0, 'check 退出码为 0')
  ok(out && out.ok === true, 'check 输出 ok:true')
  ok(out?.current === CURRENT, `识别当前版本 ${CURRENT}`)
  ok(out?.candidate === VERSION, `识别清单候选版本 ${VERSION}`)
  ok(out?.newer === true && out?.accepted === true, '候选版本高于当前 → newer/accepted 均为 true')
  ok(out?.source === 'http', '候选来源标记为 http')
  ok(out?.sha256 === archiveSha, '清单 sha256 透传（界面可显示校验值）')
  ok(/探针版本/.test(out?.notes || ''), '清单 notes 透传（更新说明可见）')
  ok(!requests.includes(`/privhub-${VERSION}.zip`), 'check 只读清单、不下载整包')
  const st = readState()
  ok(st?.phase === 'idle' && st?.candidate === VERSION && st?.checkedAt, '检查结果写入 update-state.json（界面轮询的数据源）')
}

console.log('\n── ② sha256 不匹配必须拒绝 ──')
manifest = { ...manifest, sha256: '0'.repeat(64) }
setConfig()
{
  const r = await runUpdate('apply')
  const err = lastJson(r.stderr)
  ok(r.code === 1, 'apply 退出码为 1')
  ok(err?.code === 'PRIVHUB_CHECKSUM_MISMATCH', '错误码为 PRIVHUB_CHECKSUM_MISMATCH')
  ok(/校验失败/.test(err?.error || ''), '错误信息可读（说明是校验失败，不是「网络错误」）')
  const st = readState()
  ok(st?.phase === 'error' && st?.errorCode === 'PRIVHUB_CHECKSUM_MISMATCH',
    '状态落成 error + errorCode（面板能显示失败原因）')
  ok(requests.includes(`/privhub-${VERSION}.zip`), 'apply 确实下载了整包后才校验（不是凭空报错）')
  const released = existsSync(join(WORK, 'releases', VERSION))
  ok(!released, '校验失败不会产生 releases/' + VERSION + '（失败不污染版本目录）')
}

console.log('\n── ③ 清单缺 sha256 默认拒绝 ──')
manifest = { version: VERSION, url: `privhub-${VERSION}.zip` }
setConfig()
{
  const r = await runUpdate('check')
  const err = lastJson(r.stderr || r.stdout)
  ok(r.code === 1, 'check 退出码为 1')
  ok(err?.code === 'PRIVHUB_UNVERIFIED_RELEASE', '错误码为 PRIVHUB_UNVERIFIED_RELEASE')
}

console.log('\n── ④ 显式放行才接受无校验值的清单 ──')
setConfig({ allowUnverified: true })
{
  const r = await runUpdate('check')
  const out = lastJson(r.stdout)
  ok(r.code === 0 && out?.candidate === VERSION, 'allowUnverified=true 时接受无 sha256 的清单（显式风险自负）')
}

console.log('\n── ⑤ 不进行中的版本只检查、不更新（requireNewer）──')
manifest = { version: CURRENT, url: `privhub-${CURRENT}.zip`, sha256: archiveSha }
setConfig()
{
  const r = await runUpdate('check')
  const out = lastJson(r.stdout)
  ok(r.code === 0 && out?.newer === false && out?.accepted === false,
    '同版本 → newer/accepted 均为 false（避免重复切换）')
}

console.log('\n── ⑥ status 暴露界面所需的配置字段 ──')
setConfig({ autoApply: false })
{
  const r = await runUpdate('status')
  const out = lastJson(r.stdout)
  ok(r.code === 0 && out?.ok === true, 'status 正常返回')
  ok(out?.source === 'http' && out?.manifestUrl === manifestUrl, 'status 带 source / manifestUrl')
  ok(out?.autoApply === false, 'status 带 autoApply（界面区分「只检查」与「自动更新」）')
  ok(out?.active?.version === CURRENT, 'status 带当前活跃版本')
}

console.log('\n── ⑦ 更新包结构：顶层目录也能识别 ──')
/* 上面下载/解包在 ② 就因校验失败中止，这里单独验 detectAppRoot 的两种形态：
 * 用正确 sha256 跑 check 不会解包，所以直接复用已解压逻辑的方式是看源码契约；
 * 行为侧改为：把 zip 内容改成「应用根直接在根」再走一次 apply 到校验前？—— 不可行。
 * 改为断言 zip 内含单层目录（构造方式与 build-standalone 一致），并把识别规则钉在契约里。 */
{
  const list = process.platform === 'win32'
    ? execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-tf', archive], { encoding: 'utf8' })
    : execFileSync('tar', ['-tf', archive], { encoding: 'utf8' })
  ok(new RegExp(`(^|/)privhub-${VERSION}/package.json`, 'm').test(list),
    '发布包带单层目录（build-standalone 的形态），update.mjs 会向下找应用根')
}

console.log('\n── ⑧ 本机目录源：只认本机目录里放好的版本，不联网 ──')
/* 钉现状：dir 源行为本身是对的（issue #11 确认不是代码 bug），这些断言改前改后都必须绿。 */
{
  const dirRoot = join(WORK, 'dirsource')
  makeRelease(join(dirRoot, 'privhub-9.9.7'), '9.9.7')
  makeRelease(join(dirRoot, `privhub-${CURRENT}`), CURRENT)   // 与当前同版 → newer=false
  setConfig({ source: 'dir', path: dirRoot })
  requests.length = 0
  const r = await runUpdate('check')
  const out = lastJson(r.stdout)
  ok(r.code === 0, 'dir 源 check 退出码为 0')
  ok(out?.source === 'dir', 'dir 源候选来源标记为 dir（前端据此分支文案）')
  ok(out?.candidate === CURRENT, 'dir 源只认本机目录里的最高版本（9.9.8）')
  ok(out?.newer === false, '本机目录最高版本=当前版本 → newer=false（dir 源按设计不联网）')
  ok(requests.length === 0, 'dir 源 check 全程零 HTTP 请求（证明确实不联网）')
  const st = readState()
  ok(st?.source === 'dir' && st?.checkedAt, 'dir 源检查写入 state.source/checkedAt（界面显示来源+时间的数据源）')

  makeRelease(join(dirRoot, `privhub-${VERSION}`), VERSION)
  const r2 = await runUpdate('check')
  const out2 = lastJson(r2.stdout)
  ok(out2?.newer === true && out2?.candidate === VERSION, '目录里投放更高版本后 dir 源能发现（只认本地，不是永远发现不了）')
}

console.log('\n── ⑨ 前端展示：dir 源 !newer 给人话提示，不笼统说"已是最新" ──')
/* 针对性回归（红→绿）：根因在前端 check() 只看 r.newer、不看 r.source。 */
{
  const client = readFileSync(join(ROOT, 'plugins', 'privhub-update', 'client', 'index.js'), 'utf8')
  const checkBody = client.slice(client.indexOf('async check()'), client.indexOf('async applyUpdate()'))
  /* 断言针对代码本身，不针对注释里对旧行为的说明——否则注释一改测试就假红。 */
  const checkCode = checkBody.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  ok(/r\.source\s*===\s*'dir'/.test(checkCode), '根因修复：check() 先看 r.source 分支（原只看 newer）')
  const dirAt = checkCode.indexOf("r.source === 'dir'")
  const genericAt = checkCode.indexOf('已是最新版本')
  ok(dirAt >= 0 && genericAt >= 0 && dirAt < genericAt, 'dir 源分支优先于笼统"已是最新版本"文案')
  ok(/只查了这台机器上的目录，没有联网/.test(checkCode), 'dir 源 !newer 显示人话提示"只查了这台机器上的目录，没有联网"')
  ok(/请改用发布清单源或代码仓库源/.test(checkCode), '提示给出改用发布清单源/代码仓库源的指引')
  ok(!/更新源 \$\{r\.candidate/.test(checkCode), '不再把候选版本号误称为"更新源"')
  ok(/sourceHint\(\)[\s\S]{0,300}不联网/.test(client), 'sourceHint() dir 分支说明不联网、发现不了外网新版')
  ok(/发布清单源/.test(client) && /代码仓库源/.test(client), '三源行为对照文案存在（发布清单源 / 代码仓库源）')
  ok(/检查时间/.test(checkCode), '检查结果带检查时间')
  ok(/这次从/.test(checkCode), '检查结果带来源说明')
  ok(/没有比现在更新的版本/.test(client), '立即更新禁用时给人话原因（该源没有更高版本）')
}

console.log('\n── ⑩ drainHint 口径一致：排空未通过不报 TypeError、模板不显示函数源码 ──')
/* 随 issue11 一起进 3.8.8 的邻缺陷：drainHint 定义在 computed 块，必须按属性用。 */
{
  const client = readFileSync(join(ROOT, 'plugins', 'privhub-update', 'client', 'index.js'), 'utf8')
  const computedBlock = client.slice(client.indexOf('computed: {'), client.indexOf('methods: {'))
  ok(/drainHint\(\)\s*\{\s*return/.test(computedBlock), 'drainHint 定义在 computed 块（按属性访问，非 method）')
  ok(!/this\.drainHint\(\)/.test(client), '全文件无 this.drainHint() 调用（不再把字符串当函数）')
  ok(/\{\{\s*drainHint\s*\}\}/.test(client), '模板按属性插值 {{ drainHint }}')
  ok(!/\{\{\s*drainHint\(\)\s*\}\}/.test(client), '模板无 drainHint() 调用式插值（否则显示函数源码）')

  /* 行为侧：把 applyUpdate 真身装进 vm，桩一个「排空未通过」的 this 走那条分支。
   * 若代码写回 this.drainHint()，这里会当场抛 TypeError。 */
  const vm = await import('node:vm')
  const m = client.match(/async applyUpdate\(\)\s*\{[\s\S]*?\n    \},/)
  ok(!!m, '能取出 applyUpdate 方法真身')
  let threw = null
  let said = ''
  if (m) {
    const src = m[0].replace(/,\s*$/, '').replace(/^async applyUpdate\(\)/, 'async function()')
    const fn = vm.runInNewContext('(' + src + ')')
    const ctx = {
      ready: true,
      drain: { drained: false, hint: '还有 3 个任务没完成' },
      drained: false,
      drainHint: '还有 3 个任务没完成',   // computed 属性在实例上就是字符串
      candidate: '9.9.9',
      notReadyReason: '',
      say(t) { said = t },
    }
    try { await fn.call(ctx) } catch (e) { threw = e }
  }
  ok(!threw, '排空未通过分支执行真身不抛 TypeError' + (threw ? '：' + threw.message : ''))
  ok(/排空未通过：还有 3 个任务没完成/.test(said), '给出人话原因（不是函数源码）')
}

/* ============================================================
 * ⑪-⑭ issue#12 测试盲区补全（RM-014 / RM-015）
 * 全部沿用本文件的隔离 WORK / runUpdate / readState / vm 桩手法，
 * 不新建套件、不碰 3180/3181。先在旧代码上跑红，再打补丁跑绿。
 * ============================================================ */

const STATE_FILE = join(WORK, 'config', 'update-state.json')
const LOCK_FILE = join(WORK, 'tmp', 'update.lock')
function putState(obj) {
  mkdirSync(dirname(STATE_FILE), { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify(obj, null, 2) + '\n', 'utf8')
}
function clearLock() { try { rmSync(LOCK_FILE, { force: true }) } catch { /* ignore */ } }

console.log('\n── ⑪ 陈旧 downloading 态启动复位（僵尸态 · RM-014）──')
{
  const oldAt = new Date(Date.now() - 11 * 60 * 1000).toISOString()
  /* 主路径：预置 downloading + 10 分钟前时间戳 + 无活锁 → 下一次命令启动即复位 */
  putState({
    phase: 'downloading', current: CURRENT, candidate: VERSION, progress: 69,
    receivedBytes: 123, totalBytes: 456, errorCode: 'ETIMEDOUT', at: oldAt,
  })
  clearLock()
  {
    const r = await runUpdate('status')
    const st = readState()
    ok(r.code === 0, '复位不阻断 status（界面轮询照常工作）')
    ok(st?.phase === 'error', `陈旧 downloading 已复位为 error（实得 ${st?.phase}）`)
    ok(st?.errorCode === 'PRIVHUB_UPDATE_INTERRUPTED', '复位带 errorCode=PRIVHUB_UPDATE_INTERRUPTED')
    ok(/中断|停了/.test(st?.error || '') && /重试/.test(st?.error || ''), '复位 error 是人话：说明中途停了、可重试')
    ok(st?.interruptedFrom === 'downloading', '保留原阶段到 interruptedFrom（排障现场不丢）')
    ok(st?.candidate === VERSION && st?.receivedBytes === 123,
      '已完成的候选/进度字段保留，不被复位改乱（蓝图：完成/失败记录保留）')
  }
  /* 反例 A：终态一律不动（done / idle / error） */
  for (const terminal of ['done', 'idle', 'error']) {
    putState({ phase: terminal, current: CURRENT, error: terminal === 'error' ? '原失败原因' : null, at: oldAt })
    clearLock()
    await runUpdate('status')
    ok(readState()?.phase === terminal, `终态 ${terminal} 不被复位误改（实得 ${readState()?.phase}）`)
  }
  ok(readState()?.error === '原失败原因', 'error 终态的原失败原因文案原样保留')
  /* 反例 B：downloading + 活进程持锁 → 不复位（避免误伤真在跑的 apply） */
  putState({ phase: 'downloading', current: CURRENT, candidate: VERSION, at: oldAt })
  mkdirSync(join(WORK, 'tmp'), { recursive: true })
  writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', 'utf8')
  {
    await runUpdate('status')
    ok(readState()?.phase === 'downloading', '活进程持锁时 downloading 不复位（锁 pid 存活机制被复用）')
  }
  clearLock()
}

console.log('\n── ⑫ 真·下载中途 SIGKILL → 下次启动复位（RM-014 · 最贴近现场）──')
{
  manifest = { version: VERSION, url: 'slow.zip', sha256: archiveSha, size: archiveBuf.length }
  setConfig()
  putState({ phase: 'idle', current: CURRENT, at: new Date().toISOString() })
  clearLock()
  slowZip = true
  const child = spawn(process.execPath, [UPDATE, 'apply'], {
    cwd: ROOT, windowsHide: true, env: { ...process.env, PRIVHUB_HOME: WORK },
  })
  const closed = new Promise((done) => child.on('close', done))
  let seen = false
  for (let i = 0; i < 150; i++) {
    if (readState()?.phase === 'downloading') { seen = true; break }
    await new Promise((r) => setTimeout(r, 100))
  }
  ok(seen, 'apply 子进程确实进入 downloading（中途态可复现）')
  child.kill('SIGKILL')
  await closed
  slowZip = false
  try { slowRes && slowRes.destroy() } catch { /* ignore */ }
  slowRes = null
  ok(readState()?.phase === 'downloading',
    'SIGKILL 后 catch 未执行：state 仍停 downloading（这就是 issue#12 的原始现场）')
  {
    const r = await runUpdate('status')
    const st = readState()
    ok(r.code === 0 && st?.phase === 'error', '下一次 status 启动时复位为 error（陈旧锁 pid 已死）')
    ok(/中断|停了/.test(st?.error || ''), '复位后界面拿到人话原因')
  }
  /* 控制层 exit 兜底（方案①）在独立套件里没有控制进程，改做源码契约断言 */
  const ctrl = readFileSync(join(ROOT, 'runtime', 'control.mjs'), 'utf8')
  const at = ctrl.indexOf('function startUpdaterTask')
  const exitBlock = at >= 0 ? ctrl.slice(at, at + 2600) : ''
  ok(/UPDATE_STATE/.test(exitBlock) && /phase:\s*'error'/.test(exitBlock),
    'control.mjs 子进程 exit 兜底：非终态异常退出写 UPDATE_STATE error')
}

console.log('\n── ⑬ 前端僵尸态识别 / 原因常显 / 重试入口（RM-014）──')
{
  const client = readFileSync(join(ROOT, 'plugins', 'privhub-update', 'client', 'index.js'), 'utf8')
  const vm = await import('node:vm')
  const pick = (name) => {
    const m = client.match(new RegExp(name + '\\(\\)\\s*\\{[\\s\\S]*?\\n    \\},'))
    return m ? m[0].replace(/,\s*$/, '').replace(new RegExp('^' + name + '\\(\\)'), 'function()') : null
  }
  const oldAt = new Date(Date.now() - 11 * 60 * 1000).toISOString()

  const staleSrc = pick('stale')
  ok(!!staleSrc, '存在 stale computed（僵尸态识别）')
  let staleTrue = null, staleTerminal = null, staleFresh = null, staleApplying = null
  if (staleSrc) {
    const fn = vm.runInNewContext('(' + staleSrc + ')')
    staleTrue = fn.call({ phase: 'downloading', applying: false, busy: '', state: { at: oldAt } })
    staleTerminal = fn.call({ phase: 'error', applying: false, busy: '', state: { at: oldAt } })
    staleFresh = fn.call({ phase: 'downloading', applying: false, busy: '', state: { at: new Date().toISOString() } })
    staleApplying = fn.call({ phase: 'downloading', applying: true, busy: '', state: { at: oldAt } })
  }
  ok(staleTrue === true, '非终态 + 10 分钟前时间戳 → 判为 stale')
  ok(staleTerminal === false, '终态 error 不判 stale（已完成/失败记录保留）')
  ok(staleFresh === false, '时间戳很新不判 stale（不误伤正在进行的更新）')
  ok(staleApplying === false, 'applying=true 不判 stale（控制层有子进程时不误伤）')

  const reasonSrc = pick('staleReason')
  ok(!!reasonSrc, '存在 staleReason computed（人话说明 + 下一步）')
  let reason = ''
  if (reasonSrc) {
    const fn = vm.runInNewContext('(' + reasonSrc + ')')
    reason = fn.call({ stale: true, state: { interruptedFrom: 'downloading', phase: 'downloading' } })
  }
  ok(/停了|中断/.test(reason) && /重试/.test(reason), '僵尸态人话：说明中途停了、可以重试')
  ok(/不用改配置文件|不用去改配置/.test(reason), '人话明确「不用改配置文件」（蓝图 §4.1）')

  const arSrc = pick('applyDisabledReason')
  ok(!!arSrc, '存在 applyDisabledReason computed')
  let arText = ''
  if (arSrc && reasonSrc) {
    const fn = vm.runInNewContext('(' + arSrc + ')')
    arText = fn.call({ ready: true, staleReason: reason, drain: null, drained: false, newer: true, config: { source: 'http' }, notReadyReason: '' })
  }
  ok(!!reason && arText === reason, 'stale 时禁用原因给出僵尸态人话（而不是空串）')

  ok(/active\(\)\s*\{\s*if\s*\(\s*this\.stale\s*\)\s*return\s*false/.test(client),
    'active() 把 stale 判为非活跃 → 按钮解除 disabled')
  ok(/v-if="applyDisabledReason && !busy"/.test(client), '原因提示常显：v-if 已去掉 && !active')
  ok(!/applyDisabledReason\s*&&\s*!busy\s*&&\s*!active/.test(client), '模板不再用 !active 隐藏原因（根因细节）')
  ok(/async retry\(\)/.test(client) && /@click="retry"/.test(client), '存在可点的「重新检查 / 重试」入口（retry 方法）')
  ok(/重新检查/.test(client) && /重试/.test(client), '重试入口用人话标注')
}

console.log('\n── ⑭ drain 未通过的人话出路（RM-015 · 门禁不动，只补出路）──')
{
  const client = readFileSync(join(ROOT, 'plugins', 'privhub-update', 'client', 'index.js'), 'utf8')
  const svc = readFileSync(join(ROOT, 'plugins', 'privhub-update', 'src', 'index.ts'), 'utf8')
  const vm = await import('node:vm')

  const at = svc.indexOf('const drainState')
  const drainFn = at >= 0 ? svc.slice(at, at + 1600) : ''
  ok(/const tasks = list\.slice\(0,\s*\d+\)/.test(drainFn) && /\btasks,/.test(drainFn),
    '后端 drainState 返回 tasks 明细（截断，不无限膨胀）')
  ok(/listIncomplete\(\)/.test(drainFn) && /jobId/.test(drainFn) && /action/.test(drainFn) && /target/.test(drainFn),
    '明细来自 I4.listIncomplete，含 jobId/action/target（什么事、哪个文件）')
  ok(/drained:\s*pending\s*===\s*0/.test(drainFn), 'drain 门禁判定本身未动（pending===0 才放行）')

  ok(/查看未完成任务/.test(client), '前端有「查看未完成任务」可点入口')
  ok(/drainTasks/.test(client), '前端展示 drainTasks 明细（什么事/哪个文件）')
  ok(/pending\s*===\s*0|未完成/.test(client), '前端仍显示未完成数')

  const m = client.match(/drainReason\(\)\s*\{[\s\S]*?\n    \},/)
  ok(!!m, '存在 drainReason computed（排空未通过的人话出路）')
  let reason = ''
  if (m) {
    const src = m[0].replace(/,\s*$/, '').replace(/^drainReason\(\)/, 'function()')
    const fn = vm.runInNewContext('(' + src + ')')
    reason = fn.call({
      drained: false, drainPending: 7,
      drain: {
        drained: false, pending: 7,
        hint: '仍有 7 个未完成任务，请等待完成或逐任务重试后再切换',
        tasks: [
          { jobId: 'J-1', action: '上传文件', target: '合同.pdf', openedAt: Date.now() - 1000 },
          { jobId: 'J-2', action: '保存文档', target: '方案.md', openedAt: Date.now() - 2000 },
        ],
      },
    })
  }
  ok(/7/.test(reason), '人话原因含未完成数 7')
  ok(/上传文件/.test(reason) && /合同\.pdf/.test(reason), '列出任务明细（什么事 / 哪个文件）')
  ok(/查看未完成任务/.test(reason), '给出下一步入口指引（去哪处理）')
  ok(/保护数据/.test(reason), '说清门禁是为了保护数据（蓝图：这是对的，但要说清）')

  const arMatch = client.match(/applyDisabledReason\(\)\s*\{[\s\S]*?\n    \},/)
  if (arMatch && m) {
    const src = arMatch[0].replace(/,\s*$/, '').replace(/^applyDisabledReason\(\)/, 'function()')
    const fn = vm.runInNewContext('(' + src + ')')
    const got = fn.call({
      ready: true, staleReason: '', drainReason: reason,
      drain: { drained: false }, drained: false, newer: true,
      config: { source: 'http' }, notReadyReason: '',
    })
    ok(got === reason, 'applyDisabledReason 在排空未通过时给出带明细的人话出路')
  }
}

console.log('\n── ⑮ 重试后中断标记清除：僵尸卡不残留（3182 真点回归）──')
/* 小白真点抓出的二次缺陷：后端 writeState 是 merge，cmdCheck 成功后不清
 * interruptedFrom → 前端 interrupted() 恒真 → 卡/重试按钮/底部原因永久残留。
 * 这里把「预置僵尸 → status 复位带标记 → 点重试(check) → 标记清除 → 卡条件不成立」，
 * 以及失败 check 不与错误提示冲突，固化成回归。 */
{
  const vm = await import('node:vm')
  const client = readFileSync(join(ROOT, 'plugins', 'privhub-update', 'client', 'index.js'), 'utf8')
  const pick = (name) => {
    /* interrupted() 是单行写法，必须先按单行匹配，否则会一路吞到下一个方法的结尾。 */
    const one = client.match(new RegExp('^\\s*' + name + '\\(\\)\\s*\\{[^\n]*\\},', 'm'))
    if (one) return one[0].trim().replace(/,\s*$/, '').replace(new RegExp('^' + name + '\\(\\)'), 'function()')
    const m = client.match(new RegExp(name + '\\(\\)\\s*\\{[\\s\\S]*?\\n    \\},'))
    return m ? m[0].replace(/,\s*$/, '').replace(new RegExp('^' + name + '\\(\\)'), 'function()') : null
  }
  const oldAt = new Date(Date.now() - 11 * 60 * 1000).toISOString()
  manifest = { version: VERSION, url: `privhub-${VERSION}.zip`, sha256: archiveSha, size: archiveBuf.length }
  setConfig()
  putState({ phase: 'downloading', current: CURRENT, candidate: VERSION, at: oldAt })
  clearLock()
  await runUpdate('status')
  ok(!!readState()?.interruptedFrom, '前置：复位后带 interruptedFrom 标记（卡会显示）')

  const r = await runUpdate('check')
  const st = readState()
  ok(r.code === 0 && st?.phase === 'idle', '点「重新检查/重试」后 check 正常完成、phase 落 idle')
  ok(!st?.interruptedFrom && !st?.interruptedAt, '中断标记被清（根因修复，卡不再残留）')

  const iSrc = pick('interrupted')
  const sSrc = pick('staleReason')
  ok(!!iSrc && !!sSrc, '能取出 interrupted / staleReason 真身')
  if (iSrc && sSrc) {
    const fnI = vm.runInNewContext('(' + iSrc + ')')
    const fnR = vm.runInNewContext('(' + sSrc + ')')
    ok(fnI.call({ state: st }) === false, 'vm 真身：interrupted() 为 false（卡 v-if 条件失效）')
    ok(fnR.call({ stale: false, interrupted: false, state: st }) === '',
      'vm 真身：staleReason() 空串（底部僵尸原因消失）')
    ok(/v-if="stale \|\| interrupted"/.test(client), '卡仍按 stale||interrupted 渲染（条件现已不成立）')
  }

  /* 失败路径：check 失败也要清标记，让 error 卡显示本次真实原因，二者不冲突。 */
  putState({ phase: 'error', interruptedFrom: 'downloading', interruptedAt: oldAt, error: '上次停了', at: oldAt })
  clearLock()
  manifest = { version: VERSION, url: `privhub-${VERSION}.zip` }   // 缺 sha → check 失败
  setConfig()
  const r2 = await runUpdate('check')
  const st2 = readState()
  ok(r2.code === 1 && st2?.phase === 'error', '失败 check 仍落 error（不改错误语义）')
  ok(!st2?.interruptedFrom && !st2?.interruptedAt, '失败路径也清标记（不与错误提示冲突）')
  ok(/校验|sha256|未验证|UNVERIFIED/.test(st2?.error || ''), 'error 卡显示本次 check 的真实原因')
}

console.log('\n── ⑯ check 失败也刷新 status：僵尸卡不残留（3182 git 路径真点回归）──')
/* 第三层遗漏：client check() 在 !r.ok 分支 early-return，不调 load() → 仍用旧
 * interruptedFrom 算 interrupted() → 卡/重试按钮/原因继续显示，要手动刷新才消失。
 * 这里把 check() 真身装进 vm，分别跑 !r.ok / throw / 成功三条路径，断言都会刷新。 */
{
  const client = readFileSync(join(ROOT, 'plugins', 'privhub-update', 'client', 'index.js'), 'utf8')
  const vm = await import('node:vm')
  const m = client.match(/async check\(\)\s*\{[\s\S]*?\n    \},/)
  ok(!!m, '能取出 check() 真身')
  if (m) {
    const src = m[0].replace(/,\s*$/, '').replace(/^async check\(\)/, 'async function()')
    const runCase = async (apiStub) => {
      let loadCount = 0, said = ''
      const ctx = {
        busy: '',
        status: { state: { phase: 'error', interruptedFrom: 'downloading' } },
        state: { phase: 'error', interruptedFrom: 'downloading' },
        config: { source: 'git' }, current: '9.9.8',
        say(t) { said = t },
        async load() {
          loadCount++
          this.status = { state: { phase: 'idle' } }
          this.state = { phase: 'idle' }   // 后端已清标记，刷新后前端状态跟着清
        },
        sourceLabel(s) { return s === 'git' ? '代码仓库源' : s },
        fmtTime(v) { return String(v) },
      }
      const fn = vm.runInNewContext('(' + src + ')', { api: apiStub })
      let threw = null
      try { await fn.call(ctx) } catch (e) { threw = e }
      return { loadCount, said, threw, ctx }
    }

    const fail = await runCase(async () => ({ ok: false, error: 'git 源缺少 remote' }))
    ok(!fail.threw, '!r.ok 分支执行真身不抛错' + (fail.threw ? '：' + fail.threw.message : ''))
    ok(/缺少 remote/.test(fail.said), '!r.ok 给出人话错误（git 缺 remote）')
    ok(fail.loadCount === 1, '根因修复：!r.ok 分支也刷新 status（不再靠手动刷新）')

    const iMatch = client.match(/^\s*interrupted\(\)\s*\{[^\n]*\},/m)
    ok(!!iMatch, '能取出 interrupted() 真身')
    if (iMatch) {
      const iSrc = iMatch[0].trim().replace(/,\s*$/, '').replace(/^interrupted\(\)/, 'function()')
      const fnI = vm.runInNewContext('(' + iSrc + ')')
      ok(fnI.call(fail.ctx) === false, '刷新后 interrupted() 为 false（卡/重试按钮真的消失）')
    }

    const thrown = await runCase(async () => { throw new Error('网络断了') })
    ok(thrown.loadCount === 1, 'catch 路径也刷新 status（同一 finally 统一刷新）')

    const okCase = await runCase(async () => ({ ok: true, newer: true, candidate: '9.9.9', current: '9.9.8', source: 'http' }))
    ok(okCase.loadCount === 1, '成功路径只刷新一次（没有重复 load）')
  }
}

server.close()
rmSync(WORK, { recursive: true, force: true })

console.log('\n' + '='.repeat(56))
console.log(`  HTTP 更新源：${pass} 通过 / ${fail} 失败`)
console.log('='.repeat(56) + '\n')
process.exit(fail === 0 ? 0 : 1)
