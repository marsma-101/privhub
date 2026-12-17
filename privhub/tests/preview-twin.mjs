#!/usr/bin/env node
/**
 * 预览可用性 / 回收站口径 / 自检计数 —— 2026-12-13 小白实测三项的常驻回归
 *
 * 覆盖（全部指向**行为**，不断言行号）：
 *   ① P0 预览：原路径字节不在、同项目内存在「同名 + 原始磁盘字节数相等」的唯一副本
 *      ⇒ 预览 200 且带 via='twin'（只读回退，不写库）；
 *      副本有歧义（两份同内容）或根本没有 ⇒ 404，且文案**不得**出现「丢失/被移走」；
 *   ② P2 回收站：按项目过滤只认 `project`，项目根下的已删文件不得串进别的项目；
 *   ③ 自检计数：悬空条目超过样本上限（20）时，detail 必须报**真实总数**而不是 20。
 *
 * 自包含：在 tests/.testroot-twin 起隔离实例（端口 3197），只碰该测试根，
 * 绝不触碰 3180/3181 与仓库真实 data/、data-files/。
 *
 *   node tests/preview-twin.mjs
 *
 * @module tests/preview-twin
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  mkdirSync, rmSync, existsSync, readdirSync, unlinkSync, lstatSync, symlinkSync,
} from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const TESTROOT = join(HERE, '.testroot-twin')
const PORT = Number(process.env.PRIVHUB_TWIN_PORT || 3197)
const BASE = `http://127.0.0.1:${PORT}`

let pass = 0
let fail = 0
function ok(cond, msg, detail) {
  if (cond) { pass++ } else { fail++ }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg + (!cond && detail ? '\n     ' + detail : ''))
}

/* ---------------- 隔离实例 ---------------- */

function cleanRoot() {
  if (!existsSync(TESTROOT)) return
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    const p = join(TESTROOT, d)
    try { if (lstatSync(p).isSymbolicLink()) unlinkSync(p) } catch { /* 不存在 */ }
  }
  try { rmSync(TESTROOT, { recursive: true, force: true }) } catch { /* 句柄未释放 */ }
}

function prepareRoot() {
  cleanRoot()
  mkdirSync(TESTROOT, { recursive: true })
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
  }
  mkdirSync(join(TESTROOT, 'data'), { recursive: true })
  for (const p of ['公共', 'P1', 'P2']) mkdirSync(join(TESTROOT, 'data-files', p), { recursive: true })
}

