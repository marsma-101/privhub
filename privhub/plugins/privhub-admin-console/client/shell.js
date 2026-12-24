/**
 * shell — 管理控制台外壳（admin-console slot 的根组件）。
 *
 * 2026-11-17 减层后的结构（主人反馈：横带太多、双侧栏、可点的太多、没引导）：
 *   ┌ AdminTopbar：位置（面包屑=页标题）/ 搜索 / 帮助 / 返回 ── 唯一横带 ┐
 *   ├ AdminSidebar（240px，可折叠 64px）┬ 内容区（直接是页面本体）──────┤
 *   └───────────────────────────────────┴──────────────────────────────┘
 *   + AdminGuide（首次进入自动弹一次；顶栏 ? 可随时重看）
 *
 * 减掉的：
 *   · 框架 T2 位置链（在管理视图不渲染，见 index.html）——不再重复一条头；
 *   · 内容区顶部的「页标题 + 刷新」条（AdminSectionHeader 不再渲染）——
 *     页标题由面包屑末级承担（加粗），刷新收进顶栏，少一条横带；
 *   · 顶栏的角色徽标/头像（与全局顶栏重复）。
 *   sectionheader.js 文件保留（integrity 契约要求存在），只是不再挂进渲染。
 *
 * 职责：渲染顶栏与左导航；把 routes 条目解析成「挂哪个 slot 的组件」；
 *       只改 hash 与状态，视图切换交给骨架 nav。
 *
 * @module privhub-admin-console/client/shell
 */

import { nav } from './deps.js'
import { adminState } from './store.js'
import { ROUTE_MAP, SECTIONS } from './routes.js'
import { enterOnce, bindPanelBus, leaveConsole, navigate } from './action.js'
import { focusSearch } from './panelbus.js'
import { AdminTopbar } from './topbar.js'
import { AdminSidebar } from './sidebar.js'
import { AdminGuide } from './guide.js'
import {
  AdminConfirmDialog, AdminToast, AdminListDetail, AdminDataTable,
  AdminBulkBar, AdminEmptyState, AdminSkeleton, AdminErrorState,
} from './ui.js'
import { OverviewPanel, ProjectsPanel, PublishPanel, BackupPanel, WatermarkPanel, DoctorPanel } from './panels.js'
import { StorageCenter } from './storage-center.js'
import { StatusPanel } from './status-panel.js'
import { bindTipFlip } from './tipflip.js'

/** 由本插件自渲染的面板（builtin 名 → 组件）。 */
const BUILTINS = {
  overview: OverviewPanel,
  projects: ProjectsPanel,
  publish: PublishPanel,
  backup: BackupPanel,
  /* migrate（老库迁移面板，2026-11-24 双轨合一退役）：存储搬迁统一走
   * 『存储运维（超管）』面板；ops/migrate 路由 key 仍作跳转别名，
   * 2026-12-08 起落到「存储中心 → 迁移」标签。 */
  doctor: DoctorPanel,
  watermark: WatermarkPanel,
  /* 存储中心（2026-12-08 系统运维 UI 重排 v1）：原「存储 / 存储运维（超管）/
   * 存储迁移 / 自检」四页合并为一个主页面 + 4 标签（卷与水位 / 迁移 / 索引运维 / 自检），
   * 「系统更新」也并入本页折叠区。旧路由 key 全部保留，靠 tab 字段落到对应标签。 */
  storagecenter: StorageCenter,
  /* G13 状态看板：任务进度/失败重试（数据源 I4，job_id 仅关联键）。 */
  status: StatusPanel,
}

