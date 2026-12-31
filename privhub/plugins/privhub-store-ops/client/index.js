/**
 * privhub-store-ops · client —— 存储运维（超管）面板（挂 admin-storeops slot）
 *
 * 设计稿：docs/存储搬迁重构架构设计-2026-11-20.md §二/§四（v2 阶段 3 前端）。
 * 挂载：管理控制台 → 系统运维 → 存储运维（超管）。admin-console 的 routes.js
 * 有一行指向本 slot 的路由条目（与 privhub-webhook / privhub-update 同一套接线：
 * 控制台路由表是静态表，不支持外部注册，新子页 = 那边加一行 + 这边声明 slot）。
 *
 * 两块面板（W-SCAN-FE-01：扫描与搬移职责分离）：
 *   A 扫描登记     POST /privhub/api/storeinfo/scan（202 轮询 status）
 *                  + storeinfo/entries 分页清单（"这次扫到并登记了什么"）
 *   B 物理搬移     GET /privhub/api/storeops/move-preview（预览候选，"要搬什么"）
 *                  + POST /privhub/api/storeops/move（202 轮询 move-status）+ move-cancel
 *   ※ scan+build 一键入口已从 UI 移除：先扫描登记、再单独发起搬移。
 *
 * 权限：后端全部路由仅 system_admin（普通管理员也 403）；前端入口由 manifest 的
 * capFeature=admin.storage（minRole=system_admin）过滤，组件挂载后再按
 * window.PrivHub.isSystemAdmin() 二次拦截（非超管整页显示「仅系统管理员可用」）。
 *
 * 客户端纪律：本插件是 client-only，由浏览器 import() 加载；**不 import 其它插件的
 * 内部模块**（admin-console 的模块没有公开导出路径），小工具（vget/vsend/确认框/
 * toast）就地自建；样式 import 即注入（学 relocate-panel 的写法）。
 *
 * @module privhub-store-ops/client
 */

const { api } = window.PrivHub

/* ── 就地自建的小工具（不跨插件 import） ── */

async function vget(path) {
  try { const r = await api(path); if (r && r.ok) return { ok: true, data: r }; return { ok: false, error: (r && r.error) || '接口返回失败' } }
  catch (e) { return { ok: false, error: (e && e.message) || '网络错误' } }
}
async function vsend(path, payload) {
  try { const r = await api(path, { method: 'POST', body: JSON.stringify(payload || {}) }); if (r && r.ok) return { ok: true, data: r }; return { ok: false, error: (r && r.error) || '操作失败' } }
  catch (e) { return { ok: false, error: (e && e.message) || '网络错误' } }
}

/** 轻提示：优先走管理台的 toast 容器不可达（跨插件），直接用骨架全局 toast。 */
function soToast(msg, type) {
  try { window.PrivHub.toast(msg, type || 'success') } catch { /* 忽略 */ }
}

/* 哨兵：默认库根（就地，不换盘）。真实卷 id 形如 V0000…，不会相撞。
 * 发给后端时映射为 volumeId / targetVolumeId = ''（后端归一为 null）。 */
const SO_DEFAULT = '__default_root__'

const MODE_HINT = {
  decrypt: '解密成明文：仅对存量密文可选，明文置灰；按 36 字节封装开销精确校验后删源。',
  keep: '保持不变：源是密文就仍密文、源是明文就仍明文，原样字节复制；本期不提供主动加密。',
}

/* 「地址需校正的文件 N 个」的完整解释——只进 ? 图标的悬停/点击，不铺首屏。
 * 蓝图前端显示篇 rev31「地址需校正」：不说「漂移」、不制造丢文件的恐慌。 */
const DRIFT_HELP = '有些文件在系统里记的位置，和磁盘上现在的位置对不上了（通常是文件被挪过盘）。这不代表文件丢了——系统仍按记录找得到它们。扫描登记会自动重新校对；校对后仍打不开的，会列在下面「没成」的明细里。'

/* 保留规则与「迁移前检查」共用一份（同一浏览器、同一 localStorage；跨插件只经全局事件）。
 * 主人 2026-12-18：保留什么/按什么规则/保留哪个卷要能看、能设、搬移前明确确认，不许静默定向。 */
const KEEP_RULE_KEY = 'privhub_precheck_keep_rule'
function readKeepRule() {
  try { return localStorage.getItem(KEEP_RULE_KEY) === 'full' ? 'full' : 'incremental' } catch { return 'incremental' }
}

