/**
 * 前端模板编译回归（显示 bug 防线）
 *
 * 用项目自带的 Vue 3.5 真实编译器，编译骨架与全部插件 client 的 `template:`，
 * 捕获编译错误/警告，并静态检查「模板里引用了未定义的插值变量」。
 *
 * 为什么需要：本项目模板是字符串（无构建链），写错不会在启动时报错，
 * 只在用户打开某个界面时表现为空白或文字缺失。
 * 已知实例：模板编辑面板提示 `{{date}}` 被当插值 → 渲染成空白
 * （files-template/client/index.js，已用 v-pre 修复）。
 *
 *   node tests/frontend-templates.mjs
 *
 * @module tests/frontend-templates
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

let pass = 0
let fail = 0
const failures = []

function ok(cond, msg) {
  if (cond) { pass++ } else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}

/* ---- 1. 在真实 vm 上下文中加载 Vue（提供完整全局，避免桩不完整导致的假错误） ---- */
const vuePath = join(ROOT, 'frontend', 'vue.global.prod.js')
if (!existsSync(vuePath)) {
  console.error('未找到 ' + vuePath)
  process.exit(1)
}

/**
 * 最小 HTML 实体解码（Vue 编译期用它还原 &nbsp; / &amp; / &#39; 等）。
 * Vue 的 decodeHtmlBrowser 会：建一个 div → 设 innerHTML → 读 textContent /
 * getAttribute('value')。因此桩里 innerHTML 必须是会"解析"的 setter。
 */
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '\u00a9', reg: '\u00ae', hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', times: '\u00d7', laquo: '\u00ab', raquo: '\u00bb', middot: '\u00b7', deg: '\u00b0', plusmn: '\u00b1', sect: '\u00a7', para: '\u00b6', bull: '\u2022', dagger: '\u2020', prime: '\u2032', Prime: '\u2033', euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', szlig: '\u00df', agrave: '\u00e0', eacute: '\u00e9', uuml: '\u00fc', ouml: '\u00f6', auml: '\u00e4' }

function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, n) => (NAMED[n] !== undefined ? NAMED[n] : m))
}

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    _html: '',
    textContent: '', nodeValue: '', style: {},
    children: [], childNodes: [], attrs: {},
    set innerHTML(v) {
      const html = String(v)
      this._html = html
      this.textContent = decodeEntities(html.replace(/<[^>]*>/g, ''))
      // Vue 解码【属性】时用的是：
      //   decoder.innerHTML = `<div foo="${raw}">`; return decoder.children[0].getAttribute("foo")
      // 因此必须真的解析出一个子元素并带上属性，否则 children[0] 为 undefined。
      this.children = []
      this.childNodes = []
      const tagRe = /<([a-zA-Z][\w-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*\/?>/g
      let m
      while ((m = tagRe.exec(html)) !== null) {
        const child = makeEl(m[1])
        const attrRe = /([\w:.-]+)\s*=\s*"([^"]*)"/g
        let a
        while ((a = attrRe.exec(m[2] || '')) !== null) {
          child.attrs[a[1]] = decodeEntities(a[2])
        }
        this.children.push(child)
        this.childNodes.push(child)
      }
    },
    get innerHTML() { return this._html },
    setAttribute(k, v) { this.attrs[k] = v },
    getAttribute(k) { return this.attrs[k] ?? null },
    removeAttribute(k) { delete this.attrs[k] },
    appendChild(c) { this.children.push(c); return c },
    removeChild(c) { return c },
    insertBefore(c) { this.children.push(c); return c },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null }, querySelectorAll() { return [] },
    cloneNode() { return makeEl(tag) },
    contains() { return false },
  }
  return el
}

const ctx = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  queueMicrotask, Promise, Date, Math, JSON, Object, Array, String, Number, Boolean, Error,
  Map, Set, WeakMap, WeakSet, Symbol, RegExp, Function, Buffer,
  document: {
    createElement: makeEl,
    createTextNode: (t) => ({ textContent: t, nodeValue: t }),
    createComment: () => makeEl(),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    head: makeEl(),
    body: makeEl(),
    documentElement: makeEl(),
    addEventListener() {}, removeEventListener() {},
  },
  navigator: { userAgent: 'node' },
  location: { href: 'http://localhost/' },
  addEventListener() {}, removeEventListener() {},
}
ctx.window = ctx
ctx.self = ctx
ctx.globalThis = ctx

let Vue = null
try {
  vm.createContext(ctx)
  vm.runInContext(readFileSync(vuePath, 'utf8'), ctx, { filename: 'vue.global.prod.js' })
  Vue = ctx.Vue
  // 关键：Vue.compile 内部用 new Function 生成渲染函数，代码在 Node 的【真实全局】
  // 作用域求值，看不到 vm 上下文里的 Vue / document。必须一并暴露到真实 globalThis，
  // 否则连 <div>hi</div> 都会报 "Vue is not defined"（假错误），
  // 含 HTML 实体（&nbsp; 等）的模板则会报 "reading 'getAttribute'"（解码器需要 document）。
  globalThis.Vue = Vue
  globalThis.document = ctx.document
} catch (e) {
  console.error('加载 Vue 失败：' + e.message)
  process.exit(1)
}
ok(Vue && typeof Vue.compile === 'function', 'Vue 编译器可用（' + (Vue && Vue.version) + '）')

