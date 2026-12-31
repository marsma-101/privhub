/**
 * frontend-issue18-ui.mjs — issue#18 小白 REVISE 前端呈现层回归（真 Vue 3.5 + 最小 DOM 桩）
 *
 * 覆盖小白 17 张截图指出的 4 类呈现缺陷：
 *   ① 状态看板失败任务与 g8:* 告警可见（不再「失败任务 0」冒充成功）；
 *   ② 自动备份页/概览/状态看板/设置的大白话暂停说明与矛盾文案修正；
 *   ③ 橙色提示条与「未完成任务」卡片口径一致、不甩裸接口路径；
 *   ④ #17 空壳徽标与人工收口出口不回退。
 *
 * 纯组件级（不 spawn 服务、不碰 3180/3181）：
 *   node tests/frontend-issue18-ui.mjs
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
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}

/* ---------- 最小 DOM 桩 ---------- */
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', hellip: '\u2026' }
const decodeEntities = (s) => String(s).replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, n) => (NAMED[n] !== undefined ? NAMED[n] : m))
function makeEl(tag) {
  const el = {
    nodeType: 1, tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null,
    _attrs: {}, _text: '', _html: '', _listeners: {}, value: '', className: '',
    style: { setProperty() {}, removeProperty() {} },
    classList: { add(...n) { this._owner.className = (this._owner.className + ' ' + n.join(' ')).trim() }, remove() {}, _owner: null },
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
    setAttribute(k, v) { this._attrs[k] = String(v) },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null },
    removeAttribute(k) { delete this._attrs[k] },
    appendChild(c) { c.parentNode = this; this.children.push(c); return c },
    insertBefore(c, ref) { c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c },
    remove() { if (this.parentNode) this.parentNode.removeChild(this) },
    addEventListener() {}, removeEventListener() {},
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
  console, setTimeout: () => 0, clearTimeout: () => {},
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

/* ---------- 与 3211 复验夹具同源的只读 stub ---------- */
const now = Date.now()
const HOUR = 3600000
const FIXTURE = {
  jobs: { ok: true, total: 1, jobs: [
    { jobId: 'J-ISSUE18-VERIFY-SHELL', status: 'running', action: 'backup:run', target: '*', openedAt: now - 20 * 60000, ok: 0, total: 0, failed: 0, error: '' },
  ], failedJobs: [
    { jobId: 'J-ISSUE18-VERIFY-FAILED', status: 'failed', action: 'backup:run', target: '*', openedAt: now - 10 * 60000, closedAt: now - 9 * 60000, error: '注入：快照失败', ok: 0, total: 1, failed: 1 },
  ], alerts: [
    { action: 'g8:job-close-failed', target: 'J-ISSUE18-VERIFY-FAILED', at: now - 9 * 60000, detail: 'g8:jobClose 失败（任务可能残留 running）: 注入：快照失败' },
    { action: 'backup:engine-not-ready', target: '*', at: now - 8 * 60000, detail: 'g8:engine-not-ready 注入：git 不可用' },
  ] },
  health: { ok: true, healthy: true, jobs: { incomplete: 1, failed: 1 } },
  drain: { ok: true, drained: true, pending: 0, stale: 0, emptyShellCount: 1,
    emptyShells: [{ jobId: 'J-ISSUE18-VERIFY-SHELL', action: 'backup:run', ageMinutes: 20 }],
    hint: '当前没有挡住切换的任务，可以继续蓝绿切换；账本里还有 1 个 0 原子空跑任务（超过 5 分钟，没有任何可续跑步骤），管理员在下方点「人工收口空跑」即可收口。' },
  backup: { ok: true, gitAvailable: true, autoBackup: false, gitProbeReason: '', gitProbeAt: now,
    consecutiveFailures: 3, paused: true, pausedUntil: now + 6 * HOUR, lastFailureAt: now - 2 * HOUR,
    lastError: '注入：git 不可用（#18 验收夹具）', scope: { files: 'G:\\data-files', system: [] }, maintenance: {} },
  backupList: { ok: true, snapshots: [] },
  overviewMisc: {
    '/privhub/api/admin/users?limit=1': { ok: true, total: 2 },
    '/privhub/api/projects': { ok: true, projects: [{ id: 'p1' }] },
    '/privhub/api/acl/rules': { ok: true, rules: [] },
    '/privhub/api/audit/stats': { ok: true, entries: 6 },
    '/privhub/api/trash-list': { ok: true, trash: [] },
    '/privhub/api/volumes/list': { ok: true, volumes: [] },
    '/privhub/api/audit?limit=5': { ok: true, entries: [] },
  },
}
const PrivHubStub = {
  api: async (path) => {
    const bare = String(path).split('?')[0]
    if (bare.endsWith('/status/jobs')) return FIXTURE.jobs
    if (bare.endsWith('/status/health')) return FIXTURE.health
    if (bare.endsWith('/status/drain')) return FIXTURE.drain
    if (bare.endsWith('/status/replay')) return { ok: true, plan: { replayable: false, steps: [] } }
    if (bare.endsWith('/gitbackup/status')) return FIXTURE.backup
    if (bare.endsWith('/backup/list')) return FIXTURE.backupList
    if (FIXTURE.overviewMisc[path]) return FIXTURE.overviewMisc[path]
    return { ok: false, error: 'no fixture ' + path }
  },
  AUTH: { user: { role: 'sys_admin', username: 'admin', displayName: '系统管理员' } },
  toast: () => {}, nav: {}, bus: { on: () => () => {} }, manifests: {}, barItems: [],
  isSystemAdmin: () => true, isManager: () => true,
  Vue,
}
globalThis.PrivHub = PrivHubStub
windowStub.PrivHub = PrivHubStub
windowStub.Vue = Vue

function textOf(el) {
  if (!el) return ''
  const own = String(el._text || (el.nodeType === 3 ? el.textContent : '') || '')
  const kids = (el.children || []).map((c) => textOf(c)).filter(Boolean)
  return (own + ' ' + kids.join(' ')).replace(/\s+/g, ' ').trim()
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

/* ---------- A. 状态看板 StatusPanel ---------- */
console.log('\n══ A. 状态看板：失败任务 / g8 告警 / 暂停说明 / 提示条一致性 ══')
const { StatusPanel } = await import('file:///' + join(CLIENT, 'status-panel.js').replace(/\\/g, '/'))
ok(!!StatusPanel && !!StatusPanel.template, 'status-panel.js 导出 StatusPanel（含 template）')
const appA = Vue.createApp(StatusPanel)
const hostA = makeEl('div')
appA.mount(hostA)
await flush(); await flush()
ok(hostA.children.length > 0, 'StatusPanel 挂载成功（渲染出真实 DOM 节点）')
const allA = textOf(hostA)
{
  const failCard = collectByClass(hostA, 'ad-status-fail-card')[0]
  ok(!!failCard && /1/.test(textOf(failCard)) && !/失败任务\s*0/.test(textOf(failCard)),
    '失败任务卡片显示 1（夹具 1 条已收口失败，另有 1 条空壳进行中），不再「失败任务 0」（实测 ' + textOf(failCard) + '）')
  const failed = collectByClass(hostA, 'ad-status-failed').find((e) => String(e.className || '').includes('ad-status-failed') && textOf(e).includes('失败任务'))
  ok(!!failed && textOf(failed).includes('J-ISSUE18-VERIFY-FAILED') && textOf(failed).includes('注入：快照失败'),
    '失败任务列表显示 job_id 与中文失败原因（实测 ' + (failed ? textOf(failed).slice(0, 140) : '无') + '）')
  const alerts = collectByClass(hostA, 'ad-status-failed').find((e) => textOf(e).includes('备份告警记录'))
  ok(!!alerts && textOf(alerts).includes('自动备份没能正常收尾') && textOf(alerts).includes('g8:jobClose 失败'),
    'g8:* 告警翻译为人话并保留原始原因（实测 ' + (alerts ? textOf(alerts).slice(0, 140) : '无') + '）')
  const banner = collectByClass(hostA, 'ad-status-alert')[0]
  ok(!!banner && /连续失败 3 次/.test(textOf(banner)) && /6 小时/.test(textOf(banner))
    && /到点会自动重试/.test(textOf(banner)) && /自动清零/.test(textOf(banner))
    && /注入：git 不可用/.test(textOf(banner)),
    '状态看板暂停横幅含「3 次→6 小时→到点自动重试→成功自动清零」与失败原因')
  const hint = collectByClass(hostA, 'ad-status-hint')[0]
  ok(!!hint && !/POST \/privhub\/api\/status\/close/.test(textOf(hint)) && !/无未完成任务/.test(textOf(hint))
    && /人工收口空跑/.test(textOf(hint)),
    '橙色提示条与卡片口径一致、不甩裸接口路径（实测 ' + (hint ? textOf(hint) : '无') + '）')
  ok(allA.includes('空跑/待收口') && allA.includes('人工收口空跑'), '#17 空壳徽标与收口出口不回退')
}
appA.unmount()

/* ---------- B. 自动备份页 BackupPanel + 概览 OverviewPanel ---------- */
console.log('\n══ B. 自动备份页与概览：暂停大白话 / 矛盾文案修正 ══')
const { BackupPanel, OverviewPanel } = await import('file:///' + join(CLIENT, 'panels.js').replace(/\\/g, '/'))
ok(!!BackupPanel && !!OverviewPanel, 'panels.js 导出 BackupPanel 与 OverviewPanel')
const appB = Vue.createApp(BackupPanel)
const hostB = makeEl('div')
appB.mount(hostB)
await flush(); await flush()
const allB = textOf(hostB)
{
  ok(/已暂停（连续失败 3 次/.test(allB) && !/自动备份\s*未运行/.test(allB),
    '自动备份行如实显示「已暂停（连续失败 3 次）」，不再「未运行」（实测 ' + allB.slice(0, 160) + '）')
  const banner = collectByClass(hostB, 'ad-warn-block').find((e) => textOf(e).includes('自动备份为什么没跑'))
  ok(!!banner && /6 小时/.test(textOf(banner)) && /到点会自动重试/.test(textOf(banner))
    && /自动清零/.test(textOf(banner)) && /注入：git 不可用/.test(textOf(banner))
    && /不会每 60 分钟再冒出一个新空壳任务/.test(textOf(banner)),
    '自动备份页暂停横幅给出失败原因、暂停时长、到点重试与自动清零')
  ok(!/自动备份每 60 秒检测一次文件变更/.test(allB), '删掉与真实调度（60 分钟 + 3 次暂停）矛盾的「每 60 秒检测变更」文案')
  ok(!/git 可用\s*是/.test(allB) && allB.includes('git 探测结果')
    && allB.includes('本机 git 命令能找到，但不代表备份能成功'),
    '二轮 REVISE：不再单独写「git 可用：是」与失败原因打架，改显示探测原因并说明装了 git 不代表备份成功')
}
appB.unmount()

const appC = Vue.createApp(OverviewPanel)
const hostC = makeEl('div')
appC.mount(hostC)
await flush(); await flush()
const allC = textOf(hostC)
ok(allC.includes('自动备份已暂停') && allC.includes('连续失败 3 次') && allC.includes('注入：git 不可用')
  && allC.includes('查看状态看板'),
  '管理概览显示暂停原因、失败原因与到状态看板的跳转（实测 ' + allC.slice(0, 200) + '）')
appC.unmount()

/* 二轮 REVISE：从自动备份点回管理概览 = 30s 缓存命中重挂（reloadToken 不变，无 ↻/F5）；
 * 提醒条必须在场且带真实原因，不能依赖刷新才回来。 */
const appC2 = Vue.createApp(OverviewPanel)
const hostC2 = makeEl('div')
appC2.mount(hostC2)
await flush(); await flush(); await flush(); await flush()
const warn2 = collectByClass(hostC2, 'ad-warn-block').find((e) => textOf(e).includes('自动备份需要留意'))
ok(!!warn2 && textOf(warn2).includes('自动备份已暂停') && textOf(warn2).includes('注入：git 不可用')
  && textOf(warn2).includes('查看状态看板'),
  '二轮 REVISE：缓存命中重进管理概览仍有黄色提醒条与真实失败原因（实测 ' + (warn2 ? textOf(warn2).slice(0, 120) : '无') + '）')
appC2.unmount()

/* ---------- C. 设置页静态契约 ---------- */
console.log('\n══ C. 设置页：备份频率旁暂停说明 ══')
const settingsSrc = readFileSync(join(ROOT, 'plugins', 'privhub-shell', 'client', 'settings.js'), 'utf8')
ok(settingsSrc.includes('backupPauseNote') && /data-role="backup-pause-note"/.test(settingsSrc)
  && /连续失败 3 次会自动暂停 6 小时/.test(settingsSrc),
  '设置页「备份频率」旁展示连续失败 3 次→暂停 6 小时→自动清零与最近失败原因')

console.log(`\n${'='.repeat(64)}`)
console.log(`  issue#18 前端呈现回归：${pass} 通过 / ${fail} 失败`)
for (const f of failures) console.log('  ❌ ' + f)
console.log('='.repeat(64))
process.exit(fail === 0 ? 0 : 1)
