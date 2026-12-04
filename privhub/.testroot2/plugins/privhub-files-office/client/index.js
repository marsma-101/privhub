/**
 * privhub-files-office · client — Office 家族前端入口（2026-11-24 C 项家族合并）
 *
 * 本文件聚合原 office-ui / office2 两个插件的前端（family merge）：
 *   1. Office 编辑浮层（原 office-ui/client）—— OfficeEditor 组件，本文件内联（骨架
 *      loader 只认「slot → 单组件」的形状，且 personal-ui 的 DOM 沙箱测试直接跑本文件
 *      源码，跨文件 import 会让两者都拿不到组件）；
 *   2. office2 原生观感 viewer —— 本文件内联的 Office2Viewer（声明式 viewer）；
 *   3. 渲染页 —— ./view.html + ./view.js + ./vendor（iframe 自己取，路径不变）。
 *
 * 两块都挂在 office-editor 槽的**同一个对象**上：宿主 office-editor 槽的挂载点
 * 是一个隐藏容器（frontend/index.html:2346），浮层与 viewer 的隐藏注册器组件
 * 都渲染在里面，各自监听各自的入口（bus 'office:edit' / viewers.register），
 * 互不依赖 —— 原 office-ui 与 office2 两个插件本就共存于同一槽，合并后行为一致。
 *
 * ── office2 viewer（原 privhub-files-office2/client/index.js 的声明式 viewer） ──
 *
 *   只做一件事 —— 向宿主契约声明「我能开 .docx / .xlsx」，
 *   由宿主决定「现在该谁上场」，并把**宿主自己的挂载点** `.v3-viewer-host`
 *   交给本组件；本组件只往那块地里放 iframe，卸载由宿主调它返回的清理函数。
 *
 *   const stop = window.PrivHub.viewers.register({ id, exts, priority, mount(hostEl, ctx) })
 *   // 组件 beforeUnmount 里 stop()：插件被卸载 → 声明消失 → 零残留
 *
 * ── 为什么【不】声明 update（同类 docx→docx 换文件） ──────────────────────
 *   契约里 update 的语义是「复用同一个 viewer 换文件」。本插件**刻意不声明它**：
 *   旧写法正是「有 frame 就只换 src」，而浏览器在 iframe 导航期间会继续显示上一个
 *   文件已经画好的画面 —— 那正是「切回来又闪一下旧 docx」的次要触发点。
 *   不声明 update，宿主会在同一个挂载点里**先收后建**，且两步在同一同步批次内完成
 *   （中间不给浏览器绘制机会）：新 frame 从空白开始加载，没有旧画面可露。
 *
 * ── CSS 只认自己的挂载点 ──────────────────────────────────────────────
 *   布局规则一律收敛到 `.v3-viewer-host[data-viewer="privhub-files-office2"]` 之下，
 *   只声明「自己的地里怎么排」。内容区整块让给 viewer 的那个状态类（padding:0 /
 *   纵向 flex）由**宿主**写在宿主自己的样式里（`.v3-content--viewer`），
 *   本插件一行都不碰 `.v3-content`。
 *
 * ── 回退 ────────────────────────────────────────────────────────────
 *   卸载本插件（删除 plugins 目录）→ 不再注册 → 宿主解析不到 viewer →
 *   .docx/.xlsx 回到老路（内容区显示 Office → Markdown 的文本提取）。零残留、零影响。
 *
 * @module privhub-files-office/client
 */

const { api, bus, nav } = window.PrivHub

