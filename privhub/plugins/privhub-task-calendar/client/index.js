/**
 * privhub-task-calendar · client — 任务日历（月 / 周 / 日 三视图，挂 calendar-view slot）
 *
 * 数据来源（G5 改造，蓝图 P0-4）：**不再每次全量拉看板**。
 *   - 服务端（本插件 src/index.ts）订阅 I5 `task:due-changed` 自建本地截止日缓存；
 *   - 浏览器首次打开项目：读一次 G4 快照接口 `/taskboard/due-snapshot` 建缓存（seed），
 *     之后只经 SSE `/calendar/stream` 收增量，不再逐次拉整板；
 *   - 拖动改期仍回写 G4 原接口 PATCH `/taskboard/cards` {project,id,dueDate}。
 *
 * 第一期只显示任务截止日，**没有独立日程**（快照里已过滤 status=done）。
 *
 * @module privhub-task-calendar/client
 */

import './styles.js'

const { api, nav, toast, bus } = window.PrivHub

const PRIORITY = {
  low: { label: '低', color: '#7a8699' },
  normal: { label: '中', color: '#4a7bd6' },
  high: { label: '高', color: '#c07a2b' },
  urgent: { label: '紧急', color: '#d05a5a' },
}

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']

/* ---------- 日期工具（全部按本地时区、日粒度） ---------- */

function startOfDay(ms) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function addDays(ms, n) {
  const d = new Date(ms)
  d.setDate(d.getDate() + n)
  return startOfDay(d.getTime())
}

/** 周一为一周之首（中文日历习惯）。 */
function startOfWeek(ms) {
  const d = new Date(startOfDay(ms))
  const back = (d.getDay() + 6) % 7
  d.setDate(d.getDate() - back)
  return d.getTime()
}

function startOfMonth(ms) {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
}

