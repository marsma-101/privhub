/**
 * frontend-issue13-ui.mjs — issue#13「自带问题」前端界面回归（小白前端测试套件）
 *
 * 为什么需要这一套：
 *   cc 的 issue#13 修复只动了后端（/status/drain 加 stale/staleJobs/thresholdsMs、
 *   /status/close 人工收口），前端两个面板（status-panel.js / update/index.js）并不同步。
 *   实测（2026-12-21，隔离实例 3192 + 3207）发现：
 *     · mixed 场景（有新鲜任务）：/status/drain 的 hint 含「另有 N 个超时僵尸任务」，
 *       状态看板会显示该 hint（v-if=!drained 成立）——僵尸有「文案级」提示；
 *     · pure 场景（只有僵尸、无新鲜任务）：drained=true ⇒ hint 被 v-if 隐藏，
 *       状态看板显示「可切换」、任务列表里僵尸仍标「进行中」，管理员看不到任何
 *       僵尸存在，也拿不到「手动收口」出口指引 —— 这是「自带问题」。
 *   这些界面行为此前从无前端测试覆盖（cc 只有 HTTP 层 + 源码级断言）。
 *
 * 做法：用项目自带 Vue 3.5 + 最小 DOM 桩，在 Node 里真实加载 status-panel.js
 *   并挂载 StatusPanel；注入可控的 drain/jobs fixture，断言**渲染出来的界面文本**
 *   与任务行状态（真实行为，非源码 grep、非空断言）。
 *
 *   node tests/frontend-issue13-ui.mjs
 *
 * 端口：本套件为纯组件级（不 spawn 服务），不碰 3180/3181。
 * @module tests/frontend-issue13-ui
 */
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLIENT = join(ROOT, 'plugins', 'privhub-admin-console', 'client')

let pass = 0
let fail = 0
const failures = []
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}

/* ---------- 最小 DOM 桩（与 admin-console.mjs 同款，精简版） ---------- */
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '\u00a9', hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', times: '\u00d7', middot: '\u00b7', bull: '\u2022' }
function decodeEntities(s) {
  return String(s).replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, n) => (NAMED[n] !== undefined ? NAMED[n] : m))
}
function makeEl(tag) {
  const el = {
    nodeType: 1, tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null,
    _attrs: {}, _text: '', _html: '', _listeners: {}, value: '', className: '',
    style: { setProperty() {}, removeProperty() {} },
    classList: {
      add(...n) { this._owner.className = (this._owner.className + ' ' + n.join(' ')).trim() },
      remove(...n) { const d = new Set(n); this._owner.className = String(this._owner.className).split(/\s+/).filter((c) => c && !d.has(c)).join(' ') },
      _owner: null,
    },
    get textContent() { return this._text },
    set textContent(v) { this._text = String(v == null ? '' : v) },
    get innerHTML() { return this._html },
    set innerHTML(v) {
      const html = String(v); this._html = html
      this._text = decodeEntities(html.replace(/<[^>]*>/g, ''))
      this.children = []
      const tagRe = /<([a-zA-Z][\w-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*\/?>/g
      let m
      while ((m = tagRe.exec(html)) !== null) {
        const child = makeEl(m[1]); const attrRe = /([\w:.-]+)\s*=\s*"([^"]*)"/g; let a
        while ((a = attrRe.exec(m[2] || '')) !== null) child._attrs[a[1]] = decodeEntities(a[2])
        this.children.push(child)
      }
    },
    get firstChild() { return this.children[0] || null },
    get nextSibling() { const p = this.parentNode; if (!p || !p.children) return null; const i = p.children.indexOf(this); return i >= 0 ? (p.children[i + 1] || null) : null },
    get previousSibling() { const p = this.parentNode; if (!p || !p.children) return null; const i = p.children.indexOf(this); return i > 0 ? (p.children[i - 1] || null) : null },
    setAttribute(k, v) { this._attrs[k] = String(v) },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null },
    removeAttribute(k) { delete this._attrs[k] },
    appendChild(c) { c.parentNode = this; this.children.push(c); return c },
    insertBefore(c, ref) { c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c },
    remove() { if (this.parentNode) this.parentNode.removeChild(this) },
    addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn) },
    removeEventListener() {},
    dispatch(type, ev) {
      const e = Object.assign({ type, target: this, preventDefault() {}, stopPropagation() {} }, ev || {})
      for (const fn of (this._listeners[type] || []).slice()) fn(e); return e
    },
    querySelector: () => null, querySelectorAll: () => [], cloneNode() { return makeEl(tag) },
    contains: () => false, getRootNode() { return documentStub },
  }
  el.classList._owner = el
  return el
}
const headChildren = []
const documentStub = {
  head: makeEl('head'), body: makeEl('body'), documentElement: makeEl('html'), activeElement: null,
  createElement: (t) => makeEl(t),
  createTextNode: (t) => ({ nodeType: 3, children: null, parentNode: null, textContent: String(t == null ? '' : t),
    get nextSibling() { const p = this.parentNode; if (!p || !p.children) return null; const i = p.children.indexOf(this); return i >= 0 ? (p.children[i + 1] || null) : null },
    remove() { if (this.parentNode) this.parentNode.removeChild(this) }, cloneNode() { return documentStub.createTextNode(this.textContent) } }),
  createComment: () => makeEl('#comment'),
  querySelector: (sel) => { const m = /^style\[([\w-]+)\]$/.exec(String(sel)); if (!m) return null; return headChildren.find((e) => Object.prototype.hasOwnProperty.call(e._attrs, m[1])) || null },
  querySelectorAll: () => [], getElementById: () => null,
  addEventListener() {}, removeEventListener() {},
}
documentStub.head.appendChild = (c) => { headChildren.push(c); return c }
documentStub.body.appendChild = (c) => c

