/**
 * storage-center — 「存储中心」主页面（2026-12-08 系统运维 UI 重排 v1 第 1/3/5 点）
 *
 * ## 为什么合并
 *
 * 重排前，系统运维分区里「存储 / 存储运维（超管）/ 存储迁移 / 系统自检 / 系统更新」
 * 是 5 个并列入口，其中「存储」页内部还有 3 个二级标签 —— 一个分区摊成两层标签，
 * 主人 2026-12-08 拍板：**一个主页面 + 4 个标签**。
 *
 *   ┌ 存储中心 ────────────────────────────────────────────────┐
 *   │ [卷与水位] [迁移] [索引运维] [自检]                        │
 *   │ ── 一句通俗说明（每个标签各一句，第 5 点）────────────── │
 *   │ ── 该标签的内容（全部复用既有面板，不重写业务）──────── │
 *   └──────────────────────────────────────────────────────────┘
 * 2026-12-30（bp-fe §3.13.1）：取消「迁移前检查」独立标签与重复「预览可搬文件」，
 * 必要检查并入③前置只读预览；②是唯一可搬清单入口。
 *
 * ## 每个标签装的是什么（都是既有实现，本文件只做拼装）
 *
 *   卷与水位   StoragePanel（storage-panel.js）—— 卷列表 / 容量水位 / 加密形态 /
 *              分层搬移；底部折叠区内嵌「系统更新」面板（第 3 点：并入系统运维，
 *              不再单独占一个菜单项）。
 *   迁移       原「存储运维（超管）」面板（privhub-store-ops 插件的 admin-storeops
 *              slot，直接内嵌，不改它一行）；旧的「存储迁移」链接也落到这里。
 *   索引运维   本插件自渲染 IndexMaintPanel（index-maint-panel.js）—— 只接既有
 *              接口 /index/hash/*、/index/summary，此前没有 UI。
 *   自检       原「系统自检」DoctorPanel（panels.js），按需内嵌。
 *
 * ## 不做什么
 *
 * · 本文件不改后端路由；迁移前检查复用既有只读接口 + storeinfo 新增的只读重复清单。
 * · 不删旧路由：ops/storage、ops/storeops、ops/migrate、ops/doctor 全部保留，
 *   旧书签/旧 hash 通过路由表的 `tab` 字段落到对应标签，不 404。
 * · 不用新的 slot 名（骨架 index.html 不用改）—— 本组件挂在既有 builtin 通道上。
 *
 * @module privhub-admin-console/client/storage-center
 */

import { StoragePanel, STORAGE_PANEL_CSS } from './storage-panel.js'
import { IndexMaintPanel } from './index-maint-panel.js'
import { DoctorPanel } from './panels.js'

/* 存储中心的样式：沿用 storage-panel 里那一份（.st-*），import 即注入一次。
 * 2026-12-08 重排时发现：STORAGE_PANEL_CSS 虽然早就导出，但此前**从未被注入**，
 * 所以 .st-hero / .st-tabs / .st-vol 等类一直没有样式（页面能看但排版是裸的）。
 * 这里补上注入，顺带修掉这个静默失效 —— 只加样式，不改任何行为。 */
const STYLE_MARK = 'data-privhub-storage-center'
if (typeof document !== 'undefined' && !document.querySelector('style[' + STYLE_MARK + ']')) {
  const el = document.createElement('style')
  el.setAttribute(STYLE_MARK, '')
  el.textContent = STORAGE_PANEL_CSS
  document.head.appendChild(el)
}

/** 四个标签（顺序即渲染顺序；2026-12-30 按 bp-fe §3.13.1 取消「迁移前检查」独立标签）。 */
const TABS = [
  {
    id: 'volumes', icon: '💾', label: '卷与水位',
    hint: '看数据存在哪块盘、每块盘还剩多少空间（水位不够会标红）；新盘也在这里挂上。',
  },
  {
    id: 'migrate', icon: '🚚', label: '迁移',
    hint: '把老库或别的盘上的文件搬进标准存储：先扫一遍登记，再挑要搬的；可换盘、可解密为明文（本期不提供主动加密）。',
  },
  {
    id: 'index', icon: '🧩', label: '索引运维',
    hint: '给文件按内容建一张「指纹表」，同一个文件改了名、换了项目也能认出来；首次建表较慢，后台跑。',
  },
  {
    id: 'doctor', icon: '🩺', label: '自检',
    hint: '主动查一遍「索引说有这个文件、磁盘上还在不在」，能安全修的给一键修复。',
  },
]

/** F5 刷新后停留在迁移页（bp-fe §3.13.1 四第七项）：只记「存储中心」内选中的标签。
 *  URL 仍是 #/admin/ops/storage，显式旧链接（ops/migrate、ops/doctor）优先于记忆。 */
const TAB_MEM_KEY = 'privhub_storage_center_tab'
function savedTab() {
  try {
    if (typeof sessionStorage === 'undefined') return ''
    const v = sessionStorage.getItem(TAB_MEM_KEY) || ''
    return TABS.some((t) => t.id === v) ? v : ''
  } catch { return '' }
}
function rememberTab(id) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(TAB_MEM_KEY, id)
  } catch { /* 无存储环境（含测试假 DOM）按无记忆继续 */ }
}

