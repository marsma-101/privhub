/**
 * 老库迁移「兼容式」针对性回归（主人 2026-12-17 看板评论）
 *
 * 目的：证明迁移功能在【生产侧未给任何具体值】时也能跑出登记清单 + 兜底项目 + 告警，
 * 不报「缺参数无法运行」。覆盖四类"主人不该被要求提供"的场景：
 *   A. 未配置老库根 / 无老密钥 / 文件夹名无归属 → /scan + /prepare + /execute 全链路 ok:true；
 *      归属落到可配默认项目、带 locationWarning、明文文件照样迁移成功。
 *   B. 多把老密钥：错密钥先失败（红）→ 增补正确密钥后 retry 成功（绿），不写死一把。
 *   C. 额外扫描根由运维通过 /config 自配（含老库自己的 .trash），程序遍历发现，不需改代码。
 *      （ENV 入口 PRIVHUB_G20_SCAN_ROOTS / PRIVHUB_G20_LEGACY_KEYS 走同一 parseListEnv 解析，
 *        由 configFromEnv 在启动期灌入，与 /config 同口径。）
 *
 * 自包含：起 3197 端口隔离实例，数据落 tests/.testroot-migcompat，结束即关服。
 *   node tests/migration-compat.mjs
 *
 * 红线：只碰 3197 + tests/.testroot-migcompat；绝不 3180/3181 / secret.key / git。
 *
 * @module tests/migration-compat
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { createCipheriv, randomBytes, createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = Number(process.env.PRIVHUB_MIGCOMPAT_PORT || 3197)
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-migcompat')
const DATA_FILES = join(TESTROOT, 'data-files')
const DATA = join(TESTROOT, 'data')
const OLDLIB = join(TESTROOT, 'oldlib-scratch')
const KEYFILE = join(TESTROOT, 'legacy-secret.key')

process.env.PRIVHUB_TEST_BASE = BASE
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')

let pass = 0
let fail = 0
const failures = []
function okc(cond, msg) {
  if (cond) { pass++ } else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ================= 造数据（模拟生产侧未知：无 g20 env / 老库根不登记为卷） ================= */

rmSync(TESTROOT, { recursive: true, force: true })
mkdirSync(DATA, { recursive: true })
mkdirSync(DATA_FILES, { recursive: true })
/* 文件夹名无归属（不在项目列表、不在个人目录登记）——顶层 + 子目录，命中 nested-path */
mkdirSync(join(DATA_FILES, '未登记老目录', '深处'), { recursive: true })
writeFileSync(join(DATA_FILES, '未登记老目录', '深处', '散文件.txt'), 'plain-old-content\n', 'utf8')
/* 真正的"无归属"样本：老格式命名的散文件直接躺在扫描根下。
 * 注意：文件库根下的顶层【目录】会被 allProjects() 认作项目（系统数据口径，不算猜），
 * 所以"文件夹名无归属"要用根下散文件/额外老库根来造，才能触发默认项目+告警兜底。 */
writeFileSync(join(DATA_FILES, 'M12345678abc'), 'root-legacy-content\n', 'utf8')

/* 老加密样本：32B raw 密钥文件 + PHENC1(magic8 + iv12 + body + tag16) */
const RAW_KEY = Buffer.alloc(32, 7)
writeFileSync(KEYFILE, RAW_KEY)
/* 系统数据根放同一把 key：只为通过 storage 的"有密文无密钥拒绝启动"生死线；
 * 迁移解密一律走 g20 显式 legacyKeys，不依赖这把全局 key。 */
writeFileSync(join(DATA, 'secret.key'), RAW_KEY)
const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
function phenc1(plain, key) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(Buffer.from(plain, 'utf8')), c.final()])
  return Buffer.concat([MAGIC, iv, body, c.getAuthTag()])
}
writeFileSync(join(DATA_FILES, '未登记老目录', '密文老文件.enc'), phenc1('secret-old-content\n', RAW_KEY))