const StoreOpsPanel = {
  name: 'admin-storeops',
  data() {
    return {
      canUse: false,          // 非超管整页隐藏，显示「仅系统管理员可用」
      loading: true, error: '',
      volumes: [],
      /* 面板 A：扫描与建库 */
      scanVolumeId: SO_DEFAULT,
      scanBusy: false,
      scanStatus: null,       // storeinfo/status：entries/pathDrift/sample*/run
      driftHelp: DRIFT_HELP,  // ? 图标承载的完整解释（不铺首屏）
      scanMsg: '',
      /* 面板 A：文件清单（entries 路由分页） */
      listEntries: [],
      listTotal: 0,
      listOffset: 0,
      listLimit: 100,
      listBusy: false,
      listMsg: '',
      /* 面板 B：物理搬移 */
      mvTargetId: SO_DEFAULT,
      mvProject: '',
      mvIncludePersonal: false,
      mvMode: 'keep',
      /* 迁移方式（蓝图 3-D §2.5 / §4.5）：与「迁移前检查」共享的保留规则；默认增量。 */
      mvMigrationMode: readKeepRule(),
      /* 预检：将因查重命中而跳过的条数（蓝图 §4.5「将跳过 N 个已存在文件」）。 */
      pvDedupSkip: 0,
      /* ②迁移前置自动预对齐门禁状态（GET move-preview / POST move 返回，蓝图 3C §6.9） */
      mvPrealignGate: null,
      mvDeleteSource: false,
      mvSetDefault: false,
      mvBusy: false,
      mvStatus: null,         // move-status
      mvMsg: '',
      mvMismatch: '',         // B-06 结果核对：实际落点与所选不符的红色常驻告警
      mvIntentTarget: undefined, // B-06 启动瞬间冻结的意图（apiTarget）；undefined=尚未启动/不核对
      mvConfirm: null,        // { title, message, resolve } 本地确认框
      /* W-SCAN-FE-01 / I7：候选预览（move-preview） */
      pvBusy: false,
      pvCandidates: [],       // move-preview 的 candidates[]（逐条 P-RESOLVE 明细）
      pvExcluded: null,       // excludedCounts {dangling, orphanFailure, unattributed}
      pvCount: 0,             // candidateCount
      pvFilter: 'all',        // all | movable | dangling | orphan-failure
      pvMsg: '',
      /* W-SCAN-FE-01：按项目 + 按条目勾选（不加批次号字段） */
      mvChecked: {},          // { [id]: true } —— 用户勾选的条目，move/预览的 ids 来源
      /* 面板 C：目标盘预对齐（蓝图 3-C §6.9 / issue#14，只改索引不删字节） */
      paTargetId: SO_DEFAULT,
      paProject: '',
      /* 蓝图 3-C §6.7/§6.9：界面标明老密钥形态并把 oldKey 传入预对齐。
       * env=未指定（走 PRIVHUB_G20_LEGACY_KEY(S)）；file=32B 密钥文件；string=密钥字符串。 */
      paKeyForm: 'env',
      paKeyFile: '',
      paKeyFileName: '',
      paKeyString: '',
      paKeyErr: '',
      paBusy: false,
      paStatus: null,         // prealign-status（异步预览/执行实时进度）
      paPreview: null,        // 只读预览清单（异步预览完成后从 status.preview 取回）
      paMsg: '',
      _scanTimer: null,
      _mvTimer: null,
      _paTimer: null,
    }
  },
  computed: {
    /* B-01 单一真源：默认库根 + 仅 enabled!==false 的卷；与提交参数同源。 */
    volumesAll() {
      const enabled = (this.volumes || []).filter((v) => v && v.enabled !== false && v.id)
      return [{ id: SO_DEFAULT, label: '默认库根', root: '' }].concat(enabled)
    },
    /* B-02 目标卷同源回显：从 mvTargetId 反查 volumesAll，与提交参数同源。 */
    mvTargetLabel() {
      if (this.mvTargetId === SO_DEFAULT) return '默认库根'
      const v = (this.volumesAll || []).find((x) => x.id === this.mvTargetId)
      return v ? (v.label || v.root || this.mvTargetId) : this.mvTargetId
    },
    scanVolumeLabel() {
      const v = (this.volumes || []).find((x) => x.id === this.scanVolumeId)
      return this.scanVolumeId === SO_DEFAULT ? '默认库根' : (v ? (v.label || v.root) : this.scanVolumeId)
    },
    /* 老密钥形态：只传当前选中的那一种，不把空串/未选择项发给后端。 */
    paOldKey() {
      if (this.paKeyForm === 'file') return this.paKeyFile || undefined
      if (this.paKeyForm === 'string') return (this.paKeyString || '').trim() || undefined
      return undefined
    },
    paKeyFormLabel() {
      if (this.paKeyForm === 'file') return this.paKeyFile
        ? '当前老密钥形态：32 字节文件（' + this.paKeyFileName + '，32B）'
        : '当前老密钥形态：32 字节文件（尚未选择）'
      if (this.paKeyForm === 'string') return '当前老密钥形态：密钥字符串（长度 ' + (this.paKeyString || '').length + '）'
      return '当前老密钥形态：未指定（使用服务端 PRIVHUB_G20_LEGACY_KEY / PRIVHUB_G20_LEGACY_KEYS）'
    },
    modeHint() { return MODE_HINT[this.mvMode] || '' },
    /* 保留规则的人话说明：不再用一句「静默改指向」糊过去。 */
    migrationModeHint() {
      return this.mvMigrationMode === 'full'
        ? '不查重：每条都重新搬一遍，目标卷可能出现两份同内容文件。'
        : '内容相同的，保留目标卷里已有的那份；源卷这份跳过搬运并改指向（不重复占空间）。'
    },
    /* 保留哪个卷的数据：搬移前明说，由用户在确认框里再次确认。 */
    keepVolumeText() {
      return this.mvMigrationMode === 'full'
        ? '每条都搬到所选目标卷；不存在「保留谁」的取舍。'
        : '命中重复时保留的是目标卷里已有的那份，源卷那份跳过并改指向；目标卷在上方选择。'
    },
    /* ②迁移前置自动预对齐的白话状态（核对后确认才改指向，绝不静默改索引）。 */
    mvPrealignText() {
      const g = this.mvPrealignGate
      if (!g) return ''
      if (g.prealignScanning || g.scanning) return '迁移前已自动扫描目标卷 <code>.pool</code>：只读扫描中，请稍候（不重复建任务）'
      if (g.prealignNeedsConfirm || g.needsConfirm) {
        return '迁移前已自动扫描目标卷 <code>.pool</code>：发现 ' + (g.prealignMatches ?? g.matches)
          + ' 份已迁移重复文件，请先核对只读清单并确认改指向；只改索引、不删任何字节。'
      }
      return ''
    },
    /* ①常规扫描归库进度七项（后端 storeinfo/status.run 实时字段，bp-fe §3.13.1 四）。 */
    scanProgressPct() {
      const r = this.scanStatus && this.scanStatus.run
      return r && r.scanTotal > 0 ? Math.min(100, Math.round(((r.scanned || 0) / r.scanTotal) * 100)) : 0
    },
    scanEtaText() {
      const r = this.scanStatus && this.scanStatus.run
      if (r && (r.etaMs === null || r.etaMs === undefined)) return '预计剩余计算中'
      return r && r.etaMs < 1000 ? '预计剩余 <1 秒' : '预计剩余约 ' + Math.ceil((r ? r.etaMs : 0) / 1000) + ' 秒'
    },
    /* ①进度七项之「当前文件名」（bp-fe §3.13.1 四）：后端 currentPath 未到时如实写「正在准备…」，
     * 不再用 v-if 隐藏整行，避免 0% 时看不到当前文件（联合测试 F6）。 */
    scanCurrentFile() {
      const r = this.scanStatus && this.scanStatus.run
      const p = r && r.currentPath
      return p ? String(p).split(/[\\/]/).pop() : '正在准备…'
    },
    scanResultSummary() {
      const r = this.scanStatus && this.scanStatus.run
      const res = r && r.result
      return res || { scanned: 0, created: 0, updated: 0, failed: 0 }
    },
    mvRunning() { return !!(this.mvStatus && this.mvStatus.running) },
    paRunning() { return !!(this.paStatus && this.paStatus.running) },
    /* 蓝图 bp-3C §6.9：异步预览/执行实时呈现已扫数、进度%、预计耗时。 */
    paPhaseText() {
      const s = this.paStatus || {}
      if (!s.running) return '空闲'
      const eta = s.etaMs === null || s.etaMs === undefined ? '预计计算中' : '预计 ' + (s.etaMs < 1000 ? '<1' : Math.ceil(s.etaMs / 1000)) + ' 秒'
      if (s.phase === 'preview') return '只读预览中 ' + (s.scanned || 0) + '/' + (s.scanTotal || 0) + '（' + eta + '）'
      return (s.phase === 'apply' ? '改指向中 ' : '预对齐中 ') + (s.done || 0) + '/' + (s.total || 0) + '（' + eta + '）'
    },
    paEtaText() {
      const s = this.paStatus || {}
      if (s.etaMs === null || s.etaMs === undefined) return '预计计算中'
      return s.etaMs < 1000 ? '预计剩余 <1 秒' : '预计剩余约 ' + Math.ceil(s.etaMs / 1000) + ' 秒'
    },
    paProgressPct() {
      const s = this.paStatus || {}
      if (!s.running) return 0
      if (s.phase === 'preview') return s.scanTotal > 0 ? Math.min(100, Math.round((s.scanned / s.scanTotal) * 100)) : 0
      return s.total > 0 ? Math.min(100, Math.round((s.done / s.total) * 100)) : 0
    },
    mvPhase() {
      const s = this.mvStatus
      if (!s || !s.running) return ''
      return s.phase === 'scan' ? '扫描中' : s.phase === 'move' ? '搬移中' : '进行中'
    },
    mvPct() {
      const s = this.mvStatus
      if (!s || !s.target) return 0
      return Math.min(100, Math.round((s.done / s.target) * 100))
    },
    mvEtaText() {
      const s = this.mvStatus
      if (!s || !s.running) return '预计剩余 0 秒'
      if (!s.startedAt || !s.done) return '预计剩余计算中'
      const ms = Math.max(0, Math.round(((Date.now() - s.startedAt) / s.done) * (s.target - s.done)))
      return ms < 1000 ? '预计剩余 <1 秒' : '预计剩余约 ' + Math.ceil(ms / 1000) + ' 秒'
    },
    /* 搬完（非运行 + 默认库根）时的抽样口径：c=0 → 「抽样全部为明文 ✅」 */
    cipherNote() {
      const s = this.mvStatus
      const sample = s && !s.running && s.targetVolumeId === null && s.poolCipherSample ? s.poolCipherSample : null
      if (!sample) return ''
      return sample.cipher === 0
        ? '抽样全部为明文 ✅'
        : ('抽样 ' + sample.checked + ' 条中 ' + sample.cipher + ' 条仍是密文')
    },
    failedRecent() {
      const s = this.mvStatus
      return (s && Array.isArray(s.failedRecent)) ? s.failedRecent : []
    },
    /* 结果凭证三组：成功 / 跳过 / 没成，互不重叠（后端已分组，前端只消费）。 */
    movedRecent() {
      const s = this.mvStatus
      return (s && Array.isArray(s.movedRecent)) ? s.movedRecent : []
    },
    skippedRecent() {
      const s = this.mvStatus
      return (s && Array.isArray(s.skippedRecent)) ? s.skippedRecent : []
    },
    /** 地址需校正的逐条明细（点短标签展开）。 */
    driftList() {
      const s = this.scanStatus
      return (s && Array.isArray(s.driftRecent)) ? s.driftRecent : []
    },
    /** issue#19：按卷独立扫描结果块（后端 run.resultsByVolume 附加字段）；
     *  切到别的卷再切回来，前面那个卷的扫到/没扫到明细都还在。 */
    scanVolumeBlocks() {
      const by = this.scanStatus && this.scanStatus.run && this.scanStatus.run.resultsByVolume
      if (!by || typeof by !== 'object') return []
      const cur = this.scanVolumeId === SO_DEFAULT ? '' : this.scanVolumeId
      return Object.keys(by).map((k) => {
        const r = by[k] || {}
        const failed = Array.isArray(r.failed) ? r.failed : []
        return {
          key: k,
          label: this.soVolumeLabel(r.volumeId || null),
          current: cur === k,
          scanned: Number(r.scanned) || 0,
          created: Number(r.created) || 0,
          updated: Number(r.updated) || 0,
          failedCount: failed.length || Number(r.failed) || 0,
          files: Array.isArray(r.files) ? r.files : [],
          failed,
          finishedAt: Number(r.finishedAt) || 0,
        }
      }).sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0) || b.finishedAt - a.finishedAt)
    },
    /**
     * 搬完结果徽标：图标＋文字＋颜色三重，去掉颜色也读得懂。
     * 部分成功绝不画成单一绿色，必须指向「没成」那组与只重试。
     */
    resultBadge() {
      const s = this.mvStatus
      if (!s || (!s.running && !s.finishedAt)) return null
      if (s.running) return { icon: '⏳', text: '进行中', cls: 'running', hint: '正在搬，完成后这里给出结果' }
      if (s.cancelRequested) return { icon: '⏸', text: '已停', cls: 'stopped', hint: '已停止，剩下的没动' }
      const moved = Number(s.moved) || 0
      const fail = Number(s.failed) || 0
      if (fail === 0 && moved > 0) return { icon: '✅', text: '都搬好了', cls: 'ok', hint: '这次要搬的都搬好了' }
      if (fail > 0 && moved > 0) return { icon: '⚠️', text: '大部分搬好了，有几个没成', cls: 'partial', hint: '下面「没成」那组可以只重试这几条' }
      return { icon: '❌', text: '这次没搬成', cls: 'fail', hint: '看下面「没成」的原因' }
    },
    mirrorFailed() {
      const s = this.mvStatus
      return (s && Array.isArray(s.mirrorFailed)) ? s.mirrorFailed : []
    },
    /* I7：按 status 过滤后的候选（用户看到的就是要搬的）。 */
    pvShown() {
      if (this.pvFilter === 'all') return this.pvCandidates
      return (this.pvCandidates || []).filter((c) => c && c.status === this.pvFilter)
    },
    /* 勾选的条目 id 数组——预览与搬移共用，保证"看到的就是搬的"。 */
    mvIds() {
      return Object.keys(this.mvChecked || {}).filter((id) => this.mvChecked[id] === true)
    },
    scanRunning() { return !!(this.scanStatus && this.scanStatus.run && this.scanStatus.run.running) },
  },
  watch: {
    /* 用户在「迁移」里改了规则 → 回写同一份，保证「迁移前检查」报告与搬移一致。 */
    mvMigrationMode(v) {
      try { localStorage.setItem(KEEP_RULE_KEY, v === 'full' ? 'full' : 'incremental') } catch { /* 忽略 */ }
    },
    /* 切换「扫描卷」→ 立即回读该卷统计与清单，保持与「卷与水位」同源一致
     * （此前只在 load() 挂载时取默认卷，切到「存储」后仍显示 0 个 0 B / 清单 0 条）。 */
    async scanVolumeId() {
      const r = await vget(this.statusUrl(this.scanVolumeId))
      if (r.ok) this.scanStatus = r.data
      await this.loadEntries(0)
      if (this.scanRunning) this.pollScan()
    },
  },
  methods: {
    /* 保留规则唯一入口在②；兼容历史同源事件，避免外部触发时说法打架。 */
    onKeepRule(ev) {
      const v = ev && ev.detail
      if (v === 'full' || v === 'incremental') this.mvMigrationMode = v
    },
    /* ---------- 面板 A：文件清单（entries 分页） ---------- */
    async loadEntries(offset) {
      if (this.listBusy) return
      this.listBusy = true; this.listMsg = ''
      const vid = this.scanVolumeId === SO_DEFAULT ? '' : this.scanVolumeId
      const qs = 'volumeId=' + encodeURIComponent(vid)
        + '&limit=' + this.listLimit
        + '&offset=' + (Number.isFinite(offset) ? Math.max(0, offset) : 0)
      const r = await vget('/privhub/api/storeinfo/entries?' + qs)
      this.listBusy = false
      if (!r.ok) { this.listMsg = r.error || '读取清单失败'; soToast(this.listMsg, 'error'); return }
      this.listEntries = (r.data && r.data.entries) || []
      this.listTotal = (r.data && r.data.total) || 0
      this.listOffset = Number.isFinite(offset) ? Math.max(0, offset) : 0
    },
    prevEntries() { if (this.listOffset > 0) this.loadEntries(Math.max(0, this.listOffset - this.listLimit)) },
    nextEntries() {
      if (this.listOffset + this.listLimit < this.listTotal) this.loadEntries(this.listOffset + this.listLimit)
    },
    soVisibility(entry) {
      const v = entry && entry.access && entry.access.visibility
      if (v === 'personal') return '个人空间'
      if (v === 'restricted') return '受限'
      return '项目开放'
    },
    soSize(n) {
      const v = Number(n) || 0
      if (v < 1024) return v + ' B'
      if (v < 1048576) return (v / 1024).toFixed(1) + ' KB'
      if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB'
      return (v / 1073741824).toFixed(2) + ' GB'
    },
    soVolumeLabel(id) {
      if (!id) return '默认库根'
      const v = (this.volumes || []).find((x) => x.id === id)
      return v ? (v.label || v.root || id) : id
    },
    /* ---------- 取数 ---------- */
    async load() {
      this.loading = true; this.error = ''
      const [vols, st] = await Promise.all([
        vget('/privhub/api/volumes/list'),
        vget(this.statusUrl(this.scanVolumeId)),
      ])
      if (!vols.ok && !st.ok) {
        this.error = '读取存储状态失败：' + (vols.error || st.error)
          + (st.error && st.error.indexOf('403') >= 0 ? '（仅系统管理员可用）' : '')
        this.loading = false
        return
      }
      if (vols.ok) this.volumes = (vols.data && vols.data.volumes) || []
      if (st.ok) this.scanStatus = st.data
      this.loading = false
      if (this.scanRunning) this.pollScan()
      /* ARCH-20261130-01 §3.7a 规则一（状态恢复成对出现）：面板 A 扫描已有恢复，
       * 面板 B 搬移必须有等价逻辑 —— 否则搬移进行中刷新/切页再回来，mvStatus 恒 null、
       * mvRunning 恒 false，UI 显示「空闲」且进度丢失。这里与 scan 恢复并列回读一次。 */
      await this.restoreMove()
      /* 蓝图 3-C §8.1：预对齐是新轮询任务，面板加载时一并回读状态并恢复轮询。 */
      await this.restorePrealign()
    },
    /* 页面加载时的搬移状态恢复（与 pollScan 恢复成对）。 */
    async restoreMove() {
      const r = await vget('/privhub/api/storeops/move-status')
      if (!r.ok) return
      this.mvStatus = r.data
      if (this.mvStatus && this.mvStatus.running) {
        /* 后台任务仍在跑：恢复轮询，让进度继续更新（≤1s 内看到 done/target）。 */
        this.pollMove()
      } else {
        /* 没有在跑的任务：清掉可能残留的忙碌标志，避免按钮永久禁用。 */
        this.buildBusy = false
        this.mvBusy = false
      }
    },
    statusUrl(id) {
      const v = id === SO_DEFAULT ? '' : id
      return '/privhub/api/storeinfo/status?volumeId=' + encodeURIComponent(v)
    },
    /* ---------- 面板 A：扫描登记（202 + 轮询） ---------- */
    async startScan() {
      if (this.scanBusy || this.scanRunning) return
      const okGo = await this.soConfirm({
        title: '扫描登记「' + this.scanVolumeLabel + '」',
        message: '将递归扫描该卷上实际存在的全部文件（含个人空间条目）并登记进主索引。\n'
          + '已有池内条目不会被翻回；个人空间条目仅本页（超管）可见。',
        confirmText: '开始扫描',
      })
      if (!okGo) return
      this.scanBusy = true; this.scanMsg = ''
      const vid = this.scanVolumeId === SO_DEFAULT ? '' : this.scanVolumeId
      const r = await vsend('/privhub/api/storeinfo/scan', { volumeId: vid })
      if (!r.ok) {
        this.scanBusy = false
        this.scanMsg = '扫描登记未启动：' + (r.error || '启动扫描失败')
        soToast(this.scanMsg, 'error')
        return
      }
      /* 点击后 1 秒内即进入进行中态并显示常驻进度区，不只弹 toast。 */
      if (this.scanStatus && this.scanStatus.run) this.scanStatus.run.running = true
      soToast('正在扫描归库（后台执行）')
      this.pollScan()
    },
    pollScan() {
      this.stopScanPoll()
      this._scanTimer = setInterval(async () => {
        const r = await vget(this.statusUrl(this.scanVolumeId))
        if (!r.ok) return
        this.scanStatus = r.data
        if (!(r.data.run && r.data.run.running)) {
          this.stopScanPoll()
          this.scanBusy = false
          const res = r.data.run && r.data.run.lastResult
          const err = r.data.run && r.data.run.lastError
          if (err) soToast('扫描异常中止：' + err, 'error')
          else if (res) soToast('扫描完成：新建 ' + res.created + '，更新 ' + res.updated + (res.failed ? '，失败 ' + res.failed : ''))
        }
      }, 250)
    },
    stopScanPoll() { if (this._scanTimer) { clearInterval(this._scanTimer); this._scanTimer = null } },
    async cancelScan() {
      const r = await vsend('/privhub/api/storeinfo/cancel', {})
      if (!r.ok) { soToast(r.error || '取消失败', 'error'); return }
      soToast('已请求停止扫描，已完成的文件不回滚，未开始的文件不再扫', 'warn')
    },
    /* ---------- 旧一键入口（W-SCAN-FE-01 / I9：职责已拆开） ----------
     * 旧版「一键扫描+建库+搬移」（连做两步：扫描后自动 keep 搬全库）已废弃。
     * 后端 scan+build 现只做扫描登记、随后停止，不再自动搬移（N8）。
     * 本入口保留仅为兼容既有直调习惯，文案已改为「先扫描登记、再单独发起搬移」。 */
    async startScanBuild() {
      if (this.buildBusy || this.mvRunning) return
      const okGo = await this.soConfirm({
        title: '扫描登记（旧一键入口）「' + this.scanVolumeLabel + '」',
        message: '先扫描登记、再单独发起搬移：\n'
          + '· 本入口现在只扫描登记该卷全部文件（含个人空间），扫描完成后即停止，不会自动搬移。\n'
          + '· 旧版「连做两步、扫描后自动搬全库」的语义已废弃。\n'
          + '· 要搬移请到下方「物理搬移」面板点「预览候选」、勾选条目后单独发起。',
        confirmText: '开始扫描登记',
      })
      if (!okGo) return
      this.buildBusy = true; this.scanMsg = ''
      const vid = this.scanVolumeId === SO_DEFAULT ? '' : this.scanVolumeId
      const r = await vsend('/privhub/api/storeops/scan+build', { volumeId: vid })
      if (!r.ok) {
        this.buildBusy = false
        this.scanMsg = '扫描登记未启动：' + (r.error || '启动失败')
        soToast(this.scanMsg, 'error')
        return
      }
      soToast('扫描登记已启动（不会自动搬移；要搬移请在「物理搬移」单独发起）')
      this.pollScan()
    },
    /* ②迁移前置自动预对齐：回读异步只读预览状态与清单，供面板核对后确认（不静默改索引）。 */
    async syncPrealignFromPreflight(gate) {
      if (!gate) return
      const qs = gate.jobId ? '?jobId=' + encodeURIComponent(gate.jobId) : ''
      const r = await vget('/privhub/api/storeops/prealign-status' + qs)
      if (!r.ok) return
      this.paStatus = r.data
      if (r.data && r.data.preview) this.paPreview = r.data.preview
      if (r.data && r.data.running) this.pollPrealign(r.data.jobId)
    },
    /* ---------- 面板 B：候选预览（move-preview，只读） ---------- */
    /* I7：调 move-preview 的 ids = 当前勾选条目；project 作辅助过滤。
     * 返回 9 字段候选明细，表格展示，按 status 过滤。不启动搬移、不删字节。 */
    async previewCandidates() {
      if (this.pvBusy) return
      /* ids = 当前勾选条目（若已勾选则只预览这些）；未勾选时按 project 预览该项目全部候选。
       * 后端 ids 为空即走 project 过滤候选（与旧语义一致），前端不改后端。 */
      const ids = this.mvIds
      this.pvBusy = true; this.pvMsg = ''
      let qs = ''
      if (ids.length) qs += 'ids=' + encodeURIComponent(ids.join(','))
      if (this.mvProject) qs += (qs ? '&' : '') + 'project=' + encodeURIComponent(this.mvProject)
      if (this.mvIncludePersonal) qs += (qs ? '&' : '') + 'includePersonal=1'
      qs += (qs ? '&' : '') + 'migrationMode=' + encodeURIComponent(this.mvMigrationMode)
      qs += (qs ? '&' : '') + 'targetVolumeId=' + encodeURIComponent(this.mvTargetId === SO_DEFAULT ? '' : this.mvTargetId)
      const r = await vget('/privhub/api/storeops/move-preview?' + qs)
      this.pvBusy = false
      if (!r.ok) { this.pvMsg = r.error || '读取候选失败'; soToast(this.pvMsg, 'error'); return }
      const d = r.data || {}
      this.pvCandidates = Array.isArray(d.candidates) ? d.candidates : []
      this.pvExcluded = d.excludedCounts && typeof d.excludedCounts === 'object' ? d.excludedCounts : null
      this.pvCount = Number(d.candidateCount) || this.pvCandidates.length
      /* 蓝图 bp-3C §6.9：move-preview 自动触发目标卷 .pool 只读预对齐，回读其状态与清单。 */
      this.mvPrealignGate = d.prealign || null
      await this.syncPrealignFromPreflight(d.prealign)
      /* 查重预检（蓝图 §4.5 / 3A 口径）：服务端给出「索引内已存在副本数」，只查索引、未扫 .pool。 */
      this.pvDedupSkip = Number(d.dedupSkip) || 0
      this.pvMsg = '候选 ' + this.pvCount + ' 条'
        + (this.pvDedupSkip > 0 ? '（将跳过 ' + this.pvDedupSkip + ' 份：索引内已存在副本，未扫目标卷 .pool）' : '')
        + (ids.length ? '（按已勾选 ' + ids.length + ' 条预览）' : '（按项目预览全部；请勾选要搬的条目）')
        + (this.pvCount === 0
          ? '——0 条可搬候选：文件多半还在老布局、尚未登记入池，请先到上面「① 先扫一遍」做老库扫描登记，'
            + '再回来「预览候选」勾选并「搬运解密入池」，之后再做卷内搬迁'
          : '——下面表格就是可搬明细，勾选后「开始搬移」只搬勾选的')
    },
    /* 勾选只能来自预览候选集合：保证"看到的就是搬的"。 */
    toggleCandidate(id) {
      const next = Object.assign({}, this.mvChecked || {})
      if (next[id] === true) delete next[id]
      else next[id] = true
      this.mvChecked = next
    },
    selectAllMovable() {
      const next = Object.assign({}, this.mvChecked || {})
      for (const c of this.pvCandidates) if (c && c.status === 'movable') next[c.id] = true
      this.mvChecked = next
    },
    clearChecked() { this.mvChecked = {} },
    candStatusLabel(s) {
      return s === 'movable' ? '可搬移' : s === 'dangling' ? '悬空（对账）' : s === 'orphan-failure' ? '孤儿失败' : (s || '未知')
    },
    candViaLabel(v) {
      return v === 'resolvePhysical' ? '权威定位' : v === 'physicalPath-snapshot' ? '路径快照'
        : v === 'pool-scan' ? '卷池扫描' : (v || '—')
    },
    phaseLabel(s) {
      return s === 'phase-one' ? '阶段一·真实搬移' : s === 'phase-two' ? '阶段二·库内改写'
        : s === 'phase-three' ? '阶段三·收尾' : (s || '—')
    },
    /* ---------- 面板 B：物理搬移 ---------- */
    /* B-03 映射单点：SO_DEFAULT→null（后端归一 null/'' 均默认库根），其余原样。 */
    toApiVolumeId(v) { return v === SO_DEFAULT ? null : v },
    async startMove() {
      if (this.mvBusy || this.mvRunning) return
      /* W-SCAN-FE-01 / I7：前端始终传 ids（勾选的条目 id 数组），只搬指定条目。
       * ids 只能来自预览候选集合 → "看到的就是搬的"；不传 ids 的旧语义由后端兼容层保证，前端不改。 */
      const ids = this.mvIds
      if (!ids.length) {
        this.mvMsg = '未选择要搬移的条目：请先在面板 B 点「预览候选」并勾选条目'
        soToast(this.mvMsg, 'warn')
        return
      }
      /* ---- B-03 提交前一致性预检（组包后、vsend 前；不一致绝不发请求） ----
       * 意图 = mvTargetId；实发 = apiTarget；显示 = mvTargetLabel（同源反查）。
       * 任何漂移都阻断，绝不静默降级为默认库根。 */
      const apiTarget = this.toApiVolumeId(this.mvTargetId)
      const shownLabel = this.mvTargetLabel
      const expectedLabel = this.mvTargetId === SO_DEFAULT ? '默认库根' : (this.volumesAll.find((x) => x.id === this.mvTargetId) || {}).label
      const precheckFail = (reason) => {
        this.mvMismatch = '目标卷选择异常：' + reason + '，已取消搬移，请重新选择目标卷'
        this.mvMsg = ''
        soToast(this.mvMismatch, 'error')
      }
      // 1) 映射自洽（防未来改动 toApiVolumeId 时漂移）
      if (apiTarget !== (this.mvTargetId === SO_DEFAULT ? null : this.mvTargetId)) {
        precheckFail('界面意图与请求参数映射不一致')
        return
      }
      // 2) 非默认目标必须是真实存在且启用的卷
      if (this.mvTargetId !== SO_DEFAULT) {
        const inEnabled = (this.volumesAll || []).find((x) => x.id === this.mvTargetId)
        if (!this.mvTargetId || !inEnabled) { precheckFail('所选目标卷不存在或已停用'); return }
      }
      // 3) 显示与意图同源（回显 label 必须等于 volumesAll 反查结果）
      if (shownLabel !== expectedLabel) { precheckFail('界面显示与目标卷不一致'); return }
      /* 预检通过：冻结意图（startMove 瞬间的 apiTarget），供 pollMove 核对，不随运行中下拉变化。 */
      this.mvIntentTarget = apiTarget
      this.mvMismatch = ''

      const targetText = this.mvTargetId === SO_DEFAULT ? '默认库根（就地）' : shownLabel
      const modeText = this.mvMode === 'decrypt' ? '解密成明文' : '保持不变'
      const okGo = await this.soConfirm({
        title: '开始物理搬移 → ' + targetText,
        message: '· 范围：仅勾选的 ' + ids.length + ' 条候选（先扫描登记、再单独发起搬移）'
          + (this.mvIncludePersonal ? '，含个人空间' : '，不含个人空间') + '\n'
          + '· 保留规则：' + this.migrationModeHint + '\n'
           + '· 保留哪个卷：' + this.keepVolumeText + '\n'
           + '· 形态：' + modeText + '\n'
          + '· ' + (this.mvDeleteSource ? '搬完删除源文件（真正的移动）' : '源文件保留（可回退）') + '\n'
          + (this.mvTargetId !== SO_DEFAULT
            ? '· ' + (this.mvSetDefault ? '搬完把默认写入卷切到目标卷（旧文件不跟过去，新上传落新盘）' : '不切换默认写入卷') + '\n'
            : '') + '\n低并发后台执行，可随时停止；已完成的不会重搬。',
        confirmText: '开始搬移',
      })
      if (!okGo) return
      this.mvBusy = true; this.mvMsg = ''
      const r = await vsend('/privhub/api/storeops/move', {
        ids,                       // 前端始终传 ids：只搬勾选条目
        targetVolumeId: this.mvTargetId === SO_DEFAULT ? null : apiTarget, // B-03 哨兵映射（apiTarget 已通过 toApiVolumeId 预检冻结）
        migrationMode: this.mvMigrationMode,
        mode: this.mvMode,
        project: this.mvProject || undefined,
        includePersonal: this.mvIncludePersonal,
        deleteSource: this.mvDeleteSource,
        setDefault: this.mvTargetId !== SO_DEFAULT ? this.mvSetDefault : false,
        /* 低并发可停止（联合测试 F2）：前端显式给每文件 300ms 间隔，
         * 让 0.3–0.5s 内点「停止」有真实中断窗口，未开始的文件不产生字节动作。 */
        gapMs: 300,
      })
      if (!r.ok) { this.mvBusy = false; soToast(r.error || '启动搬移失败', 'error'); return }
      /* 蓝图 bp-3C §6.9 硬门禁：迁移前自动扫目标库未完成或有未确认命中，先核对只读清单再确认改指向。 */
      if (r.data && r.data.prealignRequired) {
        this.mvBusy = false
        this.mvPrealignGate = r.data
        this.mvMsg = r.data.prealignNote || '迁移前已自动扫描目标卷 .pool，请先核对只读清单并确认改指向'
        soToast(this.mvMsg, 'warn')
        await this.restorePrealign()
        return
      }
      /* 后端没东西可搬时 started=false（200），如实反馈。 */
      if (r.data && r.data.started === false) {
        this.mvBusy = false
        this.mvMsg = r.data.message || '没有可搬移的条目'
        soToast(this.mvMsg, 'warn')
        await this.refreshMove()
        return
      }
      this.mvMsg = '已启动：' + (r.data && r.data.queued != null ? r.data.queued + ' 个条目' : '') + ' → ' + targetText + '（' + modeText + '）'
      soToast('物理搬移已启动')
      this.refreshMove()
      this.pollMove()
    },
    async refreshMove() {
      const r = await vget('/privhub/api/storeops/move-status')
      if (r.ok) this.mvStatus = r.data
    },
    /* B-06 结果核对：用启动瞬间冻结的 mvIntentTarget 比对服务端回显，不重读当前下拉。 */
    checkMoveIntent(s) {
      // 只在已启动一次搬移后核对（mvIntentTarget===undefined 表示历史/旧一键入口未经本预检，跳过避免误报）
      if (this.mvIntentTarget === undefined) return true
      // 服务端 intentMatch 为硬契约；缺省时回退到本地 frozen === 实际目标（兼容旧后端）
      const actual = s.targetVolumeId === undefined ? undefined : (s.targetVolumeId || null)
      const match = (typeof s.intentMatch === 'boolean') ? s.intentMatch : (actual === this.mvIntentTarget)
      if (!match || actual !== this.mvIntentTarget) {
        const chosen = this.mvIntentTarget === null ? '默认库根（就地）' : this.soVolumeLabel(this.mvIntentTarget)
        const real = s.targetLabel || (actual === null ? '默认库根（就地）' : (actual || '未知'))
        this.mvMismatch = '搬移异常：实际落点与所选目标不符（所选 ' + chosen + ' / 实际 ' + real + '），文件未搬到所选卷，请核对位置'
        return false
      }
      return true
    },
    /* B-06 完成文案：来自服务端回显字段，不用本地 targetText。 */
    moveResultText(s) {
      const nums = '成功 ' + (s.moved || 0) + '，跳过 ' + (s.skipped || 0) + '，失败 ' + (s.failed || 0)
      if (s.targetVolumeId === null || s.targetVolumeId === undefined || s.targetVolumeId === '') {
        return '搬移完成 → 默认库根（就地，未换盘）：' + nums
      }
      return '搬移完成 → ' + (s.targetLabel || this.soVolumeLabel(s.targetVolumeId))
        + (s.targetRoot ? '（' + s.targetRoot + '）' : '') + '：' + nums
    },
    pollMove() {
      this.stopMovePoll()
      this._mvTimer = setInterval(async () => {
        const r = await vget('/privhub/api/storeops/move-status')
        if (!r.ok) {
          /* ARCH-20261130-01 §3.7a 规则二（轮询容错分级）：
           *   401 会话过期 → 立即停 timer 并提示重新登录（不许每秒空转）；
           *   其它错误（网络抖动等）→ 保留 timer 下轮重试。
           * 全局 api() 遇 401 会 logout()（清 AUTH.user）并 toast，这里以
           * AUTH.user 为空或错误文案「未登录」作为 401 判定（api 只回 body 不回 status）。 */
          const auth = window.PrivHub && window.PrivHub.AUTH
          const sessionGone = !!(auth && !auth.user)
            || (r.error && String(r.error).indexOf('未登录') >= 0)
          if (sessionGone) {
            this.stopMovePoll()
            this.mvBusy = false
            this.buildBusy = false
            soToast('登录已过期，请重新登录后查看搬移进度', 'warn')
          }
          return
        }
        this.mvStatus = r.data
        const s = r.data
        // 每次轮询都核对；不一致立即红色常驻告警，并且绝不把"成功 N"当结论
        const consistent = this.checkMoveIntent(s)
        if (!consistent) soToast(this.mvMismatch, 'error')
        if (!s.running) {
          this.stopMovePoll()
          this.buildBusy = false
          this.mvBusy = false
          if (s.lastError) { soToast('搬移异常/部分失败：' + s.lastError, 'error'); return }
          if (!consistent) return // 已发红色告警，禁止只报"成功 N"
          const text = this.moveResultText(s)
          this.mvMsg = text
          soToast(text)
        }
      }, 250)
    },
    stopMovePoll() { if (this._mvTimer) { clearInterval(this._mvTimer); this._mvTimer = null } },
    /* ---------- 面板 C：目标盘预对齐（只读预览 → 确认后只改索引） ---------- */
    paApiTarget() { return this.paTargetId === SO_DEFAULT ? null : this.paTargetId },
    /* 选 32B 老密钥文件：浏览器只把原始字节以 b64: 传给后端，不记录明文、不落 localStorage。 */
    async onPaKeyFile(e) {
      const f = e && e.target && e.target.files && e.target.files[0]
      this.paKeyErr = ''
      if (!f) { this.paKeyFile = ''; this.paKeyFileName = ''; return }
      try {
        const buf = await f.arrayBuffer()
        if (buf.byteLength !== 32) throw new Error('老密钥文件必须是 32 字节（实为 ' + buf.byteLength + ' 字节）')
        const bytes = new Uint8Array(buf)
        let bin = ''
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
        this.paKeyFile = 'b64:' + btoa(bin)
        this.paKeyFileName = f.name
      } catch (err) {
        this.paKeyFile = ''; this.paKeyFileName = ''
        this.paKeyErr = (err && err.message) || '读取老密钥文件失败'
        soToast(this.paKeyErr, 'error')
      }
    },
    async previewPrealign() {
      if (this.paBusy || this.paRunning) return
      this.paBusy = true; this.paMsg = ''
      /* 蓝图 bp-3C §6.9：预览一律异步受理（202），禁止单请求同步扫完整卷超时。 */
      const r = await vsend('/privhub/api/storeops/prealign', {
        targetVolumeId: this.paApiTarget(),
        project: (this.paProject || '').trim() || undefined,
        oldKey: this.paOldKey,
        confirm: false,
        ...(this.mvPrealignGate ? { trigger: 'migration-preflight' } : {}),
      })
      this.paBusy = false
      if (!r.ok || !r.data.started) { this.paMsg = (r.data && r.data.error) || r.error || '预览未启动'; soToast(this.paMsg, 'error'); return }
      this.paStatus = {
        running: true, phase: 'preview', jobId: r.data.jobId,
        scanned: Number(r.data.scanned) || 0,
        scanTotal: Number(r.data.scanTotal) || 0,
        etaMs: Number.isFinite(r.data.etaMs) ? r.data.etaMs : null,
        unmatchedPoolCount: 0, unmatchedLegacyCount: 0,
        unmatchedPoolRecent: [], unmatchedLegacyRecent: [],
      }
      this.paMsg = r.data.duplicateSuppressed ? '已有预对齐任务在跑，已挂接原任务（不重复建任务）' : '只读预览已异步启动，正在逐文件只读扫盘…'
      this.pollPrealign(r.data.jobId)
    },
    async startPrealign() {
      if (this.paBusy || this.paRunning) return
      if (!this.paPreview) { soToast('请先出只读预览清单', 'warn'); return }
      const m = (this.paPreview.matches || []).length
      if (!m) { soToast('没有一对一命中项，不需要桥接', 'warn'); return }
      const okGo = await this.soConfirm({
        title: '确认目标盘预对齐',
        message: '将按「明文 sha256 + 扩展名 + 一对一」把 ' + m + ' 条老库条目改指向目标卷 .pool 里的字节，'
          + '并摘除对应新库重复索引条目。\n\n只改索引、不删任何字节：老库源文件、.pool 目标字节均不动；'
          + '全部改动先写索引变更流水，可审计重建。歧义与未匹配项不自动处理。',
        confirmText: '确认改指向',
      })
      if (!okGo) return
      this.paBusy = true
      const fromGate = !!(this.mvPrealignGate && (this.mvPrealignGate.prealignNeedsConfirm || this.mvPrealignGate.needsConfirm))
      const r = await vsend('/privhub/api/storeops/prealign', {
        targetVolumeId: this.paApiTarget(),
        project: (this.paProject || '').trim() || undefined,
        oldKey: this.paOldKey,
        confirm: true,
        ...(fromGate ? { trigger: 'migration-preflight' } : {}),
      })
      this.paBusy = false
      if (!r.ok || !r.data.started) { soToast((r.data && r.data.error) || r.error || '预对齐未能启动', 'error'); return }
      this.paMsg = r.data.duplicateSuppressed ? '已有预对齐任务在跑，已挂接原任务（不重复建任务）' : '预对齐已开始（只改索引）；进度见下方'
      soToast('预对齐已开始')
      this.pollPrealign(r.data.jobId)
    },
    async restorePrealign() {
      const r = await vget('/privhub/api/storeops/prealign-status')
      if (!r.ok) return
      this.paStatus = r.data
      if (this.paStatus && this.paStatus.trigger === 'migration-preflight') {
        this.mvPrealignGate = {
          prealignScanning: !!this.paStatus.running,
          scanning: !!this.paStatus.running,
          prealignNeedsConfirm: !!(this.paStatus.preview && (this.paStatus.preview.matches || []).length),
          needsConfirm: !!(this.paStatus.preview && (this.paStatus.preview.matches || []).length),
          prealignMatches: this.paStatus.preview ? (this.paStatus.preview.matches || []).length : 0,
          jobId: this.paStatus.jobId,
        }
      }
      if (this.paStatus && this.paStatus.running) {
        /* 蓝图 §8.1：刷新/切页回来恢复轮询，不显示「空闲」。 */
        this.pollPrealign(this.paStatus.jobId)
      } else {
        this.paBusy = false
        if (this.paStatus && this.paStatus.preview) this.paPreview = this.paStatus.preview
      }
    },
    pollPrealign(jobId) {
      this.stopPrealignPoll()
      const qs = jobId ? '?jobId=' + encodeURIComponent(jobId) : ''
      this._paTimer = setInterval(async () => {
        const r = await vget('/privhub/api/storeops/prealign-status' + qs)
        if (!r.ok) {
          /* 蓝图 8.1：会话过期走全局退登录；其它网络错误降频不空转雪崩。 */
          if (String(r.error || '').indexOf('401') >= 0) {
            this.stopPrealignPoll()
            soToast('登录已过期，请重新登录', 'error')
          }
          return
        }
        const d = r.data || {}
        this.paStatus = d
        if (!d.running) {
          this.stopPrealignPoll()
          this.paBusy = false
          if (d.preview) {
            const p = d.preview
            this.paPreview = p
            this.paMsg = '只读预览完成（已扫 ' + (d.scanned || 0) + '/' + (d.scanTotal || 0) + '，' + this.paEtaText + '）：可桥接 '
              + (p.matches || []).length
              + '，歧义 ' + (p.ambiguous || []).length
              + '，未匹配池文件 ' + (p.unmatchedPool || []).length
              + '，未匹配老库条目 ' + (p.unmatchedLegacy || []).length
            if (p.keyWarning) soToast(p.keyWarning, 'warn')
          } else if (d.lastResult) {
            const res = d.lastResult
            const text = '预对齐完成：桥接 ' + res.bridged + '，摘除重复索引 ' + res.droppedIndex
              + '，跳过 ' + res.skipped + '，失败 ' + res.failed
              + '；歧义 ' + res.ambiguous + '，未匹配（池 ' + res.unmatchedPool + ' / 老库 ' + res.unmatchedLegacy + '）'
            this.paMsg = text
            soToast(text, res.failed ? 'warn' : 'success')
            /* 执行完毕刷新预览（同样走异步轮询）。 */
            this.previewPrealign()
          } else if (d.lastError) soToast('预对齐异常：' + d.lastError, 'error')
        }
      }, 150)
    },
    stopPrealignPoll() { if (this._paTimer) { clearInterval(this._paTimer); this._paTimer = null } },
    async cancelMove() {
      const r = await vsend('/privhub/api/storeops/move-cancel', {})
      if (!r.ok) { soToast(r.error || '取消失败', 'error'); return }
      soToast('已请求停止，已完成的文件不回滚，未开始的文件不再搬', 'warn')
    },
    /* 只重试「没成」的那几条：ids 只取 failedRecent，已成功的绝不重复搬。
     * 目标卷/形态沿用上次结果（不重读用户可能改过的当前下拉）；失败项按全量真重搬，
     * 不再走查重跳过，否则会「重试了却什么都没做」。 */
    async retryFailed() {
      const ids = (this.failedRecent || []).map((f) => f && f.id).filter(Boolean)
      if (!ids.length) { soToast('没有可重试的失败项', 'warn'); return }
      const yes = await this.soConfirm({
        title: '只重试没搬成的',
        message: '只重试这 ' + ids.length + ' 个没搬成的文件，已经搬好的不会重复搬。目标盘和形态沿用上次。',
        confirmText: '只重试这几条',
      })
      if (!yes || this.mvRunning) return
      const s = this.mvStatus || {}
      const target = s.targetVolumeId === undefined ? this.toApiVolumeId(this.mvTargetId) : (s.targetVolumeId || null)
      this.mvBusy = true
      const r = await vsend('/privhub/api/storeops/move', {
        ids,
        targetVolumeId: target,
        migrationMode: 'full',
        mode: s.mode || this.mvMode,
        includePersonal: true,
        deleteSource: this.mvDeleteSource,
        setDefault: false,
      })
      this.mvBusy = false
      if (!r.ok || !(r.data && r.data.started)) {
        soToast((r.data && r.data.message) || r.error || '重试未能启动', 'error')
        return
      }
      this.mvMsg = '已只重试 ' + ids.length + ' 个没搬成的文件（已成功的不动）'
      soToast(this.mvMsg)
      this.refreshMove()
      this.pollMove()
    },
    /** 导出本次搬移凭证（纯前端 Blob，不新增接口）：系统动过哪些文件可回看核对。 */
    exportResult() {
      const s = this.mvStatus || {}
      const rows = [['类别', '文件', '项目', '原来在哪', '搬到哪', '大小(字节)', '原因/形态', '耗时(ms)']]
      for (const m of this.movedRecent) {
        rows.push(['成功', m.virtualPath || '', m.project || '', m.sourcePath || '', m.targetPath || '', m.size || 0, m.encryptedTo || '', m.ms || 0])
      }
      for (const k of this.skippedRecent) {
        rows.push(['跳过', k.virtualPath || '', k.project || '', k.sourcePath || '', k.targetPath || '', '', k.reason || '', ''])
      }
      for (const f of this.failedRecent) {
        rows.push(['没成', f.sourcePath || f.path || '', '', f.sourcePath || '', '', '', f.reason || f.error || '', ''])
      }
      const csv = '\ufeff' + rows.map((r) => r.map((c) => '"' + String(c == null ? '' : c).replace(/"/g, '""') + '"').join(',')).join('\r\n')
      try {
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
        const a = document.createElement('a')
        a.href = url
        a.download = '搬移结果凭证-' + (s.jobId || new Date().toISOString().slice(0, 10)) + '.csv'
        document.body.appendChild(a)
        a.click()
        a.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 0)
        soToast('凭证已导出（浏览器下载）')
      } catch (e) {
        soToast('导出失败：' + ((e && e.message) || '未知错误'), 'error')
      }
    },
    /* ---------- 本地确认框（Promise 式；不跨插件借用 admin-console 的） ---------- */
    soConfirm(opts) {
      return new Promise((resolve) => {
        this.mvConfirm = {
          title: (opts && opts.title) || '确认操作',
          message: (opts && opts.message) || '',
          confirmText: (opts && opts.confirmText) || '确 定',
          resolve,
        }
      })
    },
    soConfirmDone(yes) {
      const c = this.mvConfirm
      this.mvConfirm = null
      if (c && c.resolve) c.resolve(yes === true)
    },
    fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      if (isNaN(d.getTime())) return '—'
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    },
  },
  mounted() {
    /* 二次权限拦截：入口已被 capFeature=admin.storage 过滤，这里兜住直达 hash。 */
    try {
      if (window.PrivHub && typeof window.PrivHub.isSystemAdmin === 'function') this.canUse = window.PrivHub.isSystemAdmin()
      else {
        const u = window.PrivHub && window.PrivHub.AUTH && window.PrivHub.AUTH.user
        this.canUse = !!u && u.role === 'system_admin'
      }
    } catch { this.canUse = false }
    /* 进页面时对齐体检报告里已选好的保留规则（同一事实来源）。 */
    this.mvMigrationMode = readKeepRule()
    try { window.addEventListener('privhub:keep-rule', this.onKeepRule) } catch { /* 忽略 */ }
    if (this.canUse) void this.load()
    else this.loading = false
  },
  beforeUnmount() {
    this.stopScanPoll(); this.stopMovePoll(); this.stopPrealignPoll()
    try { window.removeEventListener('privhub:keep-rule', this.onKeepRule) } catch { /* 忽略 */ }
  },
  template: `
    <div class="so-wrap">
      <!-- 非超管：整页隐藏（入口 capFeature 过滤之外的第二道拦截） -->
      <div v-if="!canUse" class="ad-section-card">
        <div class="ad-section-card-head">
          <span class="ad-section-card-title">🧬 存储运维（超管）</span>
        </div>
        <div class="ad-warn-block" style="margin-top:6px;line-height:1.7">
          仅系统管理员可用。本页负责全库扫描登记与物理搬移（含个人空间），普通管理员与管理员无权访问。
        </div>
      </div>

      <template v-else>
        <div v-if="loading" class="ad-dim">加载中…</div>
        <div v-else-if="error" class="ad-warn-block">{{ error }}</div>

        <template v-else>
          <!-- 三分区顺序条（bp-fe §3.13.1 一、二）：一眼看依赖，③是②的前置硬门禁 -->
          <div class="ad-hint-block" style="margin-bottom:12px;line-height:1.8" data-role="migrate-order-bar">
            <strong>迁移顺序：</strong>① 常规扫描归库（可选，数活动文件、只改索引） →
            <strong>③ 迁移前目标盘预对齐（② 的前置硬门禁，必经）</strong> →
            ② 迁移搬移（从唯一可搬清单里勾选要搬的文件）。
            <details class="so-details" style="display:inline"><summary class="so-inline-sum">技术详情</summary>
              <div style="line-height:1.7;margin-top:6px">①排除 <code>.pool</code> 与 <code>.trash</code>，认领不了手工搬入 <code>.pool</code> 的文件，也不能代替③的前置盘扫；②的「查重预检」只查索引、不扫 <code>.pool</code>，不能代替③。三区均限系统管理员，个人空间不参与③与哈希去重。</div>
            </details>
          </div>

          <!-- ═══ 面板 A：① 常规扫描归库 ═══ -->
          <div class="ad-section-card">
            <div class="ad-section-card-head">
              <span class="ad-section-card-title">① 常规扫描归库：把这块盘上的活动文件数一遍、登记进花名册</span>
              <span class="ad-chip" :class="scanRunning ? 'on' : 'off'">{{ scanRunning ? '正在扫描归库…' : '空闲' }}</span>
            </div>
            <div class="ad-dim" style="line-height:1.7;margin-bottom:10px">
              <strong>做什么：</strong>只改索引，一个字节都不搬，也不看 <code>.pool</code>。<br/>
              <strong>什么时候用：</strong>新盘或老布局刚接进来、界面里找不到文件时先跑一次。<br/>
              <strong>和另两区什么关系：</strong>按设计排除 <code>.pool</code> 和 <code>.trash</code>，认领不了手工搬进 <code>.pool</code> 的文件；扫完的活动文件清单不是②的可搬清单，也不能代替③的前置盘扫。
              <details class="so-details" style="display:inline"><summary class="so-inline-sum">技术详情</summary>
                <div style="line-height:1.7;margin-top:6px">仅常规建库登记扫描，排除 <code>.pool</code> / <code>.trash</code> 与符号链接，不加开关绕过；<code>.pool</code> 认领走 ③ 迁移前目标盘预对齐。</div>
              </details>
            </div>

            <div class="ad-field">
              <label class="ad-label" for="so-scan-volume">扫描卷</label>
              <select id="so-scan-volume" data-role="scan" class="ad-input" v-model="scanVolumeId" style="width:340px">
                <option v-for="v in volumesAll" :key="v.id" :value="v.id">
                  {{ v.label }}{{ v.root ? ' — ' + v.root : '' }}
                </option>
              </select>
            </div>

            <div class="ad-actions">
              <button class="ad-btn ad-btn-primary ad-btn-sm" :disabled="scanBusy || scanRunning || buildBusy || mvRunning" @click="startScan" data-role="scan-start">{{ scanBusy || scanRunning ? '正在扫描归库…' : '开始扫描归库' }}</button>
              <button class="ad-btn ad-btn-sm" v-if="scanRunning" @click="cancelScan">停止</button>
              <details class="so-details" style="display:inline"><summary class="so-inline-sum">这是什么 · 旧入口</summary>
                <div style="line-height:1.7;margin-top:6px">
                  旧入口「一键扫描+建库+搬移」现在只做扫描登记、不搬文件；原先说的「连做两步」已废弃。要搬文件请到下面的「② 迁移搬移」。
                  <button class="ad-btn ad-btn-sm" style="display:block;margin-top:6px" :disabled="scanBusy || scanRunning || buildBusy || mvRunning" @click="startScanBuild">仅重新扫描（不搬移文件）</button>
                </div>
              </details>
            </div>
            <div v-if="scanMsg" class="ad-warn-block" style="margin-top:8px;line-height:1.6" role="alert" data-role="scan-msg">{{ scanMsg }}</div>
            <!-- ①统一进度区七项（bp-fe §3.13.1 四）：点击后立即可见，F5 刷新自动恢复 -->
            <div v-if="scanRunning || (scanStatus && scanStatus.run && scanStatus.run.lastFinishedAt && scanStatus.run.phase === 'scanning')"
              class="ad-hint-block" style="margin-top:8px;line-height:1.7" data-role="scan-progress">
              <div><strong>正在数活动文件</strong> · 已扫 {{ scanStatus && scanStatus.run ? (scanStatus.run.scanned || 0) : 0 }} / {{ scanStatus && scanStatus.run ? (scanStatus.run.scanTotal || 0) : 0 }}
                · {{ scanProgressPct }}% · {{ scanEtaText }}</div>
              <div class="ad-progress-bar" style="height:6px;border-radius:3px;overflow:hidden;margin-top:6px">
                <div style="height:100%;background:var(--ad-primary, var(--admin-primary));" :style="{ width: scanProgressPct + '%' }"></div>
              </div>
              <div class="ad-dim" style="margin-top:4px">当前正在处理：<code>{{ scanCurrentFile }}</code></div>
              <div class="ad-dim">结果摘要：成功 {{ scanResultSummary.scanned }} · 新发现 {{ scanResultSummary.created }} · 有变化 {{ scanResultSummary.updated }} · 没成 {{ scanResultSummary.failed }} · 未匹配 —</div>
              <div class="ad-dim">按 F5 刷新或切到别的页再回来，进度会自动接着显示，不会重跑。</div>
            </div>
            <div class="ad-dim" style="margin-top:8px;line-height:1.6;color:var(--ad-primary)">
              扫完在下面看清单；要搬文件请到「② 迁移搬移」逐条勾选，搬前先过「③ 迁移前目标盘预对齐」门禁。
            </div>

            <div v-if="scanStatus" style="margin-top:12px" data-role="scan-result">
              <!-- 扫描结果：四个数字卡，每个数字旁 ? 只说人话；内部口径数字不进首屏。 -->
              <div class="so-cards">
                <div class="so-card">
                  <span class="so-card-n">{{ scanStatus.run && scanStatus.run.lastResult ? scanStatus.run.lastResult.scanned : (scanStatus.entries || 0) }}</span>
                  <span class="so-card-t">扫到 <span class="so-help" title="这次在这块盘上数到的文件数">?</span></span>
                </div>
                <div class="so-card">
                  <span class="so-card-n">{{ (scanStatus.run && scanStatus.run.lastResult) ? scanStatus.run.lastResult.created : 0 }}</span>
                  <span class="so-card-t">新发现 <span class="so-help" title="上次扫描后新登记的文件">?</span></span>
                </div>
                <div class="so-card">
                  <span class="so-card-n">{{ (scanStatus.run && scanStatus.run.lastResult) ? scanStatus.run.lastResult.updated : 0 }}</span>
                  <span class="so-card-t">有变化 <span class="so-help" title="这次登记时发现位置或信息变了的文件">?</span></span>
                </div>
                <div class="so-card">
                  <span class="so-card-n">{{ (scanStatus.run && scanStatus.run.lastResult && Array.isArray(scanStatus.run.lastResult.failed)) ? scanStatus.run.lastResult.failed.length : ((scanStatus.run && scanStatus.run.lastResult && scanStatus.run.lastResult.failed) || 0) }}</span>
                  <span class="so-card-t">没找到 <span class="so-help" title="扫描时没能登记上的文件">?</span></span>
                </div>
              </div>
              <div class="ad-dim" style="margin-top:6px">上次扫描：{{ fmtTime(scanStatus.run && scanStatus.run.lastFinishedAt) }}</div>
              <!-- issue#19：按卷独立块 + 逐文件「扫到 / 没扫到（含 sha256 有无）」明细；只读核对，不提供任何数据写按钮。 -->
              <div v-if="scanVolumeBlocks.length" style="margin-top:8px" data-role="scan-results-by-volume">
                <div class="ad-dim" style="margin-bottom:6px">各卷扫描结果（切到别的卷再切回来，之前扫过的卷不会丢）</div>
                <div v-for="b in scanVolumeBlocks" :key="b.key" class="ad-hint-block" style="margin-top:6px;line-height:1.7">
                  <div><strong>{{ b.label }}</strong><span v-if="b.current" class="ad-chip on" style="margin-left:6px">当前选择</span>
                    · 扫到 {{ b.scanned }} · 新发现 {{ b.created }} · 有变化 {{ b.updated }} · 没找到 {{ b.failedCount }}
                    · 扫描时间 {{ fmtTime(b.finishedAt) }}</div>
                  <details class="so-details" style="margin-top:6px" data-role="scan-file-details">
                    <summary>点开看逐文件明细（扫到 {{ b.files.length }} 条 / 没找到 {{ b.failedCount }} 条）</summary>
                    <div class="ad-dim" style="margin-top:6px">这里只显示核对结果，不会删改任何文件；盘上 <code>.pool</code> 里的文件不走常规扫描，请到下方「③ 目标盘预对齐」认领。</div>
                    <div v-if="b.files.length" style="margin-top:6px" data-role="scan-found-list">
                      <div><strong>✅ 扫到并登记（新发现 / 有变化）</strong></div>
                      <div class="so-table-wrap" style="margin-top:4px">
                        <table class="so-table">
                          <thead><tr><th>文件</th><th>项目</th><th>结果</th><th>内容指纹</th></tr></thead>
                          <tbody>
                            <tr v-for="(f, i) in b.files" :key="i">
                              <td class="so-td-path" :title="f.physicalPath">{{ f.virtualPath }}</td>
                              <td>{{ f.project || '—' }}</td>
                              <td>{{ f.kind === 'created' ? '新发现' : '有变化' }}</td>
                              <td :title="f.sha256 || ''">{{ f.sha256 ? (f.sha256.slice(0, 12) + '…（有指纹）') : '无指纹（未算 sha256）' }}</td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                      <div v-if="b.scanned > b.files.length" class="ad-dim">本次共扫到 {{ b.scanned }} 个文件，明细最多展示前 {{ b.files.length }} 条。</div>
                    </div>
                    <div v-if="b.failedCount" style="margin-top:8px" data-role="scan-missing-list">
                      <div><strong>❌ 没扫到 / 没登记上</strong></div>
                      <div class="so-table-wrap" style="margin-top:4px">
                        <table class="so-table">
                          <thead><tr><th>位置 / 文件</th><th>原因</th></tr></thead>
                          <tbody>
                            <tr v-for="(x, i) in b.failed" :key="i">
                              <td class="so-td-path" :title="x.path">{{ x.path }}</td>
                              <td>{{ x.error || '登记失败' }}</td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                    <div v-if="!b.files.length && !b.failedCount" class="ad-dim">这次没有扫到文件。</div>
                  </details>
                </div>
              </div>
              <div class="ad-hint-block" style="margin-top:6px;line-height:1.7" data-role="physical-stat">
                该卷盘上物理文件 <strong>{{ scanStatus.physicalFiles || 0 }}</strong> 个 · {{ soSize(scanStatus.physicalBytes || 0) }}
                （其中 <code>.pool</code> 物理文件 <strong>{{ scanStatus.poolFiles || 0 }}</strong> 个 · {{ soSize(scanStatus.poolBytes || 0) }}；
                索引条目 {{ scanStatus.entries || 0 }} 条）。
                盘上有 <code>.pool</code> 文件但索引为 0 时，请到下方「③ 目标盘预对齐」认领，只改索引不删字节。
              </div>
              <!-- 路径漂移 → 人话短标签 + ? 图标；N=0 明示都正常；数字可点开逐条。 -->
              <div class="so-drift" style="margin-top:8px">
                <span v-if="scanStatus.pathDrift > 0" class="ad-chip off">
                  地址需校正的文件 <strong>{{ scanStatus.pathDrift }}</strong> 个
                </span>
                <span v-else class="ad-chip on">地址都正常</span>
                <span class="so-help" :title="driftHelp" tabindex="0">?</span>
                <details class="so-details" style="margin-top:6px" v-if="scanStatus.pathDrift > 0" data-role="drift-details">
                  <summary>点开看这 {{ scanStatus.pathDrift }} 个文件</summary>
                  <div class="so-table-wrap" style="margin-top:6px">
                    <table class="so-table">
                      <thead><tr><th>文件</th><th>项目</th><th>原记位置</th><th>现在解析到</th></tr></thead>
                      <tbody>
                        <tr v-for="(d, i) in driftList" :key="i">
                          <td class="so-td-path" :title="d.virtualPath">{{ d.virtualPath }}</td>
                          <td>{{ d.project || '—' }}</td>
                          <td class="so-td-path" :title="d.recordedPath"><code>{{ d.recordedPath }}</code></td>
                          <td class="so-td-path" :title="d.resolvedPath"><code>{{ d.resolvedPath }}</code></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </details>
              </div>
              <div v-if="scanStatus.run && scanStatus.run.lastError" class="ad-warn-block" style="margin-top:6px">上次扫描异常：{{ scanStatus.run.lastError }}</div>
              <div v-if="!scanStatus.run || (!scanStatus.run.lastResult && !scanStatus.run.running)" class="ad-dim" style="margin-top:4px">
                还没有扫描结果：点「开始扫描」。
              </div>
              <!-- 文件清单 / 谁能看到列：分页只读清单。 -->
              <div class="so-list" style="margin-top:12px">
                <details class="so-details" style="margin-bottom:6px">
                  <summary>为什么上面的数字和下面的清单对不上？</summary>
                  <div style="line-height:1.7;margin-top:6px">上面的「扫到」只数文件；下面清单还会包含文件夹这一行，所以数量不同。再往下的「搬移候选」是另一件事：它列的是可以搬哪些文件。</div>
                </details>
                <div class="ad-dim" style="margin-bottom:6px">
                  文件清单（不含已删除/目录行；共 <strong>{{ listTotal }}</strong> 条
                  · 本页 {{ listEntries.length }} 条 · 第 {{ listTotal === 0 ? 0 : listOffset + 1 }}–{{ listOffset + listEntries.length }} 条）
                  <button class="ad-btn ad-btn-sm" style="margin-left:8px" :disabled="listBusy" @click="loadEntries(0)">刷新清单</button>
                </div>
                <div v-if="listMsg" class="ad-warn-block">{{ listMsg }}</div>
                <div v-else-if="!listEntries.length && !listBusy" class="ad-dim">清单为空：先「扫描登记」或点「刷新清单」。</div>
                <div v-else class="so-table-wrap">
                  <table class="so-table">
                    <thead>
                      <!-- 人话表头：原「开放对象」列改为「谁能看到」，原「形态」列改为「加密了吗」。 -->
                      <tr>
                        <th>文件</th><th>项目</th><th>类型</th><th>大小</th><th>所在盘</th>
                        <th>实际位置</th><th>谁能看到</th><th>加密了吗</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="e in listEntries" :key="e.id">
                        <td class="so-td-path" :title="e.virtualPath">
                          {{ e.virtualPath }}
                          <span v-if="e.personal" class="ad-chip on">个人空间</span>
                        </td>
                        <td>{{ e.project }}</td>
                        <td>{{ e.ext || '—' }}</td>
                        <td>{{ soSize(e.size) }}</td>
                        <td>{{ soVolumeLabel(e.volumeId) }}</td>
                        <td class="so-td-path" :title="e.physicalPath"><code>{{ e.physicalPath }}</code></td>
                        <td>
                          {{ soVisibility(e) }}
                          <span v-if="e.personal && e.access && e.access.owner"> · owner：{{ e.access.owner }}</span>
                        </td>
                        <td>{{ e.encrypted === true ? '密文' : e.encrypted === false ? '明文' : '未知' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div class="ad-actions" style="margin-top:8px">
                  <button class="ad-btn ad-btn-sm" :disabled="listBusy || listOffset <= 0" @click="prevEntries">上一页</button>
                  <span class="ad-dim">第 {{ listTotal === 0 ? 0 : (listOffset / listLimit) + 1 }} 页 / 共 {{ Math.ceil(listTotal / listLimit) || 1 }} 页（每页 {{ listLimit }} 条）</span>
                  <button class="ad-btn ad-btn-sm" :disabled="listBusy || listOffset + listLimit >= listTotal" @click="nextEntries">下一页</button>
                </div>
              </div>
            </div>
          </div>

          <!-- ═══ 面板 B：② 迁移搬移 ═══ -->
          <div class="ad-section-card">
            <div class="ad-section-card-head">
              <span class="ad-section-card-title">② 迁移搬移：列出可搬清单，勾选后搬到目标卷</span>
              <span class="ad-chip" :class="mvRunning ? 'on' : 'off'">{{ mvRunning ? mvPhase : '空闲' }}</span>
            </div>
            <div class="ad-dim" style="line-height:1.7;margin-bottom:10px">
              <strong>做什么：</strong>列出可搬文件清单，勾选后把选中的文件搬到目标卷，可顺带解密成明文；只搬勾中的，不搬全库。<br/>
              <strong>什么时候用：</strong>①已登记、③前置门禁已通过，准备真正搬文件时。<br/>
              <strong>和另两区什么关系：</strong>这里的「预览可搬文件」是唯一可搬清单入口；发起搬移前必须由③完成目标盘预对齐并核对确认，不跳过目标盘扫描直接搬；这里的「查重预检」只查索引，不代替③。
              <details class="so-details" style="display:inline"><summary class="so-inline-sum">技术详情</summary>
                <div style="line-height:1.7;margin-top:6px">发起搬移前自动只读扫描目标卷 <code>.pool</code> 做预对齐，先出只读清单、核对后确认才改指向（只改索引、不删任何字节）；不跳过目标库扫描直接搬移。查重预检只统计索引内已存在副本数，不读物理字节。</div>
              </details>
            </div>
            <div v-if="mvPrealignText || paRunning" class="ad-hint-block" style="margin-bottom:10px;line-height:1.7" data-role="move-prealign-gate">
              <span v-html="mvPrealignText || ('③ 前置只读扫描进行中：' + paPhaseText + ' · ' + paProgressPct + '%')"></span>
              <button v-if="mvPrealignGate && (mvPrealignGate.prealignNeedsConfirm || mvPrealignGate.needsConfirm)"
                class="ad-btn ad-btn-primary ad-btn-sm" style="margin-left:8px"
                :disabled="paBusy || paRunning" @click="startPrealign" data-role="move-prealign-confirm">核对后确认改指向</button>
              <div v-if="paPreview && (paPreview.matches || []).length" class="ad-dim" style="margin-top:4px">
                只读清单：可一对一桥接 {{ (paPreview.matches || []).length }} 份 · 歧义 {{ (paPreview.ambiguous || []).length }} 组（同一份内容对上多条，系统不替你猜，人工决定） · 未匹配（池 {{ (paPreview.unmatchedPool || []).length }} / 老库 {{ (paPreview.unmatchedLegacy || []).length }}，按建议动作逐条核对，不自动搬/删/收编）
              </div>
              <div v-if="paStatus && paStatus.keyWarning" class="ad-warn-block" style="margin-top:4px">
                老密钥不对或未指定 → 选服务端环境变量 / 32 字节密钥文件 / 密钥字符串后重试只读预览，不改动任何文件。
              </div>
              <div v-if="paRunning" class="ad-progress-bar" style="height:6px;border-radius:3px;overflow:hidden;margin-top:6px">
                <div style="height:100%;background:var(--ad-primary, var(--admin-primary));" :style="{ width: paProgressPct + '%' }"></div>
              </div>
              <div v-if="paRunning" class="ad-dim" style="margin-top:4px">
                已扫 {{ paStatus.scanned || 0 }} / {{ paStatus.scanTotal || 0 }} · {{ paEtaText }} · 当前正在处理：<code>{{ paStatus.currentPath || '正在读目标盘 .pool' }}</code> · 按 F5 刷新可自动接着显示
              </div>
            </div>

            <div class="ad-field">
              <label class="ad-label">源范围（筛选要搬谁）</label>
              <label class="ad-dim" style="display:block;margin-bottom:4px">按项目 + 按条目勾选（先预览候选再勾选；不加批次号字段）</label>
              <input class="ad-input" v-model="mvProject" placeholder="项目名（留空=全部项目）" data-role="move-project" style="width:340px" />
              <label class="ad-check" style="margin-top:6px">
                <input type="checkbox" v-model="mvIncludePersonal" />
                包含个人空间条目（超管全库操作语义保留；不勾则只搬项目文件）
              </label>
            </div>

            <div class="ad-field">
              <label class="ad-label" for="so-move-target">目标卷（搬到哪里）—— 物理搬移的目标</label>
              <div class="ad-dim" style="margin-bottom:4px">当前选择：<strong>{{ mvTargetLabel }}</strong></div>
              <select id="so-move-target" data-role="move-target" class="ad-input" v-model="mvTargetId" style="width:340px">
                <option :value="SO_DEFAULT" disabled hidden></option>
                <option v-for="v in volumesAll" :key="v.id" :value="v.id">
                  {{ v.label }}{{ v.root ? ' — ' + v.root : '' }}
                </option>
              </select>
            </div>

            <div class="ad-field" data-role="migration-mode">
              <label class="ad-label">保留规则：发现重复时保留哪一份</label>
              <div class="so-modes">
                <label class="so-mode" :class="{ on: mvMigrationMode === 'incremental' }">
                  <input type="radio" value="incremental" v-model="mvMigrationMode" data-role="mode-incremental" /> 内容相同的，保留目标卷已有那份
                </label>
                <label class="so-mode" :class="{ on: mvMigrationMode === 'full' }">
                  <input type="radio" value="full" v-model="mvMigrationMode" data-role="mode-full" /> 不查重，每条都重新搬
                </label>
              </div>
              <div class="ad-dim" style="margin-top:6px;line-height:1.6">这条规则会怎样处理重复：{{ migrationModeHint }}</div>
              <div class="ad-hint-block" style="margin-top:6px;line-height:1.7" data-role="keep-rule-detail">
                保留哪个卷的数据：{{ keepVolumeText }}
              </div>
            </div>

            <div class="ad-field">
              <label class="ad-label">加密形态</label>
              <div class="so-modes">
                <label class="so-mode" :class="{ on: mvMode === 'decrypt' }">
                  <input type="radio" value="decrypt" v-model="mvMode" /> 解密成明文
                </label>
                <label class="so-mode" :class="{ on: mvMode === 'keep' }">
                  <input type="radio" value="keep" v-model="mvMode" /> 保持不变
                </label>
              </div>
              <div class="ad-dim" style="margin-top:6px;line-height:1.6">{{ modeHint }}</div>
            </div>

            <label class="ad-check">
              <input type="checkbox" v-model="mvDeleteSource" />
              搬完删除源文件（真正的移动；不勾则保留源，可回退）
            </label>
            <label class="ad-check" v-if="mvTargetId !== SO_DEFAULT">
              <input type="checkbox" v-model="mvSetDefault" />
              搬完把默认写入卷切到目标卷（实现程序与库分离，新文件直接落新盘）
            </label>

            <!-- I7：候选明细预览（GET move-preview）——"用户看到的就是要搬的" -->
            <div class="so-preview" data-role="preview-block" style="margin-top:12px;border:1px solid var(--admin-border);border-radius:8px;padding:10px">
              <div class="ad-dim" style="margin-bottom:6px;color:var(--ad-primary)">
                先核对：要搬的是这些。点「预览可搬文件」列出准备搬的文件，不勾就不会搬。
                <details class="so-details" style="display:inline"><summary class="so-inline-sum">技术详情</summary>
                  <div style="line-height:1.7;margin-top:6px">候选由本页唯一可搬清单接口逐条定位；可含可搬移 / 悬空 / 孤儿失败，排除项单列。它与①的活动文件清单不是同一组，也不代替③的前置只读盘扫。</div>
                </details>
              </div>
              <div class="ad-actions">
                <button class="ad-btn ad-btn-sm" :disabled="pvBusy || mvBusy || mvRunning" @click="previewCandidates" data-role="preview-btn">{{ pvBusy ? '正在列可搬文件…' : '预览可搬文件' }}</button>
                <button class="ad-btn ad-btn-sm" :disabled="!pvCandidates.length" @click="selectAllMovable">全选可搬移</button>
                <button class="ad-btn ad-btn-sm" :disabled="!mvIds.length" @click="clearChecked">清空勾选</button>
                <span class="ad-dim">已勾选 <strong>{{ mvIds.length }}</strong> 条</span>
              </div>
              <div v-if="pvMsg" class="ad-dim" style="margin-top:6px" data-role="preview-msg">{{ pvMsg }}</div>
              <div v-if="pvDedupSkip > 0" class="ad-dim" style="margin-top:4px;color:var(--ad-primary);line-height:1.7" data-role="dedup-precheck">
                🔍 查重预检：按上面的保留规则，将跳过 <strong>{{ pvDedupSkip }}</strong> 份（N =「索引内已存在副本数」，保留的是目标卷已有的那份，源卷这份只改指向、不重复占空间）。
                此项<strong>只查索引、未扫目标卷 <code>.pool</code> 物理文件</strong>，不要与 <code>.pool</code> 里的物理文件数直接比较；手工搬入 <code>.pool</code> 且索引对应关系丢失的文件请走 ③目标盘预对齐（发起②迁移时会自动触发前置只读扫描、核对后确认才改指向）。
              </div>
              <details class="so-details" v-if="pvExcluded"><summary>技术详情 · 没进候选的</summary>
                <div class="ad-dim" style="margin-top:4px">
                  悬空 {{ pvExcluded.dangling || 0 }} · 孤儿失败 {{ pvExcluded.orphanFailure || 0 }} · 未归属 {{ pvExcluded.unattributed || 0 }}
                </div>
              </details>
              <div v-if="pvCandidates.length" style="margin-top:8px">
                <div class="ad-actions" style="margin-bottom:6px">
                  <label class="ad-dim" style="margin-right:8px">按状态过滤：</label>
                  <select class="ad-input" v-model="pvFilter" data-role="preview-filter" style="width:180px">
                    <option value="all">全部（{{ pvCount }}）</option>
                    <option value="movable">可搬移</option>
                    <option value="dangling">悬空（对账）</option>
                    <option value="orphan-failure">孤儿失败</option>
                  </select>
                </div>
                <div class="so-table-wrap">
                  <table class="so-table" data-role="preview-table">
                    <thead>
                      <tr>
                        <th>勾选</th><th>显示路径</th><th>项目</th><th>大小</th><th>加密</th>
                        <th>源位置</th><th>定位方式</th><th>状态</th><th>原因</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="c in pvShown" :key="c.id">
                        <td><input type="checkbox" :checked="mvChecked[c.id] === true" :disabled="c.status !== 'movable'" @change="toggleCandidate(c.id)" data-role="cand-check" /></td>
                        <td class="so-td-path" :title="c.virtualPath">{{ c.virtualPath }}</td>
                        <td>{{ c.project || '—' }}</td>
                        <td>{{ soSize(c.size) }}</td>
                        <td>{{ c.isEncrypted ? '密文' : '明文' }}</td>
                        <td class="so-td-path" :title="c.sourcePath"><code>{{ c.sourcePath || '未找到' }}</code></td>
                        <td>{{ candViaLabel(c.via) }}</td>
                        <td><span class="ad-chip" :class="c.status === 'movable' ? 'on' : 'off'">{{ candStatusLabel(c.status) }}</span></td>
                        <td class="so-td-path" :title="c.reason">{{ c.reason || '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div class="ad-actions" style="margin-top:10px">
              <button class="ad-btn ad-btn-primary ad-btn-sm" :disabled="mvBusy || mvRunning || scanRunning || buildBusy || !mvIds.length" @click="startMove">开始搬移（仅勾选 {{ mvIds.length }} 条）</button>
              <button class="ad-btn ad-btn-sm" v-if="mvRunning" @click="cancelMove">停止</button>
            </div>

            <div v-if="mvMismatch" class="ad-warn-block" style="margin-top:8px;line-height:1.6;color:#d1332e;border:1px solid #d1332e;font-weight:600" role="alert" data-role="mismatch-alert">⚠ {{ mvMismatch }}</div>
            <div v-if="mvMsg" class="ad-dim" style="margin-top:8px;line-height:1.6">{{ mvMsg }}</div>
            <div v-if="mvStatus && mvStatus.lastError" class="ad-warn-block" style="margin-top:8px;line-height:1.6">{{ mvStatus.lastError }}</div>

            <!-- 本次搬移结果：徽标（图标＋文字＋颜色三重）→ 数字卡 → 三组默认收起明细 → 只重试失败项/导出凭证 -->
            <div v-if="mvStatus && (mvStatus.running || mvStatus.finishedAt)" style="margin-top:12px" data-role="result-block">
              <div v-if="resultBadge" class="so-badge" :class="resultBadge.cls" data-role="result-badge">
                <span class="so-badge-ic">{{ resultBadge.icon }}</span>
                <span class="so-badge-tx">{{ resultBadge.text }}</span>
                <span class="so-badge-hint">{{ resultBadge.hint }}</span>
              </div>
              <div class="ad-progress"><div class="ad-progress-bar" :style="{ width: mvPct + '%' }"></div></div>
              <div class="ad-dim" style="margin-top:4px" data-role="move-progress-detail">
                {{ mvRunning ? (phaseLabel(mvStatus.stagePhase) || '正在搬文件') : '搬移结束态' }}
                · 已处理 {{ mvStatus.done || 0 }} / {{ mvStatus.target || 0 }} · {{ mvPct }}% · {{ mvEtaText }}
              </div>
              <div v-if="mvRunning && mvStatus.lastPath" class="ad-dim" style="margin-top:4px">当前正在处理：<code>{{ mvStatus.lastPath }}</code></div>
              <div class="ad-dim" style="margin-top:4px">
                结果摘要：成功 {{ mvStatus.moved || 0 }} · 跳过 {{ mvStatus.skipped || 0 }} · 没成 {{ mvStatus.failed || 0 }} · 歧义 {{ mvStatus.dangling || 0 }} · 未匹配 —
              </div>
              <div class="ad-dim" style="margin-top:4px">按 F5 刷新或切到别的页再回来，进度会自动接着显示，不会重跑。</div>

              <div class="so-cards" style="margin-top:8px">
                <div class="so-card ok">
                  <span class="so-card-n">{{ mvStatus.moved || 0 }}</span>
                  <span class="so-card-t">已搬到目标盘 <span class="so-help" title="字节真正写到目标盘的文件数">?</span></span>
                </div>
                <div class="so-card skip">
                  <span class="so-card-n">{{ mvStatus.skipped || 0 }}</span>
                  <span class="so-card-t">无需重复搬 <span class="so-help" title="本来就在目标盘，或目标盘已有相同内容、已改指向不重复占空间">?</span></span>
                </div>
                <div class="so-card fail">
                  <span class="so-card-n">{{ mvStatus.failed || 0 }}</span>
                  <span class="so-card-t">没搬成 <span class="so-help" title="这次没能搬过去的文件，下面「没成」那组逐条写了原因">?</span></span>
                </div>
              </div>

              <!-- 三组明细默认收起，点开才显示 -->
              <details class="so-details" style="margin-top:8px" data-role="moved-details">
                <summary>成功搬到目标盘的 {{ movedRecent.length }} 个（点开看清单）</summary>
                <div class="so-table-wrap" style="margin-top:6px">
                  <table class="so-table">
                    <thead><tr><th>文件</th><th>项目</th><th>原来在哪 → 搬到哪</th><th>大小</th><th>形态变化</th><th>耗时</th></tr></thead>
                    <tbody>
                      <tr v-for="(m, i) in movedRecent" :key="i">
                        <td class="so-td-path" :title="m.virtualPath">{{ m.virtualPath }}</td>
                        <td>{{ m.project || '—' }}</td>
                        <td class="so-td-path">{{ m.sourcePath || '未找到' }} → {{ m.targetPath || '—' }}</td>
                        <td>{{ soSize(m.size) }}</td>
                        <td>{{ m.encryptedTo || '保持不变' }}</td>
                        <td>{{ m.ms != null ? m.ms + ' ms' : '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </details>
              <details class="so-details" data-role="skipped-details">
                <summary>无需重复搬的 {{ skippedRecent.length }} 个（点开看原因）</summary>
                <div class="so-table-wrap" style="margin-top:6px">
                  <table class="so-table">
                    <thead><tr><th>文件</th><th>项目</th><th>原因</th></tr></thead>
                    <tbody>
                      <tr v-for="(k, i) in skippedRecent" :key="i">
                        <td class="so-td-path" :title="k.virtualPath">{{ k.virtualPath }}</td>
                        <td>{{ k.project || '—' }}</td>
                        <td>{{ k.reason || '无需重复搬' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </details>
              <details class="so-details" data-role="failed-block">
                <summary>没成的 {{ failedRecent.length }} 个（点开看为什么）</summary>
                <div class="so-table-wrap" style="margin-top:6px">
                  <table class="so-table" data-role="failed-table">
                    <thead>
                      <!-- 人话表头：原字段名 sourcePath/via/phase/reason 退到单元格 title 作悬浮补充。 -->
                      <tr><th title="sourcePath">原来在哪</th><th title="via">怎么找到的</th><th title="phase">停在哪一步</th><th title="reason">为什么没搬成</th></tr>
                    </thead>
                    <tbody>
                      <tr v-for="(f, i) in failedRecent" :key="i">
                        <td class="so-td-path" :title="f.sourcePath || f.path"><code>{{ f.sourcePath || f.path || '未找到' }}</code></td>
                        <td>{{ candViaLabel(f.via) }}</td>
                        <td>{{ phaseLabel(f.phase) }}</td>
                        <td class="so-td-path" :title="f.reason || f.error">{{ f.reason || f.error || '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </details>

              <div class="ad-actions" style="margin-top:8px">
                <button class="ad-btn ad-btn-sm" :disabled="!failedRecent.length || mvRunning" @click="retryFailed" data-role="retry-failed">只重试这几条</button>
                <button class="ad-btn ad-btn-sm" @click="exportResult" data-role="export-result">导出凭证</button>
              </div>

              <details class="so-details" style="margin-top:8px" data-role="result-tech">
                <summary>技术详情</summary>
                <div class="ad-dim" style="line-height:1.7;margin-top:6px">
                  本批候选 {{ mvStatus.candidateCount != null ? mvStatus.candidateCount : '—' }} 条
                  <span v-if="mvStatus.excludedCounts">（排除：悬空 {{ mvStatus.excludedCounts.dangling || 0 }} · 孤儿失败 {{ mvStatus.excludedCounts.orphanFailure || 0 }} · 未归属 {{ mvStatus.excludedCounts.unattributed || 0 }}）</span>
                  <span v-if="mvStatus.stagePhase"> · 阶段：{{ phaseLabel(mvStatus.stagePhase) }}</span>
                  <span v-if="mvStatus.personalTotal"> · 个人空间：本轮包含 {{ mvStatus.personalIncluded || 0 }} / 候选共 {{ mvStatus.personalTotal }}</span>
                  <span v-if="mvStatus.dedupSkipped"> · 查重命中 {{ mvStatus.dedupSkipped }}</span>
                  <span v-if="cipherNote"> · {{ cipherNote }}</span>
                  <br />逐原子进度可用 jobId={{ mvStatus.jobId || '—' }} 在任务页核对。
                </div>
              </details>

              <div v-if="mvStatus.dangling" class="ad-warn-block" style="margin-top:8px;line-height:1.7">
                有 <strong>{{ mvStatus.dangling }}</strong> 个文件找不到原来的位置，需要你确认一下（不是自动跳过）。
                <details class="so-details" style="display:inline"><summary>怎么确认？</summary>
                  <div style="line-height:1.7;margin-top:6px">逐条看：要么把文件放回原位置，要么删掉这条记录。不会自动改你的文件。</div>
                </details>
              </div>
            </div>
            <div v-else-if="mvStatus" class="ad-dim" style="margin-top:10px">
              还没有搬移结果。先点「预览候选」勾选要搬的文件，再开始搬移；搬完的结果会留在这里。
            </div>

            <!-- I8/N10：镜像失败单列，文案明确"不影响搬移" -->
            <div v-if="mirrorFailed.length" style="margin-top:10px" data-role="mirror-failed-block">
              <div class="ad-dim" style="margin-bottom:4px;color:var(--ad-warn)">有 {{ mirrorFailed.length }} 个文件的「目录照片」没建好，不影响这次搬移。</div>
              <details class="so-details"><summary>查看详情</summary>
                <div v-for="(f, i) in mirrorFailed" :key="i" class="so-fail">
                  <code>{{ f.path }}</code> — {{ f.error }}
                </div>
              </details>
            </div>
          </div>
        </template>
      </template>

      <!-- ═══ 面板 C：目标盘预对齐（蓝图 3-C §6.9） ═══ -->
      <div class="ad-section-card" data-role="prealign-panel">
        <div class="ad-section-card-head">
          <span class="ad-section-card-title">③ 迁移前目标盘预对齐：认领已手工搬进目标盘的文件</span>
          <span class="ad-chip" :class="paRunning ? 'on' : 'off'">{{ paPhaseText }}</span>
        </div>
        <div class="ad-dim" style="line-height:1.7;margin-bottom:10px">
          <strong>做什么：</strong>先把目标卷 <code>.pool</code> 只读扫一遍，认领「已手工搬进 <code>.pool</code>、索引对应关系丢了」的文件，只改索引指向、不删任何字节。<br/>
          <strong>什么时候用：</strong>每次准备②之前必经；或单独发现 <code>.pool</code> 里有盘上文件、索引却认不出时。<br/>
          <strong>和另两区什么关系：</strong>③是②的前置硬门禁，未扫完或有可一对一命中但未核对确认，②不得进入搬移；与①是两条不同盘扫入口，互不替代。
          <details class="so-details" style="display:inline"><summary class="so-inline-sum">技术详情</summary>
            <div style="line-height:1.7;margin-top:6px">按「明文 sha256 + 扩展名 + 一对一」把老库条目改指向目标卷（卷根或 <code>.pool</code>），先记索引变更流水再摘除新库重复索引条目，<strong>只改索引、不删任何字节</strong>；个人空间不参与，歧义与未匹配项只列清单不自动处理。必要检查项（双侧清单、可桥接/歧义/未匹配清单、索引内重复与地址需校正摘要、老密钥形态与解密失败提示）已全部并入本区前置只读预览。</div>
          </details>
        </div>
        <div class="ad-field">
          <label class="ad-label">目标卷（留空 = 全部已启用卷 + 默认库根）</label>
          <select class="ad-input" v-model="paTargetId" data-role="prealign-target" style="width:340px">
            <option :value="SO_DEFAULT">全部卷（逐卷只读扫 .pool）</option>
            <option v-for="v in volumesAll.filter(x => x.id !== SO_DEFAULT)" :key="v.id" :value="v.id">
              {{ v.label }}{{ v.root ? ' — ' + v.root : '' }}
            </option>
          </select>
          <input class="ad-input" v-model="paProject" placeholder="项目名（留空=全部项目，排除个人空间）" data-role="prealign-project" style="width:340px;margin-top:6px" />
          <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <label class="ad-dim" for="so-pa-keyform">老密钥形态</label>
            <select id="so-pa-keyform" class="ad-input" v-model="paKeyForm" data-role="prealign-key-form" style="width:220px">
              <option value="env">服务端环境变量（未指定）</option>
              <option value="file">32 字节密钥文件</option>
              <option value="string">密钥字符串</option>
            </select>
            <input v-if="paKeyForm === 'file'" type="file" class="ad-input" data-role="prealign-key-file" @change="onPaKeyFile" style="width:240px" />
            <input v-if="paKeyForm === 'string'" type="password" class="ad-input" v-model="paKeyString" placeholder="老库密钥字符串" data-role="prealign-key-string" style="width:240px" />
          </div>
          <div class="ad-dim" style="margin-top:6px" data-role="prealign-key-state">{{ paKeyFormLabel }}</div>
          <div v-if="paKeyErr" class="ad-warn-block" style="margin-top:4px" role="alert">{{ paKeyErr }}</div>
        </div>
        <div class="ad-actions">
          <button class="ad-btn ad-btn-sm" :disabled="paBusy || paRunning" @click="previewPrealign" data-role="prealign-preview">出只读预览清单</button>
          <button class="ad-btn ad-btn-primary ad-btn-sm" :disabled="paBusy || paRunning || !paPreview || !(paPreview.matches || []).length" @click="startPrealign" data-role="prealign-apply">确认后改指向</button>
        </div>
        <div v-if="paRunning" class="ad-hint-block" style="margin-top:8px;line-height:1.7" data-role="prealign-progress">
          只读盘扫/改指向进行中：{{ paPhaseText }} · {{ paProgressPct }}%
          <div style="margin-top:4px">
            已扫 <strong>{{ paStatus.phase === 'apply' ? (paStatus.done || 0) : (paStatus.scanned || 0) }}</strong> /
            <strong>{{ paStatus.phase === 'apply' ? (paStatus.total || 0) : (paStatus.scanTotal || 0) }}</strong>
            个文件 · {{ paEtaText }}
          </div>
          <div class="ad-progress-bar" style="height:6px;border-radius:3px;overflow:hidden;margin-top:6px">
            <div style="height:100%;background:var(--ad-primary, var(--admin-primary));" :style="{ width: paProgressPct + '%' }"></div>
          </div>
          <div v-if="paStatus && paStatus.currentPath" class="ad-dim" style="margin-top:4px">
            当前正在处理：<code>{{ paStatus.currentPath }}</code>
          </div>
          <div v-if="paStatus && (paStatus.unmatchedPoolCount || paStatus.unmatchedLegacyCount)" style="margin-top:4px">
            结果摘要：桥接 {{ paStatus.bridged || 0 }} · 跳过 {{ paStatus.skipped || 0 }} · 没成 {{ paStatus.failed || 0 }} · 歧义 — · 实时未匹配（池 {{ paStatus.unmatchedPoolCount || 0 }} / 老库 {{ paStatus.unmatchedLegacyCount || 0 }}）
          </div>
          <div class="ad-dim" style="margin-top:4px">按 F5 刷新或切到别的页再回来，进度会自动接着显示，不会重跑。</div>
          <details v-if="paStatus && (paStatus.unmatchedPoolRecent || []).length" class="so-details" style="margin-top:4px">
            <summary>实时未匹配清单（池文件前 {{ (paStatus.unmatchedPoolRecent || []).length }} 条）</summary>
            <div v-for="(u, i) in (paStatus.unmatchedPoolRecent || []).slice(0, 20)" :key="'rp' + i" class="so-fail">
              <code>{{ u.physicalPath }}</code> · {{ u.reason || '待核对' }}
            </div>
          </details>
        </div>
        <div v-if="paMsg" class="ad-hint-block" style="margin-top:8px;line-height:1.7">{{ paMsg }}</div>
        <div v-if="paStatus && paStatus.lastResult" class="ad-dim" style="margin-top:6px;line-height:1.7">
          上次任务 {{ paStatus.jobId }}：桥接 {{ paStatus.lastResult.bridged }} · 摘除重复索引 {{ paStatus.lastResult.droppedIndex }}
          · 跳过 {{ paStatus.lastResult.skipped }} · 失败 {{ paStatus.lastResult.failed }}（任务链可查）
        </div>
        <div v-if="paPreview" class="so-list" style="margin-top:10px">
          <details class="so-details" data-role="prealign-matches">
            <summary>可一对一桥接 {{ (paPreview.matches || []).length }} 条</summary>
            <div class="so-table-wrap" style="margin-top:6px">
              <table class="so-table">
                <thead><tr><th>老库条目（显示名/项目内路径不变）</th><th>目标卷</th><th>物理编号</th><th>明文大小</th></tr></thead>
                <tbody>
                  <tr v-for="m in (paPreview.matches || []).slice(0, 100)" :key="m.key">
                    <td class="so-td-path" :title="m.legacy.project + '/' + m.legacy.virtualPath">{{ m.legacy.virtualPath }}</td>
                    <td>{{ soVolumeLabel(m.pool.volumeId) }}</td>
                    <td><code>{{ m.pool.physicalName }}</code></td>
                    <td>{{ soSize(m.pool.size) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
          <details class="so-details" data-role="prealign-ambiguous">
            <summary>歧义清单 {{ (paPreview.ambiguous || []).length }} 组（不自动判定）</summary>
            <div v-if="!(paPreview.ambiguous || []).length" class="ad-dim" style="margin-top:4px">无</div>
            <div v-for="(a, i) in (paPreview.ambiguous || []).slice(0, 50)" :key="i" class="so-fail" style="margin-top:4px">
              <code>{{ a.sha256.slice(0, 16) }}…</code> · {{ a.reason }} · 老库 {{ a.legacy.length }} 条 / 池 {{ a.pool.length }} 个
            </div>
          </details>
          <details class="so-details" data-role="prealign-unmatched">
            <summary>未匹配清单：池文件 {{ (paPreview.unmatchedPool || []).length }} · 老库条目 {{ (paPreview.unmatchedLegacy || []).length }}（不自动搬/删/收编）</summary>
            <div class="so-table-wrap" style="margin-top:6px">
              <table class="so-table">
                <thead><tr><th>侧</th><th>位置</th><th>大小</th><th>哈希</th><th>建议动作</th></tr></thead>
                <tbody>
                  <tr v-for="(u, i) in (paPreview.unmatchedPool || []).slice(0, 50)" :key="'p' + i">
                    <td>.pool</td><td class="so-td-path" :title="u.physicalPath"><code>{{ u.physicalPath }}</code></td>
                    <td>{{ soSize(u.size) }}</td><td><code>{{ (u.sha256 || '').slice(0, 12) || '—' }}</code></td>
                    <td>{{ u.reason || u.suggestedAction }}</td>
                  </tr>
                  <tr v-for="(u, i) in (paPreview.unmatchedLegacy || []).slice(0, 50)" :key="'l' + i">
                    <td>老库</td><td class="so-td-path" :title="u.sourcePath"><code>{{ u.virtualPath }}</code></td>
                    <td>{{ soSize(u.size) }}</td><td><code>{{ (u.sha256 || '').slice(0, 12) || '—' }}</code></td>
                    <td>{{ u.reason || u.suggestedAction }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
        </div>
      </div>

      <!-- 本地确认框（预检文案都在这里过一遍才发请求） -->
      <div v-if="mvConfirm" class="so-mask" @click.self="soConfirmDone(false)">
        <div class="so-dialog" role="dialog" aria-modal="true">
          <div class="so-dialog-title">{{ mvConfirm.title }}</div>
          <div class="so-dialog-msg">{{ mvConfirm.message }}</div>
          <div class="so-dialog-acts">
            <button class="ad-btn ad-btn-sm" @click="soConfirmDone(false)">取 消</button>
            <button class="ad-btn ad-btn-primary ad-btn-sm" @click="soConfirmDone(true)">{{ mvConfirm.confirmText }}</button>
          </div>
        </div>
      </div>
    </div>
  `,
}

