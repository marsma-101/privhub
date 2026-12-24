/**
 * privhub-update · client —— 「系统更新」管理面板（挂 admin-update slot）
 *
 * 位置：管理控制台 → 系统运维 → 系统更新。界面只做三件事：
 *   1. 显示当前版本 / 更新源 / 最近一次检查结果；
 *   2. 检查有没有新版本（按当前更新源只读核对：清单源读清单、Git 源读远端、本机目录源只扫本地；只查看不搬文件）；
 *   3. 一键更新（后台 apply + 蓝绿切换）与回滚。
 *
 * 所有真正的工作都在稳定层（runtime/update.mjs → runtime/control.mjs）完成；
 * 本组件通过 /privhub/api/update/* 代理调用，因此业务代码被替换时更新能力仍在。
 *
 * G11 蓝绿六步（运维篇三）：①部署备槽→②启动待命→③健康检查（不过不动活动槽）
 * →④切换（F3 基础件执行 upstream+reload）→⑤观察窗口（异常自动回滚）→⑥旧槽待命。
 * 切换前消费 G13 /status/drain（同源 I4 未完成数=0 才放行）。
 *
 * @module privhub-update/client
 */

const { api } = window.PrivHub

const PHASE_LABEL = {
  idle: '空闲',
  checking: '正在检查',
  preparing: '① 部署备槽 / 准备更新',
  downloading: '① 正在下载更新包',
  extracting: '① 正在解包',
  staging: '① 正在组装新版本（备槽待命）',
  healthcheck: '③ 备槽健康检查（不过不动活动槽）',
  switching: '④ 正在切换（F3 切 upstream，旧版本继续服务）',
  observing: '⑤ 观察窗口中（异常自动回滚）',
  done: '更新完成（⑥ 旧槽待命）',
  error: '出错',
}