/* ---- 2. 收集模板 ---- */
function collectFiles() {
  const out = []
  const skeleton = join(ROOT, 'frontend', 'index.html')
  if (existsSync(skeleton)) out.push({ name: 'frontend/index.html', file: skeleton })
  const pluginsDir = join(ROOT, 'plugins')
  for (const d of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('_')) continue
    const clientDir = join(pluginsDir, d.name, 'client')
    if (!existsSync(clientDir)) continue
    for (const f of readdirSync(clientDir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith('.js')) continue
      out.push({ name: 'plugins/' + d.name + '/client/' + f.name, file: join(clientDir, f.name) })
    }
  }
  return out
}

/** 取出 `template: \`...\`` 字符串（含模板起始行号）。 */
function extractTemplates(src) {
  const out = []
  let i = 0
  while (true) {
    const at = src.indexOf('template:', i)
    if (at < 0) break
    let j = at + 'template:'.length
    while (j < src.length && /\s/.test(src[j])) j++
    const quote = src[j]
    const line = src.slice(0, at).split('\n').length
    if (quote === '`') {
      let k = j + 1, depth = 0, end = -1
      while (k < src.length) {
        const ch = src[k]
        if (ch === '\\') { k += 2; continue }
        if (ch === '$' && src[k + 1] === '{') { depth++; k += 2; continue }
        if (depth > 0 && ch === '}') { depth--; k++; continue }
        if (depth === 0 && ch === '`') { end = k; break }
        k++
      }
      if (end > 0) { out.push({ html: src.slice(j + 1, end), line }); i = end + 1; continue }
    } else if (quote === "'" || quote === '"') {
      let k = j + 1
      while (k < src.length && src[k] !== quote) { if (src[k] === '\\') k++; k++ }
      out.push({ html: src.slice(j + 1, k), line })
      i = k + 1
      continue
    }
    i = at + 9
  }
  return out
}

/** 把 ${...} 替换为占位符（本测试只关心 HTML 部分）。 */
function normalize(html) {
  let out = '', i = 0
  while (i < html.length) {
    if (html[i] === '$' && html[i + 1] === '{') {
      let depth = 1, k = i + 2
      while (k < html.length && depth > 0) {
        if (html[k] === '{') depth++
        else if (html[k] === '}') depth--
        k++
      }
      out += 'EXPR'; i = k; continue
    }
    out += html[i]; i++
  }
  return out
}

function compileTemplate(html) {
  const errors = [], warnings = []
  try {
    Vue.compile(normalize(html), {
      onError: (e) => errors.push(e.message || String(e)),
      onWarn: (w) => warnings.push(w.message || String(w)),
    })
  } catch (e) { errors.push(e.message || String(e)) }
  return { errors, warnings }
}

console.log('\n── 模板编译检查 ──')
const files = collectFiles()
let totalTemplates = 0
const withErrors = [], withWarnings = []

for (const f of files) {
  const src = readFileSync(f.file, 'utf8')
  for (const t of extractTemplates(src)) {
    totalTemplates++
    const { errors, warnings } = compileTemplate(t.html)
    for (const e of errors) withErrors.push(`${f.name}:${t.line}  ${e}`)
    for (const w of warnings) withWarnings.push(`${f.name}:${t.line}  ${w}`)
  }
}

ok(totalTemplates > 0, `扫描到 ${totalTemplates} 个模板（${files.length} 个前端文件）`)
ok(withErrors.length === 0, `模板编译零错误${withErrors.length ? '（' + withErrors.length + ' 个）' : ''}`)
for (const e of withErrors.slice(0, 15)) console.log('       ' + e)
ok(withWarnings.length === 0, `模板编译零警告${withWarnings.length ? '（' + withWarnings.length + ' 个）' : ''}`)
for (const w of withWarnings.slice(0, 15)) console.log('       ' + w)

/* ---- 3. 插值变量检查（正确处理 v-for 作用域与 v-pre） ---- */
console.log('\n── 模板插值变量检查 ──')

const GLOBALS = new Set(['fileIcon', 'previewImageUrl', 'previewPdfUrl', 'applyTheme', 'Math', 'Date', 'JSON', 'String', 'Number'])