/* ══════════════════════════════════════════════════════════════════════════
 * 【Office 扩展名：本插件的单点定义】
 *
 * 取值 = `privhub-files-explorer-v3/client/utils.js` 的 `EXT.OFFICE_EXTS`
 *        = `privhub-core/src/file-exts.ts` 的 `OFFICE_EXTS`（**全仓唯一出处**）。
 * 三处取值**逐项同值**由 `tests/file-exts.mjs` ② 组与 `tests/office-doc.mjs` 钉住。
 *
 * 为什么这里必须自己存一份、而不能 import 那一份（**不是偷懒**）：
 *   ① 浏览器侧取不到 `plugins/privhub-core/src/`（静态映射只到 `client/`）；
 *   ② 硬约束 3/4 与 `tests/integrity.mjs` 要求插件 client 只引用**同目录**文件，
 *      跨插件相对 import 一出现就红；
 *   ③ 骨架 `frontend/index.html` 的 `window.PrivHub` 只有 12 个键、**没有** EXT，
 *      本批不动骨架 ⇒ 没有现成的通道把那张表递过来。
 * ⇒ 于是走「**单点定义 + 断言钉住**」这条既有范式（与 `edit-md/client/index.js` 同形）。
 * ⚠ **含 pdf** 是刻意的：读取链认 pdf；而「office kind」那一份（panel.js 用的）不含 pdf，
 *   因为 pdf 在界面上走自己的 iframe 分支 —— 两份的关系是 `OFFICE_KIND_EXTS = OFFICE_EXTS − pdf`。
 * ══════════════════════════════════════════════════════════════════════════ */
const OFFICE_EXTS = ['doc', 'docx', 'xlsx', 'pptx', 'pdf']

