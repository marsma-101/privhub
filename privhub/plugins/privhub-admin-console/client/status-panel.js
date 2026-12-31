/**
 * status-panel — G13 状态看板（管理控制台 → 系统运维 → 状态看板，builtin: status）
 *
 * 数据源（只读投影，本文件不存进度副本）：
 *   GET  /privhub/api/status/jobs             未完成/失败任务列表（后端读 I4.listIncomplete + progress）
 *   GET  /privhub/api/status/progress?job_id= 单任务进度（后端读 I4.progress）
 *   GET  /privhub/api/status/replay?job_id=   失败重放计划（后端读 I4.replayPlan）
 *   GET  /privhub/api/status/health           账本健康摘要
 *   GET  /privhub/api/status/drain            蓝绿切换前排空状态（含 stale/staleJobs 僵尸维度）
 *   GET  /privhub/api/gitbackup/status        自动备份暂停/退避/失败原因（issue#18 小白 REVISE）
 *   POST /privhub/api/status/retry {job_id}   逐任务「重试」（P2-32：原「重启」按钮改重试）
 *   POST /privhub/api/status/close {job_id}   管理员人工收口超时僵尸（issue#13 §6.3，仅 sys_admin）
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
      /** issue#18：已收口失败任务 + g8:* 告警（后端 /status/jobs 附加字段，不混入未完成 jobs）。 */
      failedJobs: [],
      alerts: [],
      backupStatus: null,
      health: null,
      drain: null,
      jobsLimit: 20,       // 与后端 /status/jobs 默认分页一致（阿后已加 limit/offset/total）
      jobsOffset: 0,
      jobsTotal: 0,
      jobsError: '',       // jobs 单独失败只提示这一块，不挡 health/drain
      loading: false,
      error: '',
      busyId: '',          // 正在提交重试的 job_id（逐任务禁重点击）
      closeBusyId: '',     // 正在提交「人工收口」的 job_id（issue#13 §6.3，逐任务禁重点击）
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
    /** issue#18：失败任务总数 = 列表内失败 + 已收口失败（绝不再显示「失败任务 0」冒充成功）。 */
    failedCount() { return this.failed.length + (this.failedJobs ? this.failedJobs.length : 0) },
    /** issue#18 小白 REVISE：自动备份暂停/退避/失败原因与怎么恢复的大白话。 */
    backupPauseText() {
      const s = this.backupStatus
      if (!s) return ''
      const n = Number(s.consecutiveFailures) || 0
      const reason = String(s.lastError || s.gitProbeReason || '').trim()
      if (s.paused) {
        const until = s.pausedUntil ? this.fmtTime(s.pausedUntil).slice(11, 16) : '稍后'
        const hours = s.pausedUntil ? Math.max(1, Math.round((Number(s.pausedUntil) - Date.now()) / 3600000)) : 6
        return '自动备份已暂停：连续失败 ' + n + ' 次，先停约 ' + hours + ' 小时，到 ' + until + ' 才会再试；'
          + '这段时间不会每 60 分钟再冒出一个新空壳任务。'
          + (reason ? '最近一次失败原因：' + reason + '。' : '')
          + '到点会自动重试；一旦成功，失败次数和暂停状态会自动清零，不用手工改配置。'
      }
      if (n > 0 || reason) {
        return '自动备份最近失败过 ' + n + ' 次，正在退避等待下次尝试，不会每 60 秒反复重试。'
          + (reason ? '最近一次失败原因：' + reason + '。' : '')
          + '成功后会自动清零，不用手工改配置。'
      }
      return ''
    },
    /**
     * 任务列表区的四态（2026-12-05 UI 第二批，套用备份面板外壳）。
     * 顺序：出错 > 读取中 > 空 > 有数据。刷新时已有列表保持 data，
     * 只在刷新按钮上提示「刷新中…」，不把已读任务清空成骨架屏。
     * 注意 jobsError 与顶层 error 分开：jobs 失败只影响这一块，
     * 账本健康 / 排空卡片仍正常显示（既有行为不变）。
     */
    jobsState() {
      if (this.jobsError) return 'error'
      if (this.loading && !this.jobs.length) return 'loading'
      if (!this.jobs.length) return 'empty'
      return 'data'
    },
    /**
     * issue#13 §6.3：僵尸任务 id 集合（后端 /status/drain 的 staleJobs 是权威来源）。
     * 只认后端单列的僵尸，不在前端按时间二次判定，避免与后端 24h 口径漂移。
     */
    staleIds() {
      const set = new Set()
      const list = this.drain && Array.isArray(this.drain.staleJobs) ? this.drain.staleJobs : []
      for (const x of list) if (x && x.jobId) set.add(x.jobId)
      return set
    },
    staleCount() {
      if (!this.drain) return 0
      return Number(this.drain.stale) || this.staleIds.size
    },
    /**
     * issue#17：0 原子空壳 jobId 集合（后端 /status/drain 的 emptyShells 是权威来源）。
     * 与僵尸一样可收口，但徽标与确认文案分开，避免把「刚中断的空备份」说成「24h 僵尸」。
     */
    emptyShellIds() {
      const set = new Set()
      const list = this.drain && Array.isArray(this.drain.emptyShells) ? this.drain.emptyShells : []
      for (const x of list) if (x && x.jobId) set.add(x.jobId)
      return set
    },
    closableIds() {
      return new Set([...this.staleIds, ...this.emptyShellIds])
    },
  },
  mounted() {
    this.load()
    /* 2026-12-09 止血（蓝图前端篇 6.1「轮询只看前台」）：
     *   ① 10 秒 → 30 秒：任务状态不需要 10 秒粒度，旧频率在生产上等于每 10 秒
     *      把 68 MB 账本整本解 20 遍（B1 修好后已不痛，但仍是无意义的常驻负载）；
     *   ② 页面不可见就不轮询：切到别的标签页/最小化时停手，回到前台再补一次。
     * 两处都是「少做事」而非「改行为」——手动刷新按钮、切页重挂都不受影响。 */
    this.timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      if (!this.busyId) this.load(true)
    }, 30000)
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
    /** issue#18 小白 REVISE：把 g8:* 告警码翻译成用户看得懂的话。 */
    alertLabel(a) {
      const map = {
        'g8:job-open-failed': '自动备份没能登记任务（账本开记录失败）',
        'g8:job-atom-failed': '自动备份没能记下步骤（账本写原子失败）',
        'g8:job-close-failed': '自动备份没能正常收尾（任务可能停在「运行中」）',
        'backup:engine-not-ready': '备份引擎未就绪，这一轮没有启动备份',
        'backup:orphan-closed': '已自动收口一个历史空跑任务',
      }
      return map[a] || a || '未知告警'
    },
    /** issue#13 §6.3：收口入口仅系统管理员可见（与后端 adminOnly 同门槛）。做成方法而非 computed，
     *  避免把非响应式的 window.PrivHub.AUTH 缓存成定值（登录后角色变化也要即时反映）。 */
    isAdmin() {
      const u = window.PrivHub && window.PrivHub.AUTH && window.PrivHub.AUTH.user
      return !!u && (u.role === 'sys_admin' || u.role === 'system_admin')
    },
    /**
     * issue#13 §6.3：僵尸任务的状态徽标。后端已按 openedAt>24h 单列 staleJobs，
     * 这里只做「投影」——把同一 jobId 的任务标成「僵尸/超时」，不再显示「进行中」，
     * 否则管理员从看板看不出它卡住。健康任务（不在 staleJobs）走原 statusLabel，零变化。
     */
    jobLabel(j) {
      if (this.emptyShellIds.has(j.jobId)) return '空跑/待收口'
      return this.staleIds.has(j.jobId) ? '僵尸/超时' : this.statusLabel(j.status)
    },
    /**
     * issue#13 §6.3 / issue#17：管理员人工收口僵尸或 0 原子空壳出口。后端 /status/close
     * 已做二次门禁（仅 sys_admin + 仅 running，且僵尸 >24h 或空壳 >5 分钟），前端这里
     * 只按「后端单列的僵尸 / emptyShells」显按钮，并对非管理员隐藏，危险动作先确认。
     */
    async closeStale(job) {
      if (!this.isAdmin() || !this.closableIds.has(job.jobId) || this.closeBusyId) return
      const shell = this.emptyShellIds.has(job.jobId)
      const label = shell ? '0 原子空跑任务' : '僵尸任务'
      if (!window.confirm('人工收口' + label + '「' + (job.action || job.jobId) + '」？\n\n'
        + (shell ? '该任务超过 5 分钟仍 0 原子、没有任何可续跑步骤' : '该任务超过 24h 仍 running')
        + '，将标记为 failed 并退出排空阻塞；此操作记入审计日志。\n\njob_id：' + job.jobId)) return
      this.closeBusyId = job.jobId
      this.error = ''
      try {
        const r = await req('/privhub/api/status/close', {
          method: 'POST', body: JSON.stringify({ job_id: job.jobId, reason: '管理员从状态看板人工收口' + label }),
        })
        if (!r.ok) this.error = r.error
        else this.error = label + '已收口为 failed，不再计入排空阻塞；稍后自动刷新进度。'
        await this.load(true)
      } finally {
        this.closeBusyId = ''
      }
    },
    /* percent 必须是不带参数的 computed 缓存值，而模板按 percent(j) 调用——
     * 放在 computed 下会先求成数字再被调用，抛 TypeError: percent is not a function。 */
    percent(j) {
      const total = Number(j && j.total) || 0
      return total > 0 ? Math.round((Number(j.ok) / total) * 100) : 0
    },
    async load(silent = false) {
      if (!silent) { this.loading = true; this.error = '' }
      const [jobs, health, drain, backup] = await Promise.all([
        req('/privhub/api/status/jobs?limit=' + this.jobsLimit + '&offset=' + this.jobsOffset),
        req('/privhub/api/status/health'),
        req('/privhub/api/status/drain'),
        req('/privhub/api/gitbackup/status'),
      ])
      this.loading = false
      /* jobs 慢/失败不再挡住已返回的 health/drain —— 三块各自独立赋值。 */
      if (jobs.ok) {
        this.jobs = jobs.jobs || []
        this.failedJobs = jobs.failedJobs || []
        this.alerts = jobs.alerts || []
        this.note = jobs.note || ''
        this.jobsTotal = Number(jobs.total) || 0
        this.jobsError = ''
      } else {
        this.jobs = []
        this.failedJobs = []
        this.alerts = []
        this.jobsError = jobs.error || '任务列表读取失败'
      }
      this.health = health.ok ? health : null
      this.drain = drain.ok ? drain : null
      this.backupStatus = backup.ok ? backup : null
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
          method: 'POST', body: JSON.stringify({ job_id: job.jobId, confirm: true }),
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
      <!-- jobsError 的可见反馈收进下方任务区的四态外壳错误态（2026-12-05 第二批），
           不再另起一条重复提示；账本健康 / 排空卡片始终独立显示，不受影响。 -->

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
        <div class="ad-status-card" :class="failedCount > 0 ? 'ad-status-fail-card' : ''">
          <div class="ad-status-card-v">{{ failedCount }}</div>
          <div class="ad-status-card-l">失败任务</div>
        </div>
        <div class="ad-status-card">
          <div class="ad-status-card-v">{{ drain ? (drain.drained ? '可切换' : '未排空') : '—' }}</div>
          <div class="ad-status-card-l">蓝绿切换排空</div>
        </div>
        <div v-if="staleCount > 0" class="ad-status-card ad-status-stale-card">
          <div class="ad-status-card-v">{{ staleCount }}</div>
          <div class="ad-status-card-l">超时僵尸任务</div>
        </div>
      </div>
      <!-- issue#13 §6.3：原来只有 !drained 才显示 hint，纯僵尸场景（drained=true、stale>0）
           把「手动收口」指引藏了。改为「未排空 或 有僵尸」都显示；健康态仍不显示，零变化。 -->
      <!-- issue#18 小白 REVISE：自动备份暂停/退避原因与恢复办法大白话，绝不让「正常」冒充失败 -->
      <div v-if="backupPauseText" class="ad-status-alert" data-role="backup-pause-banner">⏸ {{ backupPauseText }}</div>

      <div v-if="drain && (!drain.drained || staleCount > 0 || emptyShellIds.size > 0)" class="ad-status-hint">{{ drain.hint }}</div>

      <!-- 任务列表：统一「加载 / 空 / 错误 / 有数据」四态外壳（2026-12-05 第二批）。
           账本健康 / 排空卡片在上面独立渲染，jobs 失败只影响这一块（既有行为不变）。 -->
      <div class="ad-pnl" :data-state="jobsState">
        <div class="ad-pnl-head">
          <span class="ad-pnl-title">📋 未完成任务</span>
          <span class="ad-pnl-tools">
            <span class="ad-info" tabindex="0" role="button" aria-label="重试说明">i<span class="ad-tip"><b>重试</b>对失败的任务从断点继续跑，不是重启服务。只有失败任务可点；重试请求登记后，实际执行由后台消费事件完成，进度稍后自动刷新。</span></span>
          </span>
        </div>

        <!-- 错误态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-error">
          <div class="ad-pnl-msg">
            <b>任务列表没取到</b>
            <p>{{ jobsError || '服务器暂时没有响应。上方的账本健康与排空状态不受影响，稍后重试即可。' }}</p>
            <div class="ad-actions"><button class="ad-btn ad-btn-primary ad-btn-sm" @click="load()">重试</button></div>
          </div>
        </div>

        <!-- 加载态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-loading" aria-hidden="true">
          <div class="ad-skel"><i></i><i></i><i></i></div>
        </div>

        <!-- 空态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-empty">
          <div class="ad-pnl-msg">
            <b>当前没有未完成的任务</b>
            <p>任务全部跑完时会停在这里。失败且已收口的任务可在审计日志中按 job_id 查询。</p>
          </div>
        </div>

        <!-- 有数据态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-data">
          <div class="ad-status-body">
            <div v-for="j in jobs" :key="j.jobId" class="ad-status-job" :class="closableIds.has(j.jobId) ? 'st-stale' : 'st-' + j.status">
              <div class="ad-status-job-head">
                <span class="ad-status-badge" :class="closableIds.has(j.jobId) ? 'st-stale' : 'st-' + j.status">{{ jobLabel(j) }}</span>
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
                <!-- issue#13 §6.3 / issue#17：僵尸与 0 原子空壳的管理员人工收口出口；非管理员隐藏（后端还有 adminOnly 二次门禁） -->
                <button v-if="isAdmin() && closableIds.has(j.jobId)" class="ad-btn ad-btn-sm ad-btn-stale"
                        :disabled="closeBusyId === j.jobId"
                        :title="emptyShellIds.has(j.jobId)
                          ? '仅系统管理员：把超过 5 分钟仍 0 原子的空跑任务收口为 failed（记入审计）'
                          : '仅系统管理员：把超过 24h 仍 running 的僵尸任务收口为 failed（记入审计）'"
                        @click="closeStale(j)">{{ closeBusyId === j.jobId ? '收口中…' : (emptyShellIds.has(j.jobId) ? '人工收口空跑' : '人工收口僵尸') }}</button>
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
        </div>
      </div>

      <!-- issue#18 小白 REVISE：已收口失败任务清单（写清哪次备份、什么时间、错在哪） -->
      <div v-if="failedJobs.length" class="ad-status-failed" data-role="failed-jobs">
        <div class="ad-status-title-sub">❌ 失败任务（已收口，不会挡住切换，但请查明原因）</div>
        <div v-for="f in failedJobs" :key="f.jobId" class="ad-status-alert-row">
          <div class="ad-status-job-head">
            <span class="ad-status-badge st-failed">失败</span>
            <span class="ad-status-job-action">{{ f.action || '（未命名任务）' }}</span>
            <code class="ad-status-job-id">{{ f.jobId }}</code>
            <span class="ad-status-job-time">{{ fmtTime(f.closedAt || f.openedAt) }}</span>
          </div>
          <div v-if="f.error" class="ad-status-job-err">失败原因：{{ f.error }}</div>
          <div class="ad-status-count">{{ f.ok }} / {{ f.total }} 原子 · {{ f.failed }} 步失败</div>
        </div>
      </div>

      <!-- issue#18 小白 REVISE：g8:* 告警（人话翻译 + 原始原因，不甩裸错误码了事） -->
      <div v-if="alerts.length" class="ad-status-failed" data-role="g8-alerts">
        <div class="ad-status-title-sub">⚠️ 备份告警记录（最近 {{ alerts.length }} 条）</div>
        <div v-for="(a, i) in alerts" :key="(a.at || '') + '-' + (a.action || '') + '-' + i" class="ad-status-alert-row">
          <div class="ad-status-job-head">
            <span class="ad-status-badge st-stale">告警</span>
            <span class="ad-status-job-action">{{ alertLabel(a.action) }}</span>
            <span class="ad-status-job-time">{{ fmtTime(a.at) }}</span>
          </div>
          <div v-if="a.detail" class="ad-status-job-err">{{ a.detail }}</div>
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

/* 内联样式（前缀 ad-status-，不与骨架 137 个类名冲突；dev-g16 槽位裁剪不影响本页）。
 * 2026-12-05 UI 第一批：清除写死的 GitHub 深色色值（#58a6ff / #f85149 / #3fb950 /
 * #d29922 及其 rgba 底），一律改走骨架双主题语义令牌（--accent/--danger/--ok/--warn
 * 与各自 -soft 淡底）。浅色主题下这些文字对比度均 ≥4.5:1（--accent 5.00、--danger 5.60、
 * --ok 5.71、--warn 5.02，见 frontend/index.html 令牌层注释）。 */
const STYLE = `
.ad-status{padding:18px 22px;color:var(--ad-text,var(--text));font-size:13px}
.ad-status-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}
.ad-status-title{font-size:17px;font-weight:600}
.ad-status-sub{font-size:12px;color:var(--ad-dim,var(--muted));margin-top:4px}
.ad-status-actions{display:flex;align-items:center;gap:10px;flex-shrink:0}
.ad-status-meta{font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-err{padding:9px 12px;border-radius:6px;background:var(--danger-soft,var(--ad-soft-danger,#fbeaea));color:var(--danger,#b83c3c);margin-bottom:12px}
.ad-status-hint{padding:8px 12px;border-radius:6px;background:var(--warn-soft,var(--ad-soft-warn,#fdf3e6));color:var(--ad-warn,var(--warn,#b45309));margin:8px 0;font-size:12px}
.ad-status-cards{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:14px}
.ad-status-card{min-width:120px;padding:10px 14px;border:1px solid var(--ad-border,var(--line));border-radius:8px;background:var(--ad-card,var(--bg))}
.ad-status-card-v{font-size:20px;font-weight:600}
.ad-status-card-l{font-size:11px;color:var(--ad-dim,var(--muted));margin-top:2px}
.ad-status-stale-card{border-color:var(--warn,#b45309)}
.ad-status-stale-card .ad-status-card-v{color:var(--warn,#b45309)}
.ad-status-fail-card{border-color:var(--danger,#b83c3c)}
.ad-status-fail-card .ad-status-card-v{color:var(--danger,#b83c3c)}
/* issue#18 小白 REVISE：暂停/失败/告警区一律语义色令牌，不写死颜色 */
.ad-status-alert{padding:10px 14px;border-radius:6px;background:var(--warn-soft,var(--ad-soft-warn,#fdf3e6));color:var(--ad-warn,var(--warn,#b45309));margin:8px 0;font-size:12px;line-height:1.7;border:1px solid var(--warn,#b45309)}
.ad-status-failed{margin-top:14px;border:1px solid var(--danger,#b83c3c);border-radius:8px;padding:12px 14px;background:var(--ad-card,var(--bg))}
.ad-status-title-sub{font-size:14px;font-weight:600;color:var(--danger,#b83c3c);margin-bottom:8px}
.ad-status-alert-row{padding:8px 0;border-top:1px dashed var(--ad-border,var(--line));font-size:12px}
.ad-status-empty{padding:28px;text-align:center;color:var(--ad-dim,var(--muted))}
.ad-status-body{display:flex;flex-direction:column;gap:10px}
.ad-status-job{border:1px solid var(--ad-border,var(--line));border-radius:8px;padding:12px 14px;background:var(--ad-card,var(--bg))}
.ad-status-job.st-failed{border-color:var(--danger,#b83c3c)}
.ad-status-job-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ad-status-badge{padding:2px 8px;border-radius:10px;font-size:11px;background:var(--accent-soft,var(--ad-soft-accent,#e7edf9));color:var(--accent,#3a63be)}
.ad-status-badge.st-failed{background:var(--danger-soft,var(--ad-soft-danger,#fbeaea));color:var(--danger,#b83c3c)}
.ad-status-badge.st-done{background:var(--ok-soft,var(--ad-soft-ok,#e2f1e8));color:var(--ok,#1f6b45)}
.ad-status-badge.st-stale{background:var(--warn-soft,var(--ad-soft-warn,#fdf3e6));color:var(--warn,#b45309)}
.ad-status-job.st-stale{border-color:var(--warn,#b45309)}
.ad-status-job-action{font-weight:600}
.ad-status-job-id{font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-job-target{font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-job-time{margin-left:auto;font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-progress{display:flex;align-items:center;gap:10px;margin-top:10px}
.ad-status-bar{flex:1;height:7px;border-radius:4px;background:var(--ad-border,var(--line));overflow:hidden}
.ad-status-bar i{display:block;height:100%;background:var(--ad-primary,var(--accent,#3a63be));transition:width .3s}
.ad-status-count{font-size:11px;color:var(--ad-dim,var(--muted));white-space:nowrap}
.ad-status-job-err{margin-top:8px;color:var(--danger,#b83c3c);font-size:12px}
.ad-status-job-actions{display:flex;gap:8px;margin-top:10px}
.ad-status-steps{margin-top:10px;border-top:1px dashed var(--ad-border,var(--line));padding-top:8px}
.ad-status-step{display:flex;gap:8px;align-items:center;padding:3px 0;font-size:12px}
.ad-status-step-seq{width:20px;text-align:right;color:var(--ad-dim,var(--muted))}
.ad-status-step-target{color:var(--ad-dim,var(--muted))}
.ad-status-step-status{margin-left:auto}
.ad-status-step-err{color:var(--danger,#b83c3c)}
.ad-status-foot{margin-top:14px;font-size:11px;color:var(--ad-dim,var(--muted))}
.ad-status-pager{display:flex;align-items:center;gap:10px;justify-content:center;margin-top:14px}
.ad-status .ad-btn{padding:5px 11px;border-radius:6px;border:1px solid var(--ad-border,var(--line));background:var(--ad-bg,var(--bg));color:inherit;cursor:pointer;font-size:12px}
.ad-status .ad-btn:disabled{opacity:.5;cursor:not-allowed}
.ad-status .ad-btn-sm{padding:3px 9px;font-size:11px}
.ad-status .ad-btn-primary{border-color:var(--ad-primary,var(--accent,#3a63be));color:var(--ad-primary,var(--accent,#3a63be))}
.ad-status .ad-btn-stale{border-color:var(--warn,#b45309);color:var(--warn,#b45309)}
`

if (typeof document !== 'undefined' && !document.getElementById('ad-status-style')) {
  const el = document.createElement('style')
  el.id = 'ad-status-style'
  el.textContent = STYLE
  document.head.appendChild(el)
}

export { StatusPanel }
