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
 *   │ [卷与水位] [迁移前检查] [迁移] [索引运维] [自检]          │
 *   │ ── 一句通俗说明（每个标签各一句，第 5 点）────────────── │
 *   │ ── 该标签的内容（全部复用既有面板，不重写业务）──────── │
 *   └──────────────────────────────────────────────────────────┘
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

/* 迁移前检查自带样式（不借 store-ops 的 .so-*，避免跨插件样式依赖）。 */
const PC_STYLE_MARK = 'data-privhub-precheck'
if (typeof document !== 'undefined' && !document.querySelector('style[' + PC_STYLE_MARK + ']')) {
  const el = document.createElement('style')
  el.setAttribute(PC_STYLE_MARK, '')
  el.textContent = `
    .pc-badge { display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border-radius:8px;border:1px solid var(--admin-border);font-size:13px; }
    .pc-badge.ok { border-color:#1f9d55;color:#1f9d55;background:rgba(31,157,85,.08); }
    .pc-badge.partial { border-color:#d98b00;color:#b36f00;background:rgba(217,139,0,.08); }
    .pc-badge.fail { border-color:#d1332e;color:#d1332e;background:rgba(209,51,46,.08); }
    .pc-badge.unknown { opacity:.8; }
    .pc-help { display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;border:1px solid var(--admin-border);font-size:11px;cursor:help;color:var(--ad-primary); }
  `
  document.head.appendChild(el)
}

/* ── 迁移前检查（主人 2026-12-18 15:45：先看清楚再动手） ──
 * 把散在四个标签里的「了解情况」聚合成一份体检报告：卷状态 / 文件清单 /
 * 重复文件 / 地址需校正 / 可搬预览。只调用既有只读接口，绝不发起搬移。
 * 重复清单走 /storeinfo/duplicates（不依赖 RAG）；没有指纹表就如实提示去建表。
 */
const KEEP_RULE_KEY = 'privhub_precheck_keep_rule'
function readKeepRule() {
  try { return localStorage.getItem(KEEP_RULE_KEY) === 'full' ? 'full' : 'incremental' } catch { return 'incremental' }
}
/**
 * 统一的取数适配：window.PrivHub.api() 回的是**扁平响应体**（{ok:true, volumes:[…]}），
 * 而本面板 load() 与其它面板的 vget() 同约定读 `.data`。这里补上这一层包装 ——
 * 2026-12-18 前端门禁实测抓到的真 bug：漏包 ⇒ 四个接口全读成 undefined ⇒
 * 面板永远停在⏳、五卡全 0（后端数据其实是好的）。
 */
async function pcApi(path, opts) {
  try {
    const r = await window.PrivHub.api(path, opts)
    if (r && r.ok) return { ok: true, data: r }
    return { ok: false, error: (r && (r.error || r.code)) || '接口返回失败' }
  } catch (e) {
    return { ok: false, error: (e && e.message) || '网络错误' }
  }
}