/** 收集模板内所有 v-for 引入的局部变量名（含 (item, index) 形式与解构）。 */
function collectLoopVars(html) {
  const vars = new Set()
  const re = /v-for\s*=\s*"([^"]*)"/g
  let m
  while ((m = re.exec(html)) !== null) {
    const expr = m[1]
    const inPart = expr.split(/\s+(?:in|of)\s+/)[0].trim()
    // (a, b) 或 a 或 {x, y}
    const names = inPart.replace(/[(){}[\]]/g, ' ').split(/[\s,]+/).filter(Boolean)
    for (const n of names) if (/^[A-Za-z_$][\w$]*$/.test(n)) vars.add(n)
  }
  // v-slot / #default="{ x }"
  const slotRe = /(?:v-slot|#[\w-]*)\s*=\s*"\{([^}]*)\}"/g
  while ((m = slotRe.exec(html)) !== null) {
    for (const n of m[1].split(',').map(s => s.trim().split(':')[0]).filter(Boolean)) {
      if (/^[A-Za-z_$][\w$]*$/.test(n)) vars.add(n)
    }
  }
  return vars
}

/** 去掉带 v-pre 的元素整段（其内容不参与编译）。 */
function stripVPre(html) {
  return html.replace(/<[^>]*\bv-pre\b[^>]*>[\s\S]*?<\/[a-zA-Z][\w-]*>/g, '')
}

function findUndefined(file, src) {
  const problems = []
  for (const t of extractTemplates(src)) {
    const html = stripVPre(t.html)
    const loopVars = collectLoopVars(html)
    const re = /\{\{\s*([A-Za-z_$][\w$]*)\s*\}\}/g
    let m
    const seen = new Set()
    while ((m = re.exec(html)) !== null) {
      const name = m[1]
      if (GLOBALS.has(name) || loopVars.has(name) || seen.has(name)) continue
      seen.add(name)
      const defined =
        new RegExp('\\b' + name + '\\s*[:(]').test(src) ||
        new RegExp('\\b(?:const|let|var)\\s+' + name + '\\b').test(src) ||
        new RegExp('\\{[^}]*\\b' + name + '\\b[^}]*\\}\\s*=').test(src) ||
        new RegExp('\\b' + name + '\\s*=').test(src) ||
        new RegExp('\\.' + name + '\\s*=').test(src)
      if (!defined) problems.push(`${file}:${t.line}  {{${name}}} 顶部属性在该文件内找不到定义`)
    }
  }
  return problems
}

const undef = []
for (const f of files) undef.push(...findUndefined(f.name, readFileSync(f.file, 'utf8')))
ok(undef.length === 0, `模板插值变量均有定义${undef.length ? '（' + undef.length + ' 处）' : ''}`)
for (const p of undef.slice(0, 15)) console.log('       ' + p)

/* ---- 3b. 工作台：AI 连接状态与 svc-model 同源 ---- *
 * 工作台首页那张「AI 连接状态」卡把 svc-model 的自检结果翻译成中文与灯色。
 * 这里不重复抄一份期望值，而是【从 svc-model 的真源解析】状态枚举再比对：
 * 日后 svc-model 再加一种状态，忘了同步工作台就会在这里红，而不是在用户面前
 * 变成一个永远显示不出的死键（静默退化成「未知」）。
 * （计数 6→7：W-B/§1.5 新增 embed-error「端点通、向量调用失败」，工作台已同步。） */
console.log('\n── 工作台：AI 连接状态与 svc-model 同源 ──')

/* 读源码做正则可不能依赖行尾：本仓 autocrlf=true，工作区里 LF/CRLF 混着，
 * 而 `\n\n` / `\n}` 这类锚点在 CRLF 文件上一条都匹配不到 —— 会变成「看着通过其实没验」，
 * 或反过来误报。统一先归一化再匹配。 */
const asLF = (p) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')
const homeSrc = asLF('plugins/privhub-shell-home/client/index.js')

/* 2026-12-03：svc-model 已移入 plugins/_deprecated-review/（AI 相关随 12-01 定案 deferred v4）。
 * 「工作台 AI 状态与 svc-model 同源」这一组要读 svc-model 真源；真源不在时**跳过并明确标注**，
 * 不让 ENOENT 打断整个前端模板套件（其余组照常跑）。功能复活时移回目录即自动恢复。 */
