/**
 * privhub-admin-audit-panel · client — 审计日志可视化（挂 audit slot，模态形态）
 *
 * 管理员流程：图标栏「审计」→ 时间线列表（倒序）+ 四维筛选
 * （时间范围 / 操作类型 / 用户 / 项目）+ CSV 导出 + 实时刷新。
 *
 * 数据来源（F13 提供，adminOnly）：
 *   GET /privhub/api/audit?user=&action=&project=&from=&to=&limit=
 *   GET /privhub/api/audit/export（下载 CSV）
 *   GET /privhub/api/audit/recent（近 50 条环形缓冲，10s 轮询实现实时刷新）
 *
 * 实时刷新闭环：写操作（files/trash/admin/auth）→ ctx.audit.log + emit
 * 'audit:logged'（步骤1 埋点）→ F13 监听维护环形缓冲 → 本面板轮询 recent。
 *
 * @module privhub-admin-audit-panel/client
 */

const { api, AUTH } = window.PrivHub

/* 操作类型 → 中文标签 */
const ACTION_LABELS = {
  login: '登录', logout: '退出登录', register: '注册',
  upload: '上传', mkdir: '新建文件夹', delete: '删除', rename: '重命名', move: '移动',
  restore: '恢复', purge: '彻底删除', clean: '清理回收站',
  'project-create': '新建项目', 'project-delete': '删除项目',
  'user-update': '修改用户', 'user-delete': '删除用户', 'user-reset-password': '重置密码',
}
const ACTIONS = Object.keys(ACTION_LABELS)