const PrecheckPanel = {
  name: 'admin-precheck',
  data() {
    return {
      loading: true, error: '',
      volumes: [], status: null, hashStatus: null, dups: null,
      rule: readKeepRule(),
      pvCount: null, pvBusy: false, pvMsg: '',
    }
  },
  computed: {
    volumeCount() {
      return (this.volumes || []).filter((v) => v && v.enabled !== false && v.id).length
    },
    fileCount() { return Number(this.status && this.status.entries) || 0 },
    driftCount() { return Number(this.status && this.status.pathDrift) || 0 },
    driftRows() {
      return (this.status && Array.isArray(this.status.driftRecent)) ? this.status.driftRecent : []
    },
    dupGroupCount() { return Number(this.dups && this.dups.groupCount) || 0 },
    dupFileCount() { return Number(this.dups && this.dups.fileCount) || 0 },
    unhashedCount() { return Number(this.dups && this.dups.unhashedFiles) || 0 },
    hashReady() { return Number(this.hashStatus && this.hashStatus.totalHashes) > 0 },
    ruleText() {
      return this.rule === 'full'
        ? '不查重：每条都重新搬一遍，目标卷可能出现两份同内容文件。'
        : '内容相同的，保留目标卷里已有的那一份；源卷这份跳过搬运并改指向（不重复占空间）。'
    },
    keepVolumeText() {
      return this.rule === 'full'
        ? '每条都搬到所选目标卷；不存在「保留谁」的取舍，目标卷可能出现两份。'
        : '命中重复时保留的是目标卷里已有的那份；源卷那份跳过并改指向。目标卷在「迁移」标签里选。'
    },
    verdict() {
      if (this.error) return { icon: '⚪', text: '还没查清楚', cls: 'unknown', hint: this.error }
      const concerns = this.dupGroupCount + this.driftCount + (this.hashReady ? 0 : 1)
      if (!this.loaded || !this.status) return { icon: '⏳', text: '正在体检…', cls: 'unknown', hint: '正在读取卷与索引状态' }
      if (concerns === 0) return { icon: '🟢', text: '看着可以照规则决定搬不搬', cls: 'ok', hint: '没发现重复、地址需校正或未建指纹的情况；仍要逐条核对清单' }
      return { icon: '🟡', text: '有 ' + concerns + ' 处要先看清楚', cls: 'partial', hint: '下面逐项列出，点开核对后再决定' }
    },
    loaded() { return !this.loading && !this.error },
  },
  methods: {
    fmtSize(n) {
      const v = Number(n) || 0
      if (v < 1024) return v + ' B'
      if (v < 1048576) return (v / 1024).toFixed(1) + ' KB'
      return (v / 1048576).toFixed(1) + ' MB'
    },
    fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      if (isNaN(d.getTime())) return '—'
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    },
    volLabel(id) {
      if (!id) return '默认库根'
      const v = (this.volumes || []).find((x) => x.id === id)
      return v ? (v.label || v.root || id) : id
    },
    async load() {
      this.loading = true; this.error = ''
      const [vols, st, hs, dups] = await Promise.all([
        pcApi('/privhub/api/volumes/list'),
        pcApi('/privhub/api/storeinfo/status?volumeId='),
        pcApi('/privhub/api/index/hash/status'),
        pcApi('/privhub/api/storeinfo/duplicates'),
      ])
      if (!vols.ok && !st.ok) {
        this.error = '读取体检数据失败：' + (vols.error || st.error)
        this.loading = false
        return
      }
      if (vols.ok) this.volumes = (vols.data && vols.data.volumes) || []
      if (st.ok) this.status = st.data
      if (hs.ok) this.hashStatus = hs.data
      /* 重复清单单独容错：没建指纹表也要能看其它项。 */
      this.dups = dups.ok ? dups.data : {
        ok: false, groups: [], groupCount: 0, fileCount: 0, unhashedFiles: 0,
        note: dups.error || '重复清单暂不可用',
      }
      this.loading = false
    },
    async loadPreview() {
      if (this.pvBusy) return
      this.pvBusy = true; this.pvMsg = ''
      const r = await pcApi('/privhub/api/storeops/move-preview?migrationMode=' + encodeURIComponent(this.rule))
      this.pvBusy = false
      if (!r.ok) { this.pvMsg = r.error || '读取可搬预览失败'; return }
      this.pvCount = Number(r.data && r.data.candidateCount) || 0
      this.pvMsg = '可搬 ' + this.pvCount + ' 条' + (r.data && r.data.dedupSkip > 0 ? '（按当前规则将跳过 ' + r.data.dedupSkip + ' 条）' : '')
    },
    setRule(v) {
      this.rule = v === 'full' ? 'full' : 'incremental'
      try { localStorage.setItem(KEEP_RULE_KEY, this.rule) } catch { /* 忽略 */ }
      /* 同源回写「迁移」面板（它监听此事件），避免两处规则打架。 */
      try { window.dispatchEvent(new CustomEvent('privhub:keep-rule', { detail: this.rule })) } catch { /* 忽略 */ }
    },
    goTab(id) { this.$emit('go-tab', id) },
  },
  mounted() { void this.load() },
  template: `
    <div class="ad-section-card" data-role="precheck-report">
      <div class="ad-section-card-head">
        <span class="ad-section-card-title">🩺 迁移前检查 · 一份体检报告</span>
        <button class="ad-btn ad-btn-sm" style="margin-left:auto" @click="load">重新体检</button>
      </div>
      <div class="ad-hint-block" style="margin:8px 0;line-height:1.7">
        搬东西之前先在这儿把情况看全：每一步都只看、不改你的文件。看懂了再去「迁移」决定搬不搬。
      </div>

      <div v-if="loading" class="ad-dim">正在体检…</div>
      <div v-else-if="error" class="ad-warn-block">{{ error }}</div>
      <template v-else>
        <div class="pc-badge" :class="verdict.cls" data-role="precheck-verdict" style="margin-bottom:10px">
          <span>{{ verdict.icon }}</span><strong>{{ verdict.text }}</strong>
          <span class="ad-dim">{{ verdict.hint }}</span>
        </div>

        <!-- 五张卡：一眼看清能不能安全搬 -->
        <div style="display:flex;flex-wrap:wrap;gap:8px" data-role="pc-summary">
          <div class="ad-section-card" style="flex:1;min-width:150px">
            <div class="ad-dim">卷状态</div>
            <div style="font-size:20px;font-weight:700">{{ volumeCount }} 块盘</div>
            <button class="ad-btn ad-btn-sm" @click="goTab('volumes')">看每块盘的情况</button>
          </div>
          <div class="ad-section-card" style="flex:1;min-width:150px">
            <div class="ad-dim">文件清单</div>
            <div style="font-size:20px;font-weight:700">{{ fileCount }} 个文件</div>
            <button class="ad-btn ad-btn-sm" @click="goTab('migrate')">去看清单</button>
          </div>
          <div class="ad-section-card" style="flex:1;min-width:150px" data-role="pc-dup">
            <div class="ad-dim">重复文件</div>
            <div style="font-size:20px;font-weight:700">{{ dupGroupCount }} 组 / {{ dupFileCount }} 份</div>
            <details class="st-details"><summary>点开看每组哪几份</summary>
              <div v-if="!dupGroupCount" class="ad-dim" style="margin-top:6px">没发现重复文件（或还没建指纹表，见下方说明）。</div>
              <div v-else class="ad-dim" style="margin-top:6px">下面表格逐组列出「在哪个项目、哪个位置、多大」。</div>
            </details>
          </div>
          <div class="ad-section-card" style="flex:1;min-width:150px" data-role="pc-drift">
            <div class="ad-dim">地址需校正</div>
            <div style="font-size:20px;font-weight:700">{{ driftCount ? (driftCount + ' 个') : '地址都正常' }}</div>
            <details class="st-details" v-if="driftCount">
              <summary>点开逐条看 {{ driftCount }} 个</summary>
              <div class="ad-dim" style="margin-top:6px">这不代表文件丢了：系统仍按记录找得到；扫描登记会自动重新校对。</div>
              <div v-for="(d,i) in driftRows" :key="i" style="font-size:12px;margin-top:4px">
                {{ d.project }} / {{ d.virtualPath }}：原记 {{ d.recordedPath }} → 现解析到 {{ d.resolvedPath }}
              </div>
            </details>
            <div v-else class="ad-dim" style="margin-top:4px">没有需要校正的地址（明确状态，不是默认空着）。</div>
          </div>
          <div class="ad-section-card" style="flex:1;min-width:150px" data-role="pc-preview">
            <div class="ad-dim">可搬预览</div>
            <div style="font-size:20px;font-weight:700">{{ pvCount === null ? '未预览' : (pvCount + ' 条') }}</div>
            <button class="ad-btn ad-btn-sm" :disabled="pvBusy" @click="loadPreview" data-role="pc-preview-btn">预览可搬文件</button>
            <div v-if="pvMsg" class="ad-dim" style="margin-top:4px">{{ pvMsg }}</div>
          </div>
        </div>

        <!-- 重复组逐条：几组 / 每组几份 / 位置 -->
        <div v-if="dupGroupCount" style="margin-top:12px" data-role="pc-dup-table">
          <div class="ad-label">重复文件明细（{{ dupGroupCount }} 组，共 {{ dupFileCount }} 份）</div>
          <div v-for="(g,gi) in dups.groups" :key="gi" class="ad-section-card" style="margin-top:6px;padding:8px">
            <div class="ad-dim">第 {{ gi+1 }} 组 · {{ g.count }} 份 · 每份 {{ fmtSize(g.size) }} · 指纹 {{ g.hash }}…</div>
            <div v-for="(e,ei) in g.entries" :key="ei" style="font-size:12px;margin-top:3px">
              {{ e.project }} / {{ e.virtualPath }} — {{ volLabel(e.volumeId) }} — {{ fmtSize(e.size) }}
            </div>
            <div class="ad-dim" style="margin-top:4px">按当前规则，这一组保留目标卷已有那份，其余跳过并改指向。</div>
          </div>
        </div>
        <div v-if="unhashedCount > 0" class="ad-warn-block" style="margin-top:8px">
          {{ dups.note }}
          <button class="ad-btn ad-btn-sm" style="margin-left:8px" @click="goTab('index')">去建指纹表</button>
        </div>
        <div v-else-if="!hashReady" class="ad-dim" style="margin-top:8px">
          还没建内容指纹表：建好后才能把重复文件全查出来。
          <button class="ad-btn ad-btn-sm" style="margin-left:8px" @click="goTab('index')">去建指纹表</button>
        </div>

        <!-- 保留规则摆到明面上：可看、可设、说清保留哪个卷 -->
        <div class="ad-section-card" style="margin-top:12px" data-role="pc-rule">
          <div class="ad-label">发现重复时保留哪一份（搬移前由你定）</div>
          <div class="ad-dim" style="margin:4px 0 8px;line-height:1.7">
            什么算重复：按文件内容算指纹，不看文件名；改了名、换了位置也认得出来。
            <span class="pc-help" title="指纹＝文件内容的 SHA-256 摘要；内容一样指纹就一样。">?</span>
          </div>
          <label class="ad-check"><input type="radio" name="pc-keep" value="incremental" v-model="rule" @change="setRule('incremental')" data-role="pc-rule-keep" /> 内容一样的，保留目标卷已有那份（跳过并改指向）</label>
          <label class="ad-check"><input type="radio" name="pc-keep" value="full" v-model="rule" @change="setRule('full')" data-role="pc-rule-all" /> 不跳过，每条都重新搬一遍（目标卷可能出现两份）</label>
          <div class="ad-hint-block" style="margin-top:8px;line-height:1.7">这条规则会怎样处理上面的重复：{{ ruleText }}</div>
          <div class="ad-dim" style="margin-top:4px;line-height:1.7">保留哪个卷的数据：{{ keepVolumeText }}</div>
          <button class="ad-btn ad-btn-primary ad-btn-sm" style="margin-top:8px" @click="goTab('migrate')" data-role="pc-go-migrate">带着这个规则去迁移</button>
        </div>
      </template>
    </div>
  `,
}