/* 额外老库根（未登记为卷，含自己的回收站）——只有运维配置 extraRoots 后才扫得到 */
mkdirSync(join(OLDLIB, '老项目A', '深层'), { recursive: true })
mkdirSync(join(OLDLIB, '.trash'), { recursive: true })
writeFileSync(join(OLDLIB, '老项目A', '深层', '老文件.txt'), 'oldlib-byte\n', 'utf8')
writeFileSync(join(OLDLIB, '.trash', '回收文件.txt'), 'oldlib-trash-byte\n', 'utf8')

/* 代码 junction（插件自动发现从 junctions 里加载 g20-migration） */
for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  try { symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction') } catch { /* 已存在 */ }
}

let child = null
function startServer() {
  const cleanEnv = { ...process.env }
  /* 关键：确保没有任何 PRIVHUB_G20_* 预设，模拟"生产侧未给具体值" */
  for (const k of Object.keys(cleanEnv)) if (k.startsWith('PRIVHUB_G20_')) delete cleanEnv[k]
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...cleanEnv, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT, PRIVHUB_DATA_ROOT: TESTROOT, PRIVHUB_DATA_FILES: DATA_FILES },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.on('data', (d) => {
    const s = String(d)
    if (/g20-migration|Error|error/.test(s)) process.stderr.write('[server] ' + s)
  })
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

const api = {
  scan: (t) => GET('/privhub/api/migration/scan', { token: t, timeoutMs: 60000 }),
  prepare: (t, candidates) => POST('/privhub/api/migration/prepare', { token: t, body: { candidates } }),
  state: (t, limit = 200) => GET('/privhub/api/migration/state?limit=' + limit, { token: t }),
  execute: (t, id) => POST('/privhub/api/migration/execute', { token: t, body: { id } }),
  retry: (t, id) => POST('/privhub/api/migration/retry', { token: t, body: { id } }),
  config: (t) => GET('/privhub/api/migration/config', { token: t }),
  setConfig: (t, patch) => POST('/privhub/api/migration/config', { token: t, body: patch }),
}

function entryOf(state, namePart) {
  return (state?.json?.entries ?? []).find((e) => String(e.sourcePath).includes(namePart))
}

/* ================= 跑 ================= */

