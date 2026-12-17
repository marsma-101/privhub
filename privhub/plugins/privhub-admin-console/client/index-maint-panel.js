/**
 * index-maint-panel — 存储中心「索引运维」标签（2026-12-08 系统运维 UI 重排 v1）
 *
 * ## 为什么这一页需要存在
 *
 * 扁平存储把「文件在哪」从磁盘目录搬进了主索引（`privhub-svc-fileindex`）。
 * 于是有了两类只能由管理员主动做的事：
 *   1. **建哈希倒排表**：按内容哈希反查「同一个文件在哪些项目里」，查重与搬移
 *      预检都依赖它。老库第一次要逐文件读字节算 SHA-256，是分钟级后台任务。
 *   2. **看清单层**：每个项目有多少文件、多少字节 —— 一眼知道哪块最重。
 *
 * 这两个能力**后端早就有**（`/privhub/api/index/hash/build|status|summary`，
 * 全部 system_admin），但一直没有 UI —— 此前只能在命令行里敲。本文件只把已有
 * 接口接上，**不新增、不修改任何后端路由**。
 *
 * ## 纪律
 *
 * · 权限：后端已按 system_admin 拦截；前端拿到 403 时显示「仅系统管理员」，
 *   不假装成功、不空转轮询。
 * · 进度：建表是 202 异步任务，这里每 1.5 秒轮询一次 status，结束后停表。
 * · 不在待命槽跑：后端会拒绝（`standby`），这里如实显示原因。
 *
 * @module privhub-admin-console/client/index-maint-panel
 */

import { api } from './deps.js'
import { adminToast } from './toast.js'
import { AdminSkeleton } from './ui.js'

/** 统一取数：失败不抛。 */
async function vget(path) {
  try {
    const r = await api(path)
    if (r && r.ok) return { ok: true, data: r }
    return { ok: false, error: (r && r.error) || '接口返回失败', status: r && r.status }
  } catch (e) {
    return { ok: false, error: (e && e.message) || '网络错误' }
  }
}

