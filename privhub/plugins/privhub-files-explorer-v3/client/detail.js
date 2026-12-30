/**
 * detail — 右侧详情面板（preview slot）。
 * @module privhub-files-explorer-v3/client/detail
 */

import { api, nav, bus, AUTH, fileIcon } from './deps.js'
import { isEditableText, downloadUrl } from './utils.js'
import { store } from './store.js'
import { openTab, activateTab } from './tabs.js'
import { openPermFor, convertDocToDocx } from './ops.js'

const RightDetail = {
  name: 'right-detail',
  data() {
    return {
      nav,
      tags: [],
      tagInput: '',
      tagBusy: false,
      tagLoadedFor: '',
      /* 反向链接：谁引用了本文（incoming）/ 本文引用了谁（outgoing）。 */
      backlinks: { incoming: [], outgoing: [] },
      blLoadedFor: '',
      blBusy: false,
      /* 物理存放位置与上传落盘去向（bp-fe §3.13.2）：与逻辑显示位置分两行。 */
      physical: null,
      physicalLoadedFor: '',
    }
  },
  computed: {
    /* 详情目标 = 当前选中/打开的文件（非目录） */
    target() {
      const s = nav.selected
      if (!s || s.isDir) return null
      return {
        name: s.name,
        path: nav.relPathOf(s.name),
        project: nav.project,
        isDir: false,
        sizeText: s.sizeText || '',
        type: s.type || '',
        mtime: s.mtime || '',
        /* 主索引稳定 ID（可能为空：老数据 / 索引未就绪）。
         * 详情面板不拿它发请求，但必须原样透传 —— 下面 `edit()` 用它去 openTab，
         * 丢了就会出现"详情里点编辑 → 那个标签走老路、列表点开走直读"的分裂。 */
        id: s.id || '',
      }
    },
    isOffice() {
      const t = this.target
      return t ? /\.(doc|docx|xls|xlsx|ppt|pptx|pdf)$/i.test(t.name) : false
    },
    isMd() {
      const t = this.target
      return t ? /\.md$/i.test(t.name) : false
    },
    isHtml() {
      const t = this.target
      return t ? /\.html?$/i.test(t.name) : false
    },
    isText() {
      const t = this.target
      return t ? /\.(txt|md|json|js|ts|css|html|xml|csv|log|yaml|yml|ini|py|sh|bat|sql)$/i.test(t.name) : false
    },
    /* 可编辑：Office 文档 + md/文本文件（走 edit-md 内嵌编辑） */
    isEdit() {
      const t = this.target
      if (!t) return false
      return this.isOffice || /\.md$/i.test(t.name) || isEditableText(t.name)
    },
  },
  watch: {
    target(n, o) {
      if (!n || !o || n.project !== o.project || n.path !== o.path) { this.loadTags(); this.loadBacklinks(); this.loadPhysical() }
    },
  },
  mounted() {
    /* 面板打开时若已有选中文件，watch 不会触发（非 immediate）：补一次初载 */
    if (this.target) { this.loadTags(); this.loadBacklinks(); this.loadPhysical() }
    /* 上传完成落盘与详情侧栏同源（bp-fe §3.13.2 二）。 */
    try { bus.on?.('file:landed', this.loadPhysical) } catch { /* 忽略 */ }
  },
  beforeUnmount() {
    try { bus.off?.('file:landed', this.loadPhysical) } catch { /* 忽略 */ }
  },
  methods: {
    close() { nav.rightOpen = false },
    /* ---- 物理存放位置 / 落盘去向（bp-fe §3.13.2） ---- */
    async loadPhysical() {
      const t = this.target
      this.physical = null
      this.physicalLoadedFor = ''
      if (!t) return
      try {
        const r = await api('/privhub/api/g1/file-physical?project=' + encodeURIComponent(t.project) + '&path=' + encodeURIComponent(t.path))
        if (r && r.ok) { this.physical = r; this.physicalLoadedFor = t.path }
      } catch { /* 物理定位读取失败：如实留空并给白话下一步，不编造路径 */ }
    },
    async copyPhysicalPath() {
      const p = this.physical && this.physical.physicalPath
      if (!p) return
      try {
        await navigator.clipboard.writeText(p)
        window.PrivHub.toast('物理位置已复制 📋')
      } catch { window.PrivHub.toast('复制失败', 'error') }
    },
    /* ---- 标签 ---- */
    async loadTags() {
      const t = this.target
      if (!t) { this.tags = []; this.tagLoadedFor = ''; return }
      this.tags = []
      this.tagLoadedFor = ''
      try {
        const r = await api('/privhub/api/meta/tags?project=' + encodeURIComponent(t.project) + '&path=' + encodeURIComponent(t.path))
        if (r.ok) { this.tags = r.tags || []; this.tagLoadedFor = t.path }
      } catch { /* 标签读取失败静默 */ }
    },
    async addTag() {
      const t = this.target
      const v = this.tagInput.trim()
      if (!t || !v || this.tagBusy) return
      this.tagBusy = true
      try {
        const r = await api('/privhub/api/meta/tags', { method: 'POST', body: JSON.stringify({ project: t.project, path: t.path, tags: [...this.tags, v] }) })
        if (r.ok) { this.tags = r.tags || []; this.tagInput = ''; window.PrivHub.toast('已添加标签 🏷') }
        else window.PrivHub.toast(r.error || '标签保存失败', 'error')
      } catch { window.PrivHub.toast('标签保存失败', 'error') }
      this.tagBusy = false
    },
    removeTag(tag) {
      const t = this.target
      if (!t || this.tagBusy) return
      this.tagBusy = true
      api('/privhub/api/meta/tags', { method: 'POST', body: JSON.stringify({ project: t.project, path: t.path, tags: this.tags.filter(x => x !== tag) }) })
        .then(r => { if (r.ok) { this.tags = r.tags || [] } else window.PrivHub.toast(r.error || '标签保存失败', 'error') })
        .catch(() => window.PrivHub.toast('标签保存失败', 'error'))
        .finally(() => { this.tagBusy = false })
    },
    /* ---- 反向链接（§2.4）----
     * 服务端 /api/kg/backlinks 会**逐条过 ACL**（引用方和被引用方都查），
     * 这里拿到的就是「当前用户看得到的」关系，前端不再过滤。 */
    async loadBacklinks() {
      const t = this.target
      this.backlinks = { incoming: [], outgoing: [] }
      this.blLoadedFor = ''
      if (!t) return
      this.blBusy = true
      try {
        const r = await api('/privhub/api/kg/backlinks?project=' + encodeURIComponent(t.project) + '&path=' + encodeURIComponent(t.path))
        if (r.ok) {
          this.backlinks = { incoming: r.incoming || [], outgoing: r.outgoing || [] }
          this.blLoadedFor = t.path
        }
      } catch { /* 图谱未就绪等情况：静默，不打扰文件详情 */ }
      this.blBusy = false
    },
    /** 跳转到引用条目的源文件（与图谱节点点击同语义：切目录 + 选中 + 打开） */
    async openRef(it) {
      if (!it || !it.path) return
      const dir = it.path.includes('/') ? it.path.slice(0, it.path.lastIndexOf('/')) : ''
      try {
        await nav.openDir(it.project, dir)
      } catch { /* openDir 失败时仍尝试定位已加载的条目 */ }
      const e = nav.entries.find((x) => x.name === it.name && !x.isDir)
      if (e) { nav.selectEntry(e); bus.emit('entry:open', { entry: e, project: it.project, path: dir }) }
      else window.PrivHub.toast('未在当前目录找到 ' + it.name, 'error')
    },
    /* ---- 操作按钮 ---- */
    /* 反馈时序：成功/失败由 favorites.js 的 fav:add 监听在 POST 回包后统一 toast。 */
    fav() {
      const t = this.target
      if (!t) return
      bus.emit('fav:add', { project: t.project, path: t.path, name: t.name, isDir: false })
    },
    async download() {
      const t = this.target
      if (!t) return
      try {
        const r = await fetch(downloadUrl(t.project, t.path), {
          headers: { authorization: 'Bearer ' + AUTH.token },
        })
        if (!r.ok) { window.PrivHub.toast('下载失败（HTTP ' + r.status + '）', 'error'); return }
        const blob = await r.blob()
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = t.name
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(a.href), 5000)
      } catch { window.PrivHub.toast('下载失败', 'error') }
    },
    edit() {
      const t = this.target
      if (!t) return
      if (this.isOffice) {
        if (/\.doc$/i.test(t.name)) {
          const dir2 = t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : ''
          void convertDocToDocx({ entry: { name: t.name, isDir: false }, project: t.project, dirPath: dir2 })
          return
        }
        bus.emit('office:edit', { entry: { name: t.name, isDir: false }, project: t.project, path: t.path })
        return
      }
      if (!this.isMd && !isEditableText(t.name)) return
      // 文本类（md/txt 等）：确保作为标签打开进入内容区，再进入内嵌编辑
      const dir = t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : ''
      const tab = store.tabs.find(x => x.project === t.project && x.path === t.path)
      if (!tab) openTab({ name: t.name, isDir: false, sizeText: t.sizeText, type: t.type, id: t.id }, t.project, dir)
      else activateTab(tab.key)
      bus.emit('entry:open', { entry: { name: t.name, isDir: false }, project: t.project, path: dir })
    },
    perm() { const t = this.target; if (t) void openPermFor({ name: t.name, isDir: false, sizeText: t.sizeText, type: t.type, mtime: t.mtime }, t.project, t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : '') },
    /* dev 类按钮（当前类型不支持该操作）点击给明确提示，不再静默无反应。
     * 小白全流程第二轮 P0：详情面板与边栏（side.js）同一套按钮，文案保持一致。 */
    notSupported() { window.PrivHub.toast('该类型暂不支持在线编辑', 'warn') },
    comments() { const t = this.target; if (t) bus.emit('file:comments', { project: t.project, path: t.path, name: t.name }) },
    genpage() { const t = this.target; if (t) bus.emit('md:genpage', { project: t.project, path: t.path }) },
    publish() { const t = this.target; if (t) bus.emit('html:publish', { project: t.project, path: t.path, name: t.name }) },
    versions() { const t = this.target; if (t) bus.emit('file:versions', { project: t.project, path: t.path, name: t.name }) },
    async copyPath() {
      const t = this.target
      if (!t) return
      try {
        await navigator.clipboard.writeText(t.project + '/' + t.path)
        window.PrivHub.toast('路径已复制 📋')
      } catch { window.PrivHub.toast('复制失败', 'error') }
    },
  },
  template: `
    <div class="v3-detail">
      <div class="v3-detail-head">
        <span>{{ target ? fileIcon(target.type) : '📄' }}</span>
        <span class="v3-detail-name" :title="target ? target.project + ' / ' + target.path : ''">{{ target ? target.name : '文件详情' }}</span>
        <span class="v3-detail-close" title="关闭详情" @click="close">✕</span>
      </div>
      <div class="v3-detail-body">
        <template v-if="!target">
          <div style="color:var(--muted);font-size:12px;text-align:center;padding:40px 0">选中或打开文件后<br/>在此显示详细信息</div>
        </template>
        <template v-else>
          <div class="v3-detail-kv"><span class="k">类型</span><span class="v">{{ target.type || '文件' }}</span></div>
          <div class="v3-detail-kv"><span class="k">大小</span><span class="v">{{ target.sizeText || '—' }}</span></div>
          <div class="v3-detail-kv"><span class="k">修改时间</span><span class="v">{{ target.mtime ? target.mtime.replace('T',' ').slice(0,16) : '—' }}</span></div>
          <!-- 逻辑显示位置（界面上看到的名字和层级） -->
          <div class="v3-detail-kv"><span class="k">所属项目</span><span class="v">{{ target.project }}</span></div>
          <div class="v3-detail-kv"><span class="k">你在界面看到的</span><span class="v">{{ target.name }} · {{ target.project + ' / ' + target.path }}</span></div>
          <!-- 物理存放位置（磁盘上真实字节；与上一行分列，只读可复制） -->
          <div class="v3-detail-kv" data-role="physical-location"><span class="k">所在卷</span><span class="v">{{ physical && physical.aligned ? (physical.volumeLabel + (physical.volumeRoot ? '（' + physical.volumeRoot + '）' : '')) : '物理位置待对齐／卷未挂载' }}</span></div>
          <div class="v3-detail-kv"><span class="k">物理文件名</span><span class="v"><code>{{ physical && physical.physicalName ? physical.physicalName : '—' }}</code></span></div>
          <div class="v3-detail-kv"><span class="k">物理存放位置</span><span class="v" style="word-break:break-all"><code>{{ physical && physical.aligned ? physical.physicalPath : '—' }}</code><button v-if="physical && physical.aligned" class="ad-btn ad-btn-sm" style="margin-left:4px" @click="copyPhysicalPath" data-role="copy-physical">复制</button></span></div>
          <div class="ad-dim" style="font-size:11px;line-height:1.6;padding:2px 0 6px">
            界面上看到的名字和层级，和磁盘上的文件名、位置是两回事；改指向只换下面这一行，上面那行不变。
            <template v-if="physical && !physical.aligned">{{ physical.hint }}</template>
            <template v-else-if="physical && physical.destinationText">落盘去向：{{ physical.destinationText }}。</template>
          </div>

          <!-- 标签 -->
          <div class="v3-detail-tags">
            <div style="font-size:12px;color:var(--muted);margin-bottom:4px">🏷 标签{{ tagLoadedFor === target.path && tags.length ? '（' + tags.length + '）' : '' }}</div>
            <div v-if="tags.length">
              <span v-for="tg in tags" :key="tg" class="v3-detail-tag" :title="'移除标签' + tg" style="cursor:pointer" @click="removeTag(tg)">{{ tg }} ✕</span>
            </div>
            <input v-model="tagInput" @keyup.enter="addTag" :disabled="tagBusy" placeholder="输入标签名回车添加…" />
          </div>

          <!-- 反向链接（§2.4）：本文件被谁引用 / 本文件引用了谁。
               只有 md 才对「被引用」有意义（双链写在 md 正文里），
               但被引用方可以是任何文件（[[报表.xlsx]]），所以一律展示查到的结果。 -->
          <div class="v3-detail-tags" v-if="isMd || backlinks.incoming.length || backlinks.outgoing.length">
            <div style="font-size:12px;color:var(--muted);margin-bottom:4px">
              🔗 反向链接<template v-if="backlinks.incoming.length">（被 {{ backlinks.incoming.length }} 篇引用）</template>
            </div>
            <div v-if="backlinks.incoming.length">
              <div v-for="it in backlinks.incoming" :key="'in-' + it.path" class="v3-bl-item" :title="'打开 ' + it.path" @click="openRef(it)">
                <div class="v3-bl-name">← {{ it.name }}</div>
                <div v-if="it.snippet" class="v3-bl-snippet">{{ it.snippet }}</div>
              </div>
            </div>
            <div v-else style="font-size:12px;color:var(--muted)">{{ blBusy ? '查询中…' : (isMd ? '暂无其他文档引用本文（用 [[文件名]] 建立双链）' : '—') }}</div>
            <template v-if="backlinks.outgoing.length">
              <div style="font-size:12px;color:var(--muted);margin:8px 0 4px">本文引用（{{ backlinks.outgoing.length }}）</div>
              <div v-for="it in backlinks.outgoing" :key="'out-' + it.path" class="v3-bl-item" :title="'打开 ' + it.path" @click="openRef(it)">
                <div class="v3-bl-name">→ {{ it.name }}</div>
                <div v-if="it.snippet" class="v3-bl-snippet">{{ it.snippet }}</div>
              </div>
            </template>
          </div>

          <!-- 功能按钮 -->
          <div class="v3-detail-actions">
            <div class="v3-detail-act" title="收藏到星标列表" @click="fav"><span class="v3-detail-act-ico">⭐</span>收藏</div>
            <div class="v3-detail-act" title="复制完整路径" @click="copyPath"><span class="v3-detail-act-ico">📋</span>复制路径</div>
            <div class="v3-detail-act" title="下载文件" @click="download"><span class="v3-detail-act-ico">⬇️</span>下载</div>
            <div class="v3-detail-act" :title="isEdit ? '在编辑器中打开' : '仅支持 md / Office / 文本文件'" :class="{ dev: !isEdit }" @click="isEdit ? edit() : notSupported()"><span class="v3-detail-act-ico">✏️</span>编辑</div>
            <div class="v3-detail-act" title="查看/管理权限规则" @click="perm"><span class="v3-detail-act-ico">🔐</span>权限</div>
            <div class="v3-detail-act" :title="isMd ? '选中正文添加评论 / 查看评论线程' : '仅支持 md 文档'" :class="{ dev: !isMd }" @click="isMd ? comments() : notSupported()"><span class="v3-detail-act-ico">💬</span>批注评论</div>
            <div class="v3-detail-act" :title="isMd ? '一键生成 HTML 展示页' : '仅支持 md 文档'" :class="{ dev: !isMd }" @click="isMd ? genpage() : notSupported()"><span class="v3-detail-act-ico">🌐</span>生成页面</div>
            <div class="v3-detail-act" :title="isHtml ? '发布为内网只读链接' : '仅支持 HTML 页面'" :class="{ dev: !isHtml }" @click="isHtml ? publish() : notSupported()"><span class="v3-detail-act-ico">🔗</span>发布链接</div>
            <div class="v3-detail-act" :title="isText ? '创建/查看版本快照（最近 20 版）' : '仅支持文本类文件'" :class="{ dev: !isText }" @click="isText ? versions() : notSupported()"><span class="v3-detail-act-ico">🕘</span>版本历史</div>
            <div class="v3-detail-act dev" title="开发中"><span class="v3-detail-act-ico">📚</span>向量数据库<span class="v3-dev-badge">开发中</span></div>
          </div>
        </template>
      </div>
    </div>
  `,
}

export { RightDetail }