const AuditPanel = {
  name: 'audit-panel',
  data() {
    return {
      // 筛选
      fUser: '',
      fAction: '',
      fProject: '',
      fFrom: '',
      fTo: '',
      // 列表
      entries: [],
      total: 0,
      page: 1,
      pageSize: 50,
      loading: false,
      lastRefresh: null,
      refreshMsg: '',
      // 列表读取失败（与 refreshMsg 的「已是最新」提示分开：一个管错误态，一个管状态回执）
      loadError: '',
      // 项目下拉
      projects: [],
    }
  },
  computed: {
    isAdmin() { return !!(window.PrivHub && window.PrivHub.isManager && window.PrivHub.isManager()) },
    pages() { return Math.max(1, Math.ceil(this.total / this.pageSize)) },
    /**
     * 列表区四态（2026-12-05 UI 第二批，套用备份面板外壳 .ad-pnl[data-state]）。
     * 顺序：错误 > 读取中 > 空 > 有数据。
     * 刷新时若已有记录则保持 data（只在按钮上提示读取中），不把已读记录清空成骨架屏。
     */
    listState() {
      if (this.loadError) return 'error'
      if (this.loading && !this.entries.length) return 'loading'
      if (!this.entries.length) return 'empty'
      return 'data'
    },
  },
  methods: {
    /* P0-3：历史记录 action 可能带 `audit:` 前缀（旧版 privhub-files 的写法）。
     * 服务端查询已归一，但列表行是原样回显的，这里同样剥掉前缀再查标签，
     * 否则同一条 mkdir 在新旧记录里会显示成两种样子。 */
    actionLabel(a) { const k = String(a == null ? '' : a).replace(/^audit:/, ''); return ACTION_LABELS[k] || k },
    fmtTime(at) {
      const d = new Date(at)
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    },
    filterParams(extra) {
      const q = new URLSearchParams()
      if (this.fUser.trim()) q.set('user', this.fUser.trim())
      if (this.fAction) q.set('action', this.fAction)
      if (this.fProject.trim()) q.set('project', this.fProject.trim())
      if (this.fFrom) q.set('from', String(new Date(this.fFrom + 'T00:00:00').getTime()))
      if (this.fTo) q.set('to', String(new Date(this.fTo + 'T23:59:59').getTime()))
      return q
    },
    async load() {
      this.loading = true
      try {
        const q = this.filterParams()
        q.set('limit', String(this.pageSize * this.pages))
        const r = await api('/privhub/api/audit?' + q.toString())
        if (r.ok) {
          this.entries = r.entries
          this.total = r.entries.length
          this.lastRefresh = Date.now()
          this.loadError = ''
        } else {
          this.loadError = r.error || '加载失败'
          this.refreshMsg = this.loadError
        }
      } catch (e) {
        this.loadError = String((e && e.message) || e) || '加载失败'
        this.refreshMsg = this.loadError
      } finally { this.loading = false }
    },
    async applyFilter() {
      this.page = 1
      await this.load()
    },
    async refresh() {
      // 实时刷新：拉取环形缓冲，把新条目合并到列表头部（不重置筛选/分页）
      const r = await api('/privhub/api/audit/recent')
      if (r.ok && r.entries.length) {
        const known = new Set(this.entries.map((e) => e.id))
        const fresh = r.entries.filter((e) => !known.has(e.id))
        if (fresh.length) {
          this.entries = [...fresh, ...this.entries].slice(0, this.pageSize * this.pages)
          this.total += fresh.length
          this.refreshMsg = '🔄 新增 ' + fresh.length + ' 条'
        } else {
          this.refreshMsg = '✅ 已是最新'
        }
        this.lastRefresh = Date.now()
      }
    },
    async exportCsv() {
      const q = this.filterParams()
      // 复用 api 的鉴权头；blob 触发下载（RFC 5987 文件名由服务端下发）
      const token = window.PrivHub.AUTH.token || ''
      const r = await fetch('/privhub/api/audit/export?' + q.toString(), { headers: { authorization: 'Bearer ' + token } })
      if (!r.ok) { window.PrivHub.toast('导出失败', 'error'); return }
      const blob = await r.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'audit-' + new Date().toISOString().slice(0, 10) + '.csv'
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    },
  },
  async mounted() {
    await this.load()
    const pr = await api('/privhub/api/projects')
    if (pr.ok) this.projects = pr.projects
    /* 2026-12-09 止血（蓝图前端篇 6.1「轮询只看前台」）：10 秒 → 30 秒，
     * 且页面不可见时不轮询（切走/最小化时停手）。组件卸载时清除，零残留。 */
    this._timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void this.refresh()
    }, 30000)
  },
  beforeUnmount() { if (this._timer) clearInterval(this._timer) },
  template: `
    <div class="view-page">
      <div class="view-inner">
        <h2>📋 审计日志</h2>
        <div class="modal-body">
          <!-- 筛选条：时间 / 操作 / 用户 / 项目 -->
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
            <input v-model="fFrom" type="date" style="padding:7px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text)" />
            <span style="color:var(--muted)">~</span>
            <input v-model="fTo" type="date" style="padding:7px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text)" />
            <select v-model="fAction" style="padding:7px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text)">
              <option value="">全部操作</option>
              <option v-for="a in ['login','logout','register','upload','mkdir','delete','rename','move','restore','purge','clean','project-create','project-delete','user-update','user-delete','user-reset-password']" :key="a" :value="a">{{ actionLabel(a) }}</option>
            </select>
            <input v-model="fUser" placeholder="操作者用户名" style="padding:7px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text);width:130px" />
            <select v-model="fProject" style="padding:7px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text)">
              <option value="">全部项目</option>
              <option v-for="p in projects" :key="p" :value="p">{{ p }}</option>
            </select>
            <button class="btn btn-primary" style="width:auto" @click="applyFilter">筛 选</button>
            <button class="small-btn" @click="exportCsv">⬇ 导出 CSV</button>
            <span style="font-size:12px;color:var(--muted)">{{ refreshMsg }}</span>
          </div>

          <!-- 列表：统一「加载 / 空 / 错误 / 有数据」四态外壳（2026-12-05 UI 第二批，
               复用管理控制台 styles.js 的 .ad-pnl[data-state]；样式集中在那边，本面板不自写）。 -->
          <div class="ad-pnl" :data-state="listState">
            <div class="ad-pnl-head">
              <span class="ad-pnl-title">🧾 审计记录</span>
              <span class="ad-pnl-tools">
                <span class="ad-dim" v-if="listState === 'data'">共 {{ total }} 条</span>
                <span class="ad-info" tabindex="0" role="button" aria-label="导出 CSV 说明">i<span class="ad-tip"><b>导出 CSV</b>把当前筛选条件下的审计记录下载成表格文件，便于离线核对或归档。导出的是筛选结果，不是全量；如需全量请先清空筛选。</span></span>
              </span>
            </div>

            <!-- 错误态 -->
            <div class="ad-pnl-body ad-pnl-state ad-st-error">
              <div class="ad-pnl-msg">
                <b>审计记录没取到</b>
                <p>{{ loadError || '服务器暂时没有响应。你现有的文件没有受影响，稍后重试即可。' }}</p>
                <div class="ad-actions"><button class="ad-btn ad-btn-primary ad-btn-sm" @click="load">重试</button></div>
              </div>
            </div>

            <!-- 加载态 -->
            <div class="ad-pnl-body ad-pnl-state ad-st-loading" aria-hidden="true">
              <div class="ad-skel"><i></i><i></i><i></i><i></i></div>
            </div>

            <!-- 空态 -->
            <div class="ad-pnl-body ad-pnl-state ad-st-empty">
              <div class="ad-pnl-msg">
                <b>没有符合条件的审计记录</b>
                <p>换个时间范围或清空筛选再试。审计记录保留 60 天，更早的记录会被自动清理。</p>
              </div>
            </div>

            <!-- 有数据态 -->
            <div class="ad-pnl-body tight ad-pnl-state ad-st-data">
              <div class="file-table-wrap" style="max-height:420px;overflow:auto">
                <div class="file-table-head" style="grid-template-columns:150px 110px 110px 1fr 200px">
                  <span>时间</span><span>用户</span><span>操作</span><span>目标</span><span>详情</span>
                </div>
                <div v-for="e in entries" :key="e.id" class="file-table-row" style="grid-template-columns:150px 110px 110px 1fr 200px;cursor:default">
                  <span class="col-time">{{ fmtTime(e.at) }}</span>
                  <span class="col-type">{{ e.user }}</span>
                  <span class="col-type"><span :class="e.action === 'login' || e.action === 'logout' || e.action === 'register' ? '' : ''">{{ actionLabel(e.action) }}</span></span>
                  <span class="col-name" :title="e.target">{{ e.target || '—' }}</span>
                  <span class="col-time" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" :title="e.detail">{{ e.detail || '' }}</span>
                </div>
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:10px;margin-top:8px;font-size:13px;color:var(--muted)">
            <span>共 {{ total }} 条（最近 {{ pageSize * pages }} 条窗口，60 天保留）</span>
            <span style="flex:1"></span>
            <button class="small-btn" :disabled="loading" @click="load">🔄 手动刷新</button>
          </div>
        </div>
        <div class="modal-foot">
          <button class="btn btn-ghost" @click="$emit('close')">关 闭</button>
        </div>
      </div>
    </div>
  `,
}

export default {
  id: 'privhub-admin-audit-panel',
  drawerWidth: 640,
  slots: {
    audit: AuditPanel,
  },
}
