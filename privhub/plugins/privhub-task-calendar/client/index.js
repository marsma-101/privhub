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

const { api, nav, toast } = window.PrivHub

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
  beforeUnmount() { this.closeStream() },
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
      this.closeStream()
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

    /* ---------- SSE 增量（I5 → 服务端缓存 → 浏览器） ---------- */
    openStream(project, token) {
      this.closeStream()
      if (!project) return
      try {
        /* 同源 EventSource 自动带 HttpOnly 会话 Cookie（privhub_sid），无需把 token 放进 URL。 */
        const es = new EventSource('/privhub/api/calendar/stream?project=' + encodeURIComponent(project))
        this._es = es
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
    closeStream() {
      if (this._es) { try { this._es.close() } catch { /* 忽略 */ }; this._es = null }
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
