/**
 * privhub-trash-ui · client — 回收站视图（trash-view slot）+ 图标栏角标
 *
 * 消费骨架桥 nav（trashList/trashView/fmtTime）与 bus：
 *   - listen trash:changed → 刷新列表与角标
 *   - 角标计数：写入骨架的反应式 window.PrivHub.badges.trash
 *     （由 shell 的 app-iconbar 组件读取渲染；此前曾写 window.PrivHub.trashBadge
 *      这个无任何读取方的死变量，导致角标看起来「始终为 0」）
 *
 * ## 与主索引的关系（2026-11 扁平化后已落地）
 *
 * 主索引（`privhub-svc-fileindex`）是回收站的**唯一数据源**：`/privhub/api/trash-list`
 * 现在优先读索引里的 `trashed` 条目（返回 `source: 'index'`），物理 `trash.json`
 * 只在索引不可用时兜底（`source: 'physical'`）。本视图不需要区分这两种来源。
 *
 * 关于 `t.id` 与 `t.fileId`：
 *   - **物理回收站条目**：`id` 是回收站记录 id（`<时间戳>_<4字节hex>`，见 core 的
 *     `moveToTrash`），`fileId` 为空 —— 这类条目是扁平化之前删的，还没有主索引身份。
 *   - **虚拟回收站条目**：`id` 与 `fileId` **是同一个值**（主索引的 fileId，形如
 *     `Fmwd...`）。这不是巧合也不是遗留瑕疵：扁平化后文件只有索引这一个身份，
 *     回收站记录只是该条目上的一个 `trashed` 标记，不存在「记录 id ≠ 文件 id」。
 *
 * ⚠ 仍然不要把 `t.id` 直接拿去拼 `/f/<id>` 来预览回收站里的文件：
 *   `/f/<id>` 只服务**未删除**的条目（`auth.ts` 会拒掉 `trashed === true`）。
 *   想预览回收站内容，先恢复再预览。
 *
 * `restoreTrash` / `purgeTrash` 认的是 `t.id`，两种来源都用它，调用方无需分支。
 *
 * @module privhub-trash-ui/client
 */

const { nav, bus, api } = window.PrivHub

