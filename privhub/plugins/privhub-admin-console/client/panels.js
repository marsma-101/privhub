/**
 * panels — 由管理控制台【自己渲染】的管理页。
 *
 * 为什么要有这几个页面：侧栏里「项目权限 / 发布链接 / 自动备份 / 水印配置」
 * 在骨架里原本没有管理入口（发布链接只藏在文件详情面板的弹窗里）。
 * 需求禁止改后端，因此这里只用【已有接口】组装，不新增任何 API。
 * 接口不可用 / 权限不足时显示局部错误或空状态，不影响其它管理页。
 *
 * 依赖的既有接口（全部已存在，本文件不新增、不修改后端）：
 *   GET    /privhub/api/admin/users           用户与项目清单
 *   GET    /privhub/api/projects              项目列表
 *   GET    /privhub/api/acl/rules             ACL 规则
 *   GET    /privhub/api/audit                 审计日志
 *   GET    /privhub/api/trash-list            回收站
 *   GET    /privhub/api/publish/list          发布链接
 *   DELETE /privhub/api/publish?code=         撤销发布
 *   GET    /privhub/api/gitbackup/status      备份可用性
 *   POST   /privhub/api/gitbackup/commit      立即备份
 *   GET    /privhub/api/watermark             水印当前状态
 *
 * @module privhub-admin-console/client/panels
 */

import { api, nav } from './deps.js'
import { adminState } from './store.js'
import { adminToast } from './toast.js'
import { confirmAction } from './confirm.js'
import { openAdminRoute } from './panelbus.js'
import {
  AdminSkeleton, AdminErrorState, AdminEmptyState, AdminDataTable,
  AdminListDetail, AdminBulkBar,
} from './ui.js'