const StorageCenter = {
  name: 'admin-storage-center',
  components: { StoragePanel, IndexMaintPanel, DoctorPanel },
  props: {
    /** 骨架按 slot 注入的全部插件组件（用于内嵌 storeops / update 面板）。 */
    slotComps: { type: Object, default: () => ({}) },
    /** 旧链接落点：路由表的 `tab`（volumes / migrate / index / doctor）。 */
    initialTab: { type: String, default: '' },
    /** 外壳的刷新令牌（顶栏 ↻）：透传给子面板，让它们真的重拉。 */
    reloadToken: { type: Number, default: 0 },
  },
  data() {
    return {
      tabs: TABS,
      /* 初始标签：显式旧链接（ops/migrate、ops/doctor）优先；通用入口 ops/storage
       * 恢复上次选中的标签（F5 后留在迁移页），无记忆才默认「卷与水位」。 */
      tab: this.initialTab && this.initialTab !== 'volumes' && TABS.some((t) => t.id === this.initialTab)
        ? this.initialTab
        : (savedTab() || 'volumes'),
      /* 「系统更新」折叠区是否展开（第 3 点：并入本页，不再单独占菜单项）。 */
      updateOpen: false,
    }
  },
  computed: {
    cur() { return TABS.find((t) => t.id === this.tab) || TABS[0] },
    /** 内嵌的「存储运维（超管）」面板组件（插件未装载时为空数组）。 */
    storeOpsComps() {
      const arr = this.slotComps && this.slotComps['admin-storeops']
      return Array.isArray(arr) ? arr : []
    },
    /** 内嵌的「系统更新」面板组件（插件未装载时为空数组）。 */
    updateComps() {
      const arr = this.slotComps && this.slotComps['admin-update']
      return Array.isArray(arr) ? arr : []
    },
  },
  watch: {
    /* 路由换了（旧链接 ops/migrate / ops/doctor 或从概览卡直达）：标签跟着换。
     * 同一个组件实例被复用时不会重挂，所以必须显式同步。 */
    initialTab(v) {
      if (v && TABS.some((t) => t.id === v)) {
        this.tab = v === 'volumes' ? (savedTab() || 'volumes') : v
      }
    },
  },
  methods: {
    pick(id) {
      if (TABS.some((t) => t.id === id)) { this.tab = id; rememberTab(id) }
    },
  },
  template: `
    <div class="st-page">
      <!-- 四个标签：主页面唯一的一层切换，不再有「页内页」 -->
      <div class="st-tabs" role="tablist" aria-label="存储中心">
        <button
          v-for="t in tabs" :key="t.id"
          class="st-tab" :class="{ on: tab === t.id }"
          role="tab" :aria-selected="tab === t.id ? 'true' : 'false'"
          @click="pick(t.id)"
        >
          <span class="st-tab-ic">{{ t.icon }}</span>
          <span class="st-tab-tx">{{ t.label }}</span>
        </button>
      </div>

      <!-- 第 5 点：每个标签配一句通俗说明（不懂技术的同事也能看懂这一页在干什么） -->
      <div class="ad-hint-block" style="margin-bottom:14px">{{ cur.hint }}</div>

      <!-- ① 卷与水位 -->
      <template v-if="tab === 'volumes'">
        <StoragePanel :reload-token="reloadToken" @go-tab="pick"></StoragePanel>

        <!-- 系统更新（第 3 点）：原独立页并入系统运维，默认折叠，展开才加载。
             v-if 挂载：不展开就不发 /update/status 请求，本页保持轻。 -->
        <details class="st-details" :open="updateOpen" @toggle="updateOpen = $event.target.open">
          <summary>⬆️ 系统更新（检查新版本 / 一键热更新 / 回滚）</summary>
          <div class="st-details-body">
            <div class="ad-dim" style="line-height:1.7;margin-bottom:10px">
              检查有没有新版本、一键热更新（更新失败会自动退回旧版本），也可以手动回滚。
              蓝绿部署下切换期间旧版本继续服务；单进程模式只显示手动更新说明。
            </div>
            <div v-if="updateOpen">
              <div v-if="!updateComps.length" class="ad-dim">
                系统更新插件未装载（privhub-update）：当前无法检查或更新版本。
              </div>
              <component v-for="c in updateComps" :is="c" :key="'upd-' + c.name"></component>
            </div>
          </div>
        </details>
      </template>

      <!-- ② 迁移：内嵌「存储运维（超管）」面板（原独立页，扫描登记 + 物理搬移） -->
      <template v-else-if="tab === 'migrate'">
        <template v-if="!storeOpsComps.length">
          <div class="ad-section-card">
            <div class="ad-section-card-head">
              <span class="ad-section-card-title">🚚 迁移</span>
            </div>
            <div class="ad-warn-block" style="margin-top:6px;line-height:1.7">
              承载本标签的插件未装载（privhub-store-ops）。全库扫描登记与物理搬移需要它；
              插件恢复后这里自动出现。
            </div>
          </div>
        </template>
        <template v-else>
          <component
            v-for="c in storeOpsComps" :is="c" :key="'so-' + c.name"
          ></component>
        </template>
        <div class="ad-dim" style="margin-top:10px;line-height:1.7">
          说明：旧的「存储迁移」入口会直接落到本标签（旧书签不会 404）。
          分层搬移（热卷 → 冷卷）是卷角色的自动行为，放在「卷与水位」标签下。
        </div>
      </template>

      <!-- ③ 索引运维：哈希倒排表建表 / 进度 / 项目清单层（只接既有接口） -->
      <template v-else-if="tab === 'index'">
        <IndexMaintPanel :reload-token="reloadToken"></IndexMaintPanel>
      </template>

      <!-- ④ 自检：原「系统自检」面板 -->
      <template v-else-if="tab === 'doctor'">
        <DoctorPanel :reload-token="reloadToken"></DoctorPanel>
      </template>
    </div>
  `,
}

export { StorageCenter, TABS as STORAGE_CENTER_TABS }