const MODEL_SRC_REL = 'plugins/privhub-svc-model/src/index.ts'
if (!existsSync(join(ROOT, MODEL_SRC_REL))) {
  console.log('  ⏭️  跳过「工作台 AI 状态与 svc-model 同源」：' + MODEL_SRC_REL + ' 已归档')
} else {
  const modelSrc = asLF(MODEL_SRC_REL)

  /* 联合类型的边界是「下一个顶层 export」，不是空行 —— 空行只是排版，随时会挪 */
  const healthBlock = (/export type ModelHealth =([\s\S]*?)\nexport /.exec(modelSrc) || [, ''])[1]
  const healthStatuses = [...healthBlock.matchAll(/status:\s*'([\w-]+)'/g)].map((m) => m[1])

  const blockOf = (name) => (new RegExp('const ' + name + ' = \\{([\\s\\S]*?)\\n\\}').exec(homeSrc) || [, ''])[1]
  const textKeys = [...blockOf('STATUS_TEXT').matchAll(/'?([\w-]+)'?\s*:/g)].map((m) => m[1])
  const dotKeys = [...blockOf('STATUS_DOT').matchAll(/'?([\w-]+)'?\s*:/g)].map((m) => m[1])
  const dotVals = [...blockOf('STATUS_DOT').matchAll(/:\s*'([\w-]+)'/g)].map((m) => m[1])

  ok(healthStatuses.length === 7, `从 svc-model 真源解析出 7 种模型状态（${healthStatuses.join(', ')}）`)
  const missText = healthStatuses.filter((s) => !textKeys.includes(s))
  ok(missText.length === 0, `工作台 STATUS_TEXT 覆盖全部模型状态${missText.length ? '，缺：' + missText.join(', ') : ''}`)
  const missDot = healthStatuses.filter((s) => !dotKeys.includes(s))
  ok(missDot.length === 0, `工作台 STATUS_DOT 覆盖全部模型状态${missDot.length ? '，缺：' + missDot.join(', ') : ''}`)
  const extra = textKeys.filter((s) => !healthStatuses.includes(s))
  ok(extra.length === 0, `工作台没有 svc-model 不认识的状态键${extra.length ? '，多出：' + extra.join(', ') : ''}`)
  ok(dotVals.length > 0 && dotVals.every((v) => ['ok', 'warn', 'bad'].includes(v)),
    `状态灯只用 ok/warn/bad 三个类（实测 ${[...new Set(dotVals)].join(', ')}）`)
}

/* 非管理员点开工作台不该去碰 admin-only 的模型接口：那会白白产生一个必然 403 的请求 */
const loadModelBody = (/async loadModel\([\s\S]*?\n    \},/.exec(homeSrc) || [''])[0]
ok(/if \(!this\.isAdmin\) return/.test(loadModelBody),
  '工作台请求模型接口前先判 isAdmin（普通用户不产生必然 403 的请求）')

/* ---- 3c. L1 项目总览 + 低频下沉（issue #3）----
 * 主人两条硬要求：① 现有规则一条都不能删；② 不常用的放到比较深的地方。
 * 这两条只能靠断言守住 —— 界面「看起来更清爽」和「偷偷删了功能」在截图上是一样的。 */
console.log('\n── L1 项目总览 / 低频下沉：一条不删 ──')

const ovSrc = asLF('plugins/privhub-shell-home/client/overview.js')
const ovCss = asLF('plugins/privhub-shell-home/client/overview-styles.js')

/* ① 原工作台的四块内容必须仍在文件里（下沉到折叠区，不是删除） */
for (const [label, needle] of [
  ['AI 连接状态卡', 'AI 连接状态'],
  ['最近打开卡', '最近打开'],
  ['我的收藏卡', '我的收藏'],
  ['快捷入口行', 'home-quick'],
]) {
  ok(homeSrc.includes(needle), `工作台原有「${label}」仍在（下沉不删除）`)
}
ok(/class="ov-fold"/.test(homeSrc) && /toggleWork/.test(homeSrc),
  '原工作台内容收进可展开的折叠区（低频下沉一层，仍可达）')
