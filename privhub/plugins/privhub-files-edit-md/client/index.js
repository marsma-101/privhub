/**
 * privhub-files-edit-md · client — Markdown 在线编辑器（挂 md-editor slot，浮层形态）
 *
 * 打开方式：双击任意 .md 文件（骨架 openEntry emit 'entry:open'）→ 本组件
 * 监听 bus，判定为 .md 后打开全屏编辑浮层：左侧编辑（textarea，无构建链）、
 * 右侧实时预览（自带轻量 markdown 渲染器，离线可用）。
 *
 * 能力：
 *   - frontmatter（--- title/tags/created ---）解析显示，保存后自动补齐 created
 *   - 双链 [[文件名]] 渲染为可点击链接，点击定位当前目录同名文件
 *   - 保存：PUT /api/doc（带 expectedUpdatedAt 乐观锁；409 人话提示「已被他人修改，请刷新」／「已在回收站」）
 *   - 版本历史：GET /api/doc/versions + POST /api/doc/restore（回滚）
 *   - 未保存修改关闭前提示；保存/回滚后 emit bus 'md:changed'（供列表刷新）
 *
 * ── 两种形态（第二步 c 起：位置由宿主说了算） ─────────────────────────────
 *   inline —— 挂进宿主的**编辑舱位**（`.v3-editor-host`，由宿主创建与销毁）。
 *             能不能内嵌由**宿主经 bus 作答**，本插件不再去查宿主的内容区长什么样。
 *   float  —— 全屏浮层（旧形态）：宿主给不出舱位时的兜底（md 专用；
 *             txt 等纯文本没有浮层，此时静默不动）。
 *
 * ── 退场顺序（丢内容不可接受 —— 本文件的第一优先） ───────────────────────
 *   凡是「编辑器要没了」的入口（切标签/切目录/关标签的 `md:interrupt`、宿主收走舱位、
 *   组件被整体卸载）都走同一条路：**同步捕获正文 → 同步发出保存 → 才拆编辑器**。
 *   反过来（先拆后存）就是丢未保存内容。捕获与退场都记进宿主的顺序流水，
 *   `window.PrivHub.viewers.lifecycle.log()` 里能看见「捕获早于退场」。
 *
 * @module privhub-files-edit-md/client
 */

const { api, bus, nav, AUTH } = window.PrivHub

/* ============ §1.8 AI 写作助手：下拉菜单样式 ============
 * 组件模板只能用内联 style，下拉菜单需要 :hover / 绝对定位这类规则，所以这里注入一小段
 * 带前缀的样式。**构造性判断在先**：单测 / 非浏览器环境没有 document.head 时静默跳过，
 * 绝不因为「注入样式」把整个模块 import 弄炸（本项目的头号事故类型）。 */
if (typeof document !== 'undefined' && document.head && typeof document.createElement === 'function') {
  const aiStyle = document.createElement('style')
  aiStyle.textContent = `
.ai-dd { position:relative; display:inline-flex; }
.ai-menu { position:absolute; top:calc(100% + 4px); right:0; min-width:180px; z-index:var(--z-menu,120);
  background:var(--panel); border:1px solid var(--line); border-radius:var(--r-2,8px);
  box-shadow:0 8px 24px rgba(0,0,0,.28); padding:4px; max-height:60vh; overflow:auto; }
.ai-menu-g { padding:5px 10px 2px; font-size:11px; color:var(--muted); letter-spacing:.04em; }
.ai-menu-i { display:block; width:100%; text-align:left; padding:6px 10px; border:none; border-radius:6px;
  background:transparent; color:var(--text); font-size:13px; cursor:pointer; }
.ai-menu-i:hover { background:var(--accent-soft, rgba(127,127,127,.14)); }
.ai-menu-i:disabled { color:var(--muted); cursor:default; }
/* 2026-11-13 工具条合并：编辑/下载/分屏 三个下拉（内嵌时挂进宿主标签行 .v3-editor-ops）。
   与 .ai-menu 同一套视觉口径，z-index 走令牌。 */
.ed-dd { position:relative; display:inline-flex; }
.ed-btn { font-size:12px; padding:4px 10px; border-radius:6px; background:transparent; border:1px solid var(--line); color:var(--muted); cursor:pointer; white-space:nowrap; }
.ed-btn:hover, .ed-btn.on { color:var(--accent); border-color:var(--accent); }
.ed-btn[disabled] { opacity:.5; cursor:not-allowed; }
.ed-menu { position:absolute; top:calc(100% + 4px); right:0; min-width:168px; z-index:var(--z-menu,120); background:var(--panel2); border:1px solid var(--line); border-radius:8px; box-shadow:0 8px 24px rgba(0,0,0,.28); padding:4px; }
.ed-menu-i { display:flex; align-items:center; gap:8px; width:100%; text-align:left; padding:6px 10px; border:none; border-radius:6px; background:transparent; color:var(--text); font-size:12.5px; cursor:pointer; white-space:nowrap; }
.ed-menu-i:hover { background:var(--accent-soft, rgba(127,127,127,.14)); color:var(--accent); }
.ed-menu-i.on { color:var(--accent); font-weight:600; }
.ed-menu-i[disabled] { color:var(--muted); cursor:default; }
.ed-menu-sep { height:1px; background:var(--line); margin:4px 0; }
.ed-status { font-size:11.5px; color:var(--muted); max-width:200px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ed-status.warn { color:var(--warn); }
.ed-status.err { color:var(--danger); }
`.trim()
  try { document.head.appendChild(aiStyle) } catch { /* 注入失败：功能仍在，只是菜单没样式 */ }
}

/* ============ 宿主契约：编辑舱位 + 「能不能内嵌」（第二步 c） ============
 * 编辑器的落点是宿主的**编辑舱位** `.v3-editor-host`（与按扩展名上场的 viewer 用的
 * `.v3-viewer-host` 不是一回事：编辑态不是某个 viewer 的能力）。舱位由宿主创建/销毁；
 * 本插件在模板里用这个字面量当 teleport 目标（模板表达式只能读组件实例属性，
 * 读不到模块常量，所以这里只能是字面量 —— 与宿主 panel.js 的 EDITOR_SELECTOR 对齐，
 * 测试里有「两边字面量一致」的断言守着）。
 *
 * 三条线（事件名与宿主共用，改一处必须两边一起改）： */
const EVENT_ASK = 'v3:editor-host-ask'   // 插件问：现在能不能内嵌？
const EVENT_SAY = 'v3:editor-host'       // 宿主答：{ available, key, selector }；舱位没了也走这条（available:false）
const EVENT_STATE = 'v3:editor-state'    // 插件报：编辑态开/关（宿主据此切内容区布局类）
const EVENT_LIFE = 'md:editor-lifecycle' // 插件报：数据捕获 / 编辑态退场（宿主写进顺序流水）

/** 正文的字节数（判「有没有真的捕获到东西」用；中文一个字 3 字节，所以按字节不按字符）。 */
function utf8Bytes(s) {
  const t = typeof s === 'string' ? s : ''
  return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(t).length : t.length
}

/**
 * 顺序取证：把「数据已捕获」「编辑态已退场」按发生顺序报给宿主，
 * 由宿主写进 `window.PrivHub.viewers.lifecycle`（与 viewer 的挂载/卸载同一份流水）。
 * 宿主不在（没装 explorer-v3 / 面板没挂载）时这条 emit 无人接收，不影响任何行为。
 */
function noteLife(kind, p) {
  bus.emit(EVENT_LIFE, { kind, id: 'privhub-files-edit-md', project: p && p.project, path: p && p.path, reason: (p && p.reason) || '' })
}

/* ============ §4 本地草稿（ARCH-20261204-02 §4.2 / 蓝图 A19）============
 * 键 `privhub_md_draft_<username>`（按用户隔离，参照 tabs.js 的 TABS_KEY + username 模式），
 * 值 `{ [project + '|' + path]: { doc, baseMtime, version, at } }`。
 * sessionStorage 语义 = 单标签页会话：关标签即消失（与说明书口径一致）。
 * **存储被禁用 / 单测无 sessionStorage 一律静默跳过**（与 tabs.js 容错口径相同，
 * 持久化是锦上添花，读不到不该炸模块 —— 本项目头号事故类型）。 */
const DRAFT_KEY = 'privhub_md_draft_'
const DRAFT_DEBOUNCE_MS = 800

function draftStore() {
  try {
    if (typeof sessionStorage === 'undefined' || !sessionStorage) return null
    return sessionStorage
  } catch { return null }   // 隐私模式 / 被禁用时访问会抛
}
function draftStoreKey() {
  const u = AUTH && AUTH.user
  return DRAFT_KEY + (u && u.username ? u.username : 'anon')
}
function draftEntryKey(project, path) { return String(project || '') + '|' + String(path || '') }
function readDraftMap() {
  const st = draftStore()
  if (!st) return {}
  try {
    const raw = st.getItem(draftStoreKey())
    const m = raw ? JSON.parse(raw) : {}
    return m && typeof m === 'object' ? m : {}
  } catch { return {} }
}
function writeDraftMap(m) {
  const st = draftStore()
  if (!st) return
  try { st.setItem(draftStoreKey(), JSON.stringify(m || {})) } catch { /* 配额满/被禁用：静默 */ }
}
function readDraft(project, path) {
  const m = readDraftMap()
  const d = m[draftEntryKey(project, path)]
  return d && typeof d.doc === 'string' ? d : null
}
function writeDraft(project, path, payload) {
  const m = readDraftMap()
  m[draftEntryKey(project, path)] = payload
  writeDraftMap(m)
}
function clearDraft(project, path) {
  const m = readDraftMap()
  const k = draftEntryKey(project, path)
  if (!(k in m)) return
  delete m[k]
  writeDraftMap(m)
}

/**
 * 同步问宿主：现在能不能内嵌（舱位在、且内容区正承载这个文件）？
 * 做法是「发问 → 宿主同步答 → 收回监听」：总线是同步派发，所以拿到的是**当下**的答案，
 * 不需要缓存、也不会用到过期的状态。宿主不在 = 不能内嵌（回退浮层）。
 */
function askEditorDock(project, path) {
  let ans = null
  const off = bus.on(EVENT_SAY, (p) => { ans = p })
  bus.emit(EVENT_ASK, { project, path })
  if (typeof off === 'function') off()
  return ans && ans.available ? ans : null
}


/* ============ 轻量 markdown 渲染（离线、无依赖） ============ */
function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 行内渲染：代码 / 加粗 / 斜体 / 行内链接 / 双链 */
function inline(s) {
  let out = esc(s)
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>')
  // 双链 [[文件名]] / [[文件名|别名]]。
  // 正则与服务端权威定义（plugins/privhub-svc-links/src/linkparse.ts 的 WIKI_LINK_RE）
  // **一字不差** —— tests/integrity.mjs 断言全仓只存在这一个字面量。别名从整个匹配里切
  // （正则只把目标捕进组 1，`|别名` 在组外）。
  out = out.replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, (m, name) => {
    const inner = m.slice(2, -2)
    const bar = inner.indexOf('|')
    const label = esc(bar >= 0 ? inner.slice(bar + 1) : name)
    return '<a href="javascript:void 0" class="md-wikilink" data-name="' + esc(name) + '">🔗 ' + label + '</a>'
  })
  // 普通链接 [text](url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
  return out
}

