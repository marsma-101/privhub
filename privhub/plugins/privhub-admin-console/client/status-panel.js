/**
 * status-panel — G13 状态看板（管理控制台 → 系统运维 → 状态看板，builtin: status）
 *
 * 数据源（只读投影，本文件不存进度副本）：
 *   GET  /privhub/api/status/jobs             未完成/失败任务列表（后端读 I4.listIncomplete + progress）
 *   GET  /privhub/api/status/progress?job_id= 单任务进度（后端读 I4.progress）
 *   GET  /privhub/api/status/replay?job_id=   失败重放计划（后端读 I4.replayPlan）
 *   GET  /privhub/api/status/health           账本健康摘要
 *   GET  /privhub/api/status/drain            蓝绿切换前排空状态
 *   POST /privhub/api/status/retry {job_id}   逐任务「重试」（P2-32：原「重启」按钮改重试）
 *
 * 纪律：job_id 仅作关联键 —— 本界面只把它回传给后端查询，不调用任何 G7/G1 编排接口。
 * 零相对 import：桥与样式全部就地取用/内联，避免与壳层其它文件产生依赖。
 *
 * @module privhub-admin-console/client/status-panel
 */

const { api } = window.PrivHub

/** 单一取数口：失败不抛，交给界面显示局部错误（不整页白屏）。 */
async function req(path, opts) {
  try {
    const r = await api(path, opts)
    return r && r.ok ? r : { ok: false, error: (r && r.error) || '接口返回失败' }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

const STATUS_LABEL = { running: '进行中', done: '已完成', failed: '失败', cancelled: '已取消' }

const StatusPanel = {
  name: 'admin-status-panel',
  data() {
    return {
      jobs: [],
      health: null,
      drain: null,
      jobsLimit: 20,       // 与后端 /status/jobs 默认分页一致（阿后已加 limit/offset/total）
      jobsOffset: 0,
      jobsTotal: 0,
      jobsError: '',       // jobs 单独失败只提示这一块，不挡 health/drain
      loading: false,
      error: '',
      busyId: '',          // 正在提交重试的 job_id（逐任务禁重点击）
      expandedId: '',      // 展开查看原子步骤的任务
      plans: {},           // jobId → replayPlan（按需加载）
      lastRefresh: null,
      timer: null,
      note: '',
    }
  },
  computed: {
    running() { return this.jobs.filter((j) => j.status === 'running') },
    failed() { return this.jobs.filter((j) => j.status === 'failed' || Number(j.failed) > 0) },
  },
  mounted() {
    this.load()
    // 10s 轮询（与审计面板同口径）：任务状态会变，停在一屏静态数字没有意义。
    this.timer = setInterval(() => { if (!this.busyId) this.load(true) }, 10000)
  },
  beforeUnmount() { if (this.timer) { clearInterval(this.timer); this.timer = null } },
  methods: {
    fmtTime(at) {
      if (!at) return '—'
      const d = new Date(at)
      if (isNaN(d.getTime())) return '—'
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
        + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    },
    statusLabel(s) { return STATUS_LABEL[s] || s || '未知' },
    /* percent 必须是不带参数的 computed 缓存值，而模板按 percent(j) 调用——
     * 放在 computed 下会先求成数字再被调用，抛 TypeError: percent is not a function。 */
    percent(j) {
      const total = Number(j && j.total) || 0
      return total > 0 ? Math.round((Number(j.ok) / total) * 100) : 0
    },
    async load(silent = false) {
      if (!silent) { this.loading = true; this.error = '' }
      const [jobs, health, drain] = await Promise.all([
        req('/privhub/api/status/jobs?limit=' + this.jobsLimit + '&offset=' + this.jobsOffset),
        req('/privhub/api/status/health'),
        req('/privhub/api/status/drain'),
      ])
      this.loading = false
      /* jobs 慢/失败不再挡住已返回的 health/drain —— 三块各自独立赋值。 */
      if (jobs.ok) {
        this.jobs = jobs.jobs || []
        this.note = jobs.note || ''
        this.jobsTotal = Number(jobs.total) || 0
        this.jobsError = ''
      } else {
        this.jobs = []
        this.jobsError = jobs.error || '任务列表读取失败'
      }
      this.health = health.ok ? health : null
      this.drain = drain.ok ? drain : null
      this.lastRefresh = Date.now()
      // 已展开的任务刷新后重取计划（原子列表可能变了）
      if (this.expandedId) await this.loadPlan(this.expandedId, true)
    },
    async loadPlan(jobId, silent = false) {
      const r = await req('/privhub/api/status/replay?job_id=' + encodeURIComponent(jobId))
      if (r.ok) this.$set ? this.$set(this.plans, jobId, r.plan) : (this.plans[jobId] = r.plan)
      else if (!silent) this.error = r.error
    },
    toggleExpand(job) {
      if (this.expandedId === job.jobId) { this.expandedId = ''; return }
      this.expandedId = job.jobId
      if (!this.plans[job.jobId]) void this.loadPlan(job.jobId)
    },
    /**
     * 逐任务「重试」（不是重启服务）：
     * 先确认重放计划可重放，再发一次请求；成功后刷新列表（进度仍以 I4 为准）。
     */
    async retry(job) {
      if (this.busyId) return
      const plan = await req('/privhub/api/status/replay?job_id=' + encodeURIComponent(job.jobId))
      if (!plan.ok) { this.error = plan.error; return }
      if (!plan.plan || !plan.plan.replayable) {
        this.error = (plan.plan && plan.plan.reason) || '该任务不可重试（仅失败任务可重试）'
        return
      }
      const resume = plan.plan.resumeFrom || 1
      if (!window.confirm('对任务「' + (job.action || job.jobId) + '」发起重试？将从第 ' + resume + ' 个原子续跑。\n\njob_id：' + job.jobId)) return
      this.busyId = job.jobId
      this.error = ''
      try {
        const r = await req('/privhub/api/status/retry', {
          method: 'POST', body: JSON.stringify({ job_id: job.jobId }),
        })
        if (!r.ok) this.error = r.error
        else this.error = '重试请求已登记（从第 ' + resume + ' 个原子续跑）；实际执行由编排方消费事件完成，稍后自动刷新进度。'
        await this.load(true)
      } finally {
        this.busyId = ''
      }
    },
  },
  template: `
    <div class="ad-status">
      <div class="ad-status-head">
        <div>
          <div class="ad-status-title">📶 状态看板</div>
          <div class="ad-status-sub">任务进度来自 I4 日志账本（按 job_id 关联读取）；job_id 仅作关联键，不直接调用编排插件。</div>
        </div>
        <div class="ad-status-actions">
          <span v-if="lastRefresh" class="ad-status-meta">更新 {{ fmtTime(lastRefresh) }}</span>
          <button class="ad-btn" @click="load()" :disabled="loading">{{ loading ? '刷新中…' : '刷新' }}</button>
        </div>
      </div>

      <div v-if="error" class="ad-status-err">{{ error }}</div>
      <div v-if="jobsError" class="ad-status-hint">任务列表：{{ jobsError }}（下方账本健康 / 排空状态不受影响）</div>

      <div class="ad-status-cards">
        <div class="ad-status-card">
          <div class="ad-status-card-v">{{ health ? (health.healthy ? '正常' : '异常') : '—' }}</div>
          <div class="ad-status-card-l">账本健康</div>
        </div>
        <div class="ad-status-card">
          <div class="ad-status-card-v">{{ health && health.jobs ? health.jobs.incomplete : '—' }}</div>
          <div class="ad-status-card-l">未完成任务</div>
        </div>
        <div class="ad-status-card">
          <div class="ad-status-card-v">{{ running.length }}</div>
          <div class="ad-status-card-l">当前列表中进行中</div>
        </div>
        <div class="ad-status-card">
          <div class="ad-status-card-v">{{ failed.length }}</div>
          <div class="ad-status-card-l">失败任务</div>
        </div>
        <div class="ad-status-card">
          <div class="ad-status-card-v">{{ drain ? (drain.drained ? '可切换' : '未排空') : '—' }}</div>
          <div class="ad-status-card-l">蓝绿切换排空</div>
        </div>
      </div>
      <div v-if="drain && !drain.drained" class="ad-status-hint">{{ drain.hint }}</div>

      <div v-if="loading && !jobs.length" class="ad-status-empty">加载中…</div>
      <div v-else-if="jobsError && !jobs.length" class="ad-status-empty">任务列表暂不可用，上方账本健康与排空状态仍正常显示。</div>
      <div v-else-if="!jobs.length" class="ad-status-empty">当前没有未完成的任务。失败且已收口的任务可在审计日志中按 job_id 查询。</div>
      <div v-else class="ad-status-body">
        <div v-for="j in jobs" :key="j.jobId" class="ad-status-job" :class="'st-' + j.status">
          <div class="ad-status-job-head">
            <span class="ad-status-badge" :class="'st-' + j.status">{{ statusLabel(j.status) }}</span>
            <span class="ad-status-job-action">{{ j.action || '（未命名任务）' }}</span>
            <code class="ad-status-job-id" :title="'I4 任务关联键：' + j.jobId">{{ j.jobId }}</code>
            <span v-if="j.target" class="ad-status-job-target">{{ j.target }}</span>
            <span class="ad-status-job-time">{{ fmtTime(j.openedAt) }}</span>
          </div>
          <div class="ad-status-progress">
            <div class="ad-status-bar"><i :style="{ width: percent(j) + '%' }"></i></div>
            <span class="ad-status-count">{{ j.ok }} / {{ j.total }} 原子 · {{ percent(j) }}%</span>
          </div>
          <div v-if="j.error" class="ad-status-job-err">{{ j.error }}</div>
          <div class="ad-status-job-actions">
            <button class="ad-btn ad-btn-sm" @click="toggleExpand(j)">{{ expandedId === j.jobId ? '收起步骤' : '查看原子步骤' }}</button>
            <button class="ad-btn ad-btn-sm ad-btn-primary" :disabled="busyId === j.jobId || j.status !== 'failed'"
                    :title="j.status === 'failed' ? '逐任务重试（非重启服务）' : '仅失败任务可重试'"
                    @click="retry(j)">{{ busyId === j.jobId ? '提交中…' : '重试' }}</button>
          </div>
          <div v-if="expandedId === j.jobId" class="ad-status-steps">
            <div v-if="!plans[j.jobId]" class="ad-status-empty">加载重放计划…</div>
            <template v-else>
              <div v-if="plans[j.jobId].reason" class="ad-status-hint">{{ plans[j.jobId].reason }}</div>
              <div v-if="plans[j.jobId].resumeFrom" class="ad-status-hint">将从第 {{ plans[j.jobId].resumeFrom }} 个原子续跑</div>
              <div v-for="s in plans[j.jobId].steps" :key="s.seq" class="ad-status-step" :class="'st-' + s.status">
                <span class="ad-status-step-seq">{{ s.seq }}</span>
                <span class="ad-status-step-action">{{ s.action }}</span>
                <span v-if="s.target" class="ad-status-step-target">{{ s.target }}</span>
                <span class="ad-status-step-status">{{ s.status === 'ok' ? '✅' : '❌' }}</span>
                <span v-if="s.error" class="ad-status-step-err">{{ s.error }}</span>
              </div>
            </template>
          </div>
        </div>
      </div>
      <div v-if="jobsTotal > jobsLimit" class="ad-status-pager">
        <button class="ad-btn ad-btn-sm" :disabled="jobsOffset === 0" @click="jobsOffset = Math.max(0, jobsOffset - jobsLimit); load(true)">上一页</button>
        <span class="ad-status-meta">第 {{ jobsOffset + 1 }}–{{ Math.min(jobsOffset + jobsLimit, jobsTotal) }} / {{ jobsTotal }} 条</span>
        <button class="ad-btn ad-btn-sm" :disabled="jobsOffset + jobsLimit >= jobsTotal" @click="jobsOffset += jobsLimit; load(true)">下一页</button>
      </div>
      <div v-if="note" class="ad-status-foot">{{ note }}</div>
    </div>
  `,
}

/* 内联样式（前缀 ad-status-，不与骨架 137 个类名冲突；dev-g16 槽位裁剪不影响本页）。 */
const STYLE = `
.ad-status{padding:18px 22px;color:var(--ad-text,var(--text));font-size:13px}
.ad-status-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}
.ad-status-title{font-size:17px;font-weight:600}
.ad-status-sub{font-size:12px;color:var(--ad-dim,var(--muted));margin-top:4px}
.ad-status-actions{display:flex;align-items:center;gap:10px;flex-shrink:0}
.ad-status-meta{font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-err{padding:9px 12px;border-radius:6px;background:rgba(248,81,73,.12);color:#f85149;margin-bottom:12px}
.ad-status-hint{padding:8px 12px;border-radius:6px;background:rgba(210,153,34,.12);color:var(--ad-warn,#d29922);margin:8px 0;font-size:12px}
.ad-status-cards{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:14px}
.ad-status-card{min-width:120px;padding:10px 14px;border:1px solid var(--ad-border,var(--line));border-radius:8px;background:var(--ad-card,var(--bg))}
.ad-status-card-v{font-size:20px;font-weight:600}
.ad-status-card-l{font-size:11px;color:var(--ad-dim,var(--muted));margin-top:2px}
.ad-status-empty{padding:28px;text-align:center;color:var(--ad-dim,var(--muted))}
.ad-status-body{display:flex;flex-direction:column;gap:10px}
.ad-status-job{border:1px solid var(--ad-border,var(--line));border-radius:8px;padding:12px 14px;background:var(--ad-card,var(--bg))}
.ad-status-job.st-failed{border-color:rgba(248,81,73,.5)}
.ad-status-job-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ad-status-badge{padding:2px 8px;border-radius:10px;font-size:11px;background:rgba(88,166,255,.15);color:#58a6ff}
.ad-status-badge.st-failed{background:rgba(248,81,73,.15);color:#f85149}
.ad-status-badge.st-done{background:rgba(63,185,80,.15);color:#3fb950}
.ad-status-job-action{font-weight:600}
.ad-status-job-id{font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-job-target{font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-job-time{margin-left:auto;font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-progress{display:flex;align-items:center;gap:10px;margin-top:10px}
.ad-status-bar{flex:1;height:7px;border-radius:4px;background:var(--ad-border,var(--line));overflow:hidden}
.ad-status-bar i{display:block;height:100%;background:var(--ad-primary,#58a6ff);transition:width .3s}
.ad-status-count{font-size:11px;color:var(--ad-dim,var(--muted));white-space:nowrap}
.ad-status-job-err{margin-top:8px;color:#f85149;font-size:12px}
.ad-status-job-actions{display:flex;gap:8px;margin-top:10px}
.ad-status-steps{margin-top:10px;border-top:1px dashed var(--ad-border,var(--line));padding-top:8px}
.ad-status-step{display:flex;gap:8px;align-items:center;padding:3px 0;font-size:12px}
.ad-status-step-seq{width:20px;text-align:right;color:var(--ad-dim,var(--muted))}
.ad-status-step-target{color:var(--ad-dim,var(--muted))}
.ad-status-step-status{margin-left:auto}
.ad-status-step-err{color:#f85149}
.ad-status-foot{margin-top:14px;font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-pager{display:flex;align-items:center;gap:10px;justify-content:center;margin-top:14px}
.ad-status .ad-btn{padding:5px 11px;border-radius:6px;border:1px solid var(--ad-border,var(--line));background:var(--ad-bg,var(--bg));color:inherit;cursor:pointer;font-size:12px}
.ad-status .ad-btn:disabled{opacity:.5;cursor:not-allowed}
.ad-status .ad-btn-sm{padding:3px 9px;font-size:11px}
.ad-status .ad-btn-primary{border-color:var(--ad-primary,#58a6ff);color:var(--ad-primary,#58a6ff)}
`

if (typeof document !== 'undefined' && !document.getElementById('ad-status-style')) {
  const el = document.createElement('style')
  el.id = 'ad-status-style'
  el.textContent = STYLE
  document.head.appendChild(el)
}

export { StatusPanel }
