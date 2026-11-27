/**
 * privhub-breadcrumb · client — G19 四级路径导航（只读展示 + 导航，不改数据）
 *
 * ## 定位
 * 注册到 F1-M 顶部（layer-bar 槽）：`总览 > 项目 > 功能 > 文件夹`，每段可点击回退。
 * 数据来源只有自家后端 GET /privhub/api/breadcrumb（返回 [{level,name,route}]），
 * 项目名由后端查 J3、目录名由后端查 J2 —— 前端不跨插件调 API、不写任何数据。
 *
 * ## 导航契约（点击各级 → 触发骨架路由切换，带项目上下文）
 *   /overview                       → nav.backToWelcome()（退出项目）
 *   /p/:pid/home                    → nav.openProject(项目)（回项目首页）
 *   /p/:pid/<feature>               → nav.setActiveView(feature)（回功能层）
 *   /p/:pid/files/browse/<dir...>   → nav.openDir(项目, 目录)（回文件夹层）
 *
 * ## 纪律
 * · 零相对 import：本文件不 import 任何东西，只取骨架暴露的 window.PrivHub。
 * · 层级跟随 nav（单一状态源）：project/path/activeView 变化即重新取面包屑，不另存一份状态。
 * · 接口失败静默留空条（不制造红色报错噪声），不影响用户继续操作。
 *
 * @module privhub-breadcrumb/client
 */

const { api, nav } = window.PrivHub

/** 从 /p/<pid>/... 里解出功能段（pid 可能是 UUID，也可能就是项目名）。 */
function parseRoute(route) {
  const s = String(route || '')
  if (s === '/overview' || s === '') return { kind: 'overview' }
  const m = /^\/p\/([^/]+)\/(.*)$/.exec(s)
  if (!m) return { kind: 'unknown' }
  const rest = m[2]
  if (rest === 'home' || rest === '') return { kind: 'home' }
  if (rest.startsWith('files/browse')) {
    const tail = rest.slice('files/browse'.length).replace(/^\//, '')
    return { kind: 'dir', path: tail.split('/').map((x) => { try { return decodeURIComponent(x) } catch { return x } }).join('/') }
  }
  const first = rest.split('/')[0]
  let feature
  try { feature = decodeURIComponent(first) } catch { feature = first }
  return { kind: 'feature', feature }
}

const Breadcrumb = {
  name: 'g19-breadcrumb',
  data() {
    return { crumbs: [], loading: false, seq: 0 }
  },
  computed: {
    project() { return nav.project || '' },
    path() { return nav.path || '' },
    /** 功能层：项目内非文件视图取 activeView；文件视图（含目录浏览）交给 path 决定。 */
    feature() {
      if (!this.project) return ''
      const v = nav.activeView || 'files'
      return v === 'files' ? '' : v
    },
  },
  watch: {
    project() { this.load() },
    path() { this.load() },
    feature() { this.load() },
  },
  methods: {
    async load() {
      const mine = ++this.seq
      this.loading = true
      const q = 'project=' + encodeURIComponent(this.project)
        + '&path=' + encodeURIComponent(this.path)
        + (this.feature ? '&feature=' + encodeURIComponent(this.feature) : '')
      try {
        const r = await api('/privhub/api/breadcrumb?' + q)
        if (mine !== this.seq) return // 丢弃过期响应（快速切层级时不让旧结果覆盖新结果）
        this.crumbs = Array.isArray(r) ? r : (Array.isArray(r && r.crumbs) ? r.crumbs : [])
      } catch {
        if (mine === this.seq) this.crumbs = []
      } finally {
        if (mine === this.seq) this.loading = false
      }
    },
    /** 逐级回退：只做导航，不改数据。 */
    go(crumb, index) {
      if (!crumb || index === this.crumbs.length - 1) return // 末级（当前位置）不可点
      const p = parseRoute(crumb.route)
      if (p.kind === 'overview') { nav.backToWelcome(); return }
      if (p.kind === 'home') { nav.openProject(this.project); return }
      if (p.kind === 'dir') { nav.openDir(this.project, p.path); return }
      if (p.kind === 'feature') { nav.setActiveView(p.feature, { noToggle: true }); return }
    },
  },
  async mounted() {
    await this.load()
    // 骨架在视图内切换（如文件→看板）若不改 nav.project/path 也会变 activeView，
    // computed 的 watch 已覆盖；这里补一个轻量兜底：事件总线上目录打开后刷新。
    const bus = window.PrivHub.bus
    if (bus && typeof bus.on === 'function') {
      this._off = bus.on('file:opened', () => { this.load() })
    }
  },
  beforeUnmount() {
    if (this._off) this._off()
  },
  template: `
    <nav class="g19-crumb" aria-label="当前路径">
      <template v-for="(c, i) in crumbs" :key="i">
        <span v-if="i > 0" class="g19-sep" aria-hidden="true">›</span>
        <button
          v-if="i < crumbs.length - 1"
          class="g19-node" type="button"
          :title="'回退到 ' + c.name"
          @click="go(c, i)"
        >{{ c.name }}</button>
        <span v-else class="g19-node here" :title="'你在这里：' + c.name" aria-current="page">{{ c.name }}</span>
      </template>
    </nav>
  `,
}

/* 样式随组件注入（零相对 import：不另建 styles.js，也不改 frontend/index.html）。 */
const STYLE_ID = 'g19-breadcrumb-styles'
if (typeof document !== 'undefined' && !document.getElementById(STYLE_ID)) {
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
    .g19-crumb{display:inline-flex;align-items:center;gap:2px;font-size:13px;line-height:1.4;max-width:100%;overflow:hidden;white-space:nowrap}
    .g19-node{max-width:220px;overflow:hidden;text-overflow:ellipsis;border:0;background:none;padding:0 2px;color:var(--accent, #4f6ef7);cursor:pointer;font:inherit}
    .g19-node:hover{text-decoration:underline}
    .g19-node.here{color:var(--p-text, #333);cursor:default;font-weight:600}
    .g19-sep{color:var(--p-muted, #999);padding:0 2px}
  `
  document.head.appendChild(style)
}

export default {
  id: 'privhub-breadcrumb',
  slots: { 'layer-bar': Breadcrumb },
}