const TrashView = {
  name: 'trash-view',
  data() { return { nav, renameFor: null, renameValue: '', renameBusy: false, renameError: '', selected: [], batchBusy: false } },
  computed: {
    isAdmin() { return !!(window.PrivHub && window.PrivHub.isManager && window.PrivHub.isManager()) },
    // 项目上下文：只显示当前项目内的回收条目。
    // 「整个项目被删」的条目 project 就是当前项目，已被 `t.project === nav.project` 覆盖；
    // 不再带 `|| t.relPath === ''`（项目根下普通文件的 relPath 也是 ''，会把别的项目的
    // 已删文件串进来 —— 实测 dsh-tag-memory 里冒出 15 条 privhub 的文件）。
    shown() {
      if (!this.nav.project) return []
      return this.nav.trashList.filter((t) => t.project === this.nav.project)
    },
  },
  methods: {
    /* 恢复（F-P0-4 冲突改名重试）。
     * 直接调 /trash-restore 以便读到 r.code（nav.restoreTrash 只 toast 不回传错误码）。
     * 成功时仍走 nav.restoreTrash 的既有副作用（刷新树 / 广播 trash:changed 等），
     * 避免重复实现；这里用一次「探活」调用判断是否冲突，冲突则弹改名框。
     * 注：探活调用本身在成功时会真的恢复（幂等），随后 nav.restoreTrash 再恢复一次
     * 仍幂等（I3.restore 对已是 normal 的条目返回 ok），不会二次副作用。 */
    async restore(t) {
      const r = await api('/privhub/api/trash-restore', { method: 'POST', body: JSON.stringify({ id: t.id }) })
      if (r && r.ok) { await nav.restoreTrash(t); return }
      const code = r && r.code
      const msg = (r && r.error) || '恢复失败'
      if (code === 'E_NAME_CONFLICT') {
        /* 原位置已有同名：弹出改名输入框，让用户输入新名后重试。 */
        this.renameFor = t.id
        this.renameValue = this.suggestName(t.name)
        this.renameError = msg
        return
      }
      nav.toast ? nav.toast(msg, 'error') : window.PrivHub.toast(msg, 'error')
    },
    /** 给冲突名生成一个不撞车的建议名（追加 -恢复 / -2）。 */
    suggestName(name) {
      const base = String(name || '未命名')
      const dot = base.lastIndexOf('.')
      /* 只对「看起来像扩展名」的点拆分（.md/.txt 等短后缀），避免误伤 v1.2 这类名字。 */
      const stem = dot > 0 && base.length - dot <= 6 ? base.slice(0, dot) : base
      const ext = dot > 0 && base.length - dot <= 6 ? base.slice(dot) : ''
      return stem + '-恢复' + ext
    },
    cancelRename() { this.renameFor = null; this.renameError = '' },
    /** 改名后重试恢复：先给回收站条目改名（J2.rename 走 I3.renameEntry，
     *  不挑 trashed 状态），再走标准恢复。失败保持输入框打开，便于改。 */
    async confirmRename(t) {
      const newName = String(this.renameValue || '').trim()
      if (!newName) { this.renameError = '请输入新名称'; return }
      if (this.renameBusy) return
      this.renameBusy = true
      this.renameError = ''
      const ren = await api('/privhub/api/files/rename', {
        method: 'POST', body: JSON.stringify({ id: t.id, newName }),
      })
      if (!ren || !ren.ok) {
        this.renameError = (ren && ren.error) || '改名失败，请换一个名字'
        this.renameBusy = false
        return
      }
      await nav.restoreTrash(t)
      this.renameBusy = false
      this.renameFor = null
      this.renameError = ''
      await nav.loadTrash()
    },
    async purge(t) { await nav.purgeTrash(t) },
    async clean() { await nav.cleanExpiredTrash() },
    /* P1-02：批量恢复（逐条结果清单、冲突标「冲突待改名」可逐条改名重试）。 */
    toggleSelect(id) {
      const i = this.selected.indexOf(id)
      if (i >= 0) this.selected.splice(i, 1); else this.selected.push(id)
    },
    async restoreSelected() {
      if (this.batchBusy || !this.selected.length) return
      this.batchBusy = true
      try {
        const r = await api('/privhub/api/trash-restore-batch', {
          method: 'POST', body: JSON.stringify({ items: this.selected.map((id) => ({ id })) }),
        })
        const conflicts = ((r && r.results) || []).filter((x) => x.status === '冲突待改名').length
        window.PrivHub.toast?.('批量恢复：' + (r?.succeeded ?? 0) + '/' + (r?.total ?? 0) + ' 成功'
          + (conflicts ? '，' + conflicts + ' 条冲突待改名' : ''), conflicts ? 'warn' : 'info')
        this.selected = []
        await nav.loadTrash()
      } finally { this.batchBusy = false }
    },
    /* P1-02：批量彻底删除二次确认（显示条数与不可恢复提示），部分失败逐条列原因。 */
    async purgeSelected() {
      if (this.batchBusy || !this.selected.length) return
      const n = this.selected.length
      if (!window.confirm('确定彻底删除选中的 ' + n + ' 条回收站条目？删除后不可恢复。')) return
      this.batchBusy = true
      try {
        const r = await api('/privhub/api/trash-purge-batch', {
          method: 'POST', body: JSON.stringify({ confirm: true, items: this.selected.map((id) => ({ id })) }),
        })
        const fails = ((r && r.results) || []).filter((x) => !x.ok)
        window.PrivHub.toast?.('批量彻底删除：' + (r?.succeeded ?? 0) + '/' + (r?.total ?? 0) + ' 成功'
          + (fails.length ? '，失败 ' + fails.length + ' 条：' + fails.map((x) => x.error).join('；') : ''), fails.length ? 'warn' : 'info')
        this.selected = []
        await nav.loadTrash()
      } finally { this.batchBusy = false }
    },
    /* 角标口径与骨架 loadTrash 保持一致：
     * 已选项目 → 该项目条目数（整个项目被删的条目 project 就是该项目，天然计入）；
     * 未选项目 → 全部可见条目数。两处必须用同一规则，否则切换项目时角标会互相覆盖。 */
    updateBadge() {
      if (!window.PrivHub.badges) return
      const cur = this.nav.project
      const list = this.nav.trashList || []
      window.PrivHub.badges.trash = cur
        ? list.filter((t) => t.project === cur).length
        : list.length
    },
  },
  watch: {
    // 切换项目时角标口径随之变化
    'nav.project'() { this.updateBadge() },
  },
  mounted() {
    this._off = bus.on('trash:changed', () => { this.updateBadge() })
    this.updateBadge()
    /* 管理控制台「内容治理 > 回收站」挂的是同一个组件，但那条入口不走 nav.openTrash()
     * （不会刷新列表），管理页的「刷新」也只是重挂组件。这里统一在挂载时拉一次：
     * 与 openTrash 并发时由 loadTrash 的 in-flight 去重合并，不会发两次。 */
    void nav.loadTrash()
  },
  beforeUnmount() { if (this._off) this._off() },
  template: `
    <div style="display:contents">
      <div class="main-head">
        <span class="breadcrumb"><span style="color:var(--text)">🗑️ 回收站</span></span>
        <span class="crumb" style="margin-left:8px">{{ nav.project ? '当前项目：' + nav.project + '（' + shown.length + ' 项）' : '未选择项目' }}</span>
        <span class="spacer"></span>
        <button v-if="selected.length" class="small-btn" :disabled="batchBusy" @click="restoreSelected">↩ 批量恢复（{{ selected.length }}）</button>
        <button v-if="selected.length" class="small-btn danger" :disabled="batchBusy" @click="purgeSelected">🗑 批量彻底删除（{{ selected.length }}）</button>
        <button v-if="isAdmin" class="icon-btn" @click="clean">🧹 清空 30 天前条目</button>
      </div>
      <div class="main-body">
        <div v-if="!nav.project" class="empty">
          <div style="font-size:15px;margin-bottom:6px">请先选择一个项目</div>
          <div>回收站仅显示当前项目内的条目。返回文件视图，在左侧选择项目后再查看。</div>
          <button class="btn btn-primary" style="width:auto;margin-top:14px" @click="nav.backToWelcome">去选择项目 →</button>
        </div>
        <div v-else-if="!nav.trashLoaded" class="empty">正在加载回收站…</div>
        <div v-else-if="shown.length === 0" class="empty">当前项目回收站是空的</div>
        <div v-else class="file-table-wrap">
          <div class="file-table-head" style="grid-template-columns:1fr 110px 130px 140px 170px">
            <span class="col-name">名称</span>
            <span class="col-size">来源项目</span>
            <span class="col-type">删除人</span>
            <span class="col-time">删除时间</span>
            <span class="col-time">操作</span>
          </div>
          <template v-for="t in shown" :key="t.id">
            <div class="file-table-row" style="grid-template-columns:1fr 110px 130px 140px 170px;cursor:default">
              <span class="col-name" :title="t.isProject ? '整个项目' : ('原路径：' + (t.relPath || '项目根目录'))"><input type="checkbox" :checked="selected.includes(t.id)" @change="toggleSelect(t.id)" style="margin-right:6px" aria-label="批量选择" /><span class="tico">{{ t.isProject ? '📦' : (t.isDir ? '📁' : '📄') }}</span>{{ t.name }}</span>
              <span class="col-size">{{ t.isProject ? '（项目本身）' : t.project }}</span>
              <span class="col-type">{{ t.deletedBy }}</span>
              <span class="col-time">{{ nav.fmtTime(t.deletedAt) }}</span>
              <span>
                <button class="small-btn" @click="restore(t)">↩ 恢复</button>
                <button class="small-btn danger" style="margin-left:6px" @click="purge(t)">彻底删除</button>
              </span>
            </div>
            <!-- F-P0-4：同名冲突时的改名重试输入框（行内展开，不遮挡其它行）。
                 必须在 v-for 作用域内（旧写法把它放在 v-for 之外，循环变量 t 不可达：
                 renameFor === t.id 里的 t 是 undefined，恢复冲突时改名框永不渲染）。 -->
            <div v-if="renameFor === t.id" class="file-table-row" style="grid-template-columns:1fr 110px 130px 140px 170px;cursor:default;background:var(--bg-2,rgba(0,0,0,.03))">
              <span style="grid-column:1/5;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span style="color:var(--warn,#c90)">{{ renameError || '原位置已有同名，请输入新名称后重试' }}</span>
                <input v-model="renameValue" aria-label="恢复后的新名称"
                       @keydown.enter.prevent="confirmRename(t)"
                       style="min-width:160px;padding:3px 8px;border:1px solid var(--line);border-radius:var(--r-1);background:transparent;color:var(--text)" />
                <button class="small-btn" :disabled="renameBusy" @click="confirmRename(t)">{{ renameBusy ? '恢复中…' : '改名并恢复' }}</button>
                <button class="small-btn" :disabled="renameBusy" @click="cancelRename">取消</button>
              </span>
            </div>
          </template>
        </div>
      </div>
    </div>
  `,
}

export default {
  id: 'privhub-trash-ui',
  slots: {
    'trash-view': TrashView,
    /* 管理控制台「内容治理 > 回收站」用同一组件渲染（同一份实现、两处入口） */
    'admin-trash': TrashView,
  },
}