function setGlobal(name, value) {
  try { globalThis[name] = value } catch { /* readonly */ }
  if (globalThis[name] === value) return
  try { Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false }) } catch { /* ignore */ }
}
const windowStub = { document: documentStub, addEventListener() {}, removeEventListener() {}, confirm: () => true }
setGlobal('window', windowStub)
setGlobal('document', documentStub)
setGlobal('navigator', { userAgent: 'node-test' })
setGlobal('location', { hash: '' })
class ElementStub {}
class SVGElementStub extends ElementStub {}
class MathMLElementStub extends ElementStub {}
const DOM_GLOBALS = { Element: ElementStub, SVGElement: SVGElementStub, MathMLElement: MathMLElementStub, ShadowRoot: class {}, Document: class {}, ResizeObserver: class { observe() {} disconnect() {} } }
for (const [k, v] of Object.entries(DOM_GLOBALS)) setGlobal(k, v)

/* ---------- 加载 Vue ---------- */
const vuePath = join(ROOT, 'frontend', 'vue.global.prod.js')
ok(existsSync(vuePath), '找到骨架自带 Vue')
const vueCtx = {
  console,
  setTimeout: () => 0, clearTimeout: () => {},
  setInterval: () => 0, clearInterval: () => {},
  queueMicrotask, Promise, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
  Map, Set, WeakMap, WeakSet, Symbol, RegExp, Function, Buffer, Reflect, Proxy, Intl,
  document: documentStub, navigator: { userAgent: 'node-test' }, location: { hash: '' },
  addEventListener() {}, removeEventListener() {}, requestAnimationFrame: (fn) => { fn(0); return 0 },
  ...DOM_GLOBALS,
}
vueCtx.window = vueCtx; vueCtx.self = vueCtx; vueCtx.globalThis = vueCtx
vm.createContext(vueCtx)
vm.runInContext(readFileSync(vuePath, 'utf8'), vueCtx, { filename: 'vue.global.prod.js' })
const Vue = vueCtx.Vue
setGlobal('Vue', Vue)
ok(!!Vue && typeof Vue.reactive === 'function', 'Vue 已加载（' + (Vue && Vue.version) + '）')