ok(/localStorage\.setItem\('privhub_home_work_open'/.test(homeSrc),
  '折叠区展开状态记在本地（下次进来保持上次样子，上下文不丢失）')
ok(/<home-overview>/.test(homeSrc) && /components:\s*\{\s*HomeOverview/.test(homeSrc),
  '首屏挂载 L1 总览组件（组件已注册，否则渲染成空白标签）')
/* modelOk 此前被模板引用却没有定义 —— 徽标恒显示「待处理」。补上真源后钉住。 */
ok(/modelOk\(\)\s*\{/.test(homeSrc), 'AI 徽标的 modelOk 有真实定义（此前缺失导致状态恒为「待处理」）')

/* ② 总览：三态齐备 + 口径写在界面上 + null 不显示成 0 */
ok(/v-if="err"/.test(ovSrc) && /重试/.test(ovSrc), '总览有错误态并给重试入口（不留白屏）')
ok(/loading && !ov/.test(ovSrc), '总览有加载态')
ok(/noProjects/.test(ovSrc) && /新建项目/.test(ovSrc), '总览空态给出下一步（不只是「暂无数据」）')
ok(/BLOCKER_HINT/.test(ovSrc) && /逾期/.test(ovSrc) && /WIP/.test(ovSrc),
  '卡点口径写在界面上（逾期 / WIP / 计划受阻），数字可复核')
ok(/percent === null \? '—'/.test(ovSrc), '进度为 null 时显示「—」而不是 0%')
/* 加了服务端筛选后必须复查的三个派生量（本轮审计发现的口径漂移）：
 * 判空、卡点项目数、筛选回执 —— 三者都不能拿筛选后的列表冒充全盘。 */
ok(/noProjects\(\)[\s\S]{0,120}totals\.visible === 0/.test(ovSrc),
  '判「真的没有项目」用 totals.visible，不用 projects.length（否则搜不到时谎称没有权限）')
ok(/blockedCount\(\)[\s\S]{0,120}blockedProjects/.test(ovSrc),
  '「几个项目需要处理」用服务端全盘 blockedProjects（否则出现「50 处卡点 / 0 个项目」）')
ok(/\{\{ totals\.visible \}\}/.test(ovSrc), '「可见项目」KPI 用未截断的真实总数')
ok(/partialNote/.test(ovSrc) && /visible > t\.projects/.test(ovSrc),
  '截断时逐项标注「按前 N 个项目」（不让部分统计看着像全盘结论）')
ok(/search\.matched/.test(ovSrc) && /search\.truncated/.test(ovSrc),
  '服务端 search 回执接到界面（命中数大于显示数时如实告知，不留半成品字段）')
ok(/numText\(v\)[\s\S]{0,80}null/.test(ovSrc), '成员/文件数缺失时显示「—」而不是 0')
ok(/ov\.truncated/.test(ovSrc), '聚合被截断时界面明说（不假装统计了全部项目）')
ok(/tasksDisabled/.test(ovSrc), '任务功能关闭时界面说清原因')
ok(/aria-pressed/.test(ovSrc) && /:value="sortKey"/.test(ovSrc) && /:value="q"/.test(ovSrc),
  '筛选/排序控件反映当前态（受控 value + aria-pressed，不是「看着没选中其实在筛」）')
ok(/placeholder="筛选项目名…"/.test(ovSrc), '搜索框明示范围（只筛项目名，不做全局 omnibox）')
/* 「只读」不能靠注释里写了「只读」就算数（注释是假保险）：直接数它发出的请求。
 * 端点是变量拼接的（要带 ?q=），所以既查端点字面量，也查 api() 调用点个数。 */
{
  const endpoints = [...ovSrc.matchAll(/'(\/privhub\/api\/[^']+)'/g)].map((m) => m[1])
  const calls = [...ovSrc.matchAll(/\bapi\(/g)].length
  ok(endpoints.length === 1 && endpoints[0] === '/privhub/api/dashboard/overview',
    `L1 总览只认一个端点（实际 ${endpoints.join(', ') || '无'}）`)
  ok(calls === 1, `L1 总览只有一处 api() 调用（实际 ${calls} 处）`)
  ok(!/method:\s*'(POST|PUT|DELETE|PATCH)'/.test(ovSrc),
    'L1 总览不含任何写请求（编辑一律在项目内做，首页不承担写风险）')
  ok(/encodeURIComponent\(asked\)/.test(ovSrc), '筛选词做 URL 编码（项目名含 & # 空格时不会拼坏地址）')
  ok(/asked !== this\.q\.trim\(\)/.test(ovSrc),
    '丢弃过期回包（边打字边请求时，先发的后到会把旧结果盖在新输入上）')
}

/* ③ 管线可分辨性：**四个桶各自都要有图案**，且图案互不相同。
 * 旧断言只查「文件里出现过 gradient」——两个桶有图案、另两个纯靠颜色也算通过，
 * 那是假测通：去掉颜色后 doing 与 done 变成同一片实色，恰恰是最该分清的两段。
 * 现在逐桶取出 background-image 并要求非空 + 两两不同（图例色块同样逐桶查）。 */
{
  const bgOf = (sel) => {
    const m = new RegExp(sel.replace(/[.]/g, '\\.') + '\\s*\\{([^}]*)\\}').exec(ovCss)
    if (!m) return null
    const bg = /background-image:\s*([^;]+);/.exec(m[1])
    return bg ? bg[1].trim() : ''
  }
  const buckets = ['todo', 'doing', 'review', 'done']
  const segs = buckets.map((b) => ({ b, bg: bgOf('.ov-seg.' + b) }))
  for (const s of segs) {
    ok(s.bg !== null && s.bg.length > 0,
      `管线桶 ${s.b} 自带图案（background-image 非空）—— 去掉颜色也能与别段区分`)
  }
  ok(new Set(segs.map((s) => s.bg)).size === buckets.length,
    '四个桶的图案两两不同（同图案等于没区分）')
  for (const b of buckets) {
    const sw = bgOf('.ov-lg .sw.' + b)
    ok(sw !== null && sw.length > 0, `图例色块 ${b} 也有图案（图例是「图案＝哪一段」的对照表）`)
    ok(sw === bgOf('.ov-seg.' + b), `图例 ${b} 的图案与条内一致（不一致等于给了张错地图）`)
  }
}
ok(/\[data-theme="dark"\]/.test(ovCss), '管线桶色在深色主题下各自覆盖（不是只适配浅色）')
ok(/\.ov-card:focus-visible/.test(ovCss) && /\.ov-chip:focus-visible/.test(ovCss),
  '卡片与筛选 chip 有键盘焦点样式（可键盘操作）')

/* ④ 新样式引用的令牌必须真有定义（打错一个字母只会静默失效） */
{
  /* 就地解析骨架令牌：下文 §4b 的 tokDefs 在这段之后才初始化（const 有 TDZ），
   * 直接引用会 ReferenceError。这里自己取一份，互不依赖。 */
  const skAll = asLF('frontend/index.html')
  const skStyleOnly = skAll.slice(skAll.indexOf('<style>'), skAll.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '')
  const skTokens = new Set([...skStyleOnly.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]))
  const declared = new Set([...ovCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]))
  const refs = [...ovCss.matchAll(/var\((--[a-zA-Z0-9-]+)/g)].map((m) => m[1])
  const missing = [...new Set(refs)].filter((t) => !declared.has(t) && !skTokens.has(t))
  ok(missing.length === 0,
    `总览样式的每个 var(--…) 都有定义（骨架或本文件）${missing.length ? '，未定义：' + missing.join(', ') : ''}`)
}

/* ⑤ 顶栏主题开关：个人偏好即时生效，且权威写入仍走骨架 applyTheme */
const shellSrc = asLF('plugins/privhub-shell/client/index.js')
ok(/toggleTheme\(\)/.test(shellSrc) && /applyTheme\(\)/.test(shellSrc),
  '顶栏主题开关调骨架 applyTheme（唯一权威写入，不另存一份 localStorage）')
ok(/:aria-label="themeTitle"/.test(shellSrc), '主题按钮有无障碍名与当前状态说明')
/* 低频下沉：items 全量 + primary/more 切分 + 当前视图自动露出 */
ok(/PRIMARY_COUNT/.test(shellSrc) && /primary: items\.slice/.test(shellSrc) && /more: items\.slice/.test(shellSrc),
  '图标栏按位置切常用/低频（items 保持全量，切分只在渲染层）')
ok(/moreHasActive/.test(shellSrc), '当前视图藏在低频区时会被认出并自动展开（高亮项不被折叠藏起来）')
const skelForMore = asLF('frontend/index.html')
ok(/\.abar-more\s*\{[^}]*visibility:\s*hidden/.test(skelForMore.replace(/\r\n/g, '\n')),
  '低频区收起时 visibility:hidden（只靠 max-height:0 会留下能 Tab 到的幽灵焦点）')

/* ---- 4. 已知显示 bug 的回归断言 ---- */
console.log('\n── 已知显示 bug 回归 ──')
/* 2026-12-03：files-template 已移入 _deprecated-review（模板管理 UI 随 12-01 定案搁置），
 * 真源缺席时跳过并标注，不让 ENOENT 打断本套件。 */
const TPL_CLIENT_REL = 'plugins/privhub-files-template/client/index.js'
if (!existsSync(join(ROOT, TPL_CLIENT_REL))) {
  console.log('  ⏭️  跳过「模板编辑面板 {{date}} v-pre」：' + TPL_CLIENT_REL + ' 已归档')
} else {
  const tplSrc = readFileSync(join(ROOT, TPL_CLIENT_REL), 'utf8')
  ok(/<label v-pre>\s*内容（\{\{date\}\} 会被替换为当天日期）/.test(tplSrc),
    '模板编辑面板 {{date}} 用 v-pre 字面展示（否则渲染成空白）')
}

const skeletonSrc = readFileSync(join(ROOT, 'frontend', 'index.html'), 'utf8')

/* ---- 4b. 骨架 CSS 令牌层（FE-03 P1-1 / P1-2 / P2-1）----
 * 骨架的样式层从「逐处手写 px 与 z-index 魔数」改成「一套写下来的令牌」。
 * 断言方式必须跟着换：不再比对某个字面量，而是校验契约本身 ——
 * 层级顺序、以及每个 var() 引用都真的被定义过（打字错一个字母就是静默失效）。 */
const skStyle = skeletonSrc.slice(skeletonSrc.indexOf('<style>'), skeletonSrc.indexOf('</style>'))
/* 注释里为了讲清楚历史会引用旧数值（「原 z-index:999 …」），
 * 逐条断言前先去掉注释，否则断言会把解释文字当成代码。 */
const skCss = skStyle.replace(/\/\*[\s\S]*?\*\//g, '')
const tokDefs = new Map()
for (const m of skCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;}]+)/g)) tokDefs.set(m[1], m[2].trim())
const tokRefs = [...skCss.matchAll(/var\((--[a-zA-Z0-9-]+)/g)].map((m) => m[1])
const tokUndef = [...new Set(tokRefs)].filter((t) => !tokDefs.has(t))
ok(tokUndef.length === 0,
  `骨架里每个 var(--…) 都有定义（未定义 ${tokUndef.length} 个${tokUndef.length ? '：' + tokUndef.join(', ') : ''}）—— 打错一个令牌名不会报错，只会静默失效`)

const zTok = (n) => Number(tokDefs.get('--z-' + n))
const zChain = [['watermark', 2100], ['toast', null], ['panel', null], ['modal', null], ['tooltip', null], ['menu', null], ['scrim', null], ['drawer', null], ['raised', null]]
ok(zChain.every(([n]) => Number.isFinite(zTok(n))),
  `层级令牌九档齐全（实测 ${zChain.map(([n]) => n + '=' + zTok(n)).join(' ')}）`)
const zOrder = zChain.map(([n]) => zTok(n))
ok(zOrder.every((v, i) => i === 0 || zOrder[i - 1] > v),
  `层级单调递减：水印 > 提示条 > 弹层 > 模态 > 悬浮提示 > 菜单 > 遮罩 > 抽屉 > 抬升`)
ok(zTok('watermark') > zTok('drawer'),
  `水印 (${zTok('watermark')}) 高于右下角抽屉/悬浮球 (${zTok('drawer')}) —— 防截屏水印不被遮挡`)
ok(zTok('tooltip') < zTok('modal'),
  `悬浮提示 (${zTok('tooltip')}) 低于模态遮罩 (${zTok('modal')}) —— 修掉了「弹窗开着时 hover 图标栏，tooltip 压在遮罩之上」的跨层倒置`)

const wmRule = /\.watermark-overlay\s*\{[\s\S]*?\}/.exec(skCss)
ok(wmRule && /z-index:\s*var\(--z-watermark\)/.test(wmRule[0]),
  '水印用令牌书写（不再是一个可以和别的层撞车的字面量）')
const bareZ = [...skCss.matchAll(/z-index:\s*(-?\d+)/g)].map((m) => m[1])
ok(bareZ.length === 0,
  `骨架里不再有写死的 z-index${bareZ.length ? '（还剩 ' + bareZ.join(', ') + '）' : ''}`)

/* 令牌化必须是「零外观改动」：刻度值一律取已经存在的那个值。
 * 这条断言守的是「有人顺手把 token 值改成 14px 之类的新值」——
 * 真正需要眼睛的收敛（12.5 砍向谁）留白，不许偷偷塞进刻度里。 */
const spVals = [...skCss.matchAll(/--sp-(\d):\s*(\d+)px/g)].map((m) => [Number(m[1]), Number(m[2])])
ok(spVals.length >= 7 && spVals.every(([i, v], k) => (k === 0 ? v === 4 : v > spVals[k - 1][1])),
  `间距刻度存在且递增（实测 ${spVals.map(([, v]) => v + 'px').join(' ')}）`)
ok(/--fs-base:\s*13px/.test(skCss) && /--r-2:\s*6px/.test(skCss),
  '字号/圆角刻度取的是迁前就在用的值（13px 正文、6px 圆角），不是新造一套')

ok(/failedPlugins/.test(skeletonSrc) && /界面组件加载失败/.test(skeletonSrc),
  '插件加载失败时界面给出可见原因与重试入口（不再永久停在「加载中…」）')

/* GC-15：插件子资源仅认会话 Cookie，失效即整体 401 → 白屏。
 * 旧的失败面只会「重试」，而会话真失效时重试永远失败、用户对着白屏不知所以。
 * 守两条：① 若重取会话仍不通，必须显式进入「会话已失效」态；② 该态给出「重新登录」出口。 */
ok(/sessionLost/.test(skeletonSrc) && /会话已失效/.test(skeletonSrc),
  '会话 Cookie 失效（插件整体 401）时有可见的「会话已失效」出口（GC-15）')
ok(/if \(me\.ok\)[\s\S]{0,400}?this\.sessionLost = true/.test(skeletonSrc),
  '重取会话仍不通时标记 sessionLost（而不是只弹一个转瞬即逝的 toast）')
ok(/reLogin\(\)\s*\{[\s\S]{0,300}?logout/.test(skeletonSrc) && /@click="reLogin"/.test(skeletonSrc),
  '「会话已失效」提供「重新登录」按钮（清会话回到登录面）')

/* 查重面板的删除操作栏必须常驻（位于滚动容器【之外】）。
 * 修复前它在列表末尾、随内容滚动，重复组一多就被推出屏幕，
 * 用户反馈「查重之后找不到删除按钮」——按钮其实渲染了，只是看不见。
 * 2026-12-03：svc-rag（RAG 问答/查重面板）已移入 _deprecated-review，真源缺席时跳过并标注。 */
const RAG_CLIENT_REL = 'plugins/privhub-svc-rag/client/index.js'
if (!existsSync(join(ROOT, RAG_CLIENT_REL))) {
  console.log('  ⏭️  跳过「查重面板删除操作栏」：' + RAG_CLIENT_REL + ' 已归档')
} else {
  const ragSrc = readFileSync(join(ROOT, RAG_CLIENT_REL), 'utf8')
  const iDupPanel = ragSrc.indexOf('🔁 项目查重')
  const iAction = ragSrc.indexOf('btnDangerPrimary', iDupPanel)
  const iElseEnd = ragSrc.indexOf('</template>', iDupPanel)
  const iHelp = ragSrc.indexOf('HelpTip v-if="helpKey"', iElseEnd)
  ok(iAction > 0, '查重面板保留删除按钮样式定义（btnDangerPrimary）')
  ok(iAction > iElseEnd && iAction > 0,
    '删除操作栏位于滚动容器【之外】（在 </template> 之后）——否则会随列表滚动被推出屏幕')
  ok(iHelp > iAction && iAction > 0, '删除操作栏位于面板底部、HelpTip 之前')
  ok(/groupCount > 0/.test(ragSrc.slice(Math.max(0, iAction - 800), iAction)),
    '操作栏只要扫描出重复就常驻（不依赖是否已勾选）')
}

/* ---- 4c. 限宽居中的页面根：必须自带滚动容器 ----
 * 骨架 .main 是 `flex:1; overflow:hidden`。直接挂在它下面的视图，根元素自己不滚就等于
 * 内容被静默裁掉 —— 用户看到的是「这个页面没有滚动条」，控制台一条错都不报。
 * 已知实例（2026-10-13 修）：项目看板 .db-wrap / 任务日历 .cal-wrap / 引用检查 .rc-wrap /
 * 工作台 .home-wrap —— 四个「限宽居中长页面」根，都只写了 max-width + margin:auto + padding。
 *
 * 注意：只补 overflow-y:auto 是不够的。flex 项默认不肯缩到内容高度以下
 * （min-height:auto），必须同时给 flex:1（或 height:100%）+ min-height:0，
 * 三者缺一条，内容照样溢出、照样没有滚动条 —— 所以三条一起断言。
 * 判定只认「模板根元素 + 它自己的类规则」，不扫全表：像 .ad-search（max-width:420px;
 * margin:0 auto; height:32px）这种居中的小控件不是页面根，不该被要求滚动。 */
console.log('\n── 限宽居中的页面根：滚动容器 ──')

const pluginCss = new Map()
for (const f of files) {
  const m = /^plugins\/([^/]+)\/client\//.exec(f.name)
  if (!m) continue
  // 去注释：注释里会引用旧写法，留着会把解释文字当代码（这个坑踩过一次）
  pluginCss.set(m[1], (pluginCss.get(m[1]) || '') + '\n' + asLF(f.name).replace(/\/\*[\s\S]*?\*\//g, ''))
}

const centeredRoots = []
for (const f of files) {
  const pm = /^plugins\/([^/]+)\/client\//.exec(f.name)
  if (!pm) continue
  const css = pluginCss.get(pm[1]) || ''
  for (const t of extractTemplates(asLF(f.name))) {
    const rm = /^\s*<([a-zA-Z][\w-]*)([^>]*)>/.exec(t.html)
    if (!rm) continue
    const cls = (/class="([^"]*)"/.exec(rm[2]) || [, ''])[1].trim().split(/\s+/)[0]
    if (!cls) continue
    const rule = new RegExp('\\.' + cls + '\\s*\\{([^}]*)\\}').exec(css)
    if (!rule) continue
    const body = rule[1]
    if (!/max-width:\s*\d/.test(body) || !/margin:[^;}]*\bauto\b/.test(body)) continue
    if (/height:\s*[\d.]+(px|rem)/.test(body)) continue   // 定高小控件，不是长页面
    const scrolls = /overflow-y:\s*(auto|scroll)/.test(body) || /overflow:\s*[^;}]*\b(auto|scroll)\b/.test(body)
    const shrinks = /min-height:\s*0/.test(body)
    const fills = /flex:\s*1/.test(body) || /height:\s*100%/.test(body)
    if (!(scrolls && shrinks && fills)) {
      const miss = [!scrolls && 'overflow-y:auto', !shrinks && 'min-height:0', !fills && 'flex:1（或 height:100%）'].filter(Boolean)
      centeredRoots.push(`${f.name}  .${cls}  缺 ${miss.join(' + ')}`)
    }
  }
}
ok(centeredRoots.length === 0,
  `限宽居中的页面根都能滚动（缺滚动条时内容会被 .main 静默裁掉）${centeredRoots.length ? '，问题 ' + centeredRoots.length + ' 处' : ''}`)
for (const p of centeredRoots.slice(0, 10)) console.log('       ' + p)

/* 用 `view-page > view-inner` 外壳的面板，靠骨架 .view-inner 自己滚（它们没有内层滚动容器）。
 * 它写成 overflow:hidden 时，「功能权限开关 / Webhook 订阅」这类「标题 + 一长串表单」
 * 的面板整页没有滚动条；而多数面板的 .modal-body 是 flex:1/min-height:0，自己吃掉
 * 剩余高度并内部滚动，外层因此不会溢出 —— 所以放开 .view-inner 不会造成双滚动条。 */
const viRule = /\.view-inner\s*\{[\s\S]*?\}/.exec(skCss)
ok(viRule && /overflow-y:\s*(auto|scroll)/.test(viRule[0]),
  '骨架 .view-inner 可纵向滚动（h2+内容型面板靠它拿到滚动条，不必人人自己套 .modal-body）')

console.log(`\n${'='.repeat(56)}`)
console.log(`  前端模板回归：${pass} 通过 / ${fail} 失败`)
console.log('='.repeat(56))
process.exit(fail === 0 ? 0 : 1)