/** 整文渲染：代码块 / 标题 / 列表 / 表格 / 引用 / 分隔线 / 段落 */
function renderMarkdown(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const html = []
  let i = 0
  let inCode = false
  let codeBuf = []
  let listBuf = []
  let listType = ''
  const flushList = () => {
    if (!listBuf.length) return
    html.push('<' + (listType === 'ol' ? 'ol' : 'ul') + '>' + listBuf.map((x) => '<li>' + x + '</li>').join('') + '</' + (listType === 'ol' ? 'ol' : 'ul') + '>')
    listBuf = []
  }
  while (i < lines.length) {
    const line = lines[i]
    if (inCode) {
      if (line.trim().startsWith('```')) { inCode = false; html.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>'); codeBuf = [] }
      else codeBuf.push(line)
      i++
      continue
    }
    if (line.trim().startsWith('```')) { flushList(); inCode = true; i++; continue }
    const t = line.trim()
    if (t === '') { flushList(); html.push(''); i++; continue }
    const h = /^(#{1,6})\s+(.*)$/.exec(t)
    if (h) { flushList(); html.push('<h' + h[1].length + '>' + inline(h[2]) + '</h' + h[1].length + '>'); i++; continue }
    if (t === '---' || t === '***') { flushList(); html.push('<hr />'); i++; continue }
    if (/^&gt;\s?/.test(t) || t.startsWith('>')) { flushList(); html.push('<blockquote>' + inline(t.replace(/^>\s?/, '')) + '</blockquote>'); i++; continue }
    if (/^[-*+]\s+/.test(t)) { if (listType !== 'ul') { flushList(); listType = 'ul' } listBuf.push(inline(t.replace(/^[-*+]\s+/, ''))); i++; continue }
    if (/^\d+\.\s+/.test(t)) { if (listType !== 'ol') { flushList(); listType = 'ol' } listBuf.push(inline(t.replace(/^\d+\.\s+/, ''))); i++; continue }
    flushList(); listType = ''
    // 表格
    if (/^\|/.test(t) && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
      const head = t.split('|').slice(1, -1).map((c) => inline(c.trim()))
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(lines[i].split('|').slice(1, -1).map((c) => inline(c.trim())))
        i++
      }
      html.push('<table><thead><tr>' + head.map((c) => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>' + rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table>')
      continue
    }
    html.push('<p>' + inline(t) + '</p>')
    i++
  }
  if (inCode) html.push('<pre><code>' + esc(codeBuf.join('\n')) + '</code></pre>')
  flushList()
  return html.join('\n')
}

/** frontmatter：解析 --- 块；返回 { meta: {key:val}, body, hasMeta } */
function parseFrontmatter(doc) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(doc)
  if (!m) return { meta: {}, body: doc, hasMeta: false }
  const meta = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line.trim())
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '')
  }
  return { meta, body: doc.slice(m[1].length + 9), hasMeta: true }
}

function buildFrontmatter(meta) {
  return '---\n' + Object.entries(meta).map(([k, v]) => k + ': ' + v).join('\n') + '\n---\n\n'
}

/* 可内嵌编辑的文本扩展名（md 走 doc 接口 + 版本；其余走 text-save 接口）。
 *
 * 【扩展名一处定义】这份取值必须与 `explorer-v3/client/utils.js` 的 `TEXT_EDIT_EXTS`
 * **逐项同值**（断言 `tests/file-exts.mjs` 守着，任一侧漂了立刻变红）。
 * 为什么这里仍有一份字面量而不是 import：浏览器侧跨插件 import 不成立 ——
 * 静态服务只映射 `plugins/<插件名>/client/`，且 `tests/integrity.mjs` 要求 client 模块只引用同目录文件；
 * 而"让 explorer-v3 反过来 import edit-md"会把依赖方向弄反（edit-md 一旦卸载就崩）。
 * ⇒ 所以前端侧是「**每侧一份单点定义 + 一致性由断言钉住**」，详见
 *   `plugins/privhub-core/src/file-exts.ts` 的「前端怎么办」一节。
 * 本批**有意不扩**：`html`/`htm` 预览出源码，新增的预览类
 * （`tsx/ps1/conf/vue/go/rs/env/jsonl/tsv/ipynb`）不进编辑集 —— 本批只补预览。
 * `md` **必须留着**：本文件 `openEditor()` 第一句就是 `isEditableText(e.name)` 闸，
 * 界面上多处 `entry:open`（右键「编辑」、详情面板按钮）**不带** md 的额外放行条件。 */
const EDITABLE_TEXT_EXTS = ['md', 'txt', 'json', 'csv', 'log', 'yaml', 'yml', 'ini', 'py', 'sh', 'bat', 'sql', 'xml', 'js', 'ts', 'css']

/* 2026-12-09 首屏提速：EasyMDE 的样式是否已注入（模块级标记，不查 DOM）。
 * 脚本/样式从 <head> 移出后，首次点开浮层编辑器才按需加载 —— 见 ensureEasyMde()。 */
let mdeCssInjected = false
function isEditableText(name) {
  const ext = (name.split('.').pop() || '').toLowerCase()
  return EDITABLE_TEXT_EXTS.includes(ext)
}
function isMdName(name) { return /\.md$/i.test(name) }

/* 人读得懂的大小（MB / KB）——与 explorer-v3 的 fmtSize 同一口径，
 * 用于把接口回带的字节数说成「1.6 MB」而不是「1636165」。 */
function fmtBytes(n) {
  const x = Number(n) || 0
  if (x >= 1024 * 1024) return (x / (1024 * 1024)).toFixed(1) + ' MB'
  if (x >= 1024) return Math.round(x / 1024) + ' KB'
  return x + ' B'
}