/* ---------- 注入可控 drain/jobs fixture 的 window.PrivHub.api ---------- */
const DAY = 24 * 3600 * 1000
const now = Date.now()
const FIXTURES = {
  healthy: {
    drain: { ok: true, drained: true, pending: 0, stale: 0, staleJobs: [], thresholdsMs: DAY, hint: '无未完成任务，可继续蓝绿切换' },
    jobs: { ok: true, jobs: [], total: 0, note: '' },
    health: { ok: true, healthy: true, jobs: { incomplete: 0 } },
  },
  mixed: {
    drain: { ok: true, drained: false, pending: 1, stale: 1, thresholdsMs: DAY,
      staleJobs: [{ jobId: 'J-ZOMBIE-OLD', action: 'g7:move', target: '老库僵尸', ageHours: 48 }],
      hint: '仍有 1 个未完成任务，另有 1 个超时僵尸任务，请先等待完成或逐任务重试后再切换' },
    jobs: { ok: true, total: 2, note: '', jobs: [
      { jobId: 'J-ZOMBIE-OLD', status: 'running', action: 'g7:move', target: '老库僵尸', openedAt: now - 48 * DAY, ok: 0, total: 0 },
      { jobId: 'J-FRESH-RUN', status: 'running', action: 'g7:move', target: '新任务', openedAt: now - 60000, ok: 0, total: 0 },
    ] },
    health: { ok: true, healthy: true, jobs: { incomplete: 2 } },
  },
  pure: {
    drain: { ok: true, drained: true, pending: 0, stale: 1, thresholdsMs: DAY,
      staleJobs: [{ jobId: 'J-ZOMBIE-OLD', action: 'g7:move', target: '老库僵尸', ageHours: 48 }],
      hint: '无活跃未完成任务，但有 1 个超时僵尸任务（>24h）占用账本；建议管理员逐个手动收口（POST /privhub/api/status/close）后再切换' },
    jobs: { ok: true, total: 1, note: '', jobs: [
      { jobId: 'J-ZOMBIE-OLD', status: 'running', action: 'g7:move', target: '老库僵尸', openedAt: now - 48 * DAY, ok: 0, total: 0 },
    ] },
    health: { ok: true, healthy: true, jobs: { incomplete: 1 } },
  },
  /* issue#17：纯 0 原子空壳（drained=true、emptyShells=1） */
  emptyShell: {
    drain: { ok: true, drained: true, pending: 0, stale: 0, emptyShellCount: 1, emptyShellGraceMs: 5 * 60 * 1000,
      staleJobs: [], emptyShells: [{ jobId: 'J-ISSUE17-SHELL', action: 'backup:run', target: '*', ageMinutes: 20 }],
      thresholdsMs: DAY, hint: '无未完成任务，可继续蓝绿切换；另有 1 个 0 原子空跑任务（>5 分钟）不阻塞切换，管理员可手动收口（POST /privhub/api/status/close）' },
    jobs: { ok: true, total: 1, note: '', jobs: [
      { jobId: 'J-ISSUE17-SHELL', status: 'running', action: 'backup:run', target: '*', openedAt: now - 20 * 60 * 1000, ok: 0, total: 0 },
    ] },
    health: { ok: true, healthy: true, jobs: { incomplete: 1 } },
  },
}
let CUR = FIXTURES.healthy
const apiCalls = []
const closeCalls = []
const PrivHubStub = {
  api: async (path, opts) => {
    apiCalls.push(path)
    const bare = String(path).split('?')[0]
    if (bare.endsWith('/status/drain')) return CUR.drain
    if (bare.endsWith('/status/jobs')) return CUR.jobs
    if (bare.endsWith('/status/health')) return CUR.health
    if (bare.endsWith('/status/replay')) return { ok: true, plan: { replayable: false, status: 'running', steps: [] } }
    if (bare.endsWith('/status/close')) {
      closeCalls.push({ path, opts })
      return { ok: true, jobId: 'J-ZOMBIE-OLD', status: 'failed', note: '僵尸任务已收口为 failed' }
    }
    return { ok: false, error: 'no fixture ' + path }
  },
  AUTH: { user: { role: 'sys_admin' } },
  toast: () => {},
  Vue,
}
globalThis.PrivHub = PrivHubStub
windowStub.PrivHub = PrivHubStub

/* ---------- 真实加载 status-panel.js 并挂载 StatusPanel ---------- */
const { StatusPanel } = await import('file:///' + join(CLIENT, 'status-panel.js').replace(/\\/g, '/'))
ok(!!StatusPanel && !!StatusPanel.template, 'status-panel.js 导出 StatusPanel（含 template）')

function textOf(el) {
  const own = String(el._text || '')
  const kids = (el.children || []).map((c) => textOf(c)).filter(Boolean)
  return (own + ' ' + kids.join(' ')).replace(/\s+/g, ' ').trim()
}
function findByClass(root, cls) {
  if (!root || !root.children) return null
  for (const c of root.children) {
    if (String(c.className || '').split(/\s+/).includes(cls)) return c
    const hit = findByClass(c, cls); if (hit) return hit
  }
  return null
}
function collectByClass(root, cls, out = []) {
  if (!root || !root.children) return out
  for (const c of root.children) {
    if (String(c.className || '').split(/\s+/).includes(cls)) out.push(c)
    collectByClass(c, cls, out)
  }
  return out
}

function collectByTag(root, tag, out = []) {
  if (!root || !root.children) return out
  for (const c of root.children) {
    if (String(c.tagName || '') === tag) out.push(c)
    collectByTag(c, tag, out)
  }
  return out
}
const flush = () => new Promise((r) => setImmediate(r))