/** 五个标签（顺序即渲染顺序）。`hint` 就是第 5 点要求的那一句通俗说明。 */
const TABS = [
  {
    id: 'volumes', icon: '💾', label: '卷与水位',
    hint: '看数据存在哪块盘、每块盘还剩多少空间（水位不够会标红）；新盘也在这里挂上。',
  },
  {
    id: 'precheck', icon: '🩺', label: '迁移前检查',
    hint: '搬之前先看清楚：卷状态、文件清单、重复文件、地址需校正、可搬预览，一屏看完；这里只看不改数据。',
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

const StorageCenter = {
  name: 'admin-storage-center',
  components: { StoragePanel, PrecheckPanel, IndexMaintPanel, DoctorPanel },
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
      /* 初始标签由路由决定（ops/migrate → migrate，ops/doctor → doctor），
       * 否则默认「卷与水位」（大多数人进来先看数据在哪、还剩多少）。 */
      tab: TABS.some((t) => t.id === this.initialTab) ? this.initialTab : 'volumes',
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
      if (v && TABS.some((t) => t.id === v)) this.tab = v
    },
  },
  methods: {
    pick(id) { if (TABS.some((t) => t.id === id)) this.tab = id },
    /* 「迁移」面板里的「看迁移前检查」按钮 → 一跳回到体检报告（跨插件只经全局事件）。 */
    onGoPrecheck() { this.tab = 'precheck' },
  },
  mounted() {
    try { window.addEventListener('privhub:go-precheck', this.onGoPrecheck) } catch { /* 忽略 */ }
  },
  beforeUnmount() {
    try { window.removeEventListener('privhub:go-precheck', this.onGoPrecheck) } catch { /* 忽略 */ }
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

      <!-- ①b 迁移前检查：一屏看完五类探测信息（只读，不发起搬移） -->
      <template v-else-if="tab === 'precheck'">
        <PrecheckPanel :reload-token="reloadToken" @go-tab="pick"></PrecheckPanel>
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

export { StorageCenter, TABS as STORAGE_CENTER_TABS, PrecheckPanel }