function dayKey(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

function fmtDayLabel(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

/** G4 事件/快照条目 → 日历卡片形状（内部统一 camelCase）。 */
function toCard(t) {
  if (!t || !t.task_id) return null
  const id = String(t.task_id)
  const due = typeof t.due_date === 'number' && Number.isFinite(t.due_date) ? t.due_date : null
  const status = String(t.status || 'todo')
  return {
    id,
    title: String(t.title || '未命名任务'),
    dueDate: due,
    columnId: status === 'done' ? 'col_done' : 'col_' + status,
    status,
    priority: 'normal',
    assignee: '',
    desc: '',
  }
}

const TaskCalendarView = {
  name: 'calendar-view',
  data() {
    return {
      projects: [],
      project: '',
      cards: [],                        // 本地缓存视图（由服务端快照 + SSE 增量维护）
      loading: false,
      error: '',
      mode: 'month',                    // month | week | day
      cursor: startOfDay(Date.now()),   // 当前锚点日期（视图跟着它走）
      dragId: '',                       // 正在拖的卡片 id
      dragOver: '',                     // 悬停落点 key（日期 key 或 'undated'）
      selected: null,                   // 选中的卡片（详情面板）
      busy: false,
      _es: null,                        // SSE 连接
      _seeded: {},                      // 已 seed 的项目集合（本会话内）
      _projectToken: '',                // 当前项目令牌（丢弃过期 SSE 事件用）
      /* §3 断线语义（A18）：重连退避与对账所需的运行态。
       * _streamFails = 连续失败次数；_reconnectWait = 下一次重连的等待毫秒；
       * _sseOpened = 本轮流是否成功 open 过（用来判定「这次 open 是不是重连成功」）；
       * _authOff = 停流后挂的一次性 auth:login 监听（重登录后自动重开）。 */
      _streamFails: 0,
      _reconnectWait: 0,
      _sseOpened: false,
      _authOff: null,
      _reconnectTimer: null,  // 退避重连定时器句柄（closeStream/reset 清理）
      _errorBusy: false,   // 正在处理一次 error（探测 me 期间）→ 忽略并发 error，避免探测风暴
    }
  },
  computed: {
    /** 某天的任务表：{ 'YYYY-MM-DD': Card[] } */
    byDay() {
      const m = {}
      for (const c of this.cards) {
        if (!c.dueDate) continue
        const k = dayKey(c.dueDate)
        ;(m[k] || (m[k] = [])).push(c)
      }
      return m
    },
    /** 未排期（没有截止日期）的任务 */
    undated() { return this.cards.filter((c) => !c.dueDate) },
    todayKey() { return dayKey(Date.now()) },
    title() {
      const d = new Date(this.cursor)
      if (this.mode === 'month') return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月'
      if (this.mode === 'day') return fmtDayLabel(this.cursor) + ' 周' + WEEKDAYS[(d.getDay() + 6) % 7]
      const s = startOfWeek(this.cursor), e = addDays(s, 6)
      return fmtDayLabel(s) + ' ~ ' + fmtDayLabel(e)
    },
    /** 月视图：6 周 × 7 天的格子 */
    monthCells() {
      const cur = new Date(this.cursor).getMonth()
      const start = startOfWeek(startOfMonth(this.cursor))
      const out = []
      for (let i = 0; i < 42; i++) {
        const ms = addDays(start, i)
        const d = new Date(ms)
        const key = dayKey(ms)
        out.push({
          ms, key, day: d.getDate(), inMonth: d.getMonth() === cur,
          today: key === this.todayKey, tasks: this.byDay[key] || [],
        })
      }
      return out
    },
    /** 周视图：锚点所在周的 7 天 */
    weekCells() {
      const start = startOfWeek(this.cursor)
      const out = []
      for (let i = 0; i < 7; i++) {
        const ms = addDays(start, i)
        const key = dayKey(ms)
        out.push({ ms, key, day: new Date(ms).getDate(), today: key === this.todayKey, tasks: this.byDay[key] || [] })
      }
      return out
    },
    /** 日视图：锚点当天的任务 */
    dayTasks() { return this.byDay[dayKey(this.cursor)] || [] },
    /** 锚点日期的 key（日视图的拖放落点） */
    cursorKey() { return dayKey(this.cursor) },
    weekdays() { return WEEKDAYS },
  },
  mounted() { this.ensureLoaded() },
  beforeUnmount() { this.resetStreamState() },
  methods: {
    pri(p) { return PRIORITY[p] || PRIORITY.normal },
    fmtDayLabel,
    /** 第一期只有截止日：status=done 的卡不显示（快照已过滤，事件侧也再挡一道）。 */
    isDone(c) { return !!c.status && c.status === 'done' },
    colTitle(id) { return String(id || '').replace(/^col_/, '') || '—' },

    async ensureLoaded() {
      let p = nav.project || ''
      await this.loadProjects()
      if (!p) p = this.projects[0] || ''
      await this.load(p)
    },
    async loadProjects() {
      const r = await api('/privhub/api/projects')
      if (r && r.ok) this.projects = r.projects || []
    },

    /** 加载项目：只拉服务端本地缓存快照（不再全量拉看板）。 */
    async load(project) {
      this.resetStreamState()   // 切项目 = 新的一轮流：连退避计数一起清（见 closeStream 注释）
      this.project = project || ''
      this.error = ''
      this.selected = null
      this.cards = []
      if (!this.project) return
      this.loading = true
      const token = this._projectToken = this.project + '#' + Date.now()
      try {
        /* ① 每次进入项目（含刷新）：读 G4 快照一次并 seed 到服务端缓存。
         * 之后本会话靠 SSE 增量维护，不再全量拉看板；刷新时重建一次是廉价且可靠的
         * 对账手段（服务端重启/漏事件都能自愈）。权限链与直接调 G4 一致。 */
        const snap = await api('/privhub/api/taskboard/due-snapshot?project=' + encodeURIComponent(this.project))
        if (snap && snap.ok && Array.isArray(snap.tasks)) {
          const seeded = await api('/privhub/api/calendar/seed', {
            method: 'POST',
            body: JSON.stringify({ project: this.project, tasks: snap.tasks }),
          })
          if (seeded && seeded.ok) this._seeded[this.project] = true
        }
        /* ② 从服务端本地缓存读快照（事件增量已并入）。 */
        const r = await api('/privhub/api/calendar/dues?project=' + encodeURIComponent(this.project))
        if (r && r.ok && Array.isArray(r.tasks)) {
          this.cards = r.tasks.map(toCard).filter(Boolean)
        } else {
          this.error = (r && r.error) || '加载失败'
        }
      } catch (e) {
        this.error = (e && e.message) || '加载失败'
      } finally {
        this.loading = false
        if (this._projectToken === token) this.openStream(project, token)
      }
    },
    async pick(p) {
      if (!p || p === this.project) return
      nav.openProject(p, { view: 'calendar' }) // 原地同步：日历跟着当前项目走
      await this.load(p)
    },
    async refresh() {
      await this.load(this.project)
    },

    /* ---------- SSE 增量（I5 → 服务端缓存 → 浏览器） ----------
     * 断线语义（ARCH-20261204-02 §3 / 蓝图 A18）三必做：
     *   ① error 监听必写：收到即 `es.close()`，禁止 EventSource 原生无限重连；
     *   ② 收到 error 先探一次 `/privhub/api/me`（走全局 api()，401 自动登出 + 提示）：
     *      会话有效 → 指数退避重连（5s → 15s → 60s 封顶）；401/未登录 → 停流，
     *      注册一次性 `auth:login` 监听，重登录后重开流；
     *   ③ 任何重连成功（onopen）后强制重拉 `/calendar/dues` 快照对账 ——
     *      断线期间错过的增量由快照覆盖，**不依赖增量流保最终一致**。
     * `closeStream()` 保持幂等；切换项目时 `_projectToken` 校验逻辑不变。 */
    openStream(project, token) {
      this.closeStream()
      if (!project) return
      try {
        /* 同源 EventSource 自动带 HttpOnly 会话 Cookie（privhub_sid），无需把 token 放进 URL。 */
        const es = new EventSource('/privhub/api/calendar/stream?project=' + encodeURIComponent(project))
        this._es = es
        /* ③ 重连成功 → 快照对账。首次 open 不重拉（load() 刚拉过快照）；
         * 只要本轮流曾经打开过、或之前失败过，这次 open 就是「重连成功」。 */
        es.addEventListener('open', () => {
          if (this._projectToken !== token) return
          const reconnected = !!this._sseOpened || (this._streamFails || 0) > 0
          this._sseOpened = true
          this._streamFails = 0
          this._reconnectWait = 0
          if (reconnected) void this.resyncSnapshot(project, token)
        })
        /* ① 错误一律走状态机，绝不把重连交给 EventSource 原生行为（它会无限重试）。 */
        es.addEventListener('error', () => { void this.onStreamError(project, token) })
        es.addEventListener('due-changed', (ev) => {
          if (this._projectToken !== token) return // 已切项目，丢弃旧连接的事件
          let msg
          try { msg = JSON.parse(ev.data) } catch { return }
          if (!msg || msg.project !== project) return
          if (msg.action === 'deleted' || !msg.task) {
            const gone = String(msg.task_id || '')
            this.cards = this.cards.filter((c) => c.id !== gone)
            if (this.selected && this.selected.id === gone) this.selected = null
            return
          }
          const card = toCard(msg.task)
          if (!card) return
          const i = this.cards.findIndex((c) => c.id === card.id)
          if (i >= 0) this.cards.splice(i, 1, card)
          else this.cards.push(card)
        })
      } catch { /* SSE 不可用：退化为手动刷新（首屏快照已加载） */ }
    },
    /* 幂等关流：只拆连接与定时器，**不动**退避计数 —— openStream 每次重连都会先调它，
     * 若在这里清零，「这次 open 是不是重连」就永远判不出来（对账会漏）。计数只在
     * `resetStreamState()`（切项目 / 卸载）里清。 */
    closeStream() {
      if (this._es) { try { this._es.close() } catch { /* 忽略 */ }; this._es = null }
      if (this._reconnectTimer && typeof clearTimeout === 'function') clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
      if (this._authOff) { try { this._authOff() } catch { /* 忽略 */ }; this._authOff = null }
    },
    /* 切项目 / 卸载时清空一轮流的全部运行态（含退避计数与登录监听）。 */
    resetStreamState() {
      this.closeStream()
      this._streamFails = 0
      this._reconnectWait = 0
      this._sseOpened = false
      this._errorBusy = false
    },
    /* §3 ① / ②：SSE 错误状态机。
     * 顺序：立即关掉当前连接（停原生重连）→ 探一次 me 判会话 →
     *   会话有效：按 5s/15s/60s 退避重连；会话失效：停流并挂一次性 auth:login。 */
    async onStreamError(project, token) {
      /* 只处理「当前这一轮」的错误：已切项目/已关流 ⇒ 丢弃（避免旧连接的 error 把新流关掉）。 */
      if (this._projectToken !== token) return
      const es = this._es
      if (es) { try { es.close() } catch { /* 忽略 */ }; this._es = null }
      /* 已挂过登录监听（正在等重登录）→ 不再重复探测/重连，避免错误风暴。 */
      if (this._authOff) return
      /* 同一轮 error 正在探测 me（await 未回）→ 丢弃后续并发 error。 */
      if (this._errorBusy) return
      this._errorBusy = true
      /* ② 探一次会话：走全局 api()，401 会由骨架统一 logout()（清 AUTH.user）+ toast「登录已过期」。
       * 用「探测后 AUTH.user 是否还在」区分两种失败：
       *   · me.ok=true            → 会话有效 → 退避重连
       *   · me 失败且 AUTH.user 已空 → 401/未登录（骨架已登出）→ 停流等重登录
       *   · me 失败但 AUTH.user 还在 → 网络错误（非 401）→ 同样退避重连，不误判登出 */
      let me = null
      try { me = await api('/privhub/api/me') } catch { me = null }
      this._errorBusy = false
      if (this._projectToken !== token) return // 探测期间已切项目
      const P = window.PrivHub || {}
      const loggedOut = !(P.AUTH && P.AUTH.user)
      if (!me || !me.ok) {
        if (loggedOut) {
          /* 401 / 未登录：停流，等重登录后自动重开（骨架在登录成功时 emit 'auth:login'）。
           * 提示文案与骨架 401 语义对齐（骨架 toast 已发「登录已过期，请重新登录」，这里不重复弹）。 */
          if (!bus || typeof bus.on !== 'function') return   // 无总线（极端环境）：停流即可
          this._authOff = bus.on('auth:login', () => {
            this._authOff = null
            if (!this.project) return
            this._streamFails = 0; this._reconnectWait = 0
            this.openStream(this.project, this._projectToken)
            void this.resyncSnapshot(this.project, this._projectToken)
          })
          return
        }
        /* 网络错误（会话仍在）：落到下面的退避重连。 */
      }
      /* 会话有效 → 指数退避重连：5s → 15s → 60s 封顶。 */
      const steps = [5000, 15000, 60000]
      const wait = this._reconnectWait || steps[0]
      this._reconnectWait = steps[Math.min(this._streamFails + 1, steps.length - 1)] || steps[steps.length - 1]
      this._streamFails = (this._streamFails || 0) + 1
      if (typeof setTimeout !== 'function') return
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null
        if (this._projectToken !== token) return
        this.openStream(project, token)
      }, wait)
    },
    /* §3 ③：重连成功后强制重拉快照对账（全量替换当前卡片）。
     * 服务端 seed 语义本就是「全量替换该项目旧条目」，快照重拉即廉价对账；
     * 断线期间错过的增量由快照覆盖，不信任增量流的完整性。 */
    async resyncSnapshot(project, token) {
      if (this._projectToken !== token) return
      try {
        const r = await api('/privhub/api/calendar/dues?project=' + encodeURIComponent(project))
        if (this._projectToken !== token) return // 回包期间已切项目
        if (r && r.ok && Array.isArray(r.tasks)) {
          this.cards = r.tasks.map(toCard).filter(Boolean)
          this.error = ''
        }
        /* 失败不覆盖已有卡片（保留上一次的可用视图），也不弹错 —— 下一轮重连还会再对账。 */
      } catch { /* 网络错误：同上，保留现状 */ }
    },

    /* ---------- 视图切换与翻页 ---------- */
    setMode(m) { this.mode = m },
    go(dir) {
      if (this.mode === 'month') {
        const d = new Date(this.cursor)
        this.cursor = startOfDay(new Date(d.getFullYear(), d.getMonth() + dir, 1).getTime())
      } else if (this.mode === 'week') {
        this.cursor = addDays(this.cursor, 7 * dir)
      } else {
        this.cursor = addDays(this.cursor, dir)
      }
    },
    goToday() { this.cursor = startOfDay(Date.now()) },
    openDay(ms) { this.cursor = startOfDay(ms); this.mode = 'day' },

    /* ---------- 拖动改期（仍回写 G4 接口） ---------- */
    onDragStart(card, ev) {
      this.dragId = card.id
      if (ev && ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = 'move'
        try { ev.dataTransfer.setData('text/plain', card.id) } catch { /* 某些浏览器限制 */ }
      }
    },
    onDragEnd() { this.dragId = ''; this.dragOver = '' },
    onDragOver(key) { if (this.dragId) this.dragOver = key },
    async dropOn(key) {
      const id = this.dragId
      this.dragId = ''
      this.dragOver = ''
      if (!id) return
      const ms = key === 'undated' ? null : dayKeyToMs(key)
      const card = this.cards.find((c) => c.id === id)
      if (!card) return
      const cur = card.dueDate ? startOfDay(card.dueDate) : null
      if (cur === ms) return
      await this.patchDate(card, ms)
    },
    async patchDate(card, ms) {
      this.busy = true
      try {
        const r = await api('/privhub/api/taskboard/cards', {
          method: 'PATCH',
          body: JSON.stringify({ project: this.project, id: card.id, dueDate: ms }),
        })
        if (!r || !r.ok) { toast((r && r.error) || '改期失败', 'error'); return }
        /* 写成功后立刻本地更新；服务端缓存再由 I5 事件同步（幂等）。 */
        const i = this.cards.findIndex((c) => c.id === card.id)
        if (ms === null && i >= 0) this.cards.splice(i, 1)
        else if (i >= 0) this.cards.splice(i, 1, Object.assign({}, card, { dueDate: ms }))
        toast(ms ? '已改到 ' + fmtDayLabel(ms) : '已移出排期')
      } finally { this.busy = false }
    },
    async clearDate(card) { await this.patchDate(card, null) },

    /* ---------- 新建 / 选中 ---------- */
    newTask(dayMs) {
      if (!this.project) return
      const when = dayMs ? fmtDayLabel(startOfDay(dayMs)) : '未排期'
      nav.askInput('新建任务（' + when + '）：', '', async (title) => {
        const t = String(title || '').trim()
        if (!t) return
        const r = await api('/privhub/api/taskboard/cards', {
          method: 'POST',
          body: JSON.stringify({ project: this.project, title: t, dueDate: dayMs ? startOfDay(dayMs) : null }),
        })
        if (!r || !r.ok) { toast((r && r.error) || '新建失败', 'error'); return }
        toast('已新建任务，日历将自动更新')
      })
    },
    select(card) { this.selected = this.selected && this.selected.id === card.id ? null : card },
    openBoard() { nav.setActiveView('taskboard') },
  },
  template: `
    <div class="cal-wrap">
      <div class="cal-bar">
        <div class="cal-nav">
          <button class="cal-btn" title="上一页" @click="go(-1)">‹</button>
          <button class="cal-btn" @click="goToday">今天</button>
          <button class="cal-btn" title="下一页" @click="go(1)">›</button>
          <span class="cal-title">{{ title }}</span>
        </div>
        <div class="cal-modes">
          <button class="cal-mbtn" :class="{ on: mode === 'month' }" @click="setMode('month')">月</button>
          <button class="cal-mbtn" :class="{ on: mode === 'week' }" @click="setMode('week')">周</button>
          <button class="cal-mbtn" :class="{ on: mode === 'day' }" @click="setMode('day')">日</button>
        </div>
        <div class="cal-right">
          <select v-if="projects.length" class="cal-sel" :value="project" @change="pick($event.target.value)" title="切换项目">
            <option v-for="p in projects" :key="p" :value="p">{{ p }}</option>
          </select>
          <button class="cal-btn" @click="refresh" :disabled="loading">{{ loading ? '刷新中…' : '刷新' }}</button>
        </div>
      </div>

      <div v-if="!project" class="cal-empty">请先在顶部选择一个项目 —— 任务日历按项目显示。</div>
      <div v-else-if="error" class="cal-err">加载失败：{{ error }}</div>
      <div v-else-if="loading && !cards" class="cal-empty">加载中…</div>

      <div v-else class="cal-body ph-scroll">
        <!-- ===== 月视图 ===== -->
        <div v-if="mode === 'month'" class="cal-month">
          <div class="cal-wd" v-for="w in weekdays" :key="w">{{ w }}</div>
          <div v-for="cell in monthCells" :key="cell.key" class="cal-cell"
               :class="{ out: !cell.inMonth, today: cell.today, over: dragOver === cell.key }"
               @dragover.prevent="onDragOver(cell.key)" @dragleave="dragOver = ''" @drop.prevent="dropOn(cell.key)">
            <div class="cal-cell-head">
              <span class="cal-daynum" @click="openDay(cell.ms)">{{ cell.day }}</span>
              <button class="cal-add" title="当天新建任务" @click.stop="newTask(cell.ms)">＋</button>
            </div>
            <div class="cal-chips">
              <div v-for="c in cell.tasks.slice(0, 3)" :key="c.id" class="cal-chip"
                   :class="{ done: isDone(c), sel: selected && selected.id === c.id }"
                   :style="{ borderLeftColor: pri(c.priority).color }"
                   draggable="true" @dragstart="onDragStart(c, $event)" @dragend="onDragEnd" @click="select(c)">
                <span class="cal-chip-t">{{ c.title }}</span>
              </div>
              <div v-if="cell.tasks.length > 3" class="cal-more" @click="openDay(cell.ms)">还有 {{ cell.tasks.length - 3 }} 项</div>
            </div>
          </div>
        </div>

        <!-- ===== 周视图 ===== -->
        <div v-else-if="mode === 'week'" class="cal-week">
          <div v-for="cell in weekCells" :key="cell.key" class="cal-wcol"
               :class="{ today: cell.today, over: dragOver === cell.key }"
               @dragover.prevent="onDragOver(cell.key)" @dragleave="dragOver = ''" @drop.prevent="dropOn(cell.key)">
            <div class="cal-wcol-head">
              <span class="cal-daynum" @click="openDay(cell.ms)">{{ cell.day }}</span>
              <button class="cal-add" title="当天新建任务" @click.stop="newTask(cell.ms)">＋</button>
            </div>
            <div class="cal-chips">
              <div v-for="c in cell.tasks" :key="c.id" class="cal-chip"
                   :class="{ done: isDone(c), sel: selected && selected.id === c.id }"
                   :style="{ borderLeftColor: pri(c.priority).color }"
                   draggable="true" @dragstart="onDragStart(c, $event)" @dragend="onDragEnd" @click="select(c)">
                <span class="cal-chip-t">{{ c.title }}</span>
                <span class="cal-chip-a" v-if="c.assignee">{{ c.assignee }}</span>
              </div>
              <div v-if="!cell.tasks.length" class="cal-none">—</div>
            </div>
          </div>
        </div>

        <!-- ===== 日视图 ===== -->
        <div v-else class="cal-day">
          <div class="cal-daylist" @dragover.prevent="onDragOver(cursorKey)" @dragleave="dragOver = ''" @drop.prevent="dropOn(cursorKey)">
            <div v-if="!dayTasks.length" class="cal-none">这一天没有任务。按右上「＋ 新任务」加一个。</div>
            <div v-for="c in dayTasks" :key="c.id" class="cal-row"
                 :class="{ done: isDone(c), sel: selected && selected.id === c.id }"
                 draggable="true" @dragstart="onDragStart(c, $event)" @dragend="onDragEnd" @click="select(c)">
              <span class="cal-dot" :style="{ background: pri(c.priority).color }"></span>
              <span class="cal-row-t">{{ c.title }}</span>
              <span class="cal-badge">{{ colTitle(c.columnId) }}</span>
              <span class="cal-row-a" v-if="c.assignee">{{ c.assignee }}</span>
              <span class="cal-row-p">{{ pri(c.priority).label }}</span>
            </div>
          </div>
        </div>

        <!-- ===== 未排期 ===== -->
        <div class="cal-undated" :class="{ over: dragOver === 'undated' }"
             @dragover.prevent="onDragOver('undated')" @dragleave="dragOver = ''" @drop.prevent="dropOn('undated')">
          <span class="cal-undated-h">未排期（拖动到此可清除截止日期）</span>
          <div class="cal-chips">
            <div v-for="c in undated" :key="c.id" class="cal-chip"
                 :class="{ done: isDone(c), sel: selected && selected.id === c.id }"
                 :style="{ borderLeftColor: pri(c.priority).color }"
                 draggable="true" @dragstart="onDragStart(c, $event)" @dragend="onDragEnd" @click="select(c)">
              <span class="cal-chip-t">{{ c.title }}</span>
            </div>
            <div v-if="!undated.length" class="cal-none">（都已排期）</div>
          </div>
        </div>

        <!-- ===== 详情 ===== -->
        <div v-if="selected" class="cal-detail">
          <div class="cal-detail-h">
            <span class="cal-dot" :style="{ background: pri(selected.priority).color }"></span>
            <strong>{{ selected.title }}</strong>
            <button class="cal-btn" @click="selected = null">关闭</button>
          </div>
          <div class="cal-meta">
            <span>状态：{{ colTitle(selected.columnId) || '—' }}</span>
            <span>优先级：{{ pri(selected.priority).label }}</span>
            <span>截止：{{ selected.dueDate ? fmtDayLabel(selected.dueDate) : '未排期' }}</span>
            <span v-if="selected.assignee">负责人：{{ selected.assignee }}</span>
          </div>
          <div v-if="selected.desc" class="cal-desc">{{ selected.desc }}</div>
          <div class="cal-detail-actions">
            <button class="cal-btn" v-if="selected.dueDate" @click="clearDate(selected)">移出排期</button>
            <button class="cal-btn" @click="openBoard">在任务看板中打开</button>
          </div>
        </div>
      </div>

      <!-- 页脚钉在滚动视口之外（.cal-wrap 底部），内容再长也不随滚动消失 -->
      <div v-if="project && !error" class="cal-foot">
        任务截止日来自任务看板：改期即时同步，无需手动刷新。
      </div>
    </div>
  `,
}

/** 'YYYY-MM-DD' → 当天 0 点毫秒。 */
function dayKeyToMs(key) {
  const t = Date.parse(key + 'T00:00:00')
  return Number.isFinite(t) ? t : null
}

export default {
  id: 'privhub-task-calendar',
  slots: { 'calendar-view': TaskCalendarView },
}