const app = Vue.createApp(StatusPanel)
const host = makeEl('div')
app.mount(host)
ok(host.children.length > 0, 'StatusPanel 挂载成功（渲染出真实 DOM 节点）')
/* 借「刷新」按钮触发 load()（不依赖内部实例），每个场景切换 fixture 后点一次。 */
async function refresh() {
  const btn = collectByTag(host, 'BUTTON').find((b) => textOf(b).includes('刷新'))
  ok(!!btn, '找到「刷新」按钮（触发真实 load()）')
  if (!btn) return
  btn.dispatch('click')
  for (let i = 0; i < 12; i++) await flush()
}

console.log('\n══ 场景 A：健康（无僵尸、drained=true）══')
CUR = FIXTURES.healthy
await refresh()
{
  const cards = collectByClass(host, 'ad-status-card')
  const drainCard = cards.find((c) => textOf(c).includes('蓝绿切换排空'))
  ok(!!drainCard && textOf(drainCard).includes('可切换'), '健康场景：排空卡片显示「可切换」（实测 ' + (drainCard ? textOf(drainCard) : '无') + '）')
  const hint = findByClass(host, 'ad-status-hint')
  ok(!hint, '健康场景：drained=true 且不显示排队 hint（既有行为不变）')
  const staleCard = collectByClass(host, 'ad-status-card').find((c) => textOf(c).includes('超时僵尸任务'))
  ok(!staleCard, '健康场景：不显示「超时僵尸任务」卡（健康态零变化）')
  const closeBtn = collectByTag(host, 'BUTTON').find((b) => textOf(b).includes('人工收口僵尸'))
  ok(!closeBtn, '健康场景：不渲染「人工收口僵尸」按钮（健康态零变化）')
}

console.log('\n══ 场景 B：mixed（新鲜+僵尸、drained=false）══')
CUR = FIXTURES.mixed
await refresh()
{
  const cards = collectByClass(host, 'ad-status-card')
  const drainCard = cards.find((c) => textOf(c).includes('蓝绿切换排空'))
  ok(!!drainCard && textOf(drainCard).includes('未排空'), 'mixed 场景：排空卡片显示「未排空」（实测 ' + (drainCard ? textOf(drainCard) : '无') + '）')
  const hint = findByClass(host, 'ad-status-hint')
  ok(!!hint && /超时僵尸任务/.test(textOf(hint)), 'mixed 场景：显示含「超时僵尸任务」的 hint（v-if=!drained 成立）')
  const jobs = collectByClass(host, 'ad-status-job')
  ok(jobs.length === 2 && jobs.some((j) => textOf(j).includes('J-ZOMBIE-OLD')), 'mixed 场景：任务列表含僵尸 jobId J-ZOMBIE-OLD')
  const zombieRow = jobs.find((j) => textOf(j).includes('J-ZOMBIE-OLD'))
  const freshRow = jobs.find((j) => textOf(j).includes('J-FRESH-RUN'))
  const zBadge = zombieRow ? collectByClass(zombieRow, 'ad-status-badge')[0] : null
  const fBadge = freshRow ? collectByClass(freshRow, 'ad-status-badge')[0] : null
  ok(zBadge && textOf(zBadge).includes('僵尸/超时'), 'mixed 场景：僵尸任务徽标为「僵尸/超时」（实测 ' + (zBadge ? textOf(zBadge).trim() : '无') + '）')
  ok(fBadge && textOf(fBadge).trim() === '进行中', 'mixed 场景：新鲜任务徽标仍为「进行中」（健康任务零变化）')
}