/* ============ Office 编辑浮层（原 office-ui/client） ============ */
const OfficeEditor = {
  name: 'office-editor',
  data() {
    return {
      open: false,
      project: '',
      path: '',
      name: '',
      kind: 'unknown',
      loading: false,
      saving: false,
      status: '',
      // xlsx 编辑态
      sheets: [],       // [{ name, rows }]
      sheetIndex: 0,
      // docx 编辑态
      docText: '',
      // pptx/pdf 只读态
      readonlyText: '',
    }
  },
  computed: {
    currentSheet() { return this.sheets[this.sheetIndex] || null },
  },
  methods: {
    /* payload 兼容：{ entry, project, path }（path = 文件完整相对路径）；裸 entry 时回退 nav 上下文 */
    async openEditor(payload) {
      const e = payload && payload.entry ? payload.entry : payload
      if (!e || e.isDir) return
      const ext = (e.name.split('.').pop() || '').toLowerCase()
      if (!OFFICE_EXTS.includes(ext)) return
      this.project = (payload && payload.project) || nav.project || ''
      this.path = (payload && payload.path) || nav.relPathOf(e.name)
      this.name = e.name
      this.kind = ext
      this.open = true
      this.status = '加载中…'
      this.loading = true
      try {
        const r = await api('/privhub/api/office/read?project=' + encodeURIComponent(this.project) + '&path=' + encodeURIComponent(this.path))
        if (!r.ok) { this.status = r.error || '读取失败'; return }
        if (ext === 'xlsx') {
          this.sheets = r.content.sheets || []
          this.sheetIndex = 0
        } else if (ext === 'docx') {
          this.docText = r.content.text || ''
        } else if (ext === 'pptx') {
          const slides = r.content.slides || []
          this.readonlyText = slides.map((s, i) => '## Slide ' + (i + 1) + '\n\n**' + s.title + '**\n' + (s.bullets || []).map((b) => '- ' + b).join('\n')).join('\n\n')
        } else {
          this.readonlyText = r.content.text || ''
        }
        this.status = '已打开 · ' + e.name
      } catch { this.status = '读取失败（网络错误）' }
      finally { this.loading = false }
    },
    switchSheet(i) { this.sheetIndex = i },
    /* xlsx 单元格编辑 */
    setCell(ri, ci, val) {
      const sheet = this.currentSheet
      if (!sheet) return
      if (!sheet.rows[ri]) sheet.rows[ri] = []
      sheet.rows[ri][ci] = val
      this.status = '未保存修改…'
    },
    /* docx 输入 */
    onDocInput() { this.status = '未保存修改…' },
    async save() {
      if (this.kind !== 'xlsx' && this.kind !== 'docx') { this.status = '该格式只读，不可保存'; return }
      this.saving = true
      try {
        let content
        if (this.kind === 'xlsx') {
          // 去掉尾部空行
          const rows = this.currentSheet ? this.currentSheet.rows.slice() : []
          while (rows.length && rows[rows.length - 1].every((c) => c === null || c === '' || c === undefined)) rows.pop()
          content = rows
        } else {
          content = this.docText
        }
        const r = await api('/privhub/api/office/write', { method: 'POST', body: JSON.stringify({ project: this.project, path: this.path, content }) })
        if (r.ok) {
          this.status = '✅ 已保存'
          bus.emit('trash:changed', {}) // 触发列表刷新
          nav.refreshTree && nav.refreshTree()
        } else this.status = r.error || '保存失败'
      } catch { this.status = '保存失败（网络错误）' }
      finally { this.saving = false }
    },
    tryClose() {
      if (this.status.includes('未保存') && !confirm('有未保存的修改，确定关闭？')) return
      this.open = false
    },
    fmtCell(v) { return v === null || v === undefined ? '' : String(v) },
  },
  mounted() {
    this._off = bus.on('office:edit', (payload) => { void this.openEditor(payload) })
  },
  beforeUnmount() { if (this._off) this._off() },
  template: `
    <div v-if="open" class="md-editor-mask" style="position:fixed;inset:0;z-index:var(--z-modal,200);background:rgba(10,14,20,.55);display:flex;align-items:center;justify-content:center">
      <div style="width:92vw;max-width:1100px;height:88vh;background:var(--panel);border-radius:12px;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--line)">
        <!-- 头部 -->
        <div style="display:flex;align-items:center;gap:10px;padding:10px 16px;border-bottom:1px solid var(--line);background:var(--panel2)">
          <span style="font-size:16px">{{ kind === 'docx' ? '📄' : kind === 'xlsx' ? '📊' : kind === 'pptx' ? '📽️' : '📕' }}</span>
          <strong>{{ name }}</strong>
          <span style="color:var(--muted);font-size:12px">{{ project }}/{{ path }}</span>
          <span style="flex:1"></span>
          <button v-if="kind === 'xlsx' || kind === 'docx'" class="icon-btn" :disabled="saving" @click="save">{{ saving ? '保存中…' : '💾 保存' }}</button>
          <button class="icon-btn" @click="tryClose()">✖ 关闭</button>
        </div>
        <!-- 主体 -->
        <div style="flex:1;display:flex;min-height:0">
          <!-- xlsx：工作表切换 + 表格编辑 -->
          <div v-if="kind === 'xlsx'" style="flex:1;display:flex;flex-direction:column;min-width:0">
            <div style="display:flex;gap:6px;padding:8px 14px;border-bottom:1px solid var(--line);flex-wrap:wrap">
              <button v-for="(s, i) in sheets" :key="s.name" class="small-btn" :class="{ on: i === sheetIndex }" @click="switchSheet(i)">{{ s.name }}</button>
              <span style="flex:1"></span>
              <span style="font-size:12px;color:var(--muted)">单击单元格编辑</span>
            </div>
            <div style="flex:1;overflow:auto;padding:10px 14px">
              <div v-if="!currentSheet" class="empty">（空工作簿）</div>
              <table v-else style="border-collapse:collapse;font-size:12.5px">
                <tr v-for="(row, ri) in currentSheet.rows" :key="ri">
                  <td v-for="(cell, ci) in row" :key="ci" style="border:1px solid var(--line);min-width:70px">
                    <input
                      :value="fmtCell(cell)"
                      @input="setCell(ri, ci, $event.target.value)"
                      style="width:100%;border:none;outline:none;padding:3px 6px;background:transparent;color:var(--text);font-size:12.5px"
                    />
                  </td>
                </tr>
              </table>
            </div>
          </div>
          <!-- docx：文本编辑 + 只读提示（写回为纯文本结构） -->
          <div v-else-if="kind === 'docx'" style="flex:1;display:flex;flex-direction:column;min-width:0">
            <div style="padding:6px 14px;font-size:12px;color:var(--muted);background:var(--bg)">编辑区（纯文本/轻量 Markdown，保存后按结构重建文档）</div>
            <textarea v-model="docText" @input="onDocInput" spellcheck="false" style="flex:1;width:100%;border:none;outline:none;resize:none;padding:14px;font-family:Consolas,monospace;font-size:14px;line-height:1.7;background:var(--panel2);color:var(--text)"></textarea>
          </div>
          <!-- pptx/pdf：只读 -->
          <div v-else style="flex:1;overflow:auto;padding:16px 20px">
            <div style="font-size:12px;color:var(--muted);margin-bottom:8px">{{ kind === 'pptx' ? '📽️ 演示文稿（只读）' : '📕 PDF 文本（只读）' }}</div>
            <pre style="font-size:13px;line-height:1.7;white-space:pre-wrap;font-family:inherit;color:var(--text)">{{ readonlyText }}</pre>
          </div>
        </div>
        <!-- 底部状态 -->
        <div style="display:flex;gap:14px;padding:6px 16px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);background:var(--panel2)">
          <span>{{ status }}</span>
          <span style="flex:1"></span>
          <span v-if="loading">加载中…</span>
        </div>
      </div>
    </div>
  `,
}