export default {
  id: 'privhub-store-ops',
  slots: {
    'admin-storeops': StoreOpsPanel,
  },
}

/* ── 自带样式：import 即注入（只插一次） ── */
const STORE_OPS_CSS = `
.so-wrap { display: flex; flex-direction: column; gap: 14px; }
/* 说明图标 ? / i：解释性文字只在悬停/点开时出现，不铺首屏（蓝图术语规范）。 */
.so-help {
  display: inline-flex; align-items: center; justify-content: center;
  width: 15px; height: 15px; margin-left: 4px; border-radius: 50%;
  border: 1px solid var(--admin-border); font-size: 11px; line-height: 1;
  cursor: help; color: var(--ad-primary); opacity: .9;
}
/* 折叠区默认收起；标题自带信息气味，不点也知道里面是什么。 */
.so-details { margin: 4px 0; font-size: 12.5px; }
.so-details > summary { cursor: pointer; color: var(--ad-primary); }
.so-inline-sum { cursor: pointer; color: var(--ad-primary); text-decoration: underline dotted; }
/* 结果数字卡：图标旁 ? 解释 + 人话短标签。 */
.so-cards { display: flex; flex-wrap: wrap; gap: 8px; }
.so-card {
  min-width: 108px; padding: 8px 12px; border: 1px solid var(--admin-border);
  border-radius: 8px; display: flex; flex-direction: column; gap: 2px;
}
.so-card-n { font-size: 20px; font-weight: 700; line-height: 1.1; }
.so-card-t { font-size: 12px; opacity: .75; }
.so-card.ok .so-card-n { color: #1f9d55; }
.so-card.skip .so-card-n { color: #d98b00; }
.so-card.fail .so-card-n { color: #d1332e; }
/* 结果徽标：图标＋文字＋颜色三重，去掉颜色仍可读。 */
.so-badge {
  display: flex; align-items: center; gap: 8px; padding: 8px 12px;
  border-radius: 8px; border: 1px solid var(--admin-border);
  font-size: 13px; flex-wrap: wrap;
}
.so-badge-ic { font-size: 17px; }
.so-badge-tx { font-weight: 700; }
.so-badge-hint { opacity: .75; font-size: 12px; }
.so-badge.ok { background: rgba(31,157,85,.10); border-color: #1f9d55; color: #1f9d55; }
.so-badge.partial { background: rgba(217,139,0,.10); border-color: #d98b00; color: #b36f00; }
.so-badge.fail { background: rgba(209,51,46,.10); border-color: #d1332e; color: #d1332e; }
.so-badge.running { background: rgba(60,120,216,.10); border-color: #3c78d8; color: #3c78d8; }
.so-badge.stopped { background: rgba(120,120,120,.10); border-color: #888; color: #666; }
.so-modes { display: flex; gap: 8px; flex-wrap: wrap; }
.so-mode {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 12px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--admin-border); font-size: 12.5px;
  color: var(--admin-text); transition: .14s;
}
.so-mode.on { border-color: var(--admin-primary); background: var(--admin-primary-soft); color: var(--admin-primary); font-weight: 600; }
.so-mode input { margin: 0; }
.so-fail { font-size: 12px; color: var(--admin-text-muted); line-height: 1.7; word-break: break-all; }
.so-fail code { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; background: var(--admin-card-bg); padding: 1px 5px; border-radius: 4px; border: 1px solid var(--admin-border); }
.so-mask {
  position: fixed; inset: 0; z-index: 90;
  background: rgba(0,0,0,.42);
  display: flex; align-items: center; justify-content: center;
}
.so-dialog {
  width: min(560px, calc(100vw - 48px));
  background: var(--admin-card-bg); color: var(--admin-text);
  border: 1px solid var(--admin-border); border-radius: 12px;
  padding: 18px 20px; box-shadow: 0 12px 40px rgba(0,0,0,.25);
}
.so-dialog-title { font-size: 14px; font-weight: 700; margin-bottom: 10px; }
.so-dialog-msg { font-size: 12.5px; line-height: 1.8; white-space: pre-wrap; color: var(--admin-text-muted); }
.so-dialog-acts { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.so-list { font-size: 12.5px; }
.so-table-wrap { overflow-x: auto; border: 1px solid var(--admin-border); border-radius: 8px; }
.so-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.so-table th, .so-table td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--admin-border); white-space: nowrap; }
.so-table th { color: var(--admin-text-muted); font-weight: 600; }
.so-table td code { font-family: ui-monospace, Consolas, monospace; font-size: 11px; }
.so-td-path { max-width: 320px; overflow: hidden; text-overflow: ellipsis; }
`

if (typeof document !== 'undefined' && !document.querySelector('style[data-privhub-store-ops]')) {
  const el = document.createElement('style')
  el.setAttribute('data-privhub-store-ops', '')
  el.textContent = STORE_OPS_CSS
  document.head.appendChild(el)
}
