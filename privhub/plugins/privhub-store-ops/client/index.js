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
  decrypt: '解密成明文：搬完目标盘上是明文（为运行速度推荐）。',
  encrypt: '加密成密文：目标盘上的文件以 PHENC1 加密存放（读取时自动解密）。',
  keep: '保持不变：源是密文就仍密文、源是明文就仍明文，原样字节复制。',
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
      /* 迁移方式（蓝图 3-D §2.5 / §4.5）：默认增量（跳过已完成 + 查重命中跳过）。 */
      mvMigrationMode: 'incremental',
      /* 预检：将因查重命中而跳过的条数（蓝图 §4.5「将跳过 N 个已存在文件」）。 */
      pvDedupSkip: 0,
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
      _scanTimer: null,
      _mvTimer: null,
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
    modeHint() { return MODE_HINT[this.mvMode] || '' },
    /* 迁移方式差异说明（一行）。 */
    migrationModeHint() {
      return this.mvMigrationMode === 'full'
        ? '全量＝忽略已完成记录与查重，候选里的文件全部重搬一遍'
        : '增量＝跳过已完成条目，已存在同内容文件也跳过搬运并改指向'
    },
    mvRunning() { return !!(this.mvStatus && this.mvStatus.running) },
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
  methods: {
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
      if (!r.ok) { this.scanBusy = false; soToast(r.error || '启动扫描失败', 'error'); return }
      soToast('扫描已开始（后台执行）')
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
      }, 1000)
    },
    stopScanPoll() { if (this._scanTimer) { clearInterval(this._scanTimer); this._scanTimer = null } },
    async cancelScan() {
      const r = await vsend('/privhub/api/storeinfo/cancel', {})
      if (!r.ok) { soToast(r.error || '取消失败', 'error'); return }
      soToast('已请求停止扫描', 'warn')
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
      if (!r.ok) { this.buildBusy = false; soToast(r.error || '启动失败', 'error'); return }
      soToast('扫描登记已启动（不会自动搬移；要搬移请在「物理搬移」单独发起）')
      this.pollScan()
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
      const r = await vget('/privhub/api/storeops/move-preview?' + qs)
      this.pvBusy = false
      if (!r.ok) { this.pvMsg = r.error || '读取候选失败'; soToast(this.pvMsg, 'error'); return }
      const d = r.data || {}
      this.pvCandidates = Array.isArray(d.candidates) ? d.candidates : []
      this.pvExcluded = d.excludedCounts && typeof d.excludedCounts === 'object' ? d.excludedCounts : null
      this.pvCount = Number(d.candidateCount) || this.pvCandidates.length
      /* 查重预检（蓝图 §4.5）：服务端在预览阶段即给出"将跳过 N 个已存在文件"。 */
      this.pvDedupSkip = Number(d.dedupSkip) || 0
      this.pvMsg = '候选 ' + this.pvCount + ' 条'
        + (this.pvDedupSkip > 0 ? '（将跳过 ' + this.pvDedupSkip + ' 个已存在文件）' : '')
        + (ids.length ? '（按已勾选 ' + ids.length + ' 条预览）' : '（按项目预览全部；请勾选要搬的条目）')
        + '——下面表格就是候选明细，勾选后「开始搬移」只搬勾选的'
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
      const modeText = this.mvMode === 'decrypt' ? '解密成明文' : this.mvMode === 'encrypt' ? '加密成密文' : '保持不变'
      const okGo = await this.soConfirm({
        title: '开始物理搬移 → ' + targetText,
        message: '· 范围：仅勾选的 ' + ids.length + ' 条候选（先扫描登记、再单独发起搬移）'
          + (this.mvIncludePersonal ? '，含个人空间' : '，不含个人空间') + '\n'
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
      })
      if (!r.ok) { this.mvBusy = false; soToast(r.error || '启动搬移失败', 'error'); return }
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
      }, 1000)
    },
    stopMovePoll() { if (this._mvTimer) { clearInterval(this._mvTimer); this._mvTimer = null } },
    async cancelMove() {
      const r = await vsend('/privhub/api/storeops/move-cancel', {})
      if (!r.ok) { soToast(r.error || '取消失败', 'error'); return }
      soToast('已请求停止，当前文件搬完后会停下', 'warn')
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
    if (this.canUse) void this.load()
    else this.loading = false
  },
  beforeUnmount() { this.stopScanPoll(); this.stopMovePoll() },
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
          <!-- ═══ 面板 A：扫描与建库 ═══ -->
          <div class="ad-section-card">
            <div class="ad-section-card-head">
              <span class="ad-section-card-title">🧬 面板 A · 扫描登记（数据源：storeinfo/entries + status；只登记不搬字节）</span>
              <span class="ad-chip" :class="scanRunning ? 'on' : 'off'">{{ scanRunning ? '扫描中' : '空闲' }}</span>
            </div>
            <div class="ad-dim" style="line-height:1.7;margin-bottom:10px">
              对选定卷做<strong>全量扫描登记</strong>：递归扫出卷上实际存在的全部文件（含个人空间条目，仅本页可见），
              按实际存储位置登记进主索引并写入 physicalPath 快照。扫描只登记、不搬字节。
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
              <button class="ad-btn ad-btn-primary ad-btn-sm" :disabled="scanBusy || scanRunning || buildBusy || mvRunning" @click="startScan">扫描登记</button>
              <button class="ad-btn ad-btn-sm" v-if="scanRunning" @click="cancelScan">停止扫描</button>
              <button class="ad-btn ad-btn-sm" :disabled="scanBusy || scanRunning || buildBusy || mvRunning" @click="startScanBuild" title="先扫描登记、再单独发起搬移（旧入口，只扫描不搬）">一键扫描+建库+搬移（旧入口·只扫描）</button>
              <span v-if="buildBusy || mvRunning" class="ad-dim">（扫描登记进行中；要搬移请在下方「物理搬移」单独发起）</span>
            </div>
            <div class="ad-dim" style="margin-top:8px;line-height:1.6;color:var(--ad-primary)">
              ✅ 先扫描登记、再单独发起搬移：本面板只做登记（"扫到并登记了什么"见下方 entries 清单）；
              要搬哪些请到下方「物理搬移」点「预览候选」核对。
            </div>

            <div v-if="scanStatus" style="margin-top:12px">
              <div class="ad-dim" style="margin-bottom:6px">
                该卷登记统计：条目 <strong>{{ scanStatus.entries }}</strong>
                · 路径漂移 <strong>{{ scanStatus.pathDrift }}</strong>
                · 抽样 {{ scanStatus.sampled }} 条中密文 <strong>{{ scanStatus.sampledEncrypted }}</strong>
                <span v-if="scanStatus.run && scanStatus.run.lastError" style="color:var(--ad-warn)"> · 上次异常：{{ scanStatus.run.lastError }}</span>
              </div>
              <div v-if="scanStatus.run && scanStatus.run.lastResult" class="ad-dim" style="line-height:1.7">
                最近一次扫描（{{ fmtTime(scanStatus.run.lastVolumeId === undefined ? 0 : 0) }}口径见审计）：
                扫到 {{ scanStatus.run.lastResult.scanned }} · 新建 <strong>{{ scanStatus.run.lastResult.created }}</strong>
                · 更新 {{ scanStatus.run.lastResult.updated }} · 失败 {{ scanStatus.run.lastResult.failed }}
              </div>
              <div v-if="!scanStatus.run || (!scanStatus.run.lastResult && !scanStatus.run.running)" class="ad-dim" style="margin-top:4px">
                该卷还没有扫描结果：点「扫描登记」开始。
              </div>
              <!-- 文件清单 / 开放对象列：GET /storeinfo/entries 分页只读清单。 -->
              <div class="so-list" style="margin-top:12px">
                <div class="ad-dim" style="margin-bottom:6px;color:var(--ad-primary)">
                  口径：这里是「这次扫到并登记了什么」（status.scanned 只数文件、created+updated 含目录行，两者不等）；
                  与下方搬移候选不是同一个集合，请勿混用（190/213/444/642 各有口径）。
                </div>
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
                      <tr>
                        <th>文件名</th><th>项目</th><th>类型</th><th>大小</th><th>所在卷</th>
                        <th>实际位置</th><th>开放对象</th><th>形态</th>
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

          <!-- ═══ 面板 B：物理搬移 ═══ -->
          <div class="ad-section-card">
            <div class="ad-section-card-head">
              <span class="ad-section-card-title">🚚 面板 B · 物理搬移（数据源：move-preview 候选 + move/move-status；只搬勾选条目）</span>
              <span class="ad-chip" :class="mvRunning ? 'on' : 'off'">{{ mvRunning ? mvPhase : '空闲' }}</span>
            </div>
            <div class="ad-dim" style="line-height:1.7;margin-bottom:10px">
              超管操作：先「预览候选」核对要搬什么，再勾选条目单独发起搬移（<strong>先扫描登记、再单独发起搬移</strong>）。
              前端始终传 ids = 勾选条目，只搬勾选的，不搬全库；可选解密 / 加密 / 保持不变。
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
              <label class="ad-label">迁移方式（全量 / 增量）</label>
              <div class="so-modes">
                <label class="so-mode" :class="{ on: mvMigrationMode === 'incremental' }">
                  <input type="radio" value="incremental" v-model="mvMigrationMode" data-role="mode-incremental" /> 增量迁移（默认）
                </label>
                <label class="so-mode" :class="{ on: mvMigrationMode === 'full' }">
                  <input type="radio" value="full" v-model="mvMigrationMode" data-role="mode-full" /> 全量迁移
                </label>
              </div>
              <div class="ad-dim" style="margin-top:6px;line-height:1.6">{{ migrationModeHint }}</div>
            </div>

            <div class="ad-field">
              <label class="ad-label">加密形态</label>
              <div class="so-modes">
                <label class="so-mode" :class="{ on: mvMode === 'decrypt' }">
                  <input type="radio" value="decrypt" v-model="mvMode" /> 解密成明文
                </label>
                <label class="so-mode" :class="{ on: mvMode === 'encrypt' }">
                  <input type="radio" value="encrypt" v-model="mvMode" /> 加密成密文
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
                口径：这里是「要搬什么」（GET /storeops/move-preview 的候选明细，P-RESOLVE 逐条定位），
                与面板 A 的 entries 清单不是同一集合；候选可含 movable / dangling / orphan-failure，排除项单列。
              </div>
              <div class="ad-actions">
                <button class="ad-btn ad-btn-sm" :disabled="pvBusy || mvBusy || mvRunning" @click="previewCandidates" data-role="preview-btn">预览候选</button>
                <button class="ad-btn ad-btn-sm" :disabled="!pvCandidates.length" @click="selectAllMovable">全选可搬移</button>
                <button class="ad-btn ad-btn-sm" :disabled="!mvIds.length" @click="clearChecked">清空勾选</button>
                <span class="ad-dim">已勾选 <strong>{{ mvIds.length }}</strong> 条</span>
              </div>
              <div v-if="pvMsg" class="ad-dim" style="margin-top:6px" data-role="preview-msg">{{ pvMsg }}</div>
              <div v-if="pvDedupSkip > 0" class="ad-dim" style="margin-top:4px;color:var(--ad-primary)" data-role="dedup-precheck">
                🔍 查重预检：将跳过 <strong>{{ pvDedupSkip }}</strong> 个已存在文件（内容相同，不重复搬运）
              </div>
              <div v-if="pvExcluded" class="ad-dim" style="margin-top:4px">
                排除项：悬空 {{ pvExcluded.dangling || 0 }} · 孤儿失败 {{ pvExcluded.orphanFailure || 0 }} · 未归属 {{ pvExcluded.unattributed || 0 }}
              </div>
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

            <div v-if="mvStatus && (mvStatus.running || mvStatus.finishedAt)" style="margin-top:12px">
              <div class="ad-dim" style="margin-bottom:4px">
                {{ mvRunning
                  ? (mvPhase + '：' + mvStatus.done + ' / ' + mvStatus.target + '（成功 ' + mvStatus.moved + '，跳过 ' + mvStatus.skipped + '，失败 ' + mvStatus.failed + '）')
                  : '上次搬移：成功 ' + mvStatus.moved + '，跳过 ' + mvStatus.skipped + (mvStatus.dedupSkipped ? '（查重 ' + mvStatus.dedupSkipped + '）' : '') + '，失败 ' + mvStatus.failed + (mvStatus.target ? '（共 ' + mvStatus.target + '）' : '')
                    + (cipherNote ? '（' + cipherNote + '）' : '') }}
              </div>
              <div class="ad-progress"><div class="ad-progress-bar" :style="{ width: mvPct + '%' }"></div></div>
              <div v-if="mvRunning && mvStatus.lastPath" class="ad-dim" style="margin-top:4px">正在搬：{{ mvStatus.lastPath }}</div>
              <div v-if="!mvRunning && cipherNote" class="ad-dim" style="margin-top:6px">{{ cipherNote }}</div>
              <div v-if="mvStatus.personalTotal" class="ad-dim" style="margin-top:4px">
                个人空间：本轮包含 {{ mvStatus.personalIncluded || 0 }} / 候选共 {{ mvStatus.personalTotal }} 条
              </div>
              <div v-if="mvStatus.candidateCount != null" class="ad-dim" style="margin-top:4px">
                本批候选 <strong>{{ mvStatus.candidateCount }}</strong> 条
                <span v-if="mvStatus.excludedCounts">（排除：悬空 {{ mvStatus.excludedCounts.dangling || 0 }} · 孤儿失败 {{ mvStatus.excludedCounts.orphanFailure || 0 }} · 未归属 {{ mvStatus.excludedCounts.unattributed || 0 }}）</span>
                <span v-if="mvStatus.stagePhase"> · 阶段：<strong>{{ phaseLabel(mvStatus.stagePhase) }}</strong></span>
              </div>
              <div v-if="mvStatus.dangling" class="ad-warn-block" style="margin-top:8px;line-height:1.7">
                检测到 <strong>{{ mvStatus.dangling }}</strong> 个条目的字节不在索引记录的位置（中断所致）。
                这些条目<strong>不会自动跳过或修复</strong>，请到上方「预览候选」按 status=dangling 核对，并到 G10 对账页逐条人工确认（找回字节或删索引）。
              </div>
            </div>
            <div v-else-if="mvStatus" class="ad-dim" style="margin-top:10px">
              本批候选：{{ mvStatus.candidateCount != null ? mvStatus.candidateCount : '—' }} 条（池内共 {{ mvStatus.poolTotal != null ? mvStatus.poolTotal : '—' }} 个；池内计数与候选口径不同，勿混用）
            </div>

            <!-- I8：失败明细四列展开（sourcePath/via/phase/reason） -->
            <div v-if="failedRecent.length" style="margin-top:10px" data-role="failed-block">
              <div class="ad-dim" style="margin-bottom:4px">失败明细（最近 {{ failedRecent.length }} 条）：</div>
              <div class="so-table-wrap">
                <table class="so-table" data-role="failed-table">
                  <thead>
                    <tr><th>源位置 sourcePath</th><th>定位方式 via</th><th>阶段 phase</th><th>原因 reason</th></tr>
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
            </div>

            <!-- I8/N10：镜像失败单列，文案明确"不影响搬移" -->
            <div v-if="mirrorFailed.length" style="margin-top:10px" data-role="mirror-failed-block">
              <div class="ad-dim" style="margin-bottom:4px;color:var(--ad-warn)">可见镜像建立失败（不影响搬移，最近 {{ mirrorFailed.length }} 条）：</div>
              <div v-for="(f, i) in mirrorFailed" :key="i" class="so-fail">
                <code>{{ f.path }}</code> — {{ f.error }}
              </div>
            </div>
          </div>
        </template>
      </template>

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