/* ============ office2 原生观感 viewer（原 office2/client） ============ */

/** viewer 身份：全局唯一（保留原 office2 的 id —— 宿主锚点 data-viewer 与既有测试都认它）。 */
const VIEWER_ID = 'privhub-files-office2'
/** 本插件认领的扩展名（小写带点）。其余类型不干预：pptx 保持宿主的 md 提取预览。 */
const REPLACE_EXTS = ['.docx', '.xlsx']
/** 优先级：高于契约默认值 100，保证本插件在同类扩展名上先上场。 */
const VIEWER_PRIORITY = 200

/* 归属标记：本插件自建的节点都带这个属性。
 * 第二步 b 起宿主清场**跳过挂载点内部**（panel.js 的 clearInjected —— 挂载点里是
 * viewer 的私有财产，由它自己的 cleanup 收，宿主不能顺手删掉在岗的 viewer），
 * 所以这个标记**已经不再被任何代码读取**；留着是为了自证归属。 */
const MARK = 'data-v3-injected'

/* 只声明「自己的地里怎么排」：挂载点吃掉内容区纵向剩余空间，iframe 撑满挂载点。
 * 注意：V3 的内容区已不再有 .v3-content-head（详情/⋯ 已移到标签行）。 */
const styleEl = document.createElement('style')
styleEl.textContent = `
.v3-viewer-host[data-viewer="${VIEWER_ID}"] { display:flex; flex:1 1 auto; min-height:0; }
.v3-viewer-host[data-viewer="${VIEWER_ID}"] iframe.office2-frame { display:block; flex:1 1 auto; min-height:0; width:100%; height:100%; border:none; background:var(--bg); }
`
document.head.appendChild(styleEl)

/** 预览页 URL（iframe 自己取 /privhub-plugins/privhub-files-office/view.html）。
 *
 * `id` 是宿主经 viewer 契约传下来的**主索引稳定文件 ID**（不透明串，可缺省）。
 * 它随查询串一并传给预览页，预览页据此走 `/f/<id>` 直读取字节；
 * 没有 `id`（老标签 / 索引未就绪）时留空，预览页自动回退 `/api/office2/raw`。 */
function frameUrl(ctx) {
  const project = (ctx && ctx.project) || ''
  const path = (ctx && ctx.path) || ''
  const name = (ctx && ctx.name) || path.split('/').pop() || ''
  const id = typeof (ctx && ctx.id) === 'string' ? ctx.id : ''
  return '/privhub-plugins/privhub-files-office/view.html?project=' + encodeURIComponent(project) +
    '&path=' + encodeURIComponent(path) +
    '&name=' + encodeURIComponent(name) +
    (id ? '&id=' + encodeURIComponent(id) : '')
}