const IndexMaintPanel = {
  name: 'admin-index-maint-panel',
  components: { AdminSkeleton },
  props: {
    reloadToken: { type: Number, default: 0 },
  },
  data() {
    return {
      loading: true,
      error: '',
      forbidden: false,
      status: null,       // hash/status：building / totalHashes / entries / progress / lastError
      summary: null,      // index/summary：projects[]（只给统计，不含明细）
      busy: false,
      _timer: null,
    }
  },
  computed: {
    /** 建表进度百分比（total=0 时给 null，不显示假进度）。 */
    pct() {
      const p = (this.status && this.status.progress) || null
      if (!p || !p.total) return null
      return Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)))
    },
    building() { return !!(this.status && this.status.building) },
    /** 总量摘要：哈希条数 / 参与条目数（取不到 = —）。 */
    totals() {
      const s = this.status
      if (!s) return null
      return { hashes: s.totalHashes || 0, entries: s.entries || 0, builtAt: s.builtAt || 0 }
    },
    projectRows() {
      return (this.summary && Array.isArray(this.summary.projects)) ? this.summary.projects : []
    },
  },
  mounted() { void this.load() },
  watch: {
    reloadToken() { void this.load() },
  },
  beforeUnmount() { this.stopPoll() },
  methods: {
    fmt(n) {
      const v = Number(n) || 0
      if (v < 1024) return v + ' B'
      const u = ['KB', 'MB', 'GB', 'TB']
      let x = v / 1024
      let i = 0
      while (x >= 1024 && i < u.length - 1) { x /= 1024; i++ }
      return (Math.round(x * 10) / 10) + ' ' + u[i]
    },
    fmtTime(ts) {
      const n = Number(ts)
      if (!n) return '—'
      try { return new Date(n).toLocaleString() } catch { return '—' }
    },
    stopPoll() { if (this._timer) { clearTimeout(this._timer); this._timer = null } },
    /**
     * 管理员可见性：运维操作的进度和结果必须对管理员可见，不能静默、不能黑盒。
     * 轮询容错——单次取数失败只是显示提示并重试，绝不 stopPoll 让进度"停住"。
     */
    async load() {
      this.loading = true
      const [st, sm] = await Promise.all([
        vget('/privhub/api/index/hash/status'),
        vget('/privhub/api/index/summary'),
      ])
      /* 403 = 当前不是系统管理员：整页给明确说明，不再重试。 */
      this.forbidden = !st.ok && /系统管理员|403|权限/.test(String(st.error || ''))
      this.status = st.ok ? st.data : null
      this.summary = sm.ok ? sm.data : null
      this.error = (!st.ok && !this.forbidden) ? st.error : ''
      this.loading = false
      if (st.ok && st.data && st.data.building) this.schedulePoll()
    },
    schedulePoll() {
      this.stopPoll()
      this._timer = setTimeout(() => { void this.poll() }, 1500)
    },
    /** 轮询直到后端明确 building=false；中途某次失败继续轮询，不让界面卡在假进度。 */
    async poll() {
      const r = await vget('/privhub/api/index/hash/status')
      if (!r.ok) {
        /* 取数失败：显示瞬时提示，1.5 秒后重试（不再直接停表）。 */
        this.error = '刷新进度失败，正在重试：' + (r.error || '未知错误')
        this.schedulePoll()
        return
      }
      this.error = ''
      this.status = r.data
      if (r.data.building) { this.schedulePoll(); return }
      /* building=false ⇒ 真正结束。缺失/失败进汇总，不弹红色异常框。 */
      this.stopPoll()
      adminToast(this.buildSummary(r.data), 'success')
    },
    /** 完成汇总：成功新算 / 跳过(已有哈希) / 缺失跳过 / 失败。缺失不是整体异常。 */
    buildSummary(s) {
      const p = (s && s.progress) || {}
      if (s && s.lastError) return '建表结束（含失败）：' + s.lastError
      const miss = Number(p.missing) || 0
      const suffix = miss ? '（' + miss + ' 个物理文件缺失已跳过）' : ''
      return '建表完成：新算 ' + (Number(p.computed) || 0) + ' · 跳过 ' + (Number(p.skipped) || 0)
        + ' · 缺失 ' + miss + ' · 失败 ' + (Number(p.failed) || 0) + suffix
    },
    async build() {
      if (this.building) return
      this.busy = true
      let r
      try { r = await api('/privhub/api/index/hash/build', { method: 'POST', body: '{}' }) }
      catch (e) { r = { ok: false, error: (e && e.message) || '网络错误' } }
      this.busy = false
      if (!r || !r.ok) { adminToast((r && r.error) || '启动建表失败', 'error'); return }
      adminToast('已开始建表（后台逐文件算哈希，进度见下方）', 'success')
      /* 立即取一次状态：既显示实时进度，也覆盖"瞬间完成"的情况（后端已 building=false）。 */
      await this.load()
      if (this.status && !this.status.building) {
        this.stopPoll()
        adminToast(this.buildSummary(this.status), 'success')
      }
    },
    refresh() { void this.load() },
  },
  template: `
    <div class="st-page">
      <AdminSkeleton v-if="loading" :rows="3"></AdminSkeleton>

      <div v-else-if="forbidden" class="ad-section-card">
        <div class="ad-section-card-head">
          <span class="ad-section-card-title">🧩 索引运维</span>
        </div>
        <div class="ad-warn-block" style="margin-top:6px;line-height:1.7">
          仅系统管理员可用。索引是「文件在哪」的唯一真源，重建/查看属于系统级操作。
        </div>
      </div>

      <template v-else>
        <div v-if="error" class="ad-warn-block" style="margin-bottom:12px">{{ error }}</div>

        <div class="ad-section-card">
          <div class="ad-section-card-head">
            <span class="ad-section-card-title">🧩 内容哈希索引</span>
            <span class="ad-chip" :class="building ? 'on' : 'off'">{{ building ? '建表中' : '空闲' }}</span>
          </div>
          <div class="ad-dim" style="line-height:1.7;margin-bottom:10px">
            按内容哈希建一张倒排表：同一个文件不管放在哪个项目、改没改名，都能被认出来。
            查重与搬移预检依赖它。首次建表要逐文件读一遍字节，是后台慢活，可以随时离开本页。
          </div>

          <div v-if="totals" class="st-hero" style="margin:0 0 10px">
            <div class="st-hero-main">
              <div class="st-hero-line">
                <span class="st-hero-k">已建哈希</span>
                <span class="st-hero-v">{{ totals.hashes }} 条 · 覆盖 {{ totals.entries }} 个条目</span>
              </div>
              <div class="st-hero-line">
                <span class="st-hero-k">最近建表</span>
                <span class="st-hero-v">{{ fmtTime(totals.builtAt) }}</span>
              </div>
            </div>
          </div>

          <div v-if="building" class="ad-dim" style="margin-bottom:8px">
            进度：{{ (status.progress && status.progress.done) || 0 }} / {{ (status.progress && status.progress.total) || 0 }}
            <span v-if="pct !== null">（{{ pct }}%）</span>
            · 新算 {{ (status.progress && status.progress.computed) || 0 }}
            · 跳过 {{ (status.progress && status.progress.skipped) || 0 }}
            · 缺失跳过 {{ (status.progress && status.progress.missing) || 0 }}
            · 失败 {{ (status.progress && status.progress.failed) || 0 }}
          </div>
          <div v-if="status && !building && status.summary" class="ad-hint-block" style="margin-bottom:8px">
            {{ status.summary }}
          </div>
          <div v-if="status && status.lastError" class="ad-warn-block" style="margin-bottom:8px">
            上次建表异常：{{ status.lastError }}
          </div>

          <div class="ad-actions">
            <button class="ad-btn ad-btn-primary ad-btn-sm" :disabled="busy || building" @click="build">
              {{ building ? '建表中…' : '重建哈希索引' }}
            </button>
            <button class="ad-btn ad-btn-sm" @click="refresh">刷新状态</button>
          </div>
        </div>

        <div class="ad-section-card" style="margin-top:14px">
          <div class="ad-section-card-head">
            <span class="ad-section-card-title">📋 项目清单（只给统计，不含明细）</span>
          </div>
          <div v-if="!projectRows.length" class="ad-dim">暂无数据（索引为空，或尚未扫描登记）。</div>
          <div v-else style="overflow-x:auto;border:1px solid var(--admin-border);border-radius:8px">
            <table style="width:100%;border-collapse:collapse;font-size:12px">
              <thead>
                <tr>
                  <th style="text-align:left;padding:5px 8px;color:var(--admin-text-muted)">项目</th>
                  <th style="text-align:right;padding:5px 8px;color:var(--admin-text-muted)">文件数</th>
                  <th style="text-align:right;padding:5px 8px;color:var(--admin-text-muted)">占用</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in projectRows" :key="p.project">
                  <td style="padding:5px 8px;border-top:1px solid var(--admin-border)">{{ p.project }}</td>
                  <td style="padding:5px 8px;border-top:1px solid var(--admin-border);text-align:right">{{ p.files }}</td>
                  <td style="padding:5px 8px;border-top:1px solid var(--admin-border);text-align:right">{{ fmt(p.bytes) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
    </div>
  `,
}

export { IndexMaintPanel }