console.log('\n══ 场景 C：纯僵尸（drained=true、stale=1）══')
CUR = FIXTURES.pure
await refresh()
{
  const cards = collectByClass(host, 'ad-status-card')
  const drainCard = cards.find((c) => textOf(c).includes('蓝绿切换排空'))
  ok(!!drainCard && textOf(drainCard).includes('可切换'), '纯僵尸场景：排空卡片仍显示「可切换」（僵尸不计入 pending，实测 ' + (drainCard ? textOf(drainCard) : '无') + '）')
  const staleCard = collectByClass(host, 'ad-status-card').find((c) => textOf(c).includes('超时僵尸任务'))
  ok(!!staleCard && /超时僵尸任务/.test(textOf(staleCard)) && /1/.test(textOf(staleCard)),
    '纯僵尸场景：状态看板显示「超时僵尸任务」卡且计数≥1（实测 ' + (staleCard ? textOf(staleCard) : '无') + '）')
  const hint = findByClass(host, 'ad-status-hint')
  ok(!!hint && /超时僵尸任务/.test(textOf(hint)),
    '纯僵尸场景：drained=true 仍显示含「超时僵尸任务」的 hint（不再被 v-if=!drained 隐藏）')
  ok(!!hint && /status\/close|手动收口/.test(textOf(hint)),
    '纯僵尸场景：hint 带「手动收口 / /status/close」出口指引（实测 ' + (hint ? textOf(hint) : '无') + '）')
  const jobs = collectByClass(host, 'ad-status-job')
  const badge = jobs[0] ? collectByClass(jobs[0], 'ad-status-badge')[0] : null
  ok(jobs.length === 1 && badge && textOf(badge).includes('僵尸/超时'),
    '纯僵尸场景：僵尸任务徽标为「僵尸/超时」而非「进行中」（实测 ' + (badge ? textOf(badge).trim() : '无徽标') + '）')
  const closeBtn = collectByTag(host, 'BUTTON').find((b) => textOf(b).includes('人工收口僵尸'))
  ok(!!closeBtn, '纯僵尸场景：sys_admin 看到「人工收口僵尸」出口按钮')
  /* 点一次真实触发 POST /status/close，验证 job_id 正确回传（危险动作 confirm 桩恒 true）。 */
  const beforeClose = closeCalls.length
  if (closeBtn) closeBtn.dispatch('click')
  for (let i = 0; i < 12; i++) await flush()
  ok(closeCalls.length === beforeClose + 1, '纯僵尸场景：点收口按钮真实发出 /status/close 请求')
  const lastClose = closeCalls[closeCalls.length - 1]
  ok(!!lastClose && !!lastClose.opts && /"job_id":"J-ZOMBIE-OLD"/.test(String(lastClose.opts.body || '')),
    '纯僵尸场景：收口请求带正确 job_id（实测 ' + (lastClose && lastClose.opts ? lastClose.opts.body : '无') + '）')
}

console.log('\n══ 场景 D：纯僵尸 + 非管理员（收口出口按权限隐藏）══')
CUR = FIXTURES.pure
PrivHubStub.AUTH.user.role = 'project_admin'
await refresh()
{
  const closeBtn = collectByTag(host, 'BUTTON').find((b) => textOf(b).includes('人工收口僵尸'))
  ok(!closeBtn, '纯僵尸场景：project_admin 看不到收口按钮（与后端 adminOnly 同门槛）')
}
PrivHubStub.AUTH.user.role = 'sys_admin'

console.log('\n══ 场景 E：issue#17 纯 0 原子空壳（drained=true、emptyShells=1）══')
CUR = FIXTURES.emptyShell
await refresh()
{
  const drainCard = collectByClass(host, 'ad-status-card').find((c) => textOf(c).includes('蓝绿切换排空'))
  ok(!!drainCard && textOf(drainCard).includes('可切换'), '空壳场景：排空卡片显示「可切换」（空壳不阻塞切换）')
  const hint = findByClass(host, 'ad-status-hint')
  ok(!!hint && /0 原子空跑任务/.test(textOf(hint)), '空壳场景：drained=true 仍显示空壳提示与收口出口（实测 ' + (hint ? textOf(hint) : '无') + '）')
  const badge = collectByClass(host, 'ad-status-badge')[0]
  ok(!!badge && textOf(badge).includes('空跑/待收口'), '空壳场景：任务徽标为「空跑/待收口」（实测 ' + (badge ? textOf(badge).trim() : '无') + '）')
  const closeBtn = collectByTag(host, 'BUTTON').find((b) => textOf(b).includes('人工收口空跑'))
  ok(!!closeBtn, '空壳场景：sys_admin 看到「人工收口空跑」出口按钮')
  const beforeClose = closeCalls.length
  if (closeBtn) closeBtn.dispatch('click')
  for (let i = 0; i < 12; i++) await flush()
  const lastClose = closeCalls[closeCalls.length - 1]
  ok(closeCalls.length === beforeClose + 1 && !!lastClose && /"job_id":"J-ISSUE17-SHELL"/.test(String(lastClose.opts?.body || '')),
    '空壳场景：点收口按钮真实发出 /status/close 且带正确 job_id')
  PrivHubStub.AUTH.user.role = 'project_admin'
  await refresh()
  const nonAdminBtn = collectByTag(host, 'BUTTON').find((b) => textOf(b).includes('人工收口空跑'))
  ok(!nonAdminBtn, '空壳场景：非超管看不到空壳收口按钮（鉴权门禁不回退）')
  PrivHubStub.AUTH.user.role = 'sys_admin'
}

console.log(`\n${'='.repeat(64)}`)
console.log(`  issue#13 前端界面回归：${pass} 通过 / ${fail} 失败`)
for (const f of failures) console.log('  ❌ ' + f)
console.log('='.repeat(64))
process.exit(fail === 0 ? 0 : 1)