function startServer() {
  return spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function waitReady(ms = 60000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(BASE + '/privhub/api/health', { signal: AbortSignal.timeout(1500) })
      if (r.ok) return true
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

/* ---------------- HTTP 小工具 ---------------- */

async function api(method, path, { token, body, raw } = {}) {
  const headers = {}
  let payload
  if (raw !== undefined) payload = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
  else if (body !== undefined) { payload = Buffer.from(JSON.stringify(body), 'utf8'); headers['content-type'] = 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  if (payload) headers['content-length'] = String(payload.length)
  const res = await fetch(BASE + path, { method, headers, body: payload, signal: AbortSignal.timeout(30000) })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON */ }
  return { status: res.status, text, json }
}

const login = (u, p) => api('POST', '/privhub/api/login', { body: { username: u, password: p } })
const preview = (token, project, path) =>
  api('GET', '/privhub/api/preview?' + new URLSearchParams({ project, path }).toString(), { token })
const list = (token, project, path = '') =>
  api('GET', '/privhub/api/list?' + new URLSearchParams({ project, path }).toString(), { token })
const trashList = (token, project) =>
  api('GET', '/privhub/api/trash-list' + (project ? '?' + new URLSearchParams({ project }) : ''), { token })
/** 建子目录（上传到子目录前必须先建：上传接口不自动建目录）。 */
const mkdir = (token, project, path, name) =>
  api('POST', '/privhub/api/mkdir', { token, body: { project, path, name } })

const POOL = join(TESTROOT, 'data-files', '.pool')
function poolSnapshot() {
  try { return new Set(readdirSync(POOL)) } catch { return new Set() }
}
/** 上传并返回这次新落盘的池文件绝对路径（按「上传前后池目录差集」定位，不猜命名）。 */
async function uploadAndFindPoolFile(token, project, path, name, content) {
  const before = poolSnapshot()
  const r = await api('POST', '/privhub/api/upload?' + new URLSearchParams({ project, path, name }).toString(), {
    token, raw: content,
  })
  if (r.status !== 200) return { res: r, poolFile: null }
  const after = poolSnapshot()
  const fresh = [...after].filter((n) => !before.has(n))
  return { res: r, poolFile: fresh.length === 1 ? join(POOL, fresh[0]) : null }
}

/* ---------------- 主体 ---------------- */

async function main() {
  console.log('══ 预览回退 / 回收站口径 / 自检计数（隔离 3197，不碰真实数据）══')
  prepareRoot()
  const child = startServer()
  let serverErr = ''
  child.stderr.on('data', (d) => { serverErr += d.toString() })
  const ready = await waitReady()
  ok(ready, `隔离实例就绪（端口 ${PORT}）`)
  if (!ready) {
    try { child.kill() } catch { /* 忽略 */ }
    process.exit(1)
  }

  try {
    const lr = await login('admin', 'admin123')
    ok(lr.status === 200 && lr.json && lr.json.token, '管理员登录成功')
    const token = lr.json && lr.json.token

    /* ══════════ ① P0：唯一同内容副本 → 200 via=twin ══════════ */
    console.log('\n── ① 预览：原路径读不到时的只读同内容回退 ──')
    /* 注意：同一内容重复上传会命中查重、复用同一物理文件（不落新字节），
     * 所以每个文件用**等长但不同内容**，保证各落一份独立字节。twin 匹配只看磁盘字节数，
     * 内容不同不影响「同名 + 同大小」这一判据。 */
    const bodyOf = (ch) => '# 同一份内容\n\n' + ch.repeat(120)
    const BODY = bodyOf('x')
    /* 上传到子目录前必须先建目录（上传接口不自动建）。 */
    await mkdir(token, 'P1', '', '归档')
    const live = await uploadAndFindPoolFile(token, 'P1', '归档', '初始记忆.md', bodyOf('a'))
    ok(live.res.status === 200 && !!live.poolFile, '先上传一份活副本（归档/初始记忆.md）')
    const ghost = await uploadAndFindPoolFile(token, 'P1', '', '初始记忆.md', bodyOf('b'))
    ok(ghost.res.status === 200 && !!ghost.poolFile, '再上传同内容同名文件到项目根')
    /* 把根目录那份的池字节从磁盘删掉（模拟索引行悬空）。只动测试根。 */
    if (ghost.poolFile) { try { unlinkSync(ghost.poolFile) } catch { /* 忽略 */ } }

    const twin = await preview(token, 'P1', '初始记忆.md')
    ok(twin.status === 200 && twin.json && twin.json.ok === true,
      `原路径字节缺失但存在唯一同内容副本 ⇒ 预览 200（实际 ${twin.status}）`)
    ok(twin.json && twin.json.via === 'twin', '回退响应标记 via=twin（让前端能说明「不是原位置那份」）')
    ok(twin.json && typeof twin.json.note === 'string' && twin.json.note.length > 0, '回退响应带中性说明 note')
    ok(twin.json && String(twin.json.data || '').includes('同一份内容'), '回退返回的正是副本内容')

    /* 活副本仍正常（回退不影响正常读取） */
    const liveRead = await preview(token, 'P1', '归档/初始记忆.md')
    ok(liveRead.status === 200 && !liveRead.json.via, '活副本照常 200，且不标记 via（不是回退）')

    /* ══════════ ② 回退有歧义 / 无副本 → 404 中性文案 ══════════ */
    console.log('\n── ② 预览：歧义或无副本时给中性文案，绝不说「丢失/被移走」 ──')
    /* 造两份同内容同名副本（甲、乙），再把根目录那份删掉 ⇒ 两个候选 = 歧义 */
    await mkdir(token, 'P1', '', '甲')
    await mkdir(token, 'P1', '', '乙')
    const c1 = await uploadAndFindPoolFile(token, 'P1', '甲', '歧义.md', bodyOf('c'))
    const c2 = await uploadAndFindPoolFile(token, 'P1', '乙', '歧义.md', bodyOf('d'))
    const c3 = await uploadAndFindPoolFile(token, 'P1', '', '歧义.md', bodyOf('e'))
    ok(c1.res.status === 200 && c2.res.status === 200 && c3.res.status === 200, '造出「两个同内容副本 + 一个根目录条目」')
    if (c3.poolFile) { try { unlinkSync(c3.poolFile) } catch { /* 忽略 */ } }
    const ambiguous = await preview(token, 'P1', '歧义.md')
    ok(ambiguous.status === 404, `两个同内容副本有歧义 ⇒ 不回退、返回 404（实际 ${ambiguous.status}）`)
    ok(ambiguous.json && ambiguous.json.code === 'E_PREVIEW_UNAVAILABLE', '404 带稳定错误码 E_PREVIEW_UNAVAILABLE')
    const errText = String((ambiguous.json && ambiguous.json.error) || '')
    ok(!/丢失|被移走|不存在/.test(errText), '文案不得出现「丢失 / 被移走 / 不存在」')
    ok(/预览暂不可用/.test(errText), '文案用中性表述「预览暂不可用」')

    const trulyMissing = await preview(token, 'P1', '根本没有这个文件.md')
    ok(trulyMissing.status === 404 && trulyMissing.json && trulyMissing.json.code === 'E_PREVIEW_UNAVAILABLE',
      '完全不存在 + 无副本 ⇒ 404 中性文案（与歧义同一出口）')

    /* ══════════ ③ P2：回收站按项目过滤，不串项目根文件 ══════════ */
    console.log('\n── ③ 回收站：项目根下的已删文件不得串进别的项目 ──')
    await uploadAndFindPoolFile(token, 'P2', '', 'P2根文件.md', '# P2\n')
    const del = await api('POST', '/privhub/api/delete', { token, body: { project: 'P2', path: 'P2根文件.md' } })
    ok(del.status === 200 && del.json && del.json.ok, '在 P2 删除一个项目根下的文件')
    const p1Trash = await trashList(token, 'P1')
    ok(p1Trash.status === 200 && Array.isArray(p1Trash.json.trash), 'P1 回收站可读')
    const leaked = (p1Trash.json.trash || []).filter((t) => t.project === 'P2')
    ok(leaked.length === 0, `P1 回收站不应出现 P2 的条目（实际混入 ${leaked.length} 条）`)
    const p2Trash = await trashList(token, 'P2')
    ok((p2Trash.json.trash || []).some((t) => t.name === 'P2根文件.md'), 'P2 自己的回收站里能找到该文件')
    /* 无 project 参数时仍返回全部（口径不变） */
    const allTrash = await trashList(token)
    ok((allTrash.json.trash || []).some((t) => t.project === 'P2'), '不带 project 参数时仍返回全部可见条目')

    /* ══════════ ④ 自检计数：悬空超过 20 条时报真实总数 ══════════ */
    console.log('\n── ④ 自检：悬空条目超过样本上限时 detail 报真实总数 ──')
    const N = 26
    await mkdir(token, 'P2', '', '悬空')
    let made = 0
    for (let i = 0; i < N; i++) {
      const up = await uploadAndFindPoolFile(token, 'P2', '悬空', `dangling-${i}.md`, 'dangling ' + i + '\n')
      if (up.res.status === 200 && up.poolFile) { try { unlinkSync(up.poolFile); made++ } catch { /* 忽略 */ } }
    }
    ok(made === N, `造出 ${N} 条悬空索引（实际 ${made}）`)
    const doc = await api('GET', '/privhub/api/doctor/check', { token })
    ok(doc.status === 200 && doc.json && Array.isArray(doc.json.checks), '自检接口可读')
    const ip = (doc.json.checks || []).find((c) => c.id === 'index-pool')
    ok(!!ip, '自检含 index-pool 检查项')
    const detail = String((ip && ip.detail) || '')
    const reported = Number((/(\d+)\s*个索引条目/.exec(detail) || [])[1] || NaN)
    ok(Number.isFinite(reported) && reported >= N,
      `detail 报出真实总数（≥ 造的 ${N} 条；实际 ${reported}）：${detail}`)
    ok(Array.isArray(ip && ip.samples) && ip.samples.length <= 20,
      `samples 仍按上限截断（实际 ${ip && ip.samples ? ip.samples.length : 'n/a'} 条）`)
    ok(Number.isFinite(reported) && reported > (ip.samples || []).length,
      '总数大于样本数 ⇒ 没有被样本上限冒充（这正是修掉的计数 bug）')

    if (serverErr.trim()) console.log('\n[server stderr 尾部]\n' + serverErr.trim().split('\n').slice(-8).join('\n'))
  } finally {
    try { child.kill() } catch { /* 忽略 */ }
    await new Promise((r) => setTimeout(r, 400))
    cleanRoot()
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('测试异常：', e)
  try { cleanRoot() } catch { /* 忽略 */ }
  process.exit(1)
})