/**
 * viewer 声明：**一次 mount 造一个全新的 frame**。
 * 只往宿主给的 hostEl 里建节点，返回的函数就是卸载时的清理函数。
 */
const office2Viewer = {
  id: VIEWER_ID,
  exts: REPLACE_EXTS,
  priority: VIEWER_PRIORITY,
  mount(hostEl, ctx) {
    const frame = document.createElement('iframe')
    frame.className = 'office2-frame'
    frame.setAttribute(MARK, VIEWER_ID)
    /* S15：同源 iframe 加 sandbox，收窄这个「渲染用户上传 docx/xlsx」的面的攻击面。
     * 必须保留：allow-scripts（渲染器全靠脚本）/ allow-same-origin（读宿主主题 +
     * 会话 Cookie 取文件）/ allow-downloads（工具条下载）/ allow-modals（confirm 放弃编辑）。
     * 收掉：allow-forms / allow-top-navigation。 */
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-downloads allow-modals')
    frame.src = frameUrl(ctx)
    hostEl.appendChild(frame)
    return () => { frame.remove() }
  },
}

const Office2Viewer = {
  name: 'office2-viewer',
  mounted() {
    const V = window.PrivHub && window.PrivHub.viewers
    if (!V || !V.__isViewerRegistry) {
      /* 本项目的老病是「连错了不吭声」：契约不在就当场喊出来，不静默降级。 */
      console.error('[privhub-files-office] 找不到内容区 viewer 契约 window.PrivHub.viewers —— ' +
        'office2 viewer 不会上场（.docx/.xlsx 退回宿主的 Markdown 提取预览）。请确认 explorer-v3 已加载。')
      return
    }
    this._stop = V.register(office2Viewer)
  },
  beforeUnmount() {
    // 插件被卸载 → 声明消失 → 宿主解析不到 viewer → 零残留
    if (this._stop) { this._stop(); this._stop = null }
  },
  template: `<div style="display:none"></div>`,
}

/* ============ 入口 ============
 * office-editor 槽的组件 = 浮层 + viewer 注册器。两个都是「隐藏容器」形态：
 * 浮层平时 open=false 不渲染，viewer 注册器是一个 display:none 的空 div。
 * 骨架 loader 取单个组件对象；个人 UI 沙箱测试取 slots['office-editor'] 跑 mounted() ——
 * 这里返回**复合注册器**（挂载时同时起浮层监听与 viewer 注册，卸载时都收），
 * 两种取用方式看到的都是同一个对象，形状契约不变。 */
const OfficeEntry = {
  name: 'office-entry',
  data() { return { editor: OfficeEditor.data ? OfficeEditor.data() : {} } },
  computed: { ...OfficeEditor.computed },
  methods: { ...OfficeEditor.methods },
  template: `${OfficeEditor.template}<div style="display:none"></div>`,
}

export default {
  id: 'privhub-files-office',
  slots: {
    'office-editor': {
      /* 复合注册器：mounted 里先起浮层的事件监听，再注册 viewer 声明；
       * beforeUnmount 里两个都收（顺序与原两插件各自的生命周期一致）。 */
      name: 'office-entry',
      data() { return { editor: OfficeEditor.data ? OfficeEditor.data() : {} } },
      computed: { ...OfficeEditor.computed },
      methods: {
        ...OfficeEditor.methods,
      },
      mounted() {
        OfficeEditor.mounted.call(this)
        Office2Viewer.mounted.call(this)
      },
      beforeUnmount() {
        OfficeEditor.beforeUnmount.call(this)
        Office2Viewer.beforeUnmount.call(this)
      },
      template: `${OfficeEditor.template}<div style="display:none"></div>`,
    },
  },
}