const AdminShell = {
  name: 'admin-shell',
  components: {
    AdminTopbar, AdminSidebar, AdminGuide, AdminConfirmDialog, AdminToast,
    AdminListDetail, AdminDataTable, AdminBulkBar, AdminEmptyState, AdminSkeleton, AdminErrorState,
  },
  props: {
    /** 骨架按 slot 注入的全部插件组件：{ slot: [component, ...] } */
    slotComps: { type: Object, default: () => ({}) },
  },
  data() {
    return { st: adminState, nav, reloadSeq: 0, guideOpen: false }
  },
  computed: {
    route() { return ROUTE_MAP[this.st.activeSubView] || null },
    section() { return SECTIONS.find((s) => s.id === this.st.activeSection) || null },
    /** 当前条目要挂的组件列表（同 slot 多组件按数组渲染）。 */
    viewComps() {
      const r = this.route
      if (!r || !r.slot) return []
      const arr = this.slotComps[r.slot]
      return Array.isArray(arr) ? arr : []
    },
    hasView() { return this.viewComps.length > 0 },
    builtinComp() {
      const r = this.route
      if (!r || !r.builtin) return null
      return BUILTINS[r.builtin] || null
    },
    /** 已停用的入口：点开给明确空态，不落回概览（也不显示「插件未装载」）。 */
    deprecated() { return !!(this.route && this.route.deprecated) },
    /** 「未安装」只发生在插件未装载时（条目仍在侧栏，点进来给可见原因）。 */
    missing() {
      const r = this.route
      if (!r) return true
      if (r.deprecated) return false // 停用态由专门空态处理，不误报「未安装」
      if (r.builtin) return !this.builtinComp
      return !this.hasView
    },
    /** 面包屑 = 位置 + 页标题（末级加粗）。不再另设页标题横带。 */
    breadcrumb() {
      const arr = [{ label: '管理控制台', key: 'overview' }]
      if (this.section && this.route && this.route.key !== 'overview') {
        arr.push({ label: this.section.title, key: this.route.key })
      }
      if (this.route && this.route.key !== 'overview') arr.push({ label: this.route.label })
      return arr
    },
    /** 内容区重挂 key：换页或点刷新都会重挂，从而真正重新拉数据。 */
    viewKey() {
      return (this.st.activeSubView || 'none') + '#' + this.reloadSeq
    },
    /**
     * 页面级「一句通俗说明」（2026-12-08 UI 重排 v1 第 5 点）。
     *
     * 说明写在路由表每条目的 `hint` 上（数据），这里只负责渲染 —— 加一条新页
     * 忘写说明时会静默少一句话，所以没写 hint 的条目这里返回空串（不显示空块）。
     *
     * 存储中心自带「每个标签一句」的说明（它一页 4 个标签，一句说不清），
     * 因此这里跳过它，避免同一屏出现两句互相打架的说明。
     */
    pageHint() {
      const r = this.route
      if (!r || !r.hint) return ''
      if (r.builtin === 'storagecenter') return ''
      return r.hint
    },
    /**
     * 传给自渲染面板的额外 props。
     *
     * 只有存储中心需要：`slot-comps`（内嵌 storeops / update 面板）与
     * `initial-tab`（旧链接 ops/migrate / ops/doctor 落到对应标签）。
     * 其它面板不声明这两个 prop，一律不传 —— 否则 Vue 会把它们当透传属性
     * 落到根元素上，变成无意义的 DOM 属性。
     */
    builtinExtraProps() {
      const r = this.route
      if (!r || r.builtin !== 'storagecenter') return {}
      return { slotComps: this.slotComps, initialTab: r.tab || '' }
    },
    isMobileDetail() { return this.st.mobileDetail },
  },
  watch: {
    'nav.activeView'(v) {
      // 回到文件视图：清掉管理路由地址（下次进来回到上次位置，靠 localStorage 记忆）
      if (v !== 'admin') leaveConsole()
    },
  },
  mounted() {
    this._offPanel = bindPanelBus()
    /* ⓘ 气泡边缘翻转（2026-12-05 UI 第二批 D1/D2）：文档级委托，跟随动态 DOM。 */
    this._offTipFlip = bindTipFlip()
    enterOnce()
    /* 首次进入自动给一次上手引导（看过一次就不再自动弹；顶栏 ? 可重看）。 */
    try {
      if (localStorage.getItem('privhub_admin_guide_seen') !== '1') this.guideOpen = true
    } catch { /* 隐私模式：不自动弹，仍可用 ? 手动打开 */ }
  },
  beforeUnmount() {
    if (this._offPanel) this._offPanel()
    if (this._offTipFlip) this._offTipFlip()
  },
  methods: {
    reload() { this.reloadSeq++ },
    backToFiles() { nav.setActiveView('files') },
    onCrumb(item) {
      if (item && item.key) navigate(item.key)
    },
    openGuide() { this.guideOpen = true },
    closeGuide() {
      this.guideOpen = false
      try { localStorage.setItem('privhub_admin_guide_seen', '1') } catch { /* 忽略 */ }
    },
    onTrySearch(q) { focusSearch(q) },
    toggleMobileDetail() { this.st.mobileDetail = !this.st.mobileDetail },
    closeDrawer() { this.st.drawerOpen = false },
  },
  template: `
    <div class="admin-root" :class="{ 'side-collapsed': st.sidebarCollapsed, 'side-drawer-open': st.drawerOpen }">
      <AdminTopbar
        :breadcrumb="breadcrumb"
        @crumb="onCrumb"
        @back="backToFiles"
        @refresh="reload"
        @help="openGuide"
      ></AdminTopbar>

      <div class="ad-body">
        <AdminSidebar></AdminSidebar>
        <div class="ad-drawer-mask" v-if="st.drawerOpen" @click="closeDrawer"></div>

        <main class="ad-content ph-scroll">
          <div class="ad-content-inner">
            <div class="ad-view">
              <!-- 页面级一句通俗说明（第 5 点）：停用页/未装载页不显示，
                   那两种情况本身已经有更准确的空态说明。 -->
              <div v-if="pageHint && !deprecated && !missing" class="ad-page-hint">{{ pageHint }}</div>

              <AdminEmptyState
                v-if="deprecated"
                icon="🚫"
                :title="'「' + (route ? route.label : '该功能') + '」本期未接入'"
                :desc="(route && route.deprecatedReason) || '该功能本期未接入，后续开放时间以系统内公告为准。'"
              ></AdminEmptyState>

              <AdminErrorState
                v-else-if="missing"
                :message="'「' + (route ? route.label : '该页面') + '」暂不可用'"
                detail="承载该页面的插件当前没有装载（或未声明对应的 admin-view slot）。侧栏位置会保留，插件恢复后即可使用。"
                retry-text="重新检测"
                @retry="reload"
              ></AdminErrorState>

              <!-- 自渲染面板：只有「存储中心」需要额外吃 slot-comps / initial-tab
                   （它要内嵌 storeops / update 面板、并按旧链接落标签）。
                   其余面板不传，避免未声明的 prop 变成根元素上的脏属性。 -->
              <component
                v-else-if="builtinComp"
                :is="builtinComp"
                :key="viewKey"
                :reload-token="reloadSeq"
                v-bind="builtinExtraProps"
              ></component>

              <component
                v-for="c in viewComps"
                v-else
                :is="c"
                :key="viewKey + ':' + c.name"
              ></component>
            </div>
          </div>
        </main>
      </div>

      <AdminGuide :open="guideOpen" @close="closeGuide" @try-search="onTrySearch"></AdminGuide>
      <AdminConfirmDialog></AdminConfirmDialog>
      <AdminToast></AdminToast>
    </div>
  `,
}

export { AdminShell, BUILTINS }