/* ============ 编辑器组件 ============ */
const MdEditor = {
  name: 'md-editor',
  data() {
    return {
      open: false,
      mode: 'float',   // 'float' 全屏浮层（旧）| 'inline' 内容区内嵌（VS Code/Trae 式）
      isMd: false,     // 是否 Markdown（md 走 doc 接口/版本/导出；其余文本走 text-save）
      project: '',
      path: '',      // 项目内相对路径（含文件名）
      name: '',
      doc: '',
      baseMtime: 0,   // 物理 mtime（仅展示）
      savedMtime: 0,
      expectedUpdatedAt: 0, // G2 乐观锁基准：打开时记的 version（J2 entry.at），保存回传
      dirty: false,
      saving: false,
      status: '',
      showVersions: false,
      versions: [],
      restoring: false,
      meta: {},
      /* Y 批：悲观编辑锁。null=未锁定/自己持有；字符串=正被别人修改（只读并轮询重试） */
      lockedBy: null,
      /* 编辑器三态（本批改）：'edit' 纯编辑（默认）| 'preview' 纯预览 | 'split' 分屏。
       * ⚠ 每次打开文件都由 `openEditor()` 复位成 'edit'，**不做持久化**（不记上次选择）；
       *   迁前这里是 `previewOpen: true`，且 `openEditor()` 里 `= this.isMd`
       *   ⇒ md 一打开就是「编辑 + 预览」双栏，没有纯编辑态可言。 */
      viewMode: 'edit',
      /* §1.8 AI 写作助手：动作清单来自服务端动作表（GET /privhub/api/model/write），
       * 前端**不内联**一份标题 —— 免得出现「下拉里有、后端不认」的漂移。
       * aiLoaded 区分「没拉过」与「拉过但为空（省一次往返）」；开关关掉时按钮整个不出现。 */
      aiActions: [],
      aiLoaded: false,
      aiMenuOpen: false,
      aiBusy: false,
      /* 2026-11-13 工具条合并：三个下拉（编辑 / 下载 / 分屏）的开合状态。
       * 同一时刻只开一个（toggleMenu 互斥）。AI 功能未设计完，aiEnabled=false 先隐藏，
       * 代码与动作表逻辑保留，设计好后把这里改回 true 即可恢复。 */
      menuOpen: '',
      aiEnabled: false,
      /* §4 本地草稿（ARCH-20261204-02 / 蓝图 A19）：打开文件时命中本用户草稿 →
       * 底部给「恢复草稿 / 丢弃」两个常驻按钮（不用 confirm 阻塞主路径）。 */
      draftAvailable: false,
      draftAt: 0,
      draftStale: false,   // 草稿基线 mtime 与服务端不一致（文件已被他人更新）
      /* 蓝图 bp-fe.md:202：保存冲突三选项（加载最新版本 / 另存为新文件 / 放弃本次修改），
       * 不静默覆盖；选择「加载最新版本」后本地草稿保留供恢复。 */
      conflictOpen: false,
      conflictMsg: '',
    }
  },
  computed: {
    canEdit() {
      return this.canEditProject(this.project)
    },
    /* 用户侧开关（svc-cap 的 ai.write，默认开）：关成 none 即把 AI 按钮整个摘掉。
     * 与服务端 `ctx.cap.can(u, 'ai.write')` 同一判据 —— 界面藏了、服务端也拦。 */
    aiCan() {
      const P = window.PrivHub
      return this.aiEnabled && !!(P && typeof P.capCan === 'function' && P.capCan('ai.write'))
    },
    /* 动作表按 group 分栏（保持服务端给的顺序，不重排）。 */
    aiGroups() {
      const seen = []
      for (const a of this.aiActions) if (!seen.includes(a.group)) seen.push(a.group)
      return seen
    },
    /* 三态的显隐口径（模板只认这两个 computed，不把三元表达式散进模板）：
     * 纯编辑 = 只有编辑栏；纯预览 = 只有预览栏；分屏 = 两栏并排。
     * 两者都是「不等于对面那一态」⇒ 任意两态互切都不会出现两栏同时消失。 */
    showSrc() { return this.viewMode !== 'preview' },
    showPre() { return this.viewMode !== 'edit' },
    previewHtml() {
      return renderMarkdown(this.bodyText)
    },
    bodyText() {
      return this.doc
    },
    wordCount() { return this.doc.trim() ? this.doc.trim().split(/\s+/).length : 0 },
  },
  watch: {
    /* 脏标记联动：V3 标签标题 ●（bus md:dirty） */
    dirty(v) {
      if (this.project && this.path) bus.emit('md:dirty', { project: this.project, path: this.path, dirty: v })
    },
  },
  methods: {
    /* 2026-12-09 首屏提速：EasyMDE 已从 <head> 移出（原约 110 KB gz 阻塞脚本 + 3 KB 样式）。
     * 首次点开浮层编辑器时才加载，三条纪律：
     *   ① **先判全局是否已存在**（测试沙箱就是注入 window.EasyMDE 的，见
     *      tests/personal-ui.mjs 的 NS.K.EasyMDE）——已存在时**同步**构造，既有断言零改动、
     *      也不引入异步时序；
     *   ② 同一时刻只发一次加载（共享 Promise），失败后清掉句柄以便下次重试；
     *   ③ 加载期间给出可见状态，不静默卡住（本项目最忌讳的静默毛病）。 */
    ensureEasyMde() {
      if (typeof EasyMDE !== 'undefined') return Promise.resolve(true)
      if (this._mdeLoading) return this._mdeLoading
      const self = this
      this.status = '编辑器加载中…'
      this._mdeLoading = new Promise((resolve, reject) => {
        const done = () => { self._mdeLoading = null; resolve(true) }
        const fail = (e) => { self._mdeLoading = null; reject(e) }
        try {
          /* 样式只注入一次：用模块级标记记，**不查 DOM**。
           * （本插件的纪律：自己的节点一律 this.$el，别家的一律不问；见 personal-ui 的
           * 「edit-md 不再从整个文档里查任何东西」断言。） */
          if (!mdeCssInjected) {
            mdeCssInjected = true
            const link = document.createElement('link')
            link.id = 'privhub-easymde-css'
            link.rel = 'stylesheet'
            link.href = '/vendor/easymde.min.css'
            document.head.appendChild(link)
          }
          const s = document.createElement('script')
          s.src = '/vendor/easymde.min.js'
          s.onload = done
          s.onerror = () => fail(new Error('EasyMDE 脚本加载失败'))
          document.head.appendChild(s)
        } catch (e) { fail(e) }
      })
      return this._mdeLoading
    },
    /* G2：创建/销毁 EasyMDE 实例（无构建链，单文件 UMD） */
    initMde() {
      if (this.mde) return
      /* 已预置（测试沙箱 / 同一会话里已加载过）→ 同步构造，行为与改造前一致 */
      if (typeof EasyMDE !== 'undefined') { this.buildMde(); return }
      const self = this
      this.ensureEasyMde().then(() => {
        // 加载期间用户可能已关掉浮层/切到内嵌：只在仍然需要时构造
        if (self.open && self.mode === 'float' && !self.mde) self.buildMde()
      }).catch((e) => {
        self.status = '编辑器加载失败：' + ((e && e.message) || e) + '（可重新打开重试）'
      })
    },
    /** 真正构造 EasyMDE（只在脚本可用后调用）。 */
    buildMde() {
      if (this.mde) return
      const self = this
      this.mde = new EasyMDE({
        element: document.getElementById('privhub-md-editor'),
        initialValue: this.doc,
        spellChecker: false,
        autofocus: true,
        status: ['lines', 'words'],
        toolbar: [
          'bold', 'italic', 'heading', '|', 'quote', 'unordered-list', 'ordered-list', '|',
          'link', 'image', 'code', 'table', '|', 'preview', 'side-by-side', 'fullscreen', '|', 'guide',
        ],
        // 输入即标记 dirty（对应原 textarea @input）
        inputStyle: 'textarea',
        // 禁用自带 preview（使用右侧分栏预览 + 双链定位）
        previewRender() { return '' },
      })
      // 输入事件 → dirty + 同步 doc（供右侧预览）
      this.mde.codemirror.on('change', () => {
        self.doc = self.mde.value()
        self.dirty = true
        self.status = '未保存修改…'
        self.scheduleDraft()   // §4.2：浮层形态同样防抖落草稿（inline 走 onSrcInput）
      })
    },
    destroyMde() {
      if (this.mde) { this.mde.toTextArea(); this.mde = null }
    },
    /* payload 兼容：{ entry, project, path }（path = 所在目录）；裸 entry 时回退 nav 上下文 */
    async openEditor(payload, force = false) {
      const e = payload && payload.entry ? payload.entry : payload
      if (!e || e.isDir || !isEditableText(e.name)) return
      const dir = (payload && payload.path !== undefined && payload.path !== null) ? payload.path : nav.path
      const rel = dir ? dir + '/' + e.name : e.name
      // 显式编辑（force）清除手动只读标记
      if (force) this._manualReadonly = false
      // 同一文件已在编辑中（有未保存修改）→ 不打扰（防 V3 md:changed 重载覆盖输入）
      if (this.open && this.path === rel && this.dirty) return
      // 同一文件已打开且无未保存 → 静默刷新内容（保存后重载场景；md 走 doc 接口，文本无需刷新）
      if (this.open && this.path === rel && this.mode === 'inline') {
        if (this.isMd) {
          const rr = await api('/privhub/api/doc?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(rel))
          if (rr.ok) {
            this.doc = rr.doc; this.baseMtime = rr.mtime; this.savedMtime = rr.mtime
            this.expectedUpdatedAt = Number(rr.version || 0)
            // 自己保存引发的重载不覆盖「✅ 已保存」提示
            if (!/^✅/.test(this.status)) this.status = '已刷新（Ctrl+S 保存）'
          }
        }
        return
      }
      /* 兜底（第二步 c 加）：真要开**另一个文件**、而当前这一轮编辑还有没保存的正文 ——
       * 先把这一轮捕获掉、把保存发出去，再开新的。
       * 可到的路径（切标签 / 切目录 / 关标签 / 舱位消失 / 组件卸载）都已经在
       * `md:interrupt` 与 `v3:editor-host` 里走过同一条路；这一句是给「有人绕开它们」留的防线 ——
       * 少了它，下面几行会把 this.doc / this.path 直接改写，那就是一处静默丢字。
       * ⚠ 必须放在改写 this.path 之前（否则 this.path !== rel 永远为假，防线等于没有）。 */
      if (this.open && this.mode === 'inline' && this.dirty && this.path !== rel) this.leaveInline('superseded')
      /* Y 批：换文件 → 放掉旧文件的锁（在途静默保存的回包落盘后再放，见 releaseSoon） */
      if (this.open && this.path !== rel) this.releaseSoon()
      this.project = (payload && payload.project) || nav.project || ''
      this.dir = dir || ''
      this.path = rel
      this.name = e.name
      this.isMd = isMdName(e.name)
      this.showVersions = false
      /* 三态一律从「纯编辑」起手（md 与 .txt 同口径，不做持久化）。
       * 迁前这一行是 `this.previewOpen = this.isMd` —— md 一打开就是双栏。 */
      this.viewMode = 'edit'
      /* 新一轮编辑开始：会话号 +1。
       * 上一轮（可能是切标签时**已发出、还没回包**的那次静默保存）的写回动作靠它拦住 ——
       * 否则 A 的保存回包会把 A 的正文写进正在编辑 B 的编辑器：下一次保存就把 A 的内容
       * 落进 B 的文件里（静默丢字，比"没保存"更坏）。 */
      this._session = (this._session || 0) + 1
      /* 内嵌 or 浮层：**由宿主作答**（第二步 c）。
       * 迁前这里是「在整个 document 上查宿主的内容区容器在不在」——拿别人的容器当判据，
       * 于是「内容区正显示 A、却要给 B 开编辑器」也会被当成可以内嵌，编辑器就贴到别人的画面上。
       * 现在问的是宿主：舱位在不在、且内容区承载的正是这个文件。 */
      const dock = askEditorDock(this.project, rel)
      this.mode = dock ? 'inline' : (this.isMd ? 'float' : 'skip')
      const r = await api(this.isMd
        ? '/privhub/api/doc?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(rel)
        : '/privhub/api/preview?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(rel))
      if (!r.ok) { this.status = r.error || '读取失败'; return }
      /* 尊重接口给出的类型/体积：`/api/preview` 对文本有两类**正常但不可编辑**的作答 ——
       *   · `too-large`：类型支持，但体积超过在线查看上限（后端如实回带 size / limit）；
       *   · 其余非 `text`（image / pdf / unknown）：本就不是可编辑文本。
       * 旧代码不看 `type`，直接把 r.data（此时恒为空串）当成正文 ⇒ 开出一个**空白编辑区**，
       * 用户以为文件是空的、且一保存就会把空内容写回磁盘（静默型毛病：连错了不吭声）。
       * 现在：拿不到可编辑文本就**不开编辑器**，并明确说明原因与出路。 */
      if (!this.isMd) {
        if (r.type === 'too-large') {
          const size = typeof r.size === 'number' ? '（' + fmtBytes(r.size) + '）' : ''
          const cap = typeof r.limit === 'number' ? '上限 ' + fmtBytes(r.limit) : '超出在线查看上限'
          this.status = '文件过大' + size + '，' + cap + '：不在线编辑；请先在文件列表里右键该文件，选「⬇ 下载」后用本地编辑器修改'
          // 自动进入（md:auto-edit）时编辑器本就没打开过 → 用一次性提示补上原因，避免「点了没反应」
          if (!force && !this.open) window.PrivHub.toast(this.status, 'warn')
          return
        }
        if (r.type !== 'text') {
          this.status = '该文件类型不支持在线编辑'
          if (!force && !this.open) window.PrivHub.toast(this.status, 'warn')
          return
        }
      }
      const rawDoc = this.isMd ? (typeof r.doc === 'string' ? r.doc : '') : r.data
      /* 拿到正文之前先确认它确实是字符串：上面已经拦掉「正常但不可编辑」的作答，
       * 这里只兜住异常形状 —— 宁可说清原因，也不开出一个空白编辑区。
       * 注意：正文**为空串是合法的**（空 md 文件照样可编辑），所以不能按长度拦。 */
      if (typeof rawDoc !== 'string') {
        this.status = '该文件当前没有可编辑的文本内容'
        return
      }
      const fm = parseFrontmatter(rawDoc)
      this.meta = fm.meta
      this.doc = rawDoc
      this.baseMtime = this.isMd ? r.mtime : 0
      this.savedMtime = this.baseMtime
      this.expectedUpdatedAt = this.isMd ? Number(r.version || 0) : 0
      this.dirty = false
      this.status = this.mode === 'inline' ? '' : '已打开 · ' + this.fmtTime(Date.now())
      this.open = true
      /* §4.2：检查本用户是否留有该文件的草稿（有则在底部给「恢复/丢弃」入口，不阻塞主路径）。 */
      this.checkDraft()
      if (this.mode === 'inline') {
        /* 只读预览的隐藏交给**宿主的编辑态布局**（styles.js 的 `.v3-content--editor`）：
         * 本插件不再去别家的节点上写内联 display（写进去还得自己负责还原，正是老毛病的来源）。 */
        this.$nextTick(() => {
          const ta = this.refSrc()
          if (ta) { ta.focus(); this.syncScroll() }
        })
        // 报「编辑态已开」：宿主据此给内容区加上 `.v3-content--editor`（布局归宿主）
        this.emitEditorState(true, 'open')
      } else if (this.mode === 'float') {
        // G2：DOM 渲染后初始化 EasyMDE（textarea 已挂载）
        // ⚠ 只在浮层形态初始化：mode='skip' 时浮层模板没渲染，getElementById 拿到 null
        this.$nextTick(() => { this.initMde() })
      }
      bus.emit('md:opened', { project: this.project, path: this.path })
      /* Y 批：打开即申请编辑锁（被占则转只读预览并轮询，见 acquireLock） */
      void this.acquireLock()
    },
    /* ============ Y 批：编辑锁（悲观独占） ============
     * 与 office2 共用服务端 ctx.lock。语义：
     *   · 打开文件 → POST /api/lock 申请；被占（409, locked）→ 只读预览 + 每 10s 重试；
     *   · 持锁期间每 60s 心跳续期（renew 失败=锁已失效 → 提示重新打开）；
     *   · 退场（切文件/关标签/卸载）→ 释放，且**等本轮静默保存回包之后**再释放，
     *     避免「刚放开就被别人抢走、我们自己的在途 PUT 反被拦」。
     * 只锁「编辑器里的文件」；脚本/模板直接写盘不受影响（锁由人来申请）。 */
    async acquireLock() {
      const project = this.project
      const path = this.path
      if (!project || !path) return
      let r = null
      try {
        r = await api('/privhub/api/lock', { method: 'POST', body: JSON.stringify({ project, path }) })
      } catch { return } // 锁是尽力而为：申请本身失败不能影响打开文件
      // 回包期间已切文件/会话 → 丢弃本次结果（否则会给错文件加锁或改错状态）
      if (this.project !== project || this.path !== path) return
      if (r && r.ok) {
        const wasLocked = this.lockedBy !== null
        this.lockedBy = null
        this.stopLockPoll()
        this.startLockHeart()
        if (wasLocked) this.status = '✅ 已获得编辑锁，可修改'
        return
      }
      if (r && r.locked) {
        this.lockedBy = (r.holder && r.holder.user) || '他人'
        this.status = '🔒 ' + this.lockedBy + ' 正在修改，请稍后重试'
        if (this.viewMode === 'edit') this.viewMode = 'preview'
        this.startLockPoll()
      }
      /* 其余失败（无写权限 403 / 网络）：不改状态，留给保存时的既有提示 */
    },
    /* 定时器一律先做存在性判断：最小 DOM 桩（personal-ui 的 K 沙箱）里没有 setInterval，
     * 直接调用会把「打开文件」这条主路径炸掉（本项目头号事故类型）。退化成「无心跳/无轮询」可接受。 */
    startLockHeart() {
      this.stopLockHeart()
      if (typeof setInterval !== 'function') return
      this._lockHeart = setInterval(() => { void this.renewLock() }, 60 * 1000)
    },
    stopLockHeart() {
      if (this._lockHeart && typeof clearInterval === 'function') clearInterval(this._lockHeart)
      this._lockHeart = null
    },
    startLockPoll() {
      if (this._lockPoll || typeof setInterval !== 'function') return
      this._lockPoll = setInterval(() => { void this.acquireLock() }, 10 * 1000)
    },
    stopLockPoll() {
      if (this._lockPoll && typeof clearInterval === 'function') clearInterval(this._lockPoll)
      this._lockPoll = null
    },
    async renewLock() {
      if (!this.open || !this.path) return
      const r = await api('/privhub/api/lock/renew', { method: 'POST', body: JSON.stringify({ project: this.project, path: this.path }) })
      if (r && r.ok) return
      // 续期失败 = 锁已过期/被管理员释放：停心跳并如实提示（否则保存时才发现，是静默型毛病）
      this.stopLockHeart()
      this.lockedBy = '锁已失效'
      this.status = '⚠ 编辑锁已失效（超时或被管理员释放），保存前请重新打开该文件'
    },
    /** 释放锁（不等待）。若本轮有在途静默保存，用 releaseSoon 等它落盘后再放。
     *  可传显式 project/path（换文件时用于放**旧文件**的锁）；只有释放的是当前文件时
     *  才清 UI 状态与定时器 —— 否则会把新文件的锁状态/心跳一起误清。 */
    releaseLock(project, path) {
      const proj = project !== undefined ? project : this.project
      const pth = path !== undefined ? path : this.path
      if (proj === this.project && pth === this.path) {
        this.stopLockHeart()
        this.stopLockPoll()
        this.lockedBy = null
      }
      if (!proj || !pth) return
      void api('/privhub/api/lock?project=' + encodeURIComponent(proj) + '&path=' + encodeURIComponent(pth), { method: 'DELETE' }).catch(() => {})
    },
    releaseSoon() {
      const project = this.project
      const path = this.path
      const p = this._pendingSave
      const done = p && typeof p.then === 'function' ? p.catch(() => {}) : Promise.resolve()
      void done.then(() => this.releaseLock(project, path))
    },
    /* ---- inline 模式（VS Code/Trae 式） ---- */
    onSrcInput() {
      this.dirty = true
      this.status = '未保存修改…'
      this.scheduleDraft()   // §4.2：inline 形态防抖落草稿
    },
    onSrcKeydown(ev) {
      if (!ev) return
      if ((ev.ctrlKey || ev.metaKey) && String(ev.key || '').toLowerCase() === 's') { ev.preventDefault(); void this.save() }
    },
    /* ---- §1.8 AI 写作助手 ----
     * 「选中一段文字 → 一个动作 → 原位替换」，可撤销。三条设计要点：
     *
     *  1. **取/换选区按形态分开写**（内嵌是原生 textarea，浮层是 EasyMDE 的 CodeMirror）：
     *     两态的选区模型不同，硬凑一个抽象只会两头都不对。
     *  2. **只换选区、绝不整篇重写**：整篇重写会把光标、滚动位置与撤销栈一起丢掉，
     *     而且脏标记会显示成「整篇都被改过」。替换进原生/CodeMirror 的撤销栈 → Ctrl+Z 可撤。
     *  3. **首尾空白原样保留**：送给模型的是 trim 过的正文，写回时把选区原有的前后换行/缩进
     *     补回去，否则在列表项里做「润色」会把缩进吃掉。 */
    async loadAiActions() {
      if (this.aiLoaded) return
      this.aiLoaded = true
      try {
        const r = await api('/privhub/api/model/write')
        this.aiActions = (r && r.ok && Array.isArray(r.actions)) ? r.actions : []
      } catch { this.aiActions = [] }
    },
    async toggleAi() {
      if (this.aiMenuOpen) { this.aiMenuOpen = false; return }
      await this.loadAiActions()
      if (!this.aiActions.length) { window.PrivHub.toast('未能取得 AI 动作清单（模型未配置或功能未开放）', 'warn'); return }
      this.aiMenuOpen = true
    },
    aiActionsByGroup(group) {
      return this.aiActions.filter((a) => a.group === group)
    },
    /* 点菜单项：自定义动作先问一句指令，其余直接跑。 */
    pickAi(a) {
      this.aiMenuOpen = false
      if (a && a.custom) {
        const instruction = (typeof window.prompt === 'function') ? window.prompt('自定义指令（将连同选中文字一起交给模型）：', '') : ''
        if (instruction === null) return                 // 取消
        if (!String(instruction).trim()) { window.PrivHub.toast('未填写指令，已取消', 'warn'); return }
        void this.runAi(a.id, String(instruction))
        return
      }
      void this.runAi(a.id)
    },
    /** 取当前选区（两态各一条路）。 */
    aiSelection() {
      if (this.mode === 'float' && this.mde) {
        const cm = this.mde.codemirror
        return { text: (cm && cm.getSelection()) ? cm.getSelection() : '' }
      }
      const ta = this.$refs.src
      if (!ta) return { text: '' }
      const s = typeof ta.selectionStart === 'number' ? ta.selectionStart : 0
      const e = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : 0
      return { text: String(ta.value || '').slice(s, e) }
    },
    /* 把结果写回**原选区**。两条路都进各自的原生撤销栈（CodeMirror 自带 undo / 浏览器 undo）。 */
    aiReplace(text) {
      if (this.mode === 'float' && this.mde) {
        const cm = this.mde.codemirror
        if (cm) { cm.replaceSelection(text); cm.focus() }
        return
      }
      const ta = this.$refs.src
      if (!ta) return
      ta.focus()
      /* 内嵌 textarea 走 execCommand('insertText')：它会替换当前选区、并**进浏览器原生撤销栈**。
       * 它同时会触发一个 input 事件 ⇒ v-model 更新 doc、本组件的 onSrcInput 置脏标记，无需再手动同步。 */
      let okIns = false
      try { okIns = !!(document.execCommand && document.execCommand('insertText', false, text)) } catch { okIns = false }
      if (okIns) return
      /* 兜底（环境禁用了 execCommand）：整段替换 —— 没有原生撤销可依赖，如实提示用户改用 Ctrl+Z 无效。 */
      const s = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length
      const e = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : ta.value.length
      this.doc = ta.value.slice(0, s) + text + ta.value.slice(e)
      const pos = s + text.length
      this.$nextTick(() => { ta.focus(); if (ta.setSelectionRange) ta.setSelectionRange(pos, pos) })
    },
    async runAi(actionId, instruction) {
      if (this.aiBusy) return
      const sel = this.aiSelection()
      const raw = String(sel.text || '')
      const core = raw.trim()
      if (!core) { window.PrivHub.toast('请先在编辑区选中要处理的文字', 'warn'); return }
      const meta = this.aiActions.find((a) => a.id === actionId)
      const label = (meta && meta.title) || actionId
      this.aiBusy = true
      this.status = '✨ AI「' + label + '」处理中…'
      try {
        const r = await api('/privhub/api/model/write', {
          method: 'POST',
          body: JSON.stringify({ action: actionId, text: core, instruction: instruction || '' }),
        })
        if (!r || !r.ok) { this.status = 'AI 处理失败：' + ((r && r.error) || '未知错误'); window.PrivHub.toast((r && r.error) || 'AI 处理失败', 'error'); return }
        const out = String(r.text || '')
        if (!out.trim()) { this.status = 'AI 返回为空，未改动原文'; window.PrivHub.toast('AI 返回为空，未改动原文', 'warn'); return }
        const lead = raw.match(/^\s*/)[0]
        const trail = raw.match(/\s*$/)[0]
        this.aiReplace(lead + out.trim() + trail)
        this.status = '✅ AI「' + label + '」完成（Ctrl+Z 可撤销）'
      } catch {
        this.status = 'AI 处理失败（网络错误）'
        window.PrivHub.toast('AI 处理失败（网络错误）', 'error')
      } finally {
        this.aiBusy = false
      }
    },
    /* ---- Ctrl+S：三态（纯编辑 / 纯预览 / 分屏）都必须能保存（本批第二号坑） ----
     *
     * 迁前键处理是挂在**源码 textarea** 上的（`@keydown="onSrcKeydown"`，迁前 `:708`）。三态之后
     * 纯预览态那一栏是 `v-if` 卸掉的 ⇒ textarea 根本不在 DOM 里 ⇒ 挂在它上面的监听**收不到事件**，
     * 快捷键**静默失效**（不报错、不提示 —— 正是本项目最忌讳的那种毛病）。
     *
     * 两条路可选，取舍写在这里：
     *   ① 把键处理挪到「两栏共同的外层容器」上：写法最简单，但**只在焦点落在那棵子树里**才有效。
     *      纯预览态就算点一下预览区把焦点带进来，焦点一旦跑到工具栏按钮 / 地址栏 / 其它面板上，
     *      事件根本不经过那棵树 ⇒ 仍然是「有时候不好使」。
     *   ② 组件级**文档监听**（本批采用，见 `bindDocKeys`）：只要编辑器开着（`this.open`），
     *      无论焦点在哪、当前是哪一态，Ctrl+S 都落在同一个处理函数上。
     *  ⇒ 选 ②：把「能不能保存」与「哪一栏可见 / 焦点在哪」彻底解耦，这是三态下都成立的**充分**做法。
     *  ⚠ **不许两处都挂**：同一个 Ctrl+S 会冒泡到两处 ⇒ 保存发两次（两个 PUT）。
     */
    bindDocKeys() {
      if (this._onDocKey) return
      const d = typeof document !== 'undefined' ? document : null
      /* 形态判断在先：环境（或单测里的 DOM 桩）没给 addEventListener 时**什么都不做、不抛错** ——
       * 「退化成不监听」可接受，「挂载时抛错」会让整块界面打不开（本项目的头号事故类型）。 */
      if (!d || typeof d.addEventListener !== 'function') return
      this._onDocKey = (ev) => { if (this.open) this.onSrcKeydown(ev) }
      d.addEventListener('keydown', this._onDocKey)
    },
    unbindDocKeys() {
      const d = typeof document !== 'undefined' ? document : null
      if (this._onDocKey && d && typeof d.removeEventListener === 'function') d.removeEventListener('keydown', this._onDocKey)
      this._onDocKey = null
    },
    /* ============ §4.1 beforeunload 拦截（A19）============
     * 有未保存修改（`open && dirty`）时刷新/关闭页面必须被浏览器拦截。
     * 组件级去重：`_onBeforeUnload` 只挂一份（mounted 挂、beforeUnmount 摘），
     * 多入口（inline/float）共用同一个 handler —— 与 bindDocKeys 同一条纪律。
     * 环境判断在先：单测 DOM 桩没有 addEventListener 时什么都不做、不抛错。 */
    bindBeforeUnload() {
      if (this._onBeforeUnload) return
      const w = typeof window !== 'undefined' ? window : null
      if (!w || typeof w.addEventListener !== 'function') return
      this._onBeforeUnload = (ev) => {
        if (!this.open || !this.dirty) return
        /* 刷新前把草稿刷进 sessionStorage（防抖可能还没到期）——F5 后同标签页仍能恢复。 */
        try { this.persistDraftNow() } catch { /* 存储不可用：不影响拦截 */ }
        ev.preventDefault()
        /* 兼容旧浏览器：returnValue 非空才会弹确认框（Chrome 现代版忽略文案、只显示通用提示）。 */
        ev.returnValue = '有未保存的修改'
        return '有未保存的修改'
      }
      w.addEventListener('beforeunload', this._onBeforeUnload)
    },
    unbindBeforeUnload() {
      const w = typeof window !== 'undefined' ? window : null
      if (this._onBeforeUnload && w && typeof w.removeEventListener === 'function') w.removeEventListener('beforeunload', this._onBeforeUnload)
      this._onBeforeUnload = null
    },
    /* ============ §4.2 草稿写入 / 恢复 / 清除（A19）============
     * 写入：onInput（inline）与 EasyMDE change（float）都经 scheduleDraft 防抖 800ms；
     * 两形态同源，均从 `doc` 取当前正文（float 在 initMde 的 change 里已同步 this.doc）。
     * 清除：保存成功 / 用户点「丢弃」/ 退出编辑态且无修改，三者任一命中即清对应条目。 */
    scheduleDraft() {
      if (!this.project || !this.path) return
      if (this._draftTimer && typeof clearTimeout === 'function') clearTimeout(this._draftTimer)
      if (typeof setTimeout !== 'function') return
      const project = this.project
      const path = this.path
      this._draftTimer = setTimeout(() => {
        this._draftTimer = null
        if (this.project !== project || this.path !== path) return // 已切文件：不把 A 的草稿写到 B
        this.persistDraftNow()
      }, DRAFT_DEBOUNCE_MS)
    },
    /** 立即写一份草稿（防抖到期 / 页面卸载前调用）。 */
    persistDraftNow() {
      if (!this.project || !this.path) return
      if (!this.open || !this.dirty) return
      /* 第⑤块验收缺口 2：401 登出瞬间 AUTH.user 已被清空，此时再写会落到
       * `privhub_md_draft_anon` 这个永不再读的孤儿键（重新登录后读的是
       * privhub_md_draft_<username>），既丢内容又留垃圾。直接放弃写入。 */
      if (!(AUTH && AUTH.user)) return
      const doc = this.mde ? this.mde.value() : this.doc
      writeDraft(this.project, this.path, {
        doc: typeof doc === 'string' ? doc : '',
        baseMtime: this.baseMtime || 0,
        version: this.expectedUpdatedAt || 0,
        at: Date.now(),
      })
    },
    clearDraftNow() {
      if (this._draftTimer && typeof clearTimeout === 'function') clearTimeout(this._draftTimer)
      this._draftTimer = null
      if (this.project && this.path) clearDraft(this.project, this.path)
      this.draftAvailable = false
      this.draftStale = false
      this.draftAt = 0
    },
    /** 打开文件后检查是否有本用户草稿（正文不同才提示；与服务端一致则顺手清掉）。 */
    checkDraft() {
      this.draftAvailable = false; this.draftStale = false; this.draftAt = 0
      const d = readDraft(this.project, this.path)
      if (!d || typeof d.doc !== 'string') return
      if (d.doc === this.doc) { clearDraft(this.project, this.path); return }   // 与服务端一致：无需恢复
      this.draftAvailable = true
      this.draftAt = d.at || 0
      /* 基线 mtime 与服务端不一致 ⇒ 恢复仍允许，但状态条提示可能冲突（§4.2 边界）。 */
      this.draftStale = !!(d.baseMtime && this.baseMtime && d.baseMtime !== this.baseMtime)
    },
    /** 恢复草稿：doc = 草稿正文、dirty = true，随后正常走保存链（乐观锁照常拦截冲突）。 */
    restoreDraft() {
      const d = readDraft(this.project, this.path)
      if (!d || typeof d.doc !== 'string') { this.draftAvailable = false; return }
      this.doc = d.doc
      if (this.mde) this.mde.value(d.doc)
      this.dirty = true
      this.status = '已恢复草稿（' + this.fmtTime(d.at || Date.now()) + '）· 未保存'
      this.draftAvailable = false
    },
    /** 丢弃草稿：清条目，保持当前服务端正文不变。 */
    discardDraft() {
      clearDraft(this.project, this.path)
      this.draftAvailable = false
      this.draftStale = false
      this.draftAt = 0
      this.status = '已丢弃草稿'
    },
    /* 三态切换：点的是「自己那一态」的按钮 ⇒ 再点一次回纯编辑；点另一态 ⇒ 直接过去。
     * ⚠ 语义（已定，按这个做）：纯预览**不是**退出编辑态 —— 正文（doc）与编辑会话（_session）
     *   一个字都不动，dirty 也保留，点回纯编辑接着改。退出编辑态只有「✕ 只读」那一条路。 */
    setView(mode) {
      const next = this.viewMode === mode ? 'edit' : mode
      if (next === this.viewMode) return
      /* 阅读位置：编辑栏会被卸掉重建（v-if），重建后 scrollTop 归零 ⇒ 切之前记一份，切回来还原。 */
      const keepTop = this.showSrc ? (this.refSrc() || {}).scrollTop : null
      this.viewMode = next
      this.$nextTick(() => {
        this.refreshMde()
        if (typeof keepTop !== 'number') return
        const ta = this.refSrc()          // null 安全（ref 没到位就这一帧不同步，不抛错）
        if (ta) { ta.scrollTop = keepTop; this.syncScroll() }
      })
    },
    /* ---- 2026-11-13 工具条合并：三个下拉（编辑 / 下载 / 分屏） ----
     * 同一时刻只开一个；点菜单项后收起。分屏菜单里「纯编辑/纯预览/分屏」直接 setView，
     * 保存/版本/备份/只读 收进「编辑」，原格式下载 + HTML/PDF/Word 转换收进「下载」。 */
    toggleMenu(which) { this.menuOpen = this.menuOpen === which ? '' : which },
    closeMenus() { this.menuOpen = '' },
    menuSave() { this.menuOpen = ''; void this.save() },
    menuVersions() { this.menuOpen = ''; void this.loadVersions() },
    menuBackup() { this.menuOpen = ''; void this.gitBackup() },
    menuReadonly() { this.menuOpen = ''; void this.exitInline() },
    menuView(mode) { this.menuOpen = ''; this.setView(mode) },
    menuExport(fmt) { this.menuOpen = ''; void this.exportDoc(fmt) },
    /* 原格式下载：走 /api/download（带文件名 + 服务端解密），与列表「⬇ 下载」同一条路。 */
    async downloadOriginal() {
      this.menuOpen = ''
      const token = window.PrivHub.AUTH.token || ''
      try {
        const r = await fetch('/privhub/api/download?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(this.path), { headers: { authorization: 'Bearer ' + token } })
        if (!r.ok) { window.PrivHub.toast('下载失败（HTTP ' + r.status + '）', 'error'); return }
        const blob = await r.blob()
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = this.name
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(a.href), 5000)
      } catch { window.PrivHub.toast('下载失败（网络错误）', 'error') }
    },
    /* 状态文案的着色口径（工具条合并后状态挪进标签行，仍要能一眼看出未保存/出错）。 */
    statusClass() {
      if (/失败|错误|取消/.test(this.status)) return 'ed-status err'
      if (this.dirty) return 'ed-status warn'
      return 'ed-status'
    },
    /* 分屏下拉按钮上的当前态文案。 */
    viewLabel() {
      return this.viewMode === 'split' ? '◫ 分屏' : (this.viewMode === 'preview' ? '👁 预览' : '✎ 编辑')
    },
    /* EasyMDE / CodeMirror 量不到 display:none 容器里的行高：从隐藏态回到可见态要 refresh 一次，
     * 否则工具栏与光标会错位。**存在性判断在先**：没初始化过 EasyMDE（内嵌模式没有它）时什么都不做。 */
    refreshMde() {
      const cm = this.mde && this.mde.codemirror
      if (cm && typeof cm.refresh === 'function') cm.refresh()
    },
    /* ---- 取「自己的节点」一律走 `ref`，不再在 `$el` 上做后代查询 ----
     *
     * 【为什么不能在 teleport 形态里靠「组件根节点 + 后代查询」找自己的节点】
     * 内嵌模式下编辑器的节点被 `teleport` 到**宿主舱位** `.v3-editor-host`（模板第一支），
     * 它已经不在本组件子树的锚点里了；`this.$el` 指的是哪一块（目标容器？锚点？）取决于
     * Vue 内部怎么给「根节点是 teleport 的组件」赋 `$el` —— 那是实现细节，本插件不该赌。
     * 赌错的后果是本项目最忌讳的那种：**查不到就 `null`，于是 focus 与滚动同步静默失效**
     * （不报错、不提示，用户只觉得"有时候不好使"）。
     *
     * `ref` 是 Vue 的**公开契约**（模板里 `ref="x"` ⇒ 实例上 `$refs.x`），且对 teleport
     * 内容同样成立（Vue 会把 teleport 子树的 ref 收进**发起它的那个组件实例**）。两种形态
     * 用的是同一套写法 ⇒ 不看形态、也不看实现。
     * ⚠ 一并加存在性判断：ref 没到位时**什么都不做**（宁可这一帧不同步，也不抛错）——
     *   "退化成不做事"在同步里是可接受的（下一个滚动事件就会再试一次），
     *   而"抛错炸掉输入回调"会让编辑器直接不可用，严重得多。
     */
    refSrc() { return (this.$refs && this.$refs.src) || null },
    refPre() { return (this.$refs && this.$refs.pre) || null },
    /* 编辑区滚动同步到预览区（只在内嵌模式的源码 textarea 上有意义：浮层走 EasyMDE，
     * 它的输入区在 CodeMirror 里、没有这个 ref ⇒ 这里自然什么都不做）。 */
    syncScroll() {
      const src = this.refSrc()
      const pre = this.refPre()
      if (!src || !pre) return
      const ratio = src.scrollTop / Math.max(1, src.scrollHeight - src.clientHeight)
      pre.scrollTop = ratio * (pre.scrollHeight - pre.clientHeight)
    },
    /* 退出内嵌编辑（「✕ 只读」按钮触发，是**唯一**带 confirm 的退场入口）：
     * 回到只读预览。宿主的内容区布局由 bus 告知后自行收掉，
     * 本插件不再去别人容器里摘自己的节点（Vue 拆 teleport 时就收干净了）。 */
    async exitInline() {
      if (this.dirty && !confirm('有未保存的修改，退出编辑将丢失。确定？')) return
      this._manualReadonly = true
      this.emitEditorState(false, 'exit')
      noteLife('editor-close', { project: this.project, path: this.path, reason: 'exit' })
      /* §4.2：退出编辑态且无修改 → 清对应草稿条目（有修改时保留，用户已确认丢弃也清）。 */
      this.clearDraftNow()
      this.open = false
      this.mode = 'float'
      this.releaseLock() // Y 批：退出编辑 → 放锁
      // 通知 V3 刷新内容区为最新内容
      bus.emit('md:changed', { project: this.project, path: this.path })
    },
    /* ---- 编辑舱位契约：报状态 / 退场 ---- */
    /** 报「编辑态开/关」给宿主（宿主据此切 `.v3-content--editor`）。 */
    emitEditorState(open, reason) {
      bus.emit(EVENT_STATE, { open: !!open, project: this.project, path: this.path, reason: reason || '' })
    },
    /**
     * 捕获一份「可保存的快照」：正文 + 它属于哪个文件 + 基线 mtime + 会话号。
     *
     * **必须同步调用**（在拆编辑器之前）：捕获之后的所有网络动作只用这份快照，
     * 不再回头读 `this.doc` / `this.path` —— 它们在等待回包期间可能已经被
     * 「下一轮编辑」改写（切到 B 之后 A 的保存回包若写回 this.doc，
     * 编辑器里就会是 A 的正文而路径是 B：下一次保存把 A 的内容写进 B，静默丢字）。
     */
    captureForSave(reason) {
      const session = this._session || 0
      return {
        session,
        project: this.project,
        path: this.path,
        name: this.name,
        dir: this.dir,
        isMd: this.isMd,
        baseMtime: this.baseMtime,
        expectedUpdatedAt: this.expectedUpdatedAt, // G2 乐观锁基准随快照走（静默保存也带对）
        // 浮层形态（EasyMDE）的正文在 CodeMirror 里，必须当场取出来
        doc: this.mde ? this.mde.value() : this.doc,
        reason: reason || '',
      }
    },
    /**
     * 离开内嵌编辑态。**顺序是硬要求（丢内容不可接受）**：
     *
     *   ① 捕获（同步）　② 记流水 save-capture（同步）　③ 发出保存（同步：async 函数体在
     *   第一个 await 之前是同步执行的，所以 PUT 在本次中断的同一个 tick 里就上了网络）
     *   ④ 报编辑态已关　⑤ `open=false`（Vue 下一帧拆掉编辑器）　⑥ 记流水 editor-close
     *
     * 为什么**不**等保存回包再拆：数据已经捕获、请求已经发出，等回包只会让编辑器多挂一帧，
     * 而这一帧里内容区已经换成了别的文件 —— 等于把 A 的编辑器贴到 B 的画面上。
     * 回包对组件状态的写回另有**会话闸**（`_session`）拦着，不会污染新一轮编辑。
     * ⚠ 也**不许**把这段挪进 `$nextTick` / `setTimeout`：那就成了先拆后存。
     */
    leaveInline(reason) {
      if (!this.open || this.mode !== 'inline') return false
      const why = reason || 'interrupt'
      /* §4.2：退场且无修改 → 清草稿；有修改走静默保存（成功后由 save() 清，失败则保留草稿可恢复）。 */
      if (!this.dirty) this.clearDraftNow()
      if (this.dirty && this.canEditProject(this.project)) {
        /* §4.2：静默保存是异步的；先把当前正文落一份草稿，保存失败/回包前刷新也不丢字。 */
        this.persistDraftNow()
        const snap = this.captureForSave(why)
        noteLife('save-capture', { project: snap.project, path: snap.path, reason: why, bytes: utf8Bytes(snap.doc) })
        this._pendingSave = this.save(false, snap)
      }
      this.emitEditorState(false, why)
      this.open = false      // ← 到这一步才拆编辑器（Vue 下一帧撤掉 teleport 里的节点）
      this.mode = 'float'
      this.releaseSoon()     // Y 批：等这次静默保存回包后再放锁
      noteLife('editor-close', { project: this.project, path: this.path, reason: why })
      return true
    },
    /** 写权限判定（拿项目名判，供快照保存复用：快照里的项目可能与当前 this.project 不同）。 */
    canEditProject(project) {
      const u = AUTH.user
      return !!(u && ((window.PrivHub && window.PrivHub.isManager && window.PrivHub.isManager()) || (u.projects || []).includes(project)))
    },
    /* 手动 Git 备份（privhub-git-backup 插件） */
    async gitBackup() {
      const r = await api('/privhub/api/gitbackup/commit', { method: 'POST', body: JSON.stringify({ message: 'manual: ' + this.name }) })
      if (r.ok) window.PrivHub.toast(r.commit ? '✅ 已备份（' + r.commit.slice(0, 8) + '）' : '无变化（已是最新备份）')
      else window.PrivHub.toast(r.error || '备份失败', 'error')
    },
    fmtTime(at) {
      const d = new Date(at)
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    },
    onInput() { this.dirty = true; this.status = '未保存修改…'; this.scheduleDraft() },
    /**
     * 保存。`save(force)` = 手工保存（按钮 / Ctrl+S）；`save(force, snap)` = 用**快照**保存
     * （静默路径专用，见 `captureForSave` / `leaveInline`）。
     *
     * 两条纪律：
     *   ① **正文与身份一律取自快照**（没有快照就当场捕获一份）：等待回包期间
     *      `this.doc` / `this.path` 可能已被下一轮编辑改写，读它们就会把 A 的内容写进 B。
     *   ② **回包只写给「发起它的那一轮编辑」**（会话号相同）：否则 A 的保存结果会覆盖
     *      正在编辑 B 的正文/基线/脏标记 —— 那正是「静默丢字」的那条路。
     */
    async save(force = false, snap = null) {
      const s = snap || this.captureForSave('manual')
      const mine = () => s.session === (this._session || 0)
      if (!this.canEditProject(s.project)) { if (!snap) this.status = '无写权限'; return false }
      if (mine()) this.saving = true
      try {
        // 非 md 文本：走 text-save 接口（无 frontmatter/版本）
        if (!s.isMd) {
          const tr = await api('/privhub/api/text/save', { method: 'POST', body: JSON.stringify({ project: s.project, path: s.path, text: s.doc }) })
          if (tr.ok) {
            if (mine()) { this.dirty = false; this.status = '✅ 已保存 ' + this.fmtTime(Date.now()) }
            clearDraft(s.project, s.path)   // §4.2：保存成功即清草稿（非 md 文本同口径）
            bus.emit('md:changed', { project: s.project, path: s.path })
            bus.emit('file:saved', { project: s.project, path: s.path, name: s.name })
          } else {
            if (mine()) this.status = tr.error || '保存失败'
            else this.reportSilentFailure(s, tr.error || '保存失败')
          }
          return !!tr.ok
        }
        // 保存前补齐 frontmatter created（4.4）
        let doc = s.doc
        const fm = parseFrontmatter(doc)
        if (!fm.hasMeta) {
          const meta = { title: s.name.replace(/\.md$/i, ''), created: new Date().toISOString().slice(0, 10) }
          doc = buildFrontmatter(meta) + doc
        } else if (!fm.meta.created) {
          const meta = { ...fm.meta, created: new Date().toISOString().slice(0, 10) }
          doc = buildFrontmatter(meta) + fm.body
        }
        /* G2：PUT 走 J2.files.save，带打开时记下的乐观锁基准 expectedUpdatedAt。
         * 不再自己写字节、不再有「确认覆盖后重试」——乐观锁冲突只能刷新重开，绝不覆盖他人修改。 */
        const r = await api('/privhub/api/doc', { method: 'PUT', body: JSON.stringify({
          project: s.project, path: s.path, doc, expectedUpdatedAt: s.expectedUpdatedAt, requireLock: true,
        }) })
        /* 保存冲突（bp-fe.md:202）：给出「加载最新版本 / 另存为新文件 / 放弃本次修改」三选项，
         * 不静默覆盖；本地草稿保留在 sessionStorage（仅本标签页）供恢复。 */
        if (!r.ok && (r.status === 409 && r.conflict || r.conflict || r.error === '文件已被他人修改，请刷新')) {
          const msg = '文件已被他人更新'
          if (mine()) {
            this.status = '⚠ ' + msg + '（未覆盖他人修改）'
            this.conflictMsg = msg + '。请选择处理方式；本次未保存的内容仍以本标签页草稿保留。'
            this.conflictOpen = true
            this.scheduleDraft()   // 确保冲突瞬间的内容进草稿，供「加载最新版本」后恢复
          } else {
            this.reportSilentFailure(s, msg + '（未覆盖他人修改）')
          }
          window.PrivHub.toast && window.PrivHub.toast(msg, 'warn')
          return false
        }
        /* 删后保存（P2-13）：文件已在回收站，服务端拒绝，前端如实提示。 */
        if (!r.ok && r.deleted) {
          const msg = '该文件已在回收站'
          if (mine()) this.status = '⚠ ' + msg + '，无法保存'
          else this.reportSilentFailure(s, msg + '，无法保存')
          window.PrivHub.toast && window.PrivHub.toast(msg, 'error')
          return false
        }
        if (r.ok) {
          if (mine()) {
            this.doc = doc
            this.baseMtime = r.mtime
            this.savedMtime = r.mtime
            this.expectedUpdatedAt = Number(r.version || s.expectedUpdatedAt || 0)
            this.dirty = false
            this.status = '✅ 已保存 ' + this.fmtTime(r.mtime)
          }
          /* §4.2：保存成功即清草稿（用快照的 project/path，静默保存上一轮文件时也清对条目）。 */
          clearDraft(s.project, s.path)
          bus.emit('md:changed', { project: s.project, path: s.path })
          // Git 即时备份钩子（privhub-git-backup 自动捕获保存）
          bus.emit('file:saved', { project: s.project, path: s.path, name: s.name })
        } else {
          if (mine()) this.status = r.error || '保存失败'
          else this.reportSilentFailure(s, r.error || '保存失败')
        }
        return !!r.ok
      } finally { if (mine()) this.saving = false }
    },
    /**
     * 静默保存失败必须说出来。
     * 静默路径（切标签/切目录/关标签）里编辑器随即就关了，`status` 那行字没人看得见 ——
     * 不说就等于「用户以为存了、其实没存」（本项目最怕的静默型毛病）。
     */
    reportSilentFailure(s, why) {
      const to = window.PrivHub && window.PrivHub.toast
      if (typeof to === 'function') to('⚠ 未保存：' + (s.path || '') + ' —— ' + why + '（请重新打开该文件后再保存）', 'error')
    },
    /** 保存冲突三选项之一：加载最新版本（本地草稿保留，底部「恢复草稿/丢弃」常驻）。 */
    async resolveConflictLoad() {
      const r = await api('/privhub/api/doc?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(this.path))
      this.conflictOpen = false
      if (!r.ok) { this.status = '⚠ 加载最新版本失败：' + (r.error || '未知错误'); return }
      this.doc = r.doc
      this.baseMtime = r.mtime
      this.savedMtime = r.mtime
      this.expectedUpdatedAt = Number(r.version || 0)
      this.dirty = false
      if (this.mde) this.mde.value(this.doc)
      this.status = '✅ 已加载最新版本（本标签页草稿仍可恢复）'
      this.checkDraft()
    },
    /** 保存冲突三选项之二：另存为新文件（不覆盖他人的版本，原文件草稿清除）。 */
    async resolveConflictSaveAs() {
      const now = new Date()
      const p = (n) => String(n).padStart(2, '0')
      const stamp = now.getFullYear() + p(now.getMonth() + 1) + p(now.getDate()) + '-' + p(now.getHours()) + p(now.getMinutes()) + p(now.getSeconds())
      const base = (this.path || 'conflict.md').replace(/\.md$/i, '')
      const newPath = base + '-冲突副本-' + stamp + '.md'
      const r = await api('/privhub/api/doc', {
        method: 'PUT',
        body: JSON.stringify({ project: this.project, path: newPath, doc: this.doc }),
      })
      this.conflictOpen = false
      if (!r.ok) { this.status = '⚠ 另存为新文件失败：' + (r.error || '未知错误'); return }
      clearDraft(this.project, this.path)
      this.status = '✅ 已另存为新文件：' + newPath + '（原文件未被覆盖）'
      window.PrivHub.toast && window.PrivHub.toast('已另存为 ' + newPath)
    },
    /** 保存冲突三选项之三：放弃本次修改（清草稿并加载最新版本）。 */
    async resolveConflictDiscard() {
      this.clearDraftNow()
      this.conflictOpen = false
      await this.resolveConflictLoad()
      this.status = '已放弃本次修改并加载最新版本'
    },
    async loadVersions() {
      this.showVersions = true
      const r = await api('/privhub/api/doc/versions?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(this.path))
      this.versions = r.ok ? r.versions : []
    },
    async restore(v) {
      if (!confirm('回滚到 ' + this.fmtTime(v.at) + ' 的版本？\n当前内容将先自动存档，回滚后仍可恢复。')) return
      this.restoring = true
      try {
        const r = await api('/privhub/api/doc/restore', { method: 'POST', body: JSON.stringify({ project: this.project, path: this.path, version: v.at }) })
        if (r.ok) {
          this.status = '✅ 已回滚到 ' + this.fmtTime(v.at)
          await this.loadVersions()
          const re = await api('/privhub/api/doc?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(this.path))
          if (re.ok) { this.doc = re.doc; this.baseMtime = re.mtime; this.savedMtime = re.mtime; this.expectedUpdatedAt = Number(re.version || 0); this.dirty = false; if (this.mde) this.mde.value(this.doc) }
          bus.emit('md:changed', { project: this.project, path: this.path })
        } else this.status = r.error || '回滚失败'
      } finally { this.restoring = false }
    },
    tryClose() {
      if (this.dirty && !confirm('有未保存的修改，确定关闭？')) return
      this.clearDraftNow()   // §4.2：关闭浮层 → 清草稿（用户已确认）
      this.open = false
      this.releaseLock() // Y 批：关闭浮层 → 放锁
      this.destroyMde()
    },
    /* F21：导出当前文档（HTML / PDF / Word，读权限即可） */
    async exportDoc(fmt) {
      const token = window.PrivHub.AUTH.token || ''
      try {
        const r = await fetch('/privhub/api/export?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(this.path) + '&format=' + fmt, { headers: { authorization: 'Bearer ' + token } })
        if (!r.ok) {
          const j = await r.json().catch(() => ({}))
          window.PrivHub.toast(j.error || '导出失败', 'error')
          return
        }
        const blob = await r.blob()
        const ext = fmt === 'doc' ? 'doc' : fmt
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = this.name.replace(/\.md$/i, '') + '.' + ext
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(a.href), 5000)
        window.PrivHub.toast('已导出 ' + ext.toUpperCase())
      } catch {
        window.PrivHub.toast('导出失败（网络错误）', 'error')
      }
    },
    async onPreviewClick(ev) {
      const a = ev.target.closest('.md-wikilink')
      if (!a) return
      const name = a.getAttribute('data-name')
      const r = await api('/privhub/api/list?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(this.dir || nav.path || ''))
      const hit = r.ok ? r.entries.find((e) => e.name === name) : null
      if (hit) { nav.selectEntry(hit); this.status = '🔗 已定位：' + name; return }
      /* Q4 / §2.6：同目录没有 → 问服务端「这个名字现在指向哪个文件」。
       * 被引用的文件改过名时，`[[老名字]]` 靠服务端的链接登记表解到新路径
       * （界面不感知 ID，写的仍是名字）。登记表也解不到才退回下面的提示。 */
      const q = '/privhub/api/kg/resolve?project=' + encodeURIComponent(this.project) + '&target=' + encodeURIComponent(name)
      const rr = await api(q)
      const resolved = rr && rr.ok ? rr.path : null
      if (resolved) {
        const slash = resolved.lastIndexOf('/')
        const dir = slash < 0 ? '' : resolved.slice(0, slash)
        const base = slash < 0 ? resolved : resolved.slice(slash + 1)
        await nav.openDir(this.project, dir)
        const e2 = (nav.entries || []).find((x) => x.name === base)
        if (e2) { await nav.selectEntry(e2); this.status = '🔗 已按登记表定位：' + resolved; return }
      }
      this.status = '当前目录未找到「' + name + '」（双链仅定位同目录文件）'
    },
  },
  mounted() {
    /* Ctrl+S 走**文档级**监听（三态共用一条路，理由见 bindDocKeys 上方那段取舍）。
     * 挂在 mounted 而不是 openEditor：组件活着的整个期间只挂一次，摘在 beforeUnmount；
     * 处理函数里用 `this.open` 闸住，编辑器没开时一个键都不吞。 */
    this.bindDocKeys()
    this.bindBeforeUnload()   // §4.1：组件级去重的 beforeunload（有未保存修改时拦截刷新/关闭）
    // payload = { entry, project, path }（骨架 openEntry emit；显式编辑入口）
    this._off = bus.on('entry:open', (payload) => {
      this._manualReadonly = false
      void this.openEditor(payload, true)
    })
    // V3 内容区打开 md → 自动进入内嵌编辑（VS Code/Trae 式）
    this._offAuto = bus.on('md:auto-edit', (payload) => {
      // 用户手动退出编辑（只读预览）且仍是同一文件 → 不自动重进
      const e = payload && payload.entry ? payload.entry : null
      const dir = (payload && payload.path !== undefined && payload.path !== null) ? payload.path : nav.path
      const rel = e && dir !== undefined ? (dir ? dir + '/' + e.name : e.name) : ''
      if (this._manualReadonly && this.path === rel) return
      this._manualReadonly = false
      void this.openEditor(payload)
    })
    /* V3 切换标签/目录/关闭前 → 静默保存未保存修改。
     * 顺序全在 leaveInline 里（捕获 → 发出保存 → 才拆编辑器），
     * ⚠ 不许把这段挪进 $nextTick / setTimeout —— 那就成了「先卸后存」＝丢未保存内容。
     * ⚠ 也不许在静默路径里加 confirm（阻塞交互）：本项目唯一带 confirm 的退场入口是
     *   「✕ 只读」按钮触发的 exitInline()。 */
    this._offInt = bus.on('md:interrupt', () => { this.leaveInline('interrupt') })
    /* 宿主收走编辑舱位（内容区被销毁 / 换视图 / 面板卸载）→ 同样是「编辑器要没了」：
     * 走同一条退场路（先捕获、先发保存）。少了这一条，插件的 teleport 会攥着一个
     * 已销毁的目标，用户再打开同一个文件时会看到「编辑器打不开、正文还在里面」。 */
    this._offDock = bus.on(EVENT_SAY, (p) => {
      if (!p || p.available !== false) return
      // 这条是「回答问题」而不是「收走舱位」：不动正在编辑的东西（换文件由 md:interrupt 负责）
      if (p.reason === 'ask') return
      this.leaveInline(p.reason === 'panel-teardown' ? 'panel-teardown' : 'host-gone')
    })
  },
  beforeUnmount() {
    /* 组件被整体卸载（登出 / 骨架换视图）同样等于「编辑器要没了」：
     * 先捕获数据、先发出保存，再摘监听。这是本文件里最后一道丢内容防线。 */
    this.leaveInline('unmount')
    this.releaseLock() // Y 批：组件卸载 → 兜底放锁（leaveInline 已排过一次，这里是幂等的保险）
    this.unbindDocKeys()
    this.unbindBeforeUnload()   // §4.1：摘 beforeunload（组件活着的期间只挂一份）
    if (this._off) this._off()
    if (this._offAuto) this._offAuto()
    if (this._offInt) this._offInt()
    if (this._offDock) this._offDock()
  },
  template: `
    <!-- ===== 内嵌编辑模式：挂进**宿主给的编辑舱位**（第二步 c） =====
         to 指向宿主创建/销毁的 .v3-editor-host（按扩展名上场的 viewer 另有 .v3-viewer-host，
         两者不是一回事：编辑态不是某个 viewer 的能力）。能不能内嵌由宿主经 bus 作答。 -->
    <teleport v-if="open && mode === 'inline'" to=".v3-editor-host">
      <div class="md-inline-root" style="flex:1;display:flex;flex-direction:column;min-height:0;background:var(--bg)">
        <!-- 2026-11-13 工具条合并：原来这里独立一条工具条（保存/预览/分屏/只读/版本/备份/HTML/PDF/Word/AI），
             与宿主标签行叠成两层。现在操作收进三个下拉（编辑/下载/分屏），teleport 进宿主标签行的
             .v3-editor-ops 舱位，与标签同一行；本组件只留正文与底部状态。AI 未设计完，aiEnabled=false 隐藏。 -->
        <!-- 版本抽屉（点「编辑 ▾ → 版本历史」展开） -->
        <div v-if="showVersions" style="padding:6px 14px;border-bottom:1px solid var(--line);max-height:160px;overflow:auto;background:var(--bg);flex-shrink:0">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
            <span style="font-weight:600;font-size:12.5px">版本历史（最多 20 版）</span>
            <span style="flex:1"></span>
            <button class="small-btn" @click="showVersions = false">收起</button>
          </div>
          <div v-if="versions.length === 0" style="color:var(--muted);font-size:12px">暂无历史版本（保存后自动生成）</div>
          <div v-for="v in versions" :key="v.at" style="display:flex;align-items:center;gap:10px;padding:2px 0;font-size:12.5px">
            <span style="color:var(--muted)">{{ fmtTime(v.at) }}</span>
            <span style="flex:1"></span>
            <button class="small-btn" :disabled="restoring" @click="restore(v)">↩ 回滚到此版本</button>
          </div>
        </div>
        <!-- 编辑 + 实时预览：哪一栏在，由 viewMode 决定（纯编辑 / 分屏 / 纯预览）
             ⚠ 两栏都用 v-if（不是 v-show）：纯预览态编辑栏**真的不在 DOM 里** —— 这正是
               「迁前把 Ctrl+S 挂在 textarea 上 ⇒ 纯预览态快捷键失效」的成因，
               快捷键已改走组件级文档监听（bindDocKeys），不依赖这一栏在不在。 -->
        <div style="flex:1;display:flex;min-height:0">
          <div v-if="showSrc" style="flex:1;display:flex;flex-direction:column;min-width:0">
            <textarea
              ref="src"
              class="md-src"
              v-model="doc"
              :readonly="!!lockedBy"
              @input="onSrcInput"
              @scroll="syncScroll"
              spellcheck="false"
              style="flex:1;resize:none;border:none;outline:none;padding:12px 16px;background:var(--bg);color:var(--text);font-family:Consolas,'Courier New',monospace;font-size:13.5px;line-height:1.65"
            ></textarea>
          </div>
          <div v-if="showPre" style="flex:1;display:flex;flex-direction:column;min-width:0" :style="viewMode === 'split' ? 'border-left:1px solid var(--line)' : ''">
            <div class="md-inline-preview md-preview" ref="pre" v-html="previewHtml" @click="onPreviewClick" style="flex:1;overflow:auto;padding:14px 18px;background:var(--panel2);color:var(--text);font-size:14px;line-height:1.7"></div>
          </div>
        </div>
        <!-- 底部状态条 -->
        <!-- §4.2 草稿恢复条（A19）：命中本用户草稿时常驻两个按钮，不用 confirm 阻塞主路径。 -->
        <div v-if="draftAvailable" style="display:flex;align-items:center;gap:10px;padding:6px 14px;border-top:1px solid var(--line);font-size:12px;background:var(--panel2);flex-shrink:0">
          <span style="color:var(--warn)">📝 发现上次未保存的草稿（{{ fmtTime(draftAt) }}）</span>
          <span v-if="draftStale" style="color:var(--muted)">· 文件已被他人更新，保存时可能提示冲突</span>
          <span style="flex:1"></span>
          <button class="small-btn" @click="restoreDraft()">恢复草稿</button>
          <button class="small-btn" @click="discardDraft()">丢弃</button>
        </div>
        <div style="display:flex;gap:14px;padding:4px 14px;border-top:1px solid var(--line);font-size:11.5px;color:var(--muted);background:var(--panel);flex-shrink:0">
          <span>{{ status }}</span>
          <span style="flex:1"></span>
          <span>{{ wordCount }} 词</span>
          <span v-if="!canEdit" style="color:var(--danger)">无写权限（只读）</span>
        </div>
      </div>
    </teleport>

    <!-- 内嵌编辑的操作下拉：teleport 进宿主标签行的 .v3-editor-ops（与标签同一行，合并两层）。
         三个下拉：编辑（保存/版本/备份/只读）｜ 下载（原格式/HTML/PDF/Word）｜ 分屏（纯编辑/纯预览/分屏）。
         状态与锁提示也放这一行。AI 未设计完先隐藏（aiEnabled=false）。 -->
    <teleport v-if="open && mode === 'inline'" to=".v3-editor-ops">
      <span :class="statusClass()" :title="status">{{ dirty ? '● 未保存' : (saving ? '保存中…' : status) }}</span>
      <span v-if="lockedBy" class="ed-status warn" :title="lockedBy + ' 正在修改'">🔒 {{ lockedBy }}</span>
      <div class="ed-dd">
        <button class="ed-btn" :class="{ on: menuOpen === 'edit' }" @click.stop="toggleMenu('edit')">✎ 编辑 ▾</button>
        <div v-if="menuOpen === 'edit'" class="ed-menu" @click.stop>
          <button class="ed-menu-i" :disabled="saving || !!lockedBy" @click="menuSave()">💾 保存<span style="margin-left:auto;color:var(--muted);font-size:11px">Ctrl+S</span></button>
          <button v-if="isMd" class="ed-menu-i" @click="menuVersions()">🕘 版本历史</button>
          <button class="ed-menu-i" @click="menuBackup()">⏺ Git 备份</button>
          <div class="ed-menu-sep"></div>
          <button class="ed-menu-i" @click="menuReadonly()">✕ 退出编辑（只读）</button>
        </div>
      </div>
      <div class="ed-dd">
        <button class="ed-btn" :class="{ on: menuOpen === 'download' }" @click.stop="toggleMenu('download')">⬇ 下载 ▾</button>
        <div v-if="menuOpen === 'download'" class="ed-menu" @click.stop>
          <button class="ed-menu-i" @click="downloadOriginal()">📄 原格式（{{ name }}）</button>
          <template v-if="isMd">
            <div class="ed-menu-sep"></div>
            <button class="ed-menu-i" @click="menuExport('html')">🌐 转为 HTML</button>
            <button class="ed-menu-i" @click="menuExport('pdf')">📕 转为 PDF</button>
            <button class="ed-menu-i" @click="menuExport('doc')">📘 转为 Word</button>
          </template>
        </div>
      </div>
      <div class="ed-dd">
        <button class="ed-btn" :class="{ on: menuOpen === 'view' }" @click.stop="toggleMenu('view')">{{ viewLabel() }} ▾</button>
        <div v-if="menuOpen === 'view'" class="ed-menu" @click.stop>
          <button class="ed-menu-i" :class="{ on: viewMode === 'edit' }" @click="menuView('edit')">✎ 纯编辑</button>
          <button class="ed-menu-i" :class="{ on: viewMode === 'preview' }" @click="menuView('preview')">👁 纯预览</button>
          <button class="ed-menu-i" :class="{ on: viewMode === 'split' }" @click="menuView('split')">◫ 分屏（编辑+预览）</button>
        </div>
      </div>
    </teleport>

    <!-- ===== 全屏浮层模式（无内容区时兜底，保留旧交互） ===== -->
    <div v-if="open && mode === 'float'" class="md-editor-mask" style="position:fixed;inset:0;z-index:var(--z-modal,200);background:rgba(10,14,20,.55);display:flex;align-items:center;justify-content:center">
      <div style="width:92vw;max-width:1200px;height:88vh;background:var(--panel);border-radius:12px;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--line)">
        <!-- 头部 -->
        <div style="display:flex;align-items:center;gap:10px;padding:10px 16px;border-bottom:1px solid var(--line);background:var(--panel2)">
          <span style="font-size:16px">📝</span>
          <strong>{{ name }}</strong>
          <span style="color:var(--muted);font-size:12px">{{ project }}/{{ path }}</span>
          <span v-if="lockedBy" style="color:var(--warn);font-size:12px">🔒 {{ lockedBy }} 正在修改，请稍后重试</span>
          <span style="flex:1"></span>
          <span :class="statusClass()" :title="status">{{ dirty ? '● 未保存' : (saving ? '保存中…' : status) }}</span>
          <!-- 浮层与内嵌同一套三个下拉（编辑/下载/分屏）；AI 未设计完先隐藏（aiEnabled=false）。 -->
          <div class="ed-dd">
            <button class="ed-btn" :class="{ on: menuOpen === 'edit' }" @click.stop="toggleMenu('edit')">✎ 编辑 ▾</button>
            <div v-if="menuOpen === 'edit'" class="ed-menu" @click.stop>
              <button class="ed-menu-i" :disabled="saving || !!lockedBy" @click="menuSave()">💾 保存<span style="margin-left:auto;color:var(--muted);font-size:11px">Ctrl+S</span></button>
              <button class="ed-menu-i" @click="menuVersions()">🕘 版本历史</button>
              <button class="ed-menu-i" @click="menuBackup()">⏺ Git 备份</button>
            </div>
          </div>
          <div class="ed-dd">
            <button class="ed-btn" :class="{ on: menuOpen === 'download' }" @click.stop="toggleMenu('download')">⬇ 下载 ▾</button>
            <div v-if="menuOpen === 'download'" class="ed-menu" @click.stop>
              <button class="ed-menu-i" @click="downloadOriginal()">📄 原格式（{{ name }}）</button>
              <div class="ed-menu-sep"></div>
              <button class="ed-menu-i" @click="menuExport('html')">🌐 转为 HTML</button>
              <button class="ed-menu-i" @click="menuExport('pdf')">📕 转为 PDF</button>
              <button class="ed-menu-i" @click="menuExport('doc')">📘 转为 Word</button>
            </div>
          </div>
          <div class="ed-dd">
            <button class="ed-btn" :class="{ on: menuOpen === 'view' }" @click.stop="toggleMenu('view')">{{ viewLabel() }} ▾</button>
            <div v-if="menuOpen === 'view'" class="ed-menu" @click.stop>
              <button class="ed-menu-i" :class="{ on: viewMode === 'edit' }" @click="menuView('edit')">✎ 纯编辑</button>
              <button class="ed-menu-i" :class="{ on: viewMode === 'preview' }" @click="menuView('preview')">👁 纯预览</button>
              <button class="ed-menu-i" :class="{ on: viewMode === 'split' }" @click="menuView('split')">◫ 分屏（编辑+预览）</button>
            </div>
          </div>
          <button class="ed-btn" @click="tryClose()">✖ 关闭</button>
        </div>
        <!-- 版本抽屉 -->
        <div v-if="showVersions" style="padding:8px 16px;border-bottom:1px solid var(--line);max-height:180px;overflow:auto;background:var(--bg)">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
            <span style="font-weight:600">版本历史（最多 20 版）</span>
            <span style="flex:1"></span>
            <button class="small-btn" @click="showVersions = false">收起</button>
          </div>
          <div v-if="versions.length === 0" style="color:var(--muted);font-size:13px">暂无历史版本（保存后自动生成）</div>
          <div v-for="v in versions" :key="v.at" style="display:flex;align-items:center;gap:10px;padding:3px 0;font-size:13px">
            <span style="color:var(--muted)">{{ fmtTime(v.at) }}</span>
            <span style="flex:1"></span>
            <button class="small-btn" :disabled="restoring" @click="restore(v)">↩ 回滚到此版本</button>
          </div>
        </div>
        <!-- 编辑 + 预览：与内嵌同一套三态（viewMode），只是浮层里编辑区是 EasyMDE 的宿主。
             ⚠⚠ 浮层这个编辑栏**必须是 v-show，不许改成 v-if**：
             initMde() 用 document.getElementById('privhub-md-editor') 取节点，
             栏一被卸载，EasyMDE 拿到的就是 null / 指向已销毁的节点 —— 浮层编辑器当场哑掉，
             而且不报错（本项目最忌讳的那种静默毛病）。
             （阴性对照：把它换成 v-if ⇒ 段 N 的「EasyMDE 挂载点仍在 DOM 里」当场变红。） -->
        <div style="flex:1;display:flex;min-height:0">
          <div v-show="showSrc" style="flex:1;display:flex;flex-direction:column" :style="viewMode === 'split' ? 'border-right:1px solid var(--line)' : ''">
            <div style="padding:6px 14px;font-size:12px;color:var(--muted);background:var(--bg)">编辑区（Markdown · 工具栏排版 · frontmatter 自动补齐 created）· Ctrl+S 保存</div>
            <textarea id="privhub-md-editor" spellcheck="false" style="display:none"></textarea>
          </div>
          <div v-show="showPre" style="flex:1;display:flex;flex-direction:column">
            <div style="padding:6px 14px;font-size:12px;color:var(--muted);background:var(--bg)">预览（双链 [[文件名]] 可点击定位）</div>
            <div class="md-preview" v-html="previewHtml" @click="onPreviewClick" style="flex:1;overflow:auto;padding:14px 18px;background:var(--panel2);color:var(--text);font-size:14px;line-height:1.7"></div>
          </div>
        </div>
        <!-- §4.2 草稿恢复条（A19）：浮层形态同源（inline 与 float 共用一份草稿）。 -->
        <div v-if="draftAvailable" style="display:flex;align-items:center;gap:10px;padding:6px 16px;border-top:1px solid var(--line);font-size:12px;background:var(--bg)">
          <span style="color:var(--warn)">📝 发现上次未保存的草稿（{{ fmtTime(draftAt) }}）</span>
          <span v-if="draftStale" style="color:var(--muted)">· 文件已被他人更新，保存时可能提示冲突</span>
          <span style="flex:1"></span>
          <button class="small-btn" @click="restoreDraft()">恢复草稿</button>
          <button class="small-btn" @click="discardDraft()">丢弃</button>
        </div>
        <!-- 底部状态 -->
        <div style="display:flex;gap:14px;padding:6px 16px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);background:var(--panel2)">
          <span>{{ status }}</span>
          <span style="flex:1"></span>
          <span>{{ wordCount }} 词</span>
          <span v-if="!canEdit" style="color:var(--danger)">当前账号无该项目写权限</span>
        </div>
      </div>
    </div>
    <!-- 保存冲突三选项（bp-fe.md:202）：不静默覆盖他人修改。
         ⚠ 必须留在组件模板顶层（inline / float 共用），不能塞进 mode==='float' 的浮层分支：
         默认内嵌编辑收到 409 conflict 时只弹这个弹窗，塞进 float 分支会导致主路径点不到三选项。 -->
    <div v-if="conflictOpen" class="modal-mask" data-conflict-modal>
      <div class="modal" style="width:460px;max-width:92vw">
        <h2>⚠ 保存冲突</h2>
        <div class="modal-body" style="font-size:13px;line-height:1.7">{{ conflictMsg }}</div>
        <div class="modal-foot" style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-primary" style="width:auto" @click="resolveConflictLoad">加载最新版本</button>
          <button class="btn btn-ghost" style="width:auto" @click="resolveConflictSaveAs">另存为新文件</button>
          <button class="btn btn-ghost" style="width:auto;color:var(--danger)" @click="resolveConflictDiscard">放弃本次修改</button>
        </div>
      </div>
    </div>
  `,
}

export default {
  id: 'privhub-files-edit-md',
  slots: {
    'md-editor': MdEditor,
  },
}