const UpdatePanel = {
  name: 'admin-update',
  data() {
    return {
      loading: false,
      busy: '',
      msg: '',
      msgKind: 'info',
      status: null,
      drain: null,        // G13 同源排空状态：未完成数=0 才可切换
      showDrainTasks: false, // 「查看未完成任务」明细展开开关
      health: null,       // 备槽健康摘要（观察窗口实时显示）
      observeMs: 0,       // 观察窗口倒计时（秒）
      observeTimer: null,
      /* 更新源表单 */
      form: {
        enabled: true,
        source: 'http',
        url: '',
        remote: '',
        branch: 'main',
        subdir: 'privhub',
        path: '',
        autoApply: false,
        intervalMinutes: 360,
        keepReleases: 3,
        requireNewer: true,
      },
      timer: null,
      btnPrimary: 'padding:6px 14px;border-radius:6px;border:none;background:var(--accent-solid);color:#fff;cursor:pointer;font-size:13px',
      btn: 'padding:6px 14px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text);cursor:pointer;font-size:13px',
      card: 'border:1px solid var(--line);border-radius:10px;padding:16px 18px;background:var(--bg);margin-bottom:14px',
      label: 'display:block;font-size:12px;color:var(--muted);margin-bottom:4px',
      input: 'width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px',
    }
  },
  computed: {
    managed() { return !!(this.status && this.status.managed) },
    /* 部署就绪度三态（运维篇四章:88）：ready / not-ready / unmanaged。
     * not-ready 仍属托管，但不能当直连放行更新门控；面板要给出可解释原因与下一步。 */
    deployment() { return (this.status && this.status.deployment) || (this.managed ? 'ready' : 'unmanaged') },
    notReady() { return this.managed && this.deployment === 'not-ready' },
    ready() { return this.managed && this.deployment === 'ready' },
    notReadyReason() { return (this.status && this.status.reason) || '控制层在运行，但发布目录为空或槽并非来自正式发布目录。' },
    notReadyNextStep() {
      return (this.status && this.status.nextStep)
        || '请检查 releases/ 下是否有完整发布目录，并确认 active.json 的 releaseDir 位于正式发布根内。'
    },
    current() { return (this.status && this.status.current) || '未知' },
    state() { return (this.status && this.status.state) || {} },
    phase() { return this.state.phase || 'idle' },
    phaseText() { return PHASE_LABEL[this.phase] || this.phase },
    /* issue#12：非终态但状态很久没动、且没有真正在跑的更新 → 上次中途停了的僵尸态。
     * 终态（done/error/idle）不算；applying/busy 不算，避免误伤正在进行的更新。 */
    stale() {
      if (this.applying || this.busy) return false
      if (!['checking', 'preparing', 'downloading', 'extracting', 'staging', 'switching'].includes(this.phase)) return false
      const t = Date.parse(this.state && this.state.at)
      return Number.isFinite(t) && (Date.now() - t) > 10 * 60 * 1000
    },
    /* 后端复位留下的现场（interruptedFrom）也算僵尸态余波，重试入口要继续可见。 */
    interrupted() { return !!(this.state && this.state.interruptedFrom) },
    active() {
      if (this.stale) return false
      return ['checking', 'preparing', 'downloading', 'extracting', 'staging', 'switching'].includes(this.phase)
    },
    progress() {
      const n = Number(this.state.progress)
      if (!Number.isFinite(n)) return null
      return Math.max(0, Math.min(100, n))
    },
    candidate() { return this.state.candidate || '' },
    newer() { return this.state.newer === true },
    notes() { return this.state.notes || '' },
    errorText() { return this.state.error || '' },
    config() { return (this.status && this.status.config) || {} },
    daemonRunning() { return !!(this.status && this.status.daemon && this.status.daemon.running) },
    applying() { return !!(this.status && this.status.applying) },
    logTail() { return (this.status && this.status.logTail) || '' },
    drained() { return !!(this.drain && this.drain.drained) },
    drainPending() { return this.drain ? this.drain.pending : null },
    drainHint() { return (this.drain && this.drain.hint) || '正在读取排空状态…' },
    drainTasks() { return (this.drain && Array.isArray(this.drain.tasks)) ? this.drain.tasks : [] },
    /* issue#12 / 蓝图 §4.1：排空门禁是对的（保护数据），但要说清卡在哪几个任务、去哪处理。 */
    drainReason() {
      if (!this.drain || this.drained) return ''
      const tasks = (this.drain && Array.isArray(this.drain.tasks)) ? this.drain.tasks : []
      const sample = tasks.slice(0, 3).map((t) => `${t.action || '任务'}${t.target ? '（' + t.target + '）' : ''}`).join('、')
      const detail = sample ? `，卡住的有：${sample}${tasks.length > 3 ? ' 等' : ''}` : ''
      const p = this.drainPending
      const n = (p === null || p === undefined || p < 0) ? '若干' : p
      return `还有 ${n} 个没完成的任务挡着切换（这是为了保护数据）${detail}。请点下面的「查看未完成任务」逐个处理，处理完回来再点「立即更新」就行。`
    },
    /* issue#12 / 蓝图 §4.1：中途停了不能让人干等 —— 说清可重试、不用改配置文件。 */
    staleReason() {
      if (!this.stale && !this.interrupted) return ''
      const from = (this.state && (this.state.interruptedFrom || this.state.phase)) || '更新'
      return `上次更新中途停了（${from} 阶段：网络断开、程序意外退出或机器重启），已经复位到可重试状态。可以重新检查、重新试，不用去改配置文件；已完成或已失败的更新记录都保留着。`
    },
    /* 蓝图 4.1：「立即更新」不可点时必须给人话原因，而不是只把按钮变灰。 */
    applyDisabledReason() {
      if (!this.ready) return this.notReadyReason
      if (this.staleReason) return this.staleReason
      if (this.drain && !this.drained) return this.drainReason
      if (!this.newer) {
        return this.config.source === 'dir'
          ? '本机目录源里没有比现在更新的版本（它不联网，外网新版看不到）；要查外网新版请改用发布清单源或代码仓库源'
          : '这次检查的发布源里没有比现在更新的版本，请先检查更新或换一个发布源'
      }
      return ''
    },
    targetHealthy() { return !!(this.health && this.health.targetHealthy) },
    healthSummary() {
      if (!this.health) return '—'
      return (this.health.slots || []).map(s => `${s.id}:${s.healthy ? '健康' : '未就绪'}${s.active ? '（活动）' : ''}`).join(' · ')
    },
    sourceHint() {
      /* 蓝图运维篇 4.1：三源行为对照用大白话写清，技术叫法放括号里供管理员对照。 */
      if (this.form.source === 'http') return '发布清单源（HTTP）：到发布清单里查最新版本，能发现外网发布的新版。清单地址（latest.json）可放在 GitHub Release、内网静态服务器或任意能访问的 HTTP 目录。'
      if (this.form.source === 'dir') return '本机目录源：只查这台机器或共享目录里管理员提前放好的版本，不联网、发现不了外网发布的新版；要查外网新版请改用发布清单源或代码仓库源。把构建好的 release 目录放到网络盘（如 \\\\nas\\privhub\\releases）。'
      return '代码仓库源（Git）：到设定好的代码仓库远端查有没有新版本，能发现外网新版；使用版机器需要安装 git 并能访问远端仓库。'
    },
  },
  methods: {
    say(text, kind) { this.msg = text; this.msgKind = kind || 'info' },

    /** issue#12 / 蓝图 §4.1：僵尸态自救入口。重新检查会让稳定层启动时兜底复位，
     *  之后用户可直接点「立即更新」重试 —— 不用去改配置文件。 */
    async retry() {
      this.say('上次更新中途停了，正在重新检查；查完可直接点「立即更新」重试。', 'info')
      await this.check()
    },

    /** 蓝图 4.1：把配置里的英文源名翻成人话，供结果文案与版本卡片复用。 */
    sourceLabel(s) {
      return s === 'dir' ? '本机目录源' : (s === 'git' ? '代码仓库源' : '发布清单源')
    },

    fmtTime(v) {
      if (!v) return ''
      try { return new Date(v).toLocaleString() } catch { return String(v) }
    },

    async load() {
      this.loading = true
      try {
        const r = await api('/privhub/api/update/status')
        if (r && r.ok) {
          this.status = r
          this.applyConfigToForm(r.config || {})
        } else {
          this.say((r && r.error) || '加载更新状态失败', 'error')
        }
      } catch (e) {
        this.say('加载更新状态失败：' + (e && e.message ? e.message : e), 'error')
      } finally {
        this.loading = false
        /* 排空（G13 同源）与备槽健康独立取，失败只降级提示，不影响状态页。
         * 仅「已就绪」才取：not-ready 下这些接口返回可解释状态但无操作意义。 */
        if (this.ready) {
          api('/privhub/api/update/drain').then(r => { if (r && r.ok) this.drain = r }).catch(() => {})
          api('/privhub/api/update/health').then(r => { if (r && r.ok) this.health = r }).catch(() => {})
        }
        this.schedulePoll()
      }
    },

    applyConfigToForm(cfg) {
      if (!cfg || !cfg.exists) return
      this.form.enabled = cfg.enabled !== false
      this.form.source = cfg.source || 'http'
      this.form.url = cfg.url || cfg.manifestUrl || ''
      this.form.remote = cfg.remote || ''
      this.form.branch = cfg.branch || 'main'
      this.form.subdir = cfg.subdir || ''
      this.form.path = cfg.path || ''
      this.form.autoApply = cfg.autoApply === true
      this.form.intervalMinutes = cfg.intervalMinutes || 360
      this.form.keepReleases = cfg.keepReleases || 3
      this.form.requireNewer = cfg.requireNewer !== false
    },

    schedulePoll() {
      if (this.timer) { clearTimeout(this.timer); this.timer = null }
      /* 只在更新真的进行中时轮询；update-state 落成 done / error 后停表，避免面板常开时空转。 */
      const shouldPoll = this.ready && (this.applying || this.active)
      if (!shouldPoll) return
      this.timer = setTimeout(() => { this.load() }, 2000)
    },

    async saveConfig() {
      this.busy = 'save'
      try {
        const body = { ...this.form }
        /* 蓝图 type=http|repo|dir 与既有 source 一一映射，一次保存写回 config/update.json。 */
        body.type = body.source === 'git' ? 'repo' : body.source
        if (body.source === 'git') body.repository = this.form.remote || ''
        body.url = this.form.url || ''
        const r = await api('/privhub/api/update/config', { method: 'POST', body: JSON.stringify(body) })
        if (!r || !r.ok) { this.say((r && r.error) || '保存失败', 'error'); return }
        this.say('更新源已保存，守护进程已按新配置重启', 'ok')
        await this.load()
      } catch (e) {
        this.say('保存失败：' + (e && e.message ? e.message : e), 'error')
      } finally { this.busy = '' }
    },

    async check() {
      this.busy = 'check'
      this.say('正在检查更新…', 'info')
      try {
        const r = await api('/privhub/api/update/check', { method: 'POST', body: '{}' })
        if (!r || !r.ok) { this.say((r && r.error) || '检查失败', 'error'); return }
        /* 蓝图运维篇 4.1：结果要说清查的是哪个源、什么时间查的。
         * 根因（issue #11）：原代码只看 r.newer，dir 源不联网却打印笼统「已是最新版本」，
         * 让用户误以为看到的就是全网最新。后端已透传 r.source，这里按源分支文案。 */
        const from = `这次从${this.sourceLabel(r.source || this.config.source || 'http')}查的，检查时间 ${this.fmtTime(new Date().toISOString())}`
        if (r.source === 'dir' && !r.newer) {
          this.say(`这次只查了这台机器上的目录，没有联网（${this.config.path || '本机目录'}）；本机目录里最高是 ${r.candidate || this.current}。要查外网发布的最新版，请改用发布清单源或代码仓库源。`, 'info')
        } else if (!r.newer) {
          this.say(`已是最新版本（当前 ${r.current || this.current}，${from}）`, 'ok')
        } else {
          this.say(`发现新版本 ${r.candidate}（当前 ${r.current || this.current}，${from}），可在下方点「立即更新」查看更新步骤`, 'ok')
        }
      } catch (e) {
        this.say('检查失败：' + (e && e.message ? e.message : e), 'error')
      } finally {
        this.busy = ''
        /* 第三层修复（issue#12，3182 git 路径真点抓出）：check 成功 / !r.ok / 异常
         * 三条路径都重新读 status。否则 !r.ok 早退时仍用旧 state 算 interrupted()，
         * 「上次更新中途停了」卡要手动刷新才消失。load() 自带 try/catch，不会再抛。 */
        await this.load()
      }
    },

    async applyUpdate() {
      const target = this.candidate || '新版本'
      /* 三态门禁：not-ready 不放行（服务端也会以 PRIVHUB_DEPLOY_NOT_READY 拒绝）。 */
      if (!this.ready) {
        this.say('部署未就绪，无法更新：' + this.notReadyReason, 'error')
        return
      }
      /* 切换前置门禁：未完成数≠0 不允许启动（与服务端双保险）。 */
      if (this.drain && !this.drained) {
        this.say('切换前排空未通过：' + this.drainHint, 'error')
        return
      }
      if (!window.confirm(`立即更新到 ${target}？\n\n蓝绿六步：部署备槽→健康检查→切换→观察窗口（异常自动回滚）→旧槽待命。\n切前会确认排空（未完成数=0）；旧版本在切换完成前继续服务。`)) return
      this.busy = 'apply'
      try {
        const r = await api('/privhub/api/update/apply', { method: 'POST', body: '{}' })
        if (!r || !r.ok) {
          if (r && r.code === 'PRIVHUB_UPDATE_NOT_DRAINED') this.drain = { drained: false, pending: r.pending, hint: r.error, tasks: r.tasks || [] }
          this.say((r && r.error) || '启动更新失败', 'error')
          return
        }
        this.say(`更新已开始（目标槽 ${r.targetSlot || '备槽'}），(${r.observeWindowMs || 600000} / 1000 / 60) 分钟观察窗口内异常将自动回滚`, 'info')
        this.status = { ...(this.status || {}), applying: true }
        if (r.jobId) this.status = { ...this.status, jobId: r.jobId }
        this.startObserveCountdown((r.observeWindowMs || 600000) / 1000)
        this.schedulePoll()
      } catch (e) {
        this.say('启动更新失败：' + (e && e.message ? e.message : e), 'error')
      } finally { this.busy = '' }
    },

    /** ⑤ 观察窗口倒计时（前端展示，真正回滚由服务端 watchdog 执行）。 */
    startObserveCountdown(seconds) {
      if (this.observeTimer) { clearInterval(this.observeTimer); this.observeTimer = null }
      this.observeMs = seconds
      this.observeTimer = setInterval(() => {
        this.observeMs -= 5
        if (this.observeMs <= 0) { clearInterval(this.observeTimer); this.observeTimer = null; this.observeMs = 0 }
      }, 5000)
    },

    async rollback() {
      if (!window.confirm('回滚到上一个版本？\n\n当前页面会在切换后要求刷新。')) return
      this.busy = 'rollback'
      try {
        const r = await api('/privhub/api/update/rollback', { method: 'POST', body: '{}' })
        if (!r || !r.ok) { this.say((r && r.error) || '回滚失败', 'error'); return }
        /* 回滚由独立进程执行（当前槽稍后会被停掉），这里只表示「已开始」；
         * 进度靠轮询 status，切换完成后版本门会提示刷新。 */
        this.say('回滚已开始，正在切换；完成后页面会提示刷新', 'info')
        this.status = { ...(this.status || {}), applying: true }
        this.schedulePoll()
      } catch (e) {
        this.say('回滚失败：' + (e && e.message ? e.message : e), 'error')
      } finally { this.busy = '' }
    },

    close() { window.PrivHub.nav.setActiveView('files') },
  },
  mounted() { this.load() },
  beforeUnmount() {
    if (this.timer) clearTimeout(this.timer)
    if (this.observeTimer) clearInterval(this.observeTimer)
  },
  template: `
    <div class="ph-scroll" style="height:100%;overflow:auto;padding:20px 24px;max-width:920px;margin:0 auto">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px">
        <div>
          <h2 style="margin:0 0 4px;font-size:18px">系统更新</h2>
          <div style="font-size:12px;color:var(--muted)">
            当前版本 <b style="color:var(--text)">{{ current }}</b>
            <span v-if="ready"> · 蓝绿热更新</span>
            <span v-else-if="notReady" style="color:#b7791f"> · 部署未就绪</span>
            <span v-else> · 非托管直连</span>
          </div>
        </div>
        <button :style="btn" @click="load" :disabled="loading">{{ loading ? '刷新中…' : '刷新状态' }}</button>
      </div>

      <div v-if="msg" :style="{ padding:'9px 12px', borderRadius:'8px', marginBottom:'14px', fontSize:'13px',
           border:'1px solid var(--line)',
           color: msgKind === 'error' ? '#c0392b' : (msgKind === 'ok' ? '#1e8449' : 'var(--text)') }">
        {{ msg }}
      </div>

      <!-- 直连模式：解释为什么不能一键更新 -->
      <div v-if="status && !managed" :style="card">
        <div style="font-weight:600;margin-bottom:6px">当前不是蓝绿部署（非托管）</div>
        <div style="font-size:13px;color:var(--muted);line-height:1.7">
          {{ status.reason || '一键更新需要运行时控制层（start-runtime.bat）。' }}<br>
          单进程模式下仍可手动更新：在 privhub 目录执行
          <code>node runtime\\update.mjs apply</code>，然后重启进程。
        </div>
      </div>

      <!-- 部署未就绪：控制层在跑，但发布目录为空/越界。可解释状态 + 下一步处置，
           不是静默灰掉，也不当直连放行门控（运维篇四章:88）。 -->
      <div v-if="status && notReady" :style="card">
        <div style="font-weight:600;margin-bottom:6px;color:#b7791f">部署未就绪</div>
        <div style="font-size:13px;color:var(--muted);line-height:1.7">{{ notReadyReason }}</div>
        <div style="font-size:12px;color:var(--muted);line-height:1.7;margin-top:4px">下一步：{{ notReadyNextStep }}</div>
        <div style="font-size:11px;color:var(--muted);margin-top:6px">此状态下更新操作不可用；版本门控仍按托管处理，不会当直连放行。</div>
      </div>

      <template v-if="ready">
        <!-- 当前状态 -->
        <div :style="card">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px">
            <div>
              <div :style="label">当前版本</div>
              <div style="font-size:20px;font-weight:600">{{ current }}</div>
            </div>
            <div>
              <div :style="label">更新源</div>
              <div style="font-size:13px">{{ config.source ? (sourceLabel(config.source) + '（' + config.source + '）') : '未配置' }}</div>
              <div style="font-size:11px;color:var(--muted);word-break:break-all">
                {{ config.source === 'http' ? (config.url || config.manifestUrl || '未填清单地址')
                   : (config.source === 'dir' ? (config.path || '未填目录')
                   : (config.remote || '未填仓库')) }}
              </div>
            </div>
            <div>
              <div :style="label">后台守护</div>
              <div style="font-size:13px">{{ daemonRunning ? '运行中' : '未运行' }}</div>
              <div style="font-size:11px;color:var(--muted)">每 {{ config.intervalMinutes || 360 }} 分钟检查；{{ config.autoApply ? '自动更新' : '只检查，手动更新' }}</div>
            </div>
            <div>
              <div :style="label">最近检查</div>
              <div style="font-size:13px">{{ state.checkedAt ? fmtTime(state.checkedAt) : '尚未检查' }}</div>
              <div style="font-size:11px;color:var(--muted)" v-if="candidate">
                源上版本 {{ candidate }}（{{ newer ? '可更新' : '不高于当前' }}）
              </div>
              <div style="font-size:11px;color:var(--muted)" v-if="state.source">
                这次查的是{{ sourceLabel(state.source) }}
              </div>
              <div v-if="config.source === 'dir'" style="font-size:11px;color:#b7791f;margin-top:4px;line-height:1.6">
                本机目录源不联网，只看这台机器上放好的版本；外网发布的新版看不到。要查外网新版请改用发布清单源或代码仓库源。
              </div>
            </div>
          </div>
        </div>

        <!-- issue#12：更新中途停了 —— 人话说明 + 可点的重新检查/重试入口，不用改配置文件 -->
        <div v-if="stale || interrupted" :style="card">
          <div style="font-weight:600;margin-bottom:6px;color:#b7791f">上次更新中途停了</div>
          <div style="font-size:13px;color:var(--muted);line-height:1.7">{{ staleReason }}</div>
          <div style="margin-top:8px">
            <button :style="btnPrimary" @click="retry" :disabled="!!busy || active">重新检查 / 重试</button>
          </div>
        </div>

        <!-- 更新进行中 / 结果 -->
        <div v-if="active || stale || phase === 'error' || phase === 'done'" :style="card">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
            <div style="font-weight:600">{{ phaseText }}<span v-if="candidate"> → {{ candidate }}</span></div>
            <div v-if="progress !== null && active" style="font-size:12px;color:var(--muted)">{{ progress }}%</div>
          </div>
          <div v-if="active && progress !== null" style="height:8px;border-radius:4px;background:var(--line);overflow:hidden">
            <div :style="{ height:'100%', width: progress + '%', background:'var(--accent-solid)', transition:'width .3s' }"></div>
          </div>
          <div v-if="errorText" style="margin-top:10px;font-size:12px;color:#c0392b;white-space:pre-wrap">{{ errorText }}</div>
          <div v-if="phase === 'done'" style="margin-top:10px;font-size:13px;color:#1e8449">
            更新完成，当前运行 {{ state.current || current }}。页面若未自动提示，可手动刷新。
          </div>
          <pre v-if="notes" style="margin-top:10px;white-space:pre-wrap;font-size:12px;color:var(--muted);max-height:180px;overflow:auto">{{ notes }}</pre>
        </div>

        <!-- 蓝绿六步 · 切前门禁与备槽健康 -->
        <div :style="card">
          <div style="font-weight:600;margin-bottom:8px">蓝绿六步 · 切前状态</div>
          <div style="font-size:12px;color:var(--muted);line-height:1.8">
            ① 部署备槽 → ② 启动待命 → ③ 健康检查（不过不动活动槽）→ ④ 切换（F3 基础件：蓝绿切换指令）
            → ⑤ 观察窗口（异常自动回滚）→ ⑥ 旧槽待命
          </div>
          <div style="margin-top:8px;font-size:13px">
            <span :style="{ color: drained ? '#1e8449' : '#c0392b' }">{{ drained ? '● 排空完成' : '● 排空未通过' }}</span>
            <span style="color:var(--muted);margin-left:8px">{{ drainHint }}<span v-if="drainPending !== null">（未完成 {{ drainPending }}）</span></span>
            <button v-if="!drained && drainTasks.length" :style="btn" style="margin-left:8px;padding:3px 8px;font-size:12px" @click="showDrainTasks = !showDrainTasks">
              {{ showDrainTasks ? '收起未完成任务' : '查看未完成任务' }}
            </button>
          </div>
          <div v-if="!drained && showDrainTasks && drainTasks.length" style="margin-top:6px;font-size:12px;color:var(--muted);line-height:1.7">
            <div v-for="(t, i) in drainTasks" :key="t.jobId || i">
              {{ i + 1 }}. {{ t.action || '任务' }}<span v-if="t.target"> · {{ t.target }}</span>
              <span v-if="t.openedAt"> · {{ fmtTime(t.openedAt) }}</span>
            </div>
            <div v-if="drainPending > drainTasks.length">… 另有 {{ drainPending - drainTasks.length }} 个未展示（共 {{ drainPending }} 个）</div>
          </div>
          <div style="margin-top:4px;font-size:13px">
            <span :style="{ color: targetHealthy ? '#1e8449' : '#c0392b' }">{{ targetHealthy ? '● 备槽健康' : '● 备槽未就绪' }}</span>
            <span style="color:var(--muted);margin-left:8px">{{ healthSummary }}</span>
          </div>
          <div v-if="observeMs > 0" style="margin-top:6px;font-size:12px;color:#1e8449">
            ⑤ 观察窗口进行中：剩余约 {{ Math.ceil(observeMs / 60) }} 分钟，期间异常将自动回滚。
          </div>
        </div>

        <!-- 操作 -->
        <div :style="card">
          <div style="font-weight:600;margin-bottom:10px">更新操作</div>
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
            <button :style="btnPrimary" @click="check" :disabled="!!busy || active"
                    title="到当前更新源核对有没有更高版本；只查看、不搬文件，查完会告诉您查的是哪个源">
              {{ busy === 'check' ? '核对中…' : '检查有没有新版本' }}
            </button>
            <button :style="btnPrimary" @click="applyUpdate" :disabled="!!busy || active || !ready || !newer || (!!drain && !drained)"
                    :title="applyDisabledReason">
              {{ busy === 'apply' || applying ? '更新中…' : (candidate && newer ? ('立即更新到 ' + candidate) : '立即更新') }}
            </button>
            <button :style="btn" @click="rollback" :disabled="!!busy || active"
                    title="回滚到上一版本（需要上一版本仍在 releases/ 中）">回滚到上一版</button>
            <span v-if="applyDisabledReason && !busy" style="font-size:12px;color:#b7791f">为什么不能更新：{{ applyDisabledReason }}</span>
            <span style="font-size:12px;color:var(--muted)">切前须排空（未完成数=0）；健康不过不动活动槽；异常观察窗口自动回滚。</span>
          </div>
        </div>

        <!-- 更新源配置 -->
        <div :style="card">
          <div style="font-weight:600;margin-bottom:10px">更新源</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
            <div>
              <label :style="label">来源类型</label>
              <select v-model="form.source" :style="input">
                <option value="http">HTTP 清单（推荐）</option>
                <option value="dir">共享目录</option>
                <option value="git">Git 仓库</option>
              </select>
            </div>
            <div v-if="form.source === 'http'">
              <label :style="label">清单地址 url</label>
              <input v-model.trim="form.url" :style="input" placeholder="https://…/latest.json">
            </div>
            <div v-if="form.source === 'dir'">
              <label :style="label">共享目录 path</label>
              <input v-model.trim="form.path" :style="input" placeholder="\\\\nas\\privhub\\releases">
            </div>
            <template v-if="form.source === 'git'">
              <div>
                <label :style="label">远端 remote</label>
                <input v-model.trim="form.remote" :style="input" placeholder="https://…/privhub.git">
              </div>
              <div>
                <label :style="label">分支 branch</label>
                <input v-model.trim="form.branch" :style="input" placeholder="main">
              </div>
              <div>
                <label :style="label">标签前缀 tagPrefix（可选）</label>
                <input v-model.trim="form.tagPrefix" :style="input" placeholder="v">
              </div>
              <div>
                <label :style="label">应用子目录 subdir</label>
                <input v-model.trim="form.subdir" :style="input" placeholder="privhub">
              </div>
            </template>
            <div>
              <label :style="label">检查间隔（分钟）</label>
              <input v-model.number="form.intervalMinutes" type="number" min="5" :style="input">
            </div>
            <div>
              <label :style="label">保留旧版本数</label>
              <input v-model.number="form.keepReleases" type="number" min="1" :style="input">
            </div>
          </div>
          <div style="margin-top:10px;font-size:12px;color:var(--muted);line-height:1.7">{{ sourceHint }}</div>
          <div style="display:flex;flex-wrap:wrap;gap:16px;margin-top:12px;font-size:13px">
            <label style="display:flex;align-items:center;gap:6px">
              <input type="checkbox" v-model="form.enabled"> 启用后台检查
            </label>
            <label style="display:flex;align-items:center;gap:6px">
              <input type="checkbox" v-model="form.autoApply"> 发现新版本自动更新
            </label>
            <label style="display:flex;align-items:center;gap:6px">
              <input type="checkbox" v-model="form.requireNewer"> 只接受更高版本
            </label>
          </div>
          <div style="margin-top:12px;display:flex;align-items:center;gap:12px">
            <button :style="btnPrimary" @click="saveConfig" :disabled="!!busy || active">
              {{ busy === 'save' ? '保存中…' : '保存更新源' }}
            </button>
            <span style="font-size:12px;color:var(--muted)">保存后立即生效，无需重启服务。</span>
          </div>
        </div>

        <!-- 更新日志 -->
        <details v-if="logTail" :style="card">
          <summary style="cursor:pointer;font-weight:600;font-size:13px">更新日志（最近 40 行）</summary>
          <pre style="margin-top:10px;white-space:pre-wrap;font-size:11px;color:var(--muted);max-height:260px;overflow:auto">{{ logTail }}</pre>
        </details>
      </template>
    </div>
  `,
}

export default {
  id: 'privhub-update',
  slots: {
    'admin-update': UpdatePanel,
  },
}