/** 统一取数：失败不抛，返回 { ok, data, error }，页面据此渲染局部错误。 */
async function get(path) {
  try {
    const r = await api(path)
    if (r && r.ok) return { ok: true, data: r }
    return { ok: false, error: (r && r.error) || '接口返回失败' }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

async function send(path, opts) {
  try {
    const r = await api(path, opts)
    if (r && r.ok) return { ok: true, data: r }
    return { ok: false, error: (r && r.error) || '操作失败' }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

/** 简易时间显示（列表里的「最近更新」）。 */
function relTime(ts) {
  const n = Number(ts)
  if (!n) return '—'
  const d = new Date(n)
  const p = (x) => String(x).padStart(2, '0')
  const diff = Date.now() - n
  if (diff >= 0 && diff < 24 * 3600 * 1000) {
    const m = Math.floor(diff / 60000)
    if (m < 1) return '刚刚'
    if (m < 60) return m + ' 分钟前'
    return Math.floor(m / 60) + ' 小时前'
  }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

/* 取数纪律（2026-11-17）：总数一律来自"总数接口"（total / stats.entries），
 * 不再用分页列表的 .length —— 旧版 countOf 正是把页大小当总数的错误来源，已删。 */

/* ==================== 概览 ==================== */

/**
 * 管理控制台概览（2026-11-17 按《管理控制台改进计划》重构）。
 *
 * ## 信息架构（每层只回答一个问题）
 *   顶栏 = 我要找什么（搜索，全管理台唯一搜索框）
 *   侧栏 = 我在哪（位置）
 *   概览 = 我该去哪（本页：5 张职责入口卡 + 最近活动）
 *   功能页 = 怎么做
 *
 * ## 卡片四段式（每张卡必须齐全）
 *   标题（职责名）→ 描述（≤22 字）→ 指标（1 个真实数字，取不到 = —）→ 直达按钮。
 *
 * ## 取数纪律（实测教训，两条都是真 bug 修出来的）
 *   1. **总数必须来自"总数接口"，不能用分页列表的 .length**。
 *      旧版拿 /audit 默认 200 条的页大小当"审计总数"，实际有 3712 条，少报 3512。
 *      现在审计走 /audit/stats.entries（O(1) 读块数）；用户走 /admin/users?limit=1 的 total。
 *   2. **为显示一个数字，不拉整个列表**。旧版一次进概览拉 28.4 KB（94% 是审计全量），
 *      现在 ≤3 KB。
 *   3. 部分接口失败只影响对应卡片（显示 —），不拖垮整页；全部失败才整页报错。
 *   4. 30 秒内存缓存：切走再切回不重拉；顶栏「刷新」传 force 强刷。
 */

/** 概览取数缓存（模块级；只在内存，不落盘 —— 页面刷新即失效，符合预期）。 */
let ovCache = null
/** 上次概览挂载时消费掉的刷新令牌。
 *  只有令牌**比上次新**才强制重拉 —— 否则用户点过一次刷新后，
 *  每次切回概览都会绕过缓存（令牌一直 >0），30 秒缓存形同虚设。 */
let ovLastToken = -1

/** 审计动作的中文短名（与 privhub-admin-audit-panel 的 ACTION_LABELS 同源语义；
 *  这里只需要展示最近活动，未知动作原样显示，不瞎翻译）。 */
const OV_ACTION_LABELS = {
  login: '登录', logout: '退出', register: '注册',
  upload: '上传', mkdir: '新建文件夹', delete: '删除', rename: '重命名', move: '移动',
  restore: '恢复', purge: '彻底删除', clean: '清理回收站',
  'project-create': '新建项目', 'project-delete': '删除项目',
  'user-update': '修改用户', 'user-delete': '删除用户', 'user-reset-password': '重置密码',
}

const OverviewPanel = {
  name: 'admin-overview',
  components: { AdminSkeleton, AdminErrorState },
  props: {
    /** 顶栏/页头「刷新」的令牌：外壳每次刷新 +1 并重挂本组件。
     *  收到 >0 的令牌说明这次挂载是"用户要求刷新"，必须绕过 30 秒缓存。 */
    reloadToken: { type: Number, default: 0 },
  },
  data() {
    return {
      loading: true, error: '', cards: [], recent: [], showStart: false,
      /** issue#18 小白 REVISE：概览页也能看到自动备份暂停与失败任务，不冒充「正常」。 */
      backupWarning: '',
    }
  },
  methods: {
    open(key) { openAdminRoute(key) },
    actionLabel(a) { return OV_ACTION_LABELS[a] || a },
    relTime(ts) { return relTime(ts) },
    startUsers() { this.dismissStart(); openAdminRoute('access/users') },
    dismissStart() {
      this.showStart = false
      try { localStorage.setItem('privhub_admin_start_dismissed', '1') } catch { /* 忽略 */ }
    },
    /** issue#18 小白二轮 REVISE：把提醒条与卡片一起放进 30s 内存缓存并随缓存恢复，
     *  这样从「自动备份」点回「管理概览」（命中缓存、0 次新请求）也不会丢提醒条；
     *  ↻/F5 强制刷新时重新取后端真实状态并更新缓存。 */
    backupWarningOf(backup, statusJobs) {
      const bs = backup.ok ? backup.data : null
      const failedCount = statusJobs.ok && Array.isArray(statusJobs.data.failedJobs) ? statusJobs.data.failedJobs.length : 0
      const failReason = bs && String(bs.lastError || bs.gitProbeReason || '').trim()
      if (bs && bs.paused) {
        return '自动备份已暂停（连续失败 ' + (Number(bs.consecutiveFailures) || 0) + ' 次，先停 6 小时，到点自动重试，成功后自动清零）'
          + (failReason ? '；失败原因：' + failReason : '')
          + (failedCount ? '；另有 ' + failedCount + ' 条失败任务，可在「状态看板」查看原因。' : '，可在「状态看板」查看详情。')
      }
      if (failedCount > 0 || failReason) {
        return '自动备份有 ' + failedCount + ' 条失败记录'
          + (failReason ? '（最近原因：' + failReason + '）' : '')
          + '，可在「状态看板」查看失败原因与告警；成功后计数会自动清零。'
      }
      return ''
    },
    /** 从缓存恢复渲染（切页 30 秒内回来不重拉；提醒条同步恢复，不靠刷新才回来）。 */
    renderCached() {
      this.cards = ovCache.cards
      this.recent = ovCache.recent
      this.backupWarning = ovCache.backupWarning || ''
      this.loading = false
      this.error = ''
    },
    async load(force = false) {
      if (!force && ovCache && Date.now() - ovCache.at < 30000) { this.renderCached(); return }
      this.loading = true
      this.error = ''
      /* 六个请求并发；每个只取自己需要的最小载荷：
       *   users?limit=1 → total（总数接口，不是列表长度）
       *   audit/stats   → entries 块数（O(1)，不拉日志本体）
       *   audit?limit=5 → 最近活动（每条约 120B）
       *   volumes/list  → 运维卡的卷数 / 文件数
       * projects / acl / trash 本身就小（<300B），原样取。 */
      const [users, projects, rules, auditStats, trash, volumes, recent, backup, statusJobs] = await Promise.all([
        get('/privhub/api/admin/users?limit=1'),
        get('/privhub/api/projects'),
        get('/privhub/api/acl/rules'),
        get('/privhub/api/audit/stats'),
        get('/privhub/api/trash-list'),
        get('/privhub/api/volumes/list'),
        get('/privhub/api/audit?limit=5'),
        get('/privhub/api/gitbackup/status'),
        get('/privhub/api/status/jobs?limit=20'),
      ])
      this.backupWarning = this.backupWarningOf(backup, statusJobs)
      const num = (r, pick) => {
        if (!r.ok) return null
        const v = pick(r.data)
        return typeof v === 'number' && Number.isFinite(v) ? v : null
      }
      const userTotal = num(users, (d) => (typeof d.total === 'number' ? d.total : (Array.isArray(d.users) ? d.users.length : null)))
      const auditTotal = num(auditStats, (d) => d.entries)
      const volList = volumes.ok && Array.isArray(volumes.data.volumes) ? volumes.data.volumes : null
      const volFiles = volList ? volList.reduce((s, v) => s + (Number(v.files) || 0), 0) : null

      /* 每张卡 = 一个职责域：target 是最常用落地页，also 是同域其余子页（1 步直达）。 */
      this.cards = [
        {
          key: 'users', target: 'access/users', icon: '👥', label: '用户与角色',
          count: userTotal, unit: '个账号',
          desc: '账号 · 三层角色 · 项目分配',
          also: [['access/users', '用户管理'], ['access/projects', '项目权限']],
        },
        {
          key: 'projects', target: 'access/projects', icon: '📁', label: '项目与权限',
          count: num(projects, (d) => (Array.isArray(d.projects) ? d.projects.length : null)), unit: '个项目',
          desc: '项目访问 · 文件目录级 ACL',
          aclCount: num(rules, (d) => (Array.isArray(d.rules) ? d.rules.length : null)),
          also: [['access/projects', '项目权限'], ['access/acl', 'ACL 规则']],
        },
        {
          key: 'content', target: 'content/trash', icon: '🗂️', label: '内容治理',
          count: num(trash, (d) => (Array.isArray(d.trash) ? d.trash.length : null)), unit: '条待处理',
          desc: '标签 · 模板 · 发布 · 回收站',
          /* G16 槽位裁剪：标签 / 模板已废弃，从概览直达按钮撤下（路由保留 hidden）。 */
          also: [['content/publish', '发布链接'], ['content/trash', '回收站']],
        },
        {
          key: 'ops', target: 'ops/storage', icon: '⚙️', label: '系统运维',
          count: volList ? volList.length : null, unit: '个存储卷',
          desc: '存储中心 · 备份 · 状态 · 审计',
          volFiles,
          /* 2026-12-08 系统运维 UI 重排 v1：水印入口已移除（不再给直达按钮）；
           * 存储四页合并为「存储中心」主页面，直达按钮指向它（卡内也保留自检）。 */
          also: [['ops/storage', '存储中心'], ['ops/backup', '自动备份']],
        },
        {
          key: 'audit', target: 'ops/audit', icon: '🧾', label: '审计日志',
          count: auditTotal, unit: '条记录',
          desc: '只追加可追溯的操作记录',
          also: [['ops/audit', '审计日志'], ['webhook', 'Webhook']],
        },
      ]
      this.recent = recent.ok && Array.isArray(recent.data.entries) ? recent.data.entries.slice(0, 5) : []
      const allFail = [users, projects, rules, auditStats, trash, volumes].every((r) => !r.ok)
      this.error = allFail ? '管理数据读取失败：可能未登录、权限不足或接口不可用' : ''
      this.loading = false
      if (!allFail) ovCache = { at: Date.now(), cards: this.cards, recent: this.recent, backupWarning: this.backupWarning }
    },
  },
  mounted() {
    /* 令牌比上次消费的新 = 用户点了刷新（外壳 reloadSeq+1 并重挂本组件）→ 绕过缓存。
     * 普通切页重挂时令牌不变 → 命中 30 秒缓存。 */
    const force = this.reloadToken > ovLastToken
    ovLastToken = this.reloadToken
    void this.load(force)
    /* 「新手第一步」提示：没被手动关过就显示（与引导弹层独立，互不替代）。 */
    try { this.showStart = localStorage.getItem('privhub_admin_start_dismissed') !== '1' } catch { this.showStart = false }
  },
  template: `
    <div class="ad-panel">
      <AdminSkeleton v-if="loading" variant="grid" :rows="5"></AdminSkeleton>
      <AdminErrorState v-else-if="error" :message="error" @retry="load(true)"></AdminErrorState>
      <template v-else>
        <!-- issue#18 小白 REVISE：管理概览也能看到自动备份暂停/失败原因与恢复办法 -->
        <div v-if="backupWarning" class="ad-warn-block" style="margin-bottom:12px" data-role="overview-backup-warning">
          <b>⚠️ 自动备份需要留意</b>：{{ backupWarning }}
          <button class="ad-btn ad-btn-sm" style="margin-left:8px" @click="open('ops/backup')">查看自动备份</button>
          <button class="ad-btn ad-btn-sm" style="margin-left:6px" @click="open('ops/status')">查看状态看板</button>
        </div>

        <!-- 入口卡片：一张卡 = 一个职责域（去哪儿 + 能干什么 + 真实计数）。
             键盘可达：整卡 role=link + tabindex，Enter/Space 进入；卡内小按钮原生可聚焦。 -->
        <div class="ad-ov-grid">
          <div
            v-for="c in cards" :key="c.key" class="ad-ov-card"
            role="link" tabindex="0" :aria-label="'前往' + c.label"
            @click="open(c.target)" @keydown.enter.prevent="open(c.target)" @keydown.space.prevent="open(c.target)"
          >
            <div class="ad-ov-head">
              <span class="ad-ov-icon">{{ c.icon }}</span>
              <span class="ad-ov-title">{{ c.label }}</span>
              <span class="ad-ov-go">→</span>
            </div>
            <div class="ad-ov-desc">{{ c.desc }}</div>
            <div class="ad-ov-nums">
              <span v-if="c.count !== null" class="ad-ov-num">{{ c.count }} <em>{{ c.unit }}</em></span>
              <span v-else class="ad-ov-num ad-ov-na">—</span>
              <span v-if="c.aclCount !== null && c.aclCount !== undefined" class="ad-ov-sub">{{ c.aclCount }} 条 ACL</span>
              <span v-if="c.volFiles !== null && c.volFiles !== undefined" class="ad-ov-sub">{{ c.volFiles }} 个文件</span>
            </div>
            <div class="ad-ov-also" @click.stop>
              <button v-for="a in (c.also || [])" :key="a[0]" class="ad-ov-link" @click="open(a[0])">{{ a[1] }}</button>
            </div>
          </div>
        </div>

        <!-- 最近活动：管理员进来第一个问题往往是"刚才发生了什么"。
             数据来自 /audit?limit=5（约 0.6KB），点任意一条进审计页看全量。 -->
        <div class="ad-ov-recent" v-if="recent.length > 0">
          <div class="ad-ov-recent-head">
            <span class="ad-ov-recent-title">🕘 最近活动</span>
            <button class="ad-ov-link" @click="open('ops/audit')">查看全部 →</button>
          </div>
          <div v-for="e in recent" :key="e.id" class="ad-ov-recent-row" @click="open('ops/audit')">
            <span class="ad-ov-recent-time">{{ relTime(e.at) }}</span>
            <span class="ad-ov-recent-user">{{ e.user }}</span>
            <span class="ad-ov-recent-act">{{ actionLabel(e.action) }}</span>
            <span class="ad-ov-recent-target" :title="e.target">{{ e.target || '—' }}</span>
          </div>
        </div>

        <!-- 新手第一步：一句可执行的建议，而不是重复解释卡片（卡片自己会说话）。
             看过引导/点过之后不再显示，避免常驻占地方（2026-11-17 减层）。 -->
        <div v-if="showStart" class="ad-ov-start">
          <span class="ad-ov-start-ic">👋</span>
          <span class="ad-ov-start-tx">第一次来？建议从<b>用户管理</b>开始——账号和权限是大多数管理动作的起点。</span>
          <button class="ad-btn ad-btn-sm ad-btn-primary" @click="startUsers">去用户管理 →</button>
          <button class="ad-ov-start-x" title="知道了，不再显示" aria-label="关闭提示" @click="dismissStart">✕</button>
        </div>
      </template>
    </div>
  `,
}

/* ==================== 项目成员管理（G16 · 蓝图 P0-2） ====================
 * 从原「只读用户×项目矩阵」升级为可操作的项目成员管理区：
 *   选项目 → 列出该项目成员（含 sys_admin/project_admin 全过）→ 加入用户 / 设可见·可编辑 / 移除。
 *   服务端 /privhub/api/shell/project-members 负责 I2.setRule + I4 记账 + 防孤儿。
 * 用户仍在「用户管理」里建号/停用/改全局角色；这里只管「用户 × 项目」这一维。
 */
const ProjectsPanel = {
  name: 'admin-projects-panel',
  components: { AdminSkeleton, AdminErrorState, AdminEmptyState },
  data() {
    return {
      loading: true, error: '',
      project: '', projects: [], members: [], admins: 0,
      q: '', addUser: '', addPerm: 'view', busy: '', hint: '',
    }
  },
  computed: {
    filtered() {
      const kw = String(this.q || '').trim().toLowerCase()
      return kw
        ? this.members.filter((m) => String(m.username || '').toLowerCase().includes(kw) || String(m.displayName || '').toLowerCase().includes(kw))
        : this.members
    },
    /** 可加入的下拉：还没在该项目里的用户（仅按名本地过滤，见第一期搜索降级）。 */
    addable() {
      const kw = String(this.addUser || '').trim().toLowerCase()
      const ids = new Set(this.members.map((m) => m.username))
      return (this.allUsers || [])
        .filter((u) => !ids.has(u.username))
        .filter((u) => !kw || String(u.username || '').toLowerCase().includes(kw) || String(u.displayName || '').toLowerCase().includes(kw))
        .slice(0, 20)
    },
  },
  watch: {
    project() { void this.loadMembers() },
  },
  methods: {
    relTime,
    roleLabel(r) { return (window.PrivHub && window.PrivHub.roleLabel ? window.PrivHub.roleLabel(r) : r) || r },
    async load() {
      this.loading = true
      this.error = ''
      /* 项目清单沿用既有接口；成员清单走新后端（I1/I2/I4）。 */
      const [p, u, m] = await Promise.all([
        get('/privhub/api/projects'),
        get('/privhub/api/admin/users'),
        /* F-P2-6：把当前项目上下文带给后端，避免面板默认选中 .pool 等内部目录。 */
        get('/privhub/api/shell/project-members?project=' + encodeURIComponent(nav.project || '')),
      ])
      this.allUsers = u.ok ? (u.data.users || []) : []
      if (m.ok) {
        this.projects = m.data.projects || []
        this.project = m.data.project || this.project
        this.applyMembers(m.data)
      } else {
        this.projects = p.ok ? (p.data.projects || []) : []
        this.project = this.project || this.projects[0] || ''
        this.error = m.error === '仅管理员' ? '仅管理员可管理项目成员（当前账号不是管理员）' : (m.error || '成员清单读取失败')
      }
      this.loading = false
      if (!this.project) return
      if (m.ok && this.project === m.data.project) return
      await this.loadMembers()
    },
    applyMembers(data) {
      this.members = data.members || []
      this.admins = typeof data.admins === 'number' ? data.admins : this.members.filter((m) => m.isManager).length
    },
    async loadMembers() {
      if (!this.project) { this.members = []; return }
      this.error = ''
      const r = await get('/privhub/api/shell/project-members?project=' + encodeURIComponent(this.project))
      if (!r.ok) { this.error = r.error || '成员清单读取失败'; return }
      this.applyMembers(r.data)
    },
    /** 统一变更入口：add / perm / remove 都走同一后端 + 记账。 */
    async mutate(action, username, perm) {
      if (this.busy) return
      if (action === 'remove') {
        const ok = await confirmAction({
          title: '移出项目',
          message: '确认把「' + username + '」从项目「' + this.project + '」移出？该用户将立即失去此项目的访问权限。',
          confirmText: '移 出', danger: true,
        })
        if (!ok) return
      }
      this.busy = action + ':' + username
      const r = await send('/privhub/api/shell/project-members', {
        method: 'POST',
        body: JSON.stringify({ project: this.project, username, action, perm }),
      })
      this.busy = ''
      if (!r.ok) {
        adminToast(r.error || '操作失败', 'error', 4200)
        return
      }
      adminToast(
        action === 'add' ? '已加入项目（可见/可编辑：' + (perm === 'edit' ? '可编辑' : '可见') + '）'
          : action === 'perm' ? '权限已更新' : '已移出项目',
      )
      this.hint = ''
      await this.loadMembers()
    },
    addMember(item) {
      const name = (item && item.username) || this.addUser.trim()
      if (!name || !this.project) return
      void this.mutate('add', name, this.addPerm)
      this.addUser = ''
    },
  },
  mounted() { void this.load() },
  template: `
    <div class="ad-panel">
      <div class="ad-filterbar">
        <label class="ad-dim">项目：</label>
        <select class="ad-input" v-model="project" aria-label="选择项目" style="max-width:260px">
          <option v-for="p in projects" :key="p" :value="p">{{ p }}</option>
        </select>
        <span class="ad-dim">{{ members.length }} 名成员 · {{ admins }} 名管理员</span>
      </div>
      <AdminSkeleton v-if="loading" variant="rows" :rows="6"></AdminSkeleton>
      <AdminErrorState v-else-if="error" :message="error" @retry="load"></AdminErrorState>
      <template v-else>
        <!-- 加入区：按名字选人（第一期只按名本地过滤，不做全局搜索） -->
        <div class="ad-section-card">
          <div class="ad-section-card-head"><span class="ad-section-card-title">➕ 将用户加入项目</span></div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <input class="ad-input" v-model="addUser" type="search" placeholder="输入用户名 / 显示名查找" aria-label="查找待加入用户" style="max-width:240px" />
            <select class="ad-input" v-model="addPerm" aria-label="访问级别" style="width:auto">
              <option value="view">可见</option>
              <option value="edit">可编辑</option>
            </select>
            <button class="ad-btn ad-btn-sm ad-btn-primary" :disabled="!project || !!busy" @click="addMember(addable[0])">加入</button>
          </div>
          <div v-if="addUser && addable.length" class="ad-dim" style="margin-top:6px">
            匹配：
            <button v-for="u in addable" :key="u.username" class="ad-ov-link" :disabled="!!busy" @click="addMember(u)">{{ u.displayName }} (@{{ u.username }})</button>
          </div>
          <div v-else-if="addUser && !addable.length" class="ad-dim" style="margin-top:6px">没有匹配的用户（或全部已在项目中）。账号请先在「用户管理」里创建。</div>
        </div>

        <!-- 成员列表 -->
        <div class="ad-section-card" style="margin-top:12px">
          <div class="ad-section-card-head">
            <span class="ad-section-card-title">👥 项目成员 · {{ project || '（未选项目）' }}</span>
            <input class="ad-input" v-model="q" type="search" placeholder="仅按名筛选" aria-label="按名筛选成员" style="max-width:180px" />
          </div>
          <div v-for="m in filtered" :key="m.username" class="ad-kv" style="align-items:center">
            <span class="ad-kv-k">{{ m.displayName }} (@{{ m.username }}) <span v-if="m.isManager" class="ad-chip on">管理员</span></span>
            <span class="ad-kv-v" style="display:flex;gap:8px;align-items:center">
              <select class="ad-input" :value="m.perm" aria-label="访问级别"
                      :disabled="!!busy" @change="mutate('perm', m.username, $event.target.value)" style="width:auto">
                <option value="view">可见</option>
                <option value="edit">可编辑</option>
              </select>
              <button class="ad-btn ad-btn-sm ad-btn-danger" :disabled="!!busy" @click="mutate('remove', m.username)">移出</button>
            </span>
          </div>
          <AdminEmptyState v-if="!filtered.length" icon="👤" title="没有成员" desc="用上方「加入」把用户加进该项目。"></AdminEmptyState>
        </div>

        <div class="ad-hint-block">
          成员资格存在账号的「可访问项目」里；可见/可编辑写进 I2 规则并由 I4 记账。
          「可见」只读，「可编辑」可改项目内文件。<strong>防孤儿</strong>：移除后项目将失去全部管理员时会被拒绝。
          系统管理员对项目天然全过，不计入可移除的管理员名额。
        </div>
      </template>
    </div>
  `,
}


/* ==================== 发布链接（管理全部免登录分享链接） ====================
 * 本页用【列表-详情主从布局】（需求 §4）：左列表 320px（可拖拽 280–480）、右详情自适应；
 * 列表支持 ↑/↓ 切换选中、Enter 打开详情；宽度 <768px 时二选一，详情页有「返回列表」。
 * 这里同时是 AdminListDetail / AdminBulkBar 的参考用法。
 */
const PublishPanel = {
  name: 'admin-publish-panel',
  components: {
    AdminSkeleton, AdminErrorState, AdminEmptyState,
    AdminListDetail: AdminListDetail, AdminBulkBar: AdminBulkBar,
  },
  data() {
    return { st: adminState, loading: true, error: '', list: [], q: '', busy: false }
  },
  computed: {
    rows() {
      const kw = this.q.trim().toLowerCase()
      const list = kw ? this.list.filter((p) => JSON.stringify(p).toLowerCase().includes(kw)) : this.list
      return list.map((p) => ({ ...p, id: p.code }))
    },
    selected() {
      return this.rows.find((r) => r.code === this.st.selectedId) || null
    },
  },
  watch: {
    /* 列表-详情布局的联动：选中项决定 <768px 时显示列表还是详情 */
    'st.selectedId'(v) { this.st.mobileDetail = !!v },
    rows(list) {
      if (!list.length) return
      if (!list.some((r) => r.code === this.st.selectedId)) this.st.selectedId = list[0].code
    },
  },
  methods: {
    relTime,
    async load() {
      this.loading = true
      this.error = ''
      const r = await get('/privhub/api/publish/list')
      if (!r.ok) {
        this.error = r.error || '发布链接读取失败'
        this.loading = false
        return
      }
      this.list = r.data.publishes || r.data.list || []
      this.loading = false
      if (this.list.length && !this.list.some((p) => p.code === this.st.selectedId)) {
        this.st.selectedId = this.list[0].code
      }
    },
    /** ↑ / ↓ 切换选中项（列表容器上加 tabindex=0 才收得到键盘事件）。 */
    onListKey(e) {
      const list = this.rows
      if (!list.length) return
      const i = list.findIndex((r) => r.code === this.st.selectedId)
      if (e.key === 'ArrowDown') { e.preventDefault(); this.st.selectedId = list[Math.min(list.length - 1, i + 1)].code }
      else if (e.key === 'ArrowUp') { e.preventDefault(); this.st.selectedId = list[Math.max(0, i - 1)].code }
      else if (e.key === 'Enter' && this.selected) { e.preventDefault(); this.st.mobileDetail = true }
    },
    pick(row) { this.st.selectedId = row.code },
    urlOf(code) { return location.origin + '/pub?code=' + encodeURIComponent(code) },
    fullPath(row) { return (row.project ? row.project + ' / ' : '') + (row.path || row.name || '—') },
    async copy(row) {
      const url = this.urlOf(row.code)
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(url)
          adminToast('链接已复制')
          return
        } catch { /* 落到下面的手工提示 */ }
      }
      adminToast('请手动复制：' + url, 'warn', 5000)
    },
    async revoke(row) {
      if (this.busy) return
      const ok = await confirmAction({
        title: '撤销发布链接',
        message: '撤销后该链接立即失效，任何持有链接的人都无法再访问。',
        detail: this.fullPath(row),
        confirmText: '撤 销',
        danger: true,
      })
      if (!ok) return
      this.busy = true
      const r = await send('/privhub/api/publish?code=' + encodeURIComponent(row.code), { method: 'DELETE' })
      this.busy = false
      if (r.ok) { adminToast('已撤销发布'); await this.load() }
      else adminToast(r.error || '撤销失败', 'error')
    },
  },
  mounted() { this.st.selectedId = null; void this.load() },
  template: `
    <div class="ad-panel">
      <div class="ad-filterbar">
        <input class="ad-input" v-model="q" type="search" placeholder="搜索文件 / 发布人 / 链接码" aria-label="搜索发布链接" />
        <span class="ad-dim">共 {{ rows.length }} 条发布链接</span>
        <span class="ad-dim">列表内 ↑ ↓ 切换 · Enter 打开详情</span>
      </div>

      <AdminSkeleton v-if="loading" variant="rows" :rows="6"></AdminSkeleton>
      <AdminErrorState v-else-if="error" :message="error" @retry="load"></AdminErrorState>

      <AdminListDetail v-else :has-detail="!!selected">
        <template #list>
          <div class="ad-listpane" tabindex="0" @keydown="onListKey">
            <div v-if="!rows.length" class="ad-ld-hint">没有匹配的发布链接</div>
            <div
              v-for="r in rows" :key="r.code"
              class="ad-li"
              :class="{ on: r.code === st.selectedId }"
              :title="fullPath(r)"
              @click="pick(r)"
            >
              <div class="ad-li-top">
                <span class="ad-li-title">{{ r.path || r.name || '（未命名）' }}</span>
              </div>
              <div class="ad-li-sub">{{ r.project || '（无项目）' }} · {{ r.createdBy || '—' }}</div>
              <div class="ad-li-foot">
                <span class="ad-li-badge">{{ r.expiresAt ? '限时' : '永久' }}</span>
                <span>{{ r.expiresAt ? relTime(r.expiresAt) + ' 到期' : '不过期' }}</span>
              </div>
            </div>
          </div>
        </template>

        <template #detail>
          <AdminEmptyState
            v-if="!selected"
            icon="🔗"
            title="暂无选中项"
            desc="左侧没有可管理的发布链接。在文件详情面板点「发布」即可生成免登录只读链接。"
            hint="发布链接用于内网分享：任何拿到链接的人都能查看该页面，无需登录。"
          ></AdminEmptyState>
          <div v-else class="ad-detail-body">
            <div class="ad-detail-title">{{ selected.path || selected.name || '（未命名）' }}</div>
            <div class="ad-detail-sub">{{ fullPath(selected) }}</div>
            <div class="ad-kv"><span class="ad-kv-k">发布人</span><span class="ad-kv-v">{{ selected.createdBy || '—' }}</span></div>
            <div class="ad-kv"><span class="ad-kv-k">有效期</span><span class="ad-kv-v">{{ selected.expiresAt ? relTime(selected.expiresAt) : '永久有效' }}</span></div>
            <div class="ad-kv"><span class="ad-kv-k">链接码</span><span class="ad-kv-v"><code>{{ selected.code }}</code></span></div>
            <div class="ad-kv"><span class="ad-kv-k">访问地址</span><span class="ad-kv-v"><code>{{ urlOf(selected.code) }}</code></span></div>

            <div class="ad-detail-actions">
              <button class="ad-btn ad-btn-primary" @click="copy(selected)">复制链接</button>
              <a class="ad-btn" :href="urlOf(selected.code)" target="_blank" rel="noopener">新窗口打开</a>
            </div>

            <AdminBulkBar :count="0" @clear="st.selection = []"></AdminBulkBar>

            <div class="ad-danger-zone">
              <div class="ad-danger-title">危险操作</div>
              <div class="ad-danger-desc">撤销后链接立即失效，且无法恢复；需要重新发布才能生成新链接。</div>
              <button class="ad-btn ad-btn-danger" :disabled="busy" @click="revoke(selected)">{{ busy ? '撤销中…' : '撤销此链接' }}</button>
            </div>
          </div>
        </template>
      </AdminListDetail>
    </div>
  `,

}

/* ==================== 自动备份 ==================== */
const BackupPanel = {
  name: 'admin-backup-panel',
  components: { AdminSkeleton, AdminErrorState, AdminEmptyState },
  data() {
    return {
      loading: true, error: '', status: null, busy: false, lastResult: '',
      /* 备份恢复（P1-6）：快照列表 + 恢复操作。恢复是**覆盖写**，不可撤销 ——
       * 必须二次确认（第一道说明影响范围，第二道要求逐字输入关键词）。 */
      snapshots: [], snapLoading: false, snapError: '', restoring: '',
      reconciling: false,
    }
  },
  computed: {
    rows() {
      const s = this.status
      if (!s) return []
      const n = Number(s.consecutiveFailures) || 0
      const autoLabel = s.paused
        ? '已暂停（连续失败 ' + n + ' 次，到点自动重试，详见下方说明）'
        : n > 0
          ? '退避中（连续失败 ' + n + ' 次，到点自动重试）'
          : s.autoBackup
            ? '运行中（按「备份频率」定时检测，默认 60 分钟）'
            : '未运行'
      /* issue#18 小白二轮 REVISE：不再单独显示「git 可用：是」与下方失败原因打架。
       * 有失败/探测原因时直接显示探测原因；无失败时说清「装了 git ≠ 备份成功」。 */
      const reason = String(s.lastError || s.gitProbeReason || '').trim()
      const gitRow = reason
        ? { k: 'git 探测结果', v: reason + '（本机 git 命令' + (s.gitAvailable ? '能找到，但不代表备份能成功' : '未找到') + '；详见下方说明）' }
        : { k: '本机 git 命令', v: s.gitAvailable ? '可用（仅代表装了 git，不代表备份成功）' : '未检测到（备份已停用）' }
      return [
        gitRow,
        { k: '自动备份', v: autoLabel },
        { k: '备份范围（文件）', v: s.scope && s.scope.files ? s.scope.files : 'data-files/' },
        { k: '备份范围（系统数据）', v: s.scope && Array.isArray(s.scope.system) ? s.scope.system.join('、') : '—' },
      ]
    },
    /** issue#18 小白 REVISE：自动备份为什么没跑 / 暂停到几点 / 怎么恢复的大白话。 */
    backupPauseText() {
      const s = this.status
      if (!s) return ''
      const n = Number(s.consecutiveFailures) || 0
      const reason = String(s.lastError || s.gitProbeReason || '').trim()
      if (s.paused) {
        const until = this.fmtClock(s.pausedUntil)
        const hours = s.pausedUntil ? Math.max(1, Math.round((Number(s.pausedUntil) - Date.now()) / 3600000)) : 6
        return '自动备份已暂停：连续失败 ' + n + ' 次 → 先停约 ' + hours + ' 小时，到 ' + until + ' 才会再试；'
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
     * 快照区的四态（三态示范模板，2026-12-05 UI 第一批）。
     * 顺序与既有行为一致：出错优先于读取中；刷新时若已有列表则保持 data（只在按钮上提示读取中），
     * 不把已读到的快照清空成骨架屏。
     */
    snapState() {
      if (this.snapError) return 'error'
      if (this.snapLoading && !this.snapshots.length) return 'loading'
      if (!this.snapshots.length) return 'empty'
      return 'data'
    },
  },
  methods: {
    async load() {
      this.loading = true
      this.error = ''
      const r = await get('/privhub/api/gitbackup/status')
      if (!r.ok) {
        this.error = r.error || '备份状态读取失败'
        this.status = null
      } else {
        this.status = r.data
      }
      this.loading = false
    },
    async commitNow() {
      if (this.busy) return
      const ok = await confirmAction({
        title: '立即备份',
        message: '把 data-files 与系统数据镜像到备份仓库并提交一次 git 提交。文件较多时需要一点时间。',
        confirmText: '开始备份',
      })
      if (!ok) return
      this.busy = true
      const r = await send('/privhub/api/gitbackup/commit', { method: 'POST', body: JSON.stringify({ message: 'manual: 管理控制台' }) })
      this.busy = false
      if (!r.ok) { adminToast(r.error || '备份失败', 'error'); return }
      this.lastResult = r.data.changed
        ? '已提交：' + String(r.data.commit || '').slice(0, 8)
        : '没有检测到变更，无需提交'
      adminToast(this.lastResult)
      await this.load()
    },
    /** 读取可恢复的快照列表（GET /backup/list）。 */
    async loadSnapshots() {
      this.snapLoading = true
      this.snapError = ''
      const r = await get('/privhub/api/backup/list')
      if (!r.ok) {
        this.snapError = r.error || '快照列表读取失败'
        this.snapshots = []
      } else {
        this.snapshots = Array.isArray(r.data.snapshots) ? r.data.snapshots : []
      }
      this.snapLoading = false
    },
    /** 快照时刻格式化（毫秒时间戳）。 */
    fmtAt(ms) {
      const n = Number(ms)
      if (!n) return '—'
      return relTime(n)
    },
    /** 暂停截止时刻格式化为「HH:MM」（毫秒时间戳）。 */
    fmtClock(ms) {
      const n = Number(ms)
      if (!n) return '稍后'
      const d = new Date(n)
      if (isNaN(d.getTime())) return '稍后'
      const p = (x) => String(x).padStart(2, '0')
      return p(d.getHours()) + ':' + p(d.getMinutes())
    },
    /** 快照项目显示（'*' = 全库快照）。 */
    projectLabel(p) { return !p || p === '*' ? '全库' : p },
    /**
     * 从快照恢复（覆盖写回）。**UI 层安全包装**（后端接口不变）：
     *   ① 第一道：说明恢复范围与不可撤销性，确认后才进入下一步；
     *   ② 第二道：要求逐字输入「恢复」二字（confirm 的 require 机制），
     *      避免手滑/连点把生产文件整片覆盖。
     */
    async restoreSnapshot(s) {
      if (!s || this.restoring) return
      const commit = String(s.commit || s.id || '')
      const scope = (!s.project || s.project === '*')
        ? '整个文件库（全部项目）'
        : '项目「' + s.project + '」'
      const first = await confirmAction({
        title: '从备份恢复（第 1 / 2 步）',
        danger: true,
        message: '即将用快照 ' + commit.slice(0, 8) + '（' + this.fmtAt(s.at) + '）'
          + '覆盖恢复' + scope + '。\n\n'
          + '⚠ 恢复会**覆盖磁盘上现有的同名文件**，此操作不可撤销。'
          + '建议先点「立即备份」把当前状态存一份，再执行恢复。',
        detail: '快照来源：' + (s.source === 'manual' ? '手动备份' : '自动备份')
          + '；包含文件数：' + (s.files != null ? s.files : '—')
          + '；提交信息：' + (s.message || '—'),
        confirmText: '我已了解，继续',
        cancelText: '取消',
      })
      if (!first) return
      const second = await confirmAction({
        title: '从备份恢复（第 2 / 2 步 · 最终确认）',
        danger: true,
        message: '这是最后一道确认。恢复' + scope + '会覆盖现有文件，且无法通过界面撤销。',
        detail: '如需回退，只能再次从更早的快照恢复。请确认你已做好当前状态的备份。',
        require: '恢复',
        confirmText: '确认恢复',
        cancelText: '取消',
      })
      if (!second) return
      this.restoring = commit
      const r = await send('/privhub/api/backup/restore', {
        method: 'POST',
        body: JSON.stringify({ point: commit, project: s.project || '*', confirm: true }),
      })
      this.restoring = ''
      if (!r.ok) { adminToast(r.error || '恢复失败', 'error'); return }
      adminToast('已从快照 ' + commit.slice(0, 8) + ' 恢复完成', 'ok')
      await this.load()
      await this.loadSnapshots()
      if (r.data && r.data.reconcileRequired) {
        adminToast('恢复完成，维护态已生效：用户写操作已隔离，须强制对账通过后才解除', 'warn')
      }
    },
    /** 恢复后强制对账（bp-ops.md:155）：差异归零即解除维护态；有差异须逐条确认。 */
    async reconcileMaintenance() {
      if (this.reconciling) return
      const ok = await confirmAction({
        title: '强制对账并解除维护态',
        message: '将跑一次全库对账（盘与索引比对）。三类差异归零或逐条确认后才解除维护态。',
        confirmText: '开始对账',
      })
      if (!ok) return
      this.reconciling = true
      const r = await send('/privhub/api/backup/reconcile-confirm', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      this.reconciling = false
      if (!r.ok) {
        adminToast(r.error || '对账解除失败', 'error')
        return
      }
      adminToast('强制对账通过，维护态已解除', 'ok')
      await this.load()
    },
  },
  mounted() { void this.load(); void this.loadSnapshots() },
  template: `
    <div class="ad-panel">
      <AdminSkeleton v-if="loading" variant="card" :rows="3"></AdminSkeleton>
      <AdminErrorState v-else-if="error" :message="error" @retry="load"></AdminErrorState>
      <template v-else>
        <div class="ad-section-card">
          <div class="ad-section-card-head">
            <span class="ad-section-card-title">💾 备份状态</span>
            <span class="ad-info" tabindex="0" role="button" aria-label="自动备份说明">i<span class="ad-tip"><b>自动备份</b>服务器按「备份频率」定时检测（默认 60 分钟），有变化就镜像一份到 <code>data/git-backup</code>（加密镜像，不落明文）。本机装了 git 只说明命令可用，不代表这次备份能成功；连续失败 3 次会自动暂停 6 小时，到点自动重试，成功后自动清零。<span v-if="status && (status.lastError || status.gitProbeReason)"><br><b>本次失败原因</b>：{{ status.lastError || status.gitProbeReason }}</span></span></span>
            <button class="ad-btn ad-btn-primary ad-btn-sm" :disabled="busy || !status || !status.gitAvailable" @click="commitNow">
              {{ busy ? '备份中…' : '立即备份' }}
            </button>
          </div>
          <div class="ad-kv" v-for="r in rows" :key="r.k">
            <span class="ad-kv-k">{{ r.k }}</span><span class="ad-kv-v">{{ r.v }}</span>
          </div>
          <div v-if="lastResult" class="ad-dim" style="margin-top:8px">{{ lastResult }}</div>
          <div v-if="backupPauseText" class="ad-warn-block" data-role="backup-pause-banner">
            <b>自动备份为什么没跑</b>：{{ backupPauseText }}
          </div>
          <div v-if="status && !status.gitAvailable" class="ad-warn-block">
            未检测到 git，自动备份已停用。请在服务器安装 git 并确保它在 PATH 中，然后重启服务。
            <span v-if="status.gitProbeReason">探测原因：{{ status.gitProbeReason }}</span>
          </div>
          <div v-if="status && status.maintenance && status.maintenance.active" class="ad-warn-block" data-maintenance-banner>
            <b>维护态生效中</b>：恢复期间已隔离用户写操作（仅登录与状态查询可用）。
            恢复后须强制对账通过才解除维护态。
            <button class="ad-btn ad-btn-sm" style="margin-left:8px" :disabled="reconciling" @click="reconcileMaintenance">
              {{ reconciling ? '对账中…' : '强制对账并解除维护态' }}
            </button>
          </div>
        </div>
        <div class="ad-hint-block">
          备份仓库位于服务器 <code>data/git-backup</code>（镜像为加密文件，不落明文）。
          自动备份按「备份频率」定时检测（默认 60 分钟，服务器每分钟检查一次是否到点）；
          连续失败 3 次会自动暂停 6 小时，到点自动重试，成功后自动清零，不用手工改配置。此处可随时手动触发一次提交。
        </div>

        <!-- 备份恢复（P1-6）：列出可恢复快照，恢复前经两道确认（说明影响范围 + 逐字输入）。
             2026-12-05 UI 第一批：快照区改用统一的「加载 / 空 / 错误 / 有数据」四态外壳
             （.ad-pnl[data-state]），作为其余面板套用的示范模板。 -->
        <div class="ad-pnl" :data-state="snapState">
          <div class="ad-pnl-head">
            <span class="ad-pnl-title">♻️ 从备份恢复</span>
            <span class="ad-pnl-tools">
              <button class="ad-btn ad-btn-sm" :disabled="snapLoading" @click="loadSnapshots">{{ snapLoading ? '读取中…' : '刷新快照' }}</button>
              <span class="ad-info" tabindex="0" role="button" aria-label="刷新快照说明">i<span class="ad-tip"><b>刷新快照</b>重新向服务器要一次「可恢复的时间点」清单。平时列表会在进入本页时自动读取，一般不用手动点。</span></span>
            </span>
          </div>

          <!-- 错误态 -->
          <div class="ad-pnl-body ad-pnl-state ad-st-error">
            <div class="ad-pnl-msg">
              <b>快照列表没取到</b>
              <p>{{ snapError || '服务器暂时没有响应。你现有的文件没有受影响，稍后重试即可。' }}</p>
              <div class="ad-actions"><button class="ad-btn ad-btn-primary ad-btn-sm" @click="loadSnapshots">重试</button></div>
            </div>
          </div>

          <!-- 加载态 -->
          <div class="ad-pnl-body ad-pnl-state ad-st-loading" aria-hidden="true">
            <div class="ad-skel"><i></i><i></i><i></i></div>
          </div>

          <!-- 空态 -->
          <div class="ad-pnl-body ad-pnl-state ad-st-empty">
            <div class="ad-pnl-msg">
              <b>还没有可恢复的快照</b>
              <p>先做一次「立即备份」，或等待自动备份产生第一份快照。快照出现后，这里会列出每个可回退的时间点。</p>
            </div>
          </div>

          <!-- 有数据态 -->
          <div class="ad-pnl-body tight ad-pnl-state ad-st-data">
            <div class="ad-danger-desc" style="padding:10px 14px 0">
              ⚠ 恢复会用历史快照<b>覆盖现有文件</b>，无法通过界面撤销。执行前建议先「立即备份」保存当前状态。
            </div>
            <div v-for="s in snapshots" :key="s.id || s.commit" class="ad-kv" style="align-items:center;padding:6px 14px">
              <span class="ad-kv-k" style="flex:1">
                {{ String(s.commit || s.id || '').slice(0, 8) }} · {{ projectLabel(s.project) }} · {{ fmtAt(s.at) }}
                <span class="ad-dim" style="margin-left:6px">{{ s.source === 'manual' ? '手动' : '自动' }} · {{ s.files != null ? s.files + ' 个文件' : '—' }}</span>
              </span>
              <span class="ad-kv-v" style="flex:0 0 auto">
                <button class="ad-btn ad-btn-danger ad-btn-sm" :disabled="!!restoring" @click="restoreSnapshot(s)">
                  {{ restoring === (s.commit || s.id) ? '恢复中…' : '恢复此快照' }}
                </button>
                <span class="ad-info" tabindex="0" role="button" aria-label="恢复此快照说明">i<span class="ad-tip"><b>恢复此快照</b>把文件库倒回这一时间点的状态。这是覆盖写、不可撤销，会连点两次确认（第二道要逐字输入「恢复」）。日常几乎用不到。</span></span>
              </span>
            </div>
          </div>
        </div>
      </template>
    </div>
  `,
}

/* ==================== 水印配置（第一阶段只读·已裁剪入口） ==================== */
const WatermarkPanel = {
  name: 'admin-watermark-panel',
  components: { AdminSkeleton, AdminErrorState, AdminEmptyState },
  data() {
    return { loading: true, error: '', view: null }
  },
  computed: {
    enabled() { return !!(this.view && this.view.enabled) },
    styleText() {
      const s = (this.view && this.view.style) || {}
      const parts = []
      for (const k of Object.keys(s)) parts.push(k + ': ' + s[k])
      return parts.join('；') || '—'
    },
  },
  methods: {
    async load() {
      this.loading = true
      this.error = ''
      const r = await get('/privhub/api/watermark')
      if (!r.ok) { this.error = r.error || '水印状态读取失败'; this.view = null }
      else this.view = r.data.view || null
      this.loading = false
    },
  },
  mounted() { void this.load() },
  template: `
    <div class="ad-panel">
      <AdminSkeleton v-if="loading" variant="card" :rows="2"></AdminSkeleton>
      <AdminErrorState v-else-if="error" :message="error" @retry="load"></AdminErrorState>
      <template v-else>
        <div class="ad-section-card">
          <div class="ad-section-card-head"><span class="ad-section-card-title">💧 当前水印</span>
            <span class="ad-chip" :class="enabled ? 'on' : 'off'">{{ enabled ? '已启用' : '未启用' }}</span>
          </div>
          <div class="ad-kv"><span class="ad-kv-k">水印文案</span><span class="ad-kv-v">{{ enabled ? view.text : '—' }}</span></div>
          <div class="ad-kv"><span class="ad-kv-k">叠加样式</span><span class="ad-kv-v">{{ styleText }}</span></div>
        </div>
        <div class="ad-hint-block">
          水印由 <code>privhub-svc-watermark</code> 在后端生成，内容为「用户名 + 时间」，用于截图溯源。
          <strong>本阶段为只读</strong>：自定义文案 / 透明度 / 开关等配置项将在后续阶段接入（需要后端提供配置接口）。
        </div>
      </template>
    </div>
  `,
}

/* ==================== 存储迁移（2026-11-24 双轨合一已退役） ====================
 * MigratePanel（老库迁移面板）已随旧 legacy 路由一并退役：
 * 存储搬迁统一走『存储运维（超管）』页（privhub-store-ops）。
 */

/**
 * 系统自检。
 *
 * 扁平存储把「文件在哪」从磁盘目录结构搬进了主索引，于是出现一类新的失败姿态：
 * **索引和磁盘不一致，但两边单独看都正常**。比如池里的字节被删了、索引还留着
 * 条目 —— 服务照常启动、列表照常显示，只有用户点到那个文件才 404。
 *
 * 这一页的价值就是把这类问题**主动**摆出来，并且对能修的给一键修复。
 * 检查本身是只读的，随时可以跑；修复必须显式点击。
 */
/**
 * 高危修复动作：判据口径错误，一键修复会造成不可逆误删（2026-12-17 安全处置）。
 * 前端绝不渲染这些 id 的「一键修复」按钮；后端另有 fixable:false + 路由拒绝双保险。
 */
const DISABLED_REPAIR_IDS = new Set(['index-pool', 'pool-orphan', 'legacy-source'])

const DoctorPanel = {
  name: 'admin-doctor-panel',
  components: { AdminSkeleton, AdminErrorState, AdminEmptyState },
  props: {
    /* 2026-12-08：本面板现在内嵌在「存储中心 → 自检」标签里，
     * 顶栏 ↻ 的刷新令牌要能真的触发重扫（而不是只重挂）。 */
    reloadToken: { type: Number, default: 0 },
  },
  data() {
    return {
      loading: true,
      error: '',
      report: null,
      busy: '',
      lastAction: '',
    }
  },
  computed: {
    /* 有问题的项排前面，让管理员一眼看到重点。 */
    sortedChecks() {
      const r = this.report
      if (!r || !Array.isArray(r.checks)) return []
      const rank = { error: 0, warn: 1, skipped: 2, ok: 3 }
      return [...r.checks].sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9))
    },
    summaryText() {
      const r = this.report
      if (!r) return '—'
      if (r.problems === 0) return '全部通过（' + r.checks.length + ' 项检查）'
      return r.problems + ' 项需要关注'
        + (r.fixableCount > 0 ? '，其中 ' + r.fixableCount + ' 项可一键修复' : '')
    },
    summaryClass() {
      const r = this.report
      if (!r) return 'off'
      return r.problems === 0 ? 'on' : 'warn'
    },
    /**
     * 检查项区的四态（2026-12-05 UI 第二批，套用备份面板外壳）。
     * 顺序：出错 > 读取中 > 空（没有检查项）> 有数据。
     * 与旧模板一致：首次进入 loading 显示骨架；重新检查时已有报告保持 data，
     * 只在按钮上提示「检查中…」，不把结果清空成骨架屏。
     */
    doctorState() {
      if (this.error) return 'error'
      if (this.loading && !this.report) return 'loading'
      if (!this.sortedChecks.length) return 'empty'
      return 'data'
    },
  },
  methods: {
    /** 高危修复动作永不渲染按钮，即使后端仍报告 fixable:true。 */
    repairDisabled(id) {
      return DISABLED_REPAIR_IDS.has(id)
    },
    iconOf(s) {
      if (s === 'ok') return '✅'
      if (s === 'warn') return '⚠️'
      if (s === 'error') return '❌'
      return '⏭️'
    },
    async run() {
      this.busy = 'check'
      this.error = ''
      /* doctor/check 的 ok:false 表示「检查出问题」，业务报告完整。这里必须直接用 api()：
       * get()(:35-43) 在 r.ok===false 时只回 {ok:false,error}，会把报告体丢掉。 */
      let r
      try { r = await api('/privhub/api/doctor/check') }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) } }
      const report = (r && r.data && Array.isArray(r.data.checks))
        ? r.data
        : ((r && Array.isArray(r.checks)) ? r : null)
      if (!report) { this.error = (r && r.error) || '自检失败（未拿到检查报告）'; this.report = null }
      else { this.report = report; this.error = '' }
      this.busy = ''
      this.loading = false
    },
    async repair(id) {
      /* 最后一道保险：即使按钮被绕过调用，也不发写请求。 */
      if (DISABLED_REPAIR_IDS.has(id)) {
        adminToast('该修复动作已禁用，需人工离线处置', 'error')
        return
      }
      this.busy = id
      const r = await send('/privhub/api/doctor/repair', { method: 'POST', body: JSON.stringify({ id }) })
      if (!r.ok) {
        adminToast(r.error || '修复失败', 'error')
      } else {
        this.lastAction = r.data && r.data.action ? r.data.action : '已修复'
        adminToast(this.lastAction)
        /* 修完立刻重扫：让管理员看到"修好了"而不是只看到一条提示。 */
        await this.run()
      }
      this.busy = ''
    },
  },
  mounted() { void this.run() },
  watch: {
    /* 顶栏 ↻：内嵌在存储中心标签里时组件不会重挂，靠令牌触发重扫。 */
    reloadToken() { void this.run() },
  },
  template: `
    <div class="ad-panel">
      <div class="ad-section-card">
        <div class="ad-section-card-head">
          <span class="ad-section-card-title">🩺 系统自检</span>
          <span class="ad-chip" :class="summaryClass">{{ summaryText }}</span>
          <span class="ad-info" tabindex="0" role="button" aria-label="系统自检说明">i<span class="ad-tip"><b>系统自检</b>主动扫一遍「索引说有的文件，磁盘上还在不在」。扁平存储下这类问题不会让服务起不来，只会让某个文件打不开，所以值得偶尔跑一次。检查只读，不会改任何文件。</span></span>
        </div>
        <div class="ad-actions">
          <button class="ad-btn ad-btn-primary ad-btn-sm" :disabled="busy === 'check'" @click="run">
            {{ busy === 'check' ? '检查中…' : '重新检查' }}
          </button>
          <span class="ad-info" tabindex="0" role="button" aria-label="重新检查说明">i<span class="ad-tip"><b>重新检查</b>把全部检查项重跑一遍，用最新磁盘状态覆盖上一次结果。进页面时会自动跑一次，平时不用手动点。</span></span>
        </div>
        <div v-if="lastAction" class="ad-dim" style="margin-top:8px">上次修复：{{ lastAction }}</div>
      </div>

      <!-- 检查项区：统一「加载 / 空 / 错误 / 有数据」四态外壳（2026-12-05 第二批）。
           与备份面板同一套 .ad-pnl[data-state]，样式集中在 styles.js，面板不自写。 -->
      <div class="ad-pnl" :data-state="doctorState">
        <div class="ad-pnl-head">
          <span class="ad-pnl-title">📋 检查项</span>
          <span class="ad-pnl-tools"><span class="ad-dim" v-if="doctorState === 'data'">{{ sortedChecks.length }} 项</span></span>
        </div>

        <!-- 错误态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-error">
          <div class="ad-pnl-msg">
            <b>自检没跑完</b>
            <p>{{ error || '服务器暂时没有返回检查报告。你现有的文件没有受影响，稍后重试即可。' }}</p>
            <div class="ad-actions"><button class="ad-btn ad-btn-primary ad-btn-sm" @click="run">重试</button></div>
          </div>
        </div>

        <!-- 加载态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-loading" aria-hidden="true">
          <div class="ad-skel"><i></i><i></i><i></i><i></i></div>
        </div>

        <!-- 空态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-empty">
          <div class="ad-pnl-msg">
            <b>没有可显示的检查项</b>
            <p>这次自检没有返回任何检查项，可能是后端版本较早或检查模块未启用。可点「重新检查」再试一次。</p>
          </div>
        </div>

        <!-- 有数据态 -->
        <div class="ad-pnl-body ad-pnl-state ad-st-data">
          <div v-for="c in sortedChecks" :key="c.id" style="padding:10px 0;border-bottom:1px solid var(--admin-border)">
            <div style="display:flex;align-items:baseline;gap:8px">
              <span>{{ iconOf(c.status) }}</span>
              <strong style="flex:1">{{ c.title }}</strong>
              <button
                v-if="c.fixable && !repairDisabled(c.id) && (c.status === 'warn' || c.status === 'error')"
                class="ad-btn ad-btn-sm"
                :disabled="busy === c.id"
                @click="repair(c.id)"
              >{{ busy === c.id ? '修复中…' : '一键修复' }}</button>
              <span
                v-if="c.fixable && !repairDisabled(c.id) && (c.status === 'warn' || c.status === 'error')"
                class="ad-info" tabindex="0" role="button" aria-label="一键修复说明"
              >i<span class="ad-tip"><b>一键修复</b>只在能确定安全时出现。点它会针对这一项做最小修补（例如补回索引条目），修完自动重扫一遍让你看到结果；会改动文件，所以需要你主动点。</span></span>
              <span
                v-if="repairDisabled(c.id) && (c.status === 'warn' || c.status === 'error')"
                class="ad-dim" style="font-size:12px"
              >⛔ 该修复动作已禁用，需人工离线处置</span>
            </div>
            <div class="ad-dim" style="margin-top:4px;padding-left:24px">{{ c.detail }}</div>
            <div v-if="c.samples && c.samples.length" class="ad-dim"
                 style="margin-top:4px;padding-left:24px;font-family:monospace;font-size:12px">
              <div v-for="(s, i) in c.samples" :key="i">· {{ s }}</div>
            </div>
            <div v-if="c.advice" class="ad-dim" style="margin-top:4px;padding-left:24px">
              处置建议：{{ c.advice }}
            </div>
          </div>
        </div>
      </div>

      <div class="ad-hint-block">
        <strong>自检是只读的</strong>，随时可以跑，不会改动任何文件。
        「一键修复」只在能确定安全时出现，每项都会告诉你它做了什么、影响多少条。
        <br />
        这里查的是<strong>索引与磁盘的不一致</strong> —— 扁平存储下这类问题不会让服务起不来，
        只会让某个具体文件打不开，所以必须主动扫出来。
        <br />
        ⚠️ 自检是兜底，不是保险：真正的可靠性来自写入路径本身的严谨（原子落盘、索引与磁盘同步变更）。
      </div>
    </div>
  `,
}

export { OverviewPanel, ProjectsPanel, PublishPanel, BackupPanel, WatermarkPanel, DoctorPanel, relTime, get }