startServer()
try {
  await waitForServer(60000)
  const token = await loginOk('admin', 'admin123')
  okc(!!token, 'admin 登录成功（系统管理员，迁移路由门槛）')

  /* ---------- A. 未配老库根 / 无老密钥 / 文件夹名无归属 ---------- */
  const cfg0 = await api.config(token)
  okc(cfg0.status === 200 && cfg0.json?.ok, 'GET /config 在无任何配置时 ok:true（不报缺参数）')
  okc((cfg0.json?.config?.extraRoots ?? []).length === 0 && (cfg0.json?.config?.legacyKeys ?? []).length === 0,
    '默认配置：无额外根、无老密钥（模拟生产侧未给具体值）')

  const scanA = await api.scan(token)
  okc(scanA.status === 200 && scanA.json?.ok === true, 'GET /scan 在"老库根未知"时仍 ok:true（扫描照跑）')
  okc(!/缺参数|无法运行|未配置.*无法/.test(scanA.text), '/scan 响应不含"缺参数/无法运行"')
  okc((scanA.json?.candidates ?? []).length >= 1, '扫描跑出候选清单（nested-path 命中）')
  okc((scanA.json?.roots ?? []).some((r) => String(r).includes('data-files')), '扫描根自动包含文件库根（issue#8 跨卷根兜底范式）')

  const prepA = await api.prepare(token, scanA.json.candidates)
  okc(prepA.status === 200 && prepA.json?.ok === true, 'POST /prepare 在"无老密钥/文件夹名无归属"时 ok:true')
  okc((prepA.json?.warnings ?? []).some((w) => w.includes('M12345678abc')),
    '/prepare 回显归属告警（根下散文件无归属→告警，不猜项目）')

  const stA = await api.state(token)
  const entA = entryOf(stA, 'M12345678abc')
  okc(!!entA, '登记清单里有该候选条目')
  okc(entA?.attribution === 'unknown', '归属判定=unknown（系统数据查不到，不按文件夹名硬认）')
  okc(entA?.project === 'privhub', '查不到归属 → 兜底默认项目 privhub')
  okc(!!entA?.locationWarning, '兜底同时记 locationWarning（告警落 state，可查）')
  const entDir = entryOf(stA, '散文件.txt')
  okc(entDir?.attribution === 'project' && entDir?.project === '未登记老目录',
    '顶层目录候选按系统数据 allProjects() 认项目（有据可依，不是猜文件夹名）')

  const execA = await api.execute(token, entA.seq)
  const resA = execA.json?.results?.[0]
  okc(execA.status === 200 && resA?.ok === true && !resA?.error,
    '无老密钥场景下明文老文件迁移成功（不报"缺密钥无法运行"）')

  /* ---------- B. 多把密钥：错钥失败（红）→ 增补正确钥 retry 成功（绿） ---------- */
  /* 只配错密钥 */
  await api.setConfig(token, { legacyKeys: ['definitely-wrong-key'], legacyKey: '', legacyKeyFile: '' })
  const scanB = await api.scan(token)
  const prepB = await api.prepare(token, scanB.json.candidates)
  okc(prepB.status === 200 && prepB.json?.ok === true, '错密钥场景下 /prepare 仍 ok:true（登记不受密钥影响）')
  const entB = entryOf(await api.state(token), '密文老文件.enc')
  okc(!!entB, '密文候选已登记')
  const execWrong = await api.execute(token, entB.seq)
  okc(execWrong.json?.results?.[0]?.ok === false && /解密失败|不匹配/.test(execWrong.json?.results?.[0]?.error ?? ''),
    '红：仅错密钥 → 密文条目记失败 + 原因，不中断整批')

  /* 增补正确密钥（第二把），不删错密钥 → 逐把试解 */
  await api.setConfig(token, { legacyKeys: ['definitely-wrong-key', KEYFILE] })
  const retryB = await api.retry(token, entB.seq)
  const resB = retryB.json?.results?.[0]
  okc(retryB.status === 200 && resB?.ok === true && !!resB?.snowflakeId,
    '绿：多把密钥逐把试解，正确密钥在列表里即迁移成功（不要求主人确认是否同一把）')

  /* ---------- C. 额外根由生产侧自配（含老库回收站） ---------- */
  await api.setConfig(token, { extraRoots: [OLDLIB] })
  const scanC = await api.scan(token)
  okc(scanC.status === 200 && scanC.json?.ok === true, '扫描额外根 ok:true（老库路径由配置给出，不改代码）')
  okc((scanC.json?.roots ?? []).some((r) => String(r).includes('oldlib-scratch')), '扫描根包含运维配置的额外老库根')
  okc((scanC.json?.candidates ?? []).some((c) => String(c.path).includes('老项目A')), '额外根下的老文件被发现')
  okc((scanC.json?.candidates ?? []).some((c) => String(c.path).includes('.trash') && String(c.path).includes('回收文件')),
    '额外老库根的 .trash 也纳入扫描（蓝图 3-C §6.2：全文件范围含回收站）')
  const prepC = await api.prepare(token, scanC.json.candidates)
  okc(prepC.status === 200 && prepC.json?.ok === true, '额外根扫描结果灌入登记清单 ok:true')

  /* 恢复默认，确认无残留"必须主人给值"的门禁 */
  await api.setConfig(token, { legacyKeys: [], extraRoots: [] })
  const cfgEnd = await api.config(token)
  okc(cfgEnd.status === 200 && cfgEnd.json?.ok, '恢复默认配置后 /config 仍 ok:true')
} finally {
  await stopServer()
  /* Windows 上 junction/占用会让 rmSync 偶发 EPERM：重试几次，仍失败只告警不影响结论。 */
  for (let i = 0; i < 4; i++) {
    try { rmSync(TESTROOT, { recursive: true, force: true }); break }
    catch (e) { if (i === 3) console.warn('[cleanup] 测试根清理失败（不影响结论）：' + String(e).slice(0, 120)); await sleep(300) }
  }
}

console.log('\n[MIGRATION-COMPAT] ' + pass + ' passed, ' + fail + ' failed')
if (fail) {
  console.log('失败项:\n - ' + failures.join('\n - '))
  process.exit(1)
}
