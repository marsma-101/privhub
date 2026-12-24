/**
 * routes — 管理控制台的路由表与「视图可用性」判定。
 *
 * 设计要点：
 *   - 分组按【管理员职责】划分（概览 / 用户与权限 / 内容治理 / 系统运维），
 *     不按插件划分；插件换名或拆分不影响侧栏结构。
 *   - 每个条目声明自己要用的视图（view）与承载它的 slot。视图由其它插件提供
 *     （各自 manifest 的 admin-view slot + admin-nav barItem），因此
 *     **插件被卸载后该条目自动变为「未安装」**，而不是点进去空白。
 *   - 本文件不认识任何具体插件 id，只认 view/slot 名 —— 保持单向依赖。
 *
 * @module privhub-admin-console/client/routes
 */

import { barItems, manifests, AUTH } from './deps.js'

/** 侧栏分组（顺序即渲染顺序）。 */
const SECTIONS = [
  { id: 'overview', title: '概览', icon: '📊' },
  { id: 'access', title: '用户与权限', icon: '👥' },
  { id: 'content', title: '内容治理', icon: '🗂️' },
  { id: 'ops', title: '系统运维', icon: '⚙️' },
]

/**
 * 路由条目。
 *
 * key      路由键，等于 hash 里的路径（#/admin/<key>）
 * short    面包屑上的短名
 * section  所属分组
 * icon     侧栏图标
 * primary  **该组里最常用的前几项**（2026-11-16：侧栏默认只显示 primary，
 *          其余收进「展开更多」——19 项平铺太难扫，主人实测说"有点儿乱"）
 * view     切到骨架的哪个 activeView（'' = 本插件自渲染，不切换视图）
 * slot     承载该视图的 slot 名（view === '' 时忽略）
 * builtin  由本插件自渲染的面板（'overview' 等；view === '' 时忽略）
 * tab      自渲染面板内的初始标签（存储中心用；旧链接别名靠它落到对应标签）
 * entryOf  对应的 admin-nav barItem 的 view（用于反查插件标题/图标/可用性）
 * hint     **一句通俗说明**（2026-12-08 系统运维 UI 重排 v1 第 5 点）：
 *          渲染在内容区顶部，告诉不懂技术的同事「这一页是干什么的」。
 *          措辞照「自动备份」那条的样板写：说人话，不说实现。
 */
const ROUTES = [
  { key: 'overview', label: '管理概览', short: '管理概览', section: 'overview', icon: '📊', view: '', builtin: 'overview', primary: true,
    hint: '一屏看清整个系统：有多少账号、多少项目、多少待处理，以及最近谁改了什么。' },

  { key: 'access/users', label: '用户管理', short: '用户管理', section: 'access', icon: '👥', view: 'admin', slot: 'admin', entryOf: 'admin', implemented: true, primary: true,
    hint: '给同事开账号、停用账号、改密码、分角色。账号是进系统的唯一钥匙。' },
  { key: 'access/projects', label: '项目权限', short: '项目权限', section: 'access', icon: '📁', view: '', builtin: 'projects', adminOnly: true, primary: true,
    hint: '决定谁能看、谁能改哪个项目里的文件。只管「项目 × 人」这一层关系。' },
  /* 蓝图 bp-gen.md:127：目录级授权管理界面属「后续开放」，主导航隐藏、不占位。 */
  { key: 'access/acl', label: 'ACL 规则', short: 'ACL 规则', section: 'access', icon: '🔒', view: 'acl', slot: 'acl', entryOf: 'acl', implemented: true, deferred: true,
    hint: '细到单个文件夹/文件的访问规则：谁可以读、谁可以写，按路径生效。' },
  /* 功能权限开关：视图与 slot 由 privhub-admin-cap 声明（本文件只认 slot 名）。 */
  { key: 'access/features', label: '功能权限', short: '功能权限', section: 'access', icon: '🔐', view: 'admin-cap', slot: 'admin-cap', entryOf: 'admin-cap', implemented: true, deprecated: true, deprecatedReason: '功能权限：本期未接入（蓝图总册第六章「待接入」），主导航隐藏，点击给空态说明。',
    hint: '按功能给不同人开不同开关（本期未接入，保留占位仅作兼容）。' },
  /* 蓝图 bp-gen.md:127：智能体相关属「后续开放」，主导航隐藏、不占位。 */
  { key: 'access/agents', label: '智能体密钥', short: '智能体密钥', section: 'access', icon: '🔌', view: 'agent', slot: 'agent-view', entryOf: 'agent', implemented: true, deferred: true,
    hint: '智能体密钥管理后续开放，当前暂不可用。' },

  /* G16 槽位裁剪：标签 / 模板 / 水印属废弃功能入口（蓝图修订批次1：水印挂点不实现、
   * 模板由知识域承载），第一期从概览卡「直达按钮」里撤下并标记 deprecated；
   * 侧栏路由保留（tests/admin-console 断言 nav 主项数 >=8 且水印项在册），
   * 旧书签/旧 hash 仍可打开（面板组件保留），不 404，不删代码。 */
  { key: 'content/tags', label: '标签管理', short: '标签管理', section: 'content', icon: '🏷️', view: 'tags', slot: 'admin-tags', entryOf: 'tags', implemented: true, primary: true, deprecated: true, deprecatedReason: '标签管理：本期未接入（蓝图总册第六章「待接入」），主导航隐藏，点击给空态说明。',
    hint: '给文件打标签、按标签归类（本期未接入，保留占位仅作兼容）。' },
  { key: 'content/templates', label: '模板管理', short: '模板管理', section: 'content', icon: '📄', view: 'template', slot: 'admin-template', entryOf: 'template', implemented: true, deprecated: true, deprecatedReason: '模板管理：本期未接入（蓝图总册第六章「待接入」），主导航隐藏，点击给空态说明。',
    hint: '维护新建文档时可选的内容模板（本期未接入，保留占位仅作兼容）。' },
  { key: 'content/publish', label: '发布链接', short: '发布链接', section: 'content', icon: '🔗', view: '', builtin: 'publish', adminOnly: true,
    hint: '把某个文件生成一条对外链接，不用登录也能看；可随时撤销。' },
  { key: 'content/trash', label: '回收站', short: '回收站', section: 'content', icon: '🗑️', view: 'trash', slot: 'admin-trash', entryOf: 'trash', implemented: true, primary: true,
    hint: '删掉的文件先落在这里，到期自动清理；误删可以恢复，也可以提前彻底删除。' },

  /* 存储中心（2026-12-08 系统运维 UI 重排 v1 第 1 点）：把原「存储 / 存储运维（超管）/
   * 存储迁移 / 自检」四页合并成一个主页面 + 4 个页内标签。
   *   · 卷与水位   ← 原 ops/storage（卷列表 / 容量水位 / 加密形态）
   *   · 迁移       ← 原 ops/storeops（全库扫描登记 + 物理搬移；插件 slot 直接内嵌）
   *                 + 原 ops/migrate（旧链接别名，落到本标签）
   *   · 索引运维   ← 哈希倒排表建表/进度（本插件自渲染，接口早已存在但此前无 UI）
   *   · 自检       ← 原 ops/doctor（索引与磁盘一致性检查）
   * 旧路由 key 全部保留为 hidden 别名（旧书签不 404），tab 字段决定落到哪个标签。 */
  { key: 'ops/storage', label: '存储中心', short: '存储中心', section: 'ops', icon: '🗄️', view: '', builtin: 'storagecenter', tab: 'volumes', adminOnly: true, primary: true,
    hint: '看数据存在哪块盘、还剩多少空间，搬文件、建索引、查一致性 —— 跟「文件存在哪里」有关的事都在这一页。' },
  /* 设置入口收编（第 2 点）：管理台内重复的「系统设置」入口砍掉（hidden），
   * 设置统一走骨架「设置」弹窗（外部管理控制台按钮下的入口）。路由保留不删，
   * 旧 hash / 旧书签仍可打开同一面板。 */
  { key: 'ops/settings', label: '系统设置', short: '系统设置', section: 'ops', icon: '⚙️', view: 'settings', slot: 'settings', entryOf: 'settings', implemented: true, hidden: true,
    hint: '整台机器共用的开关（回收站保留天数、备份份数与频率等），只有系统管理员能改。' },
  /* 蓝图 bp-gen.md:127：审计台属「后续开放」，主导航隐藏、不占位。 */
  { key: 'ops/audit', label: '审计日志', short: '审计日志', section: 'ops', icon: '🧾', view: 'audit', slot: 'audit', entryOf: 'audit', implemented: true, deferred: true,
    hint: '谁在什么时候做了什么，一条条记下来，只能追加不能改 —— 出了问题靠它追溯。' },
  /* G13 状态看板：系统级任务进度/失败重试界面，本插件自渲染（builtin: status）。
   * 数据源 = I4（ctx.ledger.progress/listIncomplete/replayPlan），job_id 仅作关联键。
   *
   * `systemOnly`：三级权限映射表把「状态看板」列为 🔴系统级（仅超管）。后端
   * privhub-status-board 已把门槛收紧到 sys_admin；这里同步在**前端导航**上隐藏，
   * 否则项目管理员会看到一个点进去必然 403 的入口。`adminOnly` 保留以兼容旧判据。 */
  { key: 'ops/status', label: '状态看板', short: '状态看板', section: 'ops', icon: '📶', view: '', builtin: 'status', adminOnly: true, systemOnly: true,
    hint: '看后台长任务跑到哪了、失败了几条，必要时重试 —— 搬移/扫描/建索引这类慢活都在这里排队。' },
  /* Webhook 订阅：视图与 slot 都由 privhub-webhook 插件声明（本文件不认识插件 id，
   * 只认这个名字；插件没装载时该条目自动显示「未安装」而不是点开空白）。 */
  { key: 'webhook', label: 'Webhook 订阅', short: 'Webhook', section: 'ops', icon: '🪝', view: 'admin-webhook', slot: 'admin-webhook', entryOf: 'admin-webhook', implemented: true,
    hint: '系统里发生事情（上传、删除、改设置）时自动通知你自己的其它程序，不用轮询。' },
  /* 系统更新（2026-12-08 UI 重排 v1 第 3 点）：原独立「系统更新」页并入系统运维分区，
   * 侧栏不再单列（hidden），入口从「存储中心 → 卷与水位」顶部的更新摘要卡进入。
   * 路由 key / slot 全部保留，旧 hash 仍可打开同一面板（不 404）。 */
  { key: 'ops/update', label: '系统更新', short: '系统更新', section: 'ops', icon: '⬆️', view: 'admin-update', slot: 'admin-update', entryOf: 'admin-update', implemented: true, hidden: true,
    hint: '检查有没有新版本、一键热更新（更新失败会自动退回旧版本），也可以手动回滚。' },
  /* 自动备份：原为低频项（「更多」里）。「系统设置」撤出侧栏后，运维组常用项少了一个，
   * 这里把它提为常用项 —— 它正是第 5 点样板的那个功能，管理员进来常要看。 */
  { key: 'ops/backup', label: '自动备份', short: '自动备份', section: 'ops', icon: '💾', view: '', builtin: 'backup', adminOnly: true, primary: true,
    hint: '定时把整个文件库做成版本快照，默认每日一次、保留最近 30 份，误删可恢复。' },
  /* 存储卷管理：多盘挂载 / 容量水位 / 热冷分层搬移。
   *
   * 为什么单独一页而不是塞进「存储迁移」：两者解决的问题不同 ——
   * 迁移是「把老库搬进新布局」（一次性），卷管理是「决定字节落在哪块盘」
   * （长期运维）。混在一起会让用户以为挂卷也在搬老数据。
   * 接口由 privhub-svc-storage 提供，本页自渲染（builtin）。
   *
   * 2026-11-16（主人）：两块**合并成一页**。原判断「混在一起会误解」已用另一种
   * 方式解决 —— 合并后的页分成三段，各自标题写明它是干什么的（不是一锅炖）：
   *   ① 数据在哪：卷列表（含系统库根）
   *   ② 数据什么形态：明文 / 加密（这是两块原本都会暗含、却都没说清的事）
   *   ③ 数据怎么搬：老库迁移 + 冷热搬移
   * 这样用户在一页里就能回答「我的数据在哪、是不是加密的、要不要搬」，
   * 而不是在两个页面之间来回对照（原先正是最容易配错的地方）。 */
  /* 存储迁移已并入存储中心「迁移」标签（原 ops/storeops 面板内嵌）。
   * 保留这个 key 作为跳转别名，避免旧书签/旧链接 404；tab 让它落到「迁移」标签。 */
  { key: 'ops/migrate', label: '存储迁移', short: '存储迁移', section: 'ops', icon: '📦', view: '', builtin: 'storagecenter', tab: 'migrate', adminOnly: true, hidden: true,
    hint: '把老库里的文件搬进新的存储布局，换盘、转明文/密文都在这里做。' },
  /* 系统自检（v6 改造）：扁平存储把「文件在哪」搬进了主索引，索引与磁盘
   * 可能不一致而两边单独看都正常。这一页主动扫出这类不一致并能一键修复，
   * 让问题在程序内被发现，而不是等用户点到那个具体文件才报错。 */
  /* 存储运维（超管）：全库扫描登记与物理搬移（含个人空间）。
   * 视图与 slot 由 privhub-store-ops 声明（client-only 插件，v2 存储重构阶段 3）；
   * 入口 capFeature=admin.storage（minRole=system_admin）过滤，插件未装载显示「未安装」。
   * 2026-12-08 UI 重排 v1：侧栏不再单列（hidden），面板内嵌进存储中心「迁移」标签；
   * 路由 key / slot / entryOf 全部保留（storeops-panel-verify 静态契约仍成立）。 */
  { key: 'ops/storeops', label: '存储运维（超管）', short: '存储运维', section: 'ops', icon: '🧬', view: 'admin-storeops', slot: 'admin-storeops', entryOf: 'admin-storeops', implemented: true, hidden: true,
    hint: '全库扫描登记与物理搬移（含个人空间），只有系统管理员能用。' },
  { key: 'ops/doctor', label: '系统自检', short: '自检', section: 'ops', icon: '🩺', view: '', builtin: 'storagecenter', tab: 'doctor', adminOnly: true, hidden: true,
    hint: '主动扫一遍「索引说有的文件，磁盘上还在不在」，能修的给一键修复。' },
  /* G16 槽位裁剪：水印入口废弃 —— 2026-12-08 UI 重排 v1 第 4 点：直接从菜单移除。
   * 面板组件与路由全部保留（旧链接兼容，不 404），只是不再出现在侧栏。 */
  { key: 'ops/watermark', label: '水印配置', short: '水印配置', section: 'ops', icon: '💧', view: '', builtin: 'watermark', adminOnly: true, hidden: true, deprecated: true, deprecatedReason: '水印功能已停用，旧链接保留仅作兼容；当前没有可用的水印配置。',
    hint: '截图溯源水印（当前已停用，保留入口仅作兼容）。' },
]

/** key → 条目。 */
const ROUTE_MAP = {}
for (const r of ROUTES) ROUTE_MAP[r.key] = r

/**
 * 顶栏搜索的别名表（2026-11-17：搜索从"假功能"做成真的）。
 *
 * 只放**中文叫法 / 拼音首字母 / 英文词**这三类真实会输入的词，不堆同义词。
 * 与 label / short / key 一起构成每条路由的可搜索文本（见 searchRoutes）。
 */
const SEARCH_ALIASES = {
  'overview': '概览 首页 总览 gl',
  'access/users': '用户 账号 角色 管理员 密码 名册 yh yonghu',
  'access/projects': '项目 权限 授权 分配 xm xiangmu',
  'access/acl': 'acl 规则 访问控制 文件权限 guize',
  'access/features': '功能 开关 能力 权限 cap gn',
  'access/agents': '智能体 密钥 agent api key znt miyao',
  'content/tags': '标签 分类 tag biaoqian bq',
  'content/templates': '模板 模版 template muban mb',
  'content/publish': '发布 链接 分享 外链 publish fabu fb',
  'content/trash': '回收站 删除 恢复 清理 trash huishouzhan hsz',
  'ops/storage': '存储 存储中心 卷 水位 磁盘 迁移 索引 索引运维 建表 哈希 加密 明文 库 storage cunchu cc suoyin sy',
  'ops/settings': '设置 配置 系统 settings shezhi sz',
  'ops/audit': '审计 日志 记录 追溯 audit shenji sj',
  'ops/status': '状态看板 任务进度 失败 重试 运行中 job status zhuangtai',
  'webhook': 'webhook 订阅 回调 通知 hook',
  'ops/update': '更新 升级 版本 update gengxin gx',
  'ops/backup': '备份 backup beifen bf',
  'ops/migrate': '迁移 老库 搬移 migrate qianyi qy',
  'ops/doctor': '自检 体检 诊断 修复 doctor zijian zj',
  'ops/watermark': '水印 watermark shuiyin sy',
  'ops/storeops': '存储运维 扫描 建库 搬移 超管 storeops sm',
}

/** 默认（空 hash / 未知路径）落到哪一条。 */
const DEFAULT_KEY = 'overview'

/**
 * 可用的管理系统视图集合。
 *
 * 真正的依据是骨架的图标栏条目表（由各插件 manifest 的 barItems 汇总，
 * 已按 adminOnly 过滤过登录用户），所以：
 *   - 管理员：看到全部；普通用户：看不到 adminOnly 的入口。
 *   - 只有声明了 view 的条目才需要判可用性；本插件自渲染的面板恒可用。
 */
function viewSet() {
  const s = new Set()
  for (const bi of barItems || []) {
    const v = bi.view || bi.slot
    if (v) s.add(v)
  }
  return s
}

/** 某条路由当前是否可用（视图已装载 / 面板自渲染，且未被 adminOnly 挡下）。 */
function isAvailable(route) {
  if (!route) return false
  /* 系统级专属路由：非超管一律不可用（避免手改 hash 直达一个必然 403 的面板）。 */
  if (route.systemOnly && !isSystemAdmin()) return false
  /* 已停用的入口保留可达（旧书签/侧栏点开给「已停用」空态），不再被判 pending
   * 而落回概览——否则用户会以为功能坏了。 */
  if (route.deprecated) return true
  if (route.view === '') return true            // 本插件自渲染，恒可用
  if (!route.entryOf) return true
  return viewSet().has(route.entryOf)
}

/** 视图对应插件的标题（用于面包屑与侧栏提示；取不到时回退入口标题）。 */
function providerOf(route) {
  if (!route || !route.entryOf) return ''
  for (const m of manifests || []) {
    for (const bi of m.barItems || []) {
      if ((bi.view || bi.slot) === route.entryOf) return m.title || m.id || ''
    }
  }
  return ''
}

/** 该条目是否「暂未接入」（有侧栏位置，但承载视图的插件没有装载）。 */
function isPending(route) {
  return route.view !== '' && !isAvailable(route)
}

/* ================= hash 路由（#/admin/...） ================= */

/** 路由键 → hash 片段。 */
function keyToHash(key) { return '#/admin/' + String(key || '').replace(/^\/+/, '') }

/**
 * 解析 hash 为路由键。
 * `#/admin`、`#/admin/`、`#/admin/access/acl?x=1` 都归一为规范键。
 *
 * @param {string} hash
 * @returns {string} 路由键；不是管理路由时返回 ''
 */
function hashToKey(hash) {
  const raw = String(hash || '').replace(/^#/, '')
  if (raw !== '/admin' && !raw.startsWith('/admin/')) return ''
  const rest = raw.slice('/admin'.length).replace(/^\/+/, '').split('?')[0].split('&')[0]
  return rest.replace(/\/+$/, '')
}

/** 该 key 是否是合法路由。 */
function isValidKey(key) { return !!ROUTE_MAP[key] }

/**
 * 当前用户是否系统管理员（系统级路由的唯一判据）。
 *
 * 优先走骨架的单点判定 `window.PrivHub.isSystemAdmin`（与 cap / settings 同口径）；
 * 取不到时退回本地角色判定（新老值域并列兼容）。**不在这里另造一套角色表**。
 */
function isSystemAdmin() {
  try {
    const P = window.PrivHub
    if (P && typeof P.isSystemAdmin === 'function') return P.isSystemAdmin()
  } catch { /* 骨架未就绪：走本地兜底 */ }
  const r = AUTH && AUTH.user && AUTH.user.role
  return r === 'sys_admin' || r === 'system_admin'
}

/**
 * 当前用户可见的路由（去掉系统级专属项）。
 *
 * `systemOnly` 对齐三级权限映射表：状态看板等 🔴系统级功能仅超管可见。
 * 后端已按 sys_admin 拦截，前端同步隐藏 —— 否则项目管理员会看到一个点进去必然 403 的入口。
 */
function visibleRoutes() {
  const sys = isSystemAdmin()
  return ROUTES.filter((r) => !(r.systemOnly && !sys))
}

/** 分组 + 组内条目（含可用性标记），侧栏直接用。 */
function navModel() {
  return SECTIONS.map((s) => {
    const all = visibleRoutes()
      /* `hidden:true` 的条目不进侧栏，但仍可通过 hash 直达 ——
       * 用于「已合并进别处的旧入口」保留旧书签不 404（如 ops/migrate → 存储页）。 */
      /* 蓝图 bp-gen.md:127：后续开放项（deferred）主导航隐藏、不占位；
       * 路由仍在册，旧书签直达不 404（与 hidden 别名同口径）。 */
      .filter((r) => r.section === s.id && r.hidden !== true && r.deferred !== true)
      .map((r) => ({
        ...r,
        available: isAvailable(r),
        pending: isPending(r),
        provider: providerOf(r),
      }))
    /* 分组折叠（2026-11-16）：主人说侧栏「有点儿乱」，19 项平铺确实难扫。
     * 默认只显示每组的 primary 项（最常用的），其余收进「更多 N 项」。
     * 但**例外**：当前正在看的那一项即使在 more 里也要显示出来，否则
     * 用户会以为自己的位置丢了。 */
    const primary = all.filter((r) => r.primary === true)
    const rest = all.filter((r) => r.primary !== true)
    return { ...s, items: primary, more: rest, total: all.length }
  })
}

/**
 * 顶栏搜索：按关键词找管理页（2026-11-17，搜索从假功能做成真的）。
 *
 * 规则：
 *   - 大小写不敏感；label / short / key / 别名 任一命中即算。
 *   - **hidden 别名也能搜到**（如「迁移」→ ops/migrate → 存储页）：
 *     用户记得的是功能名，不是我们合并后的路由结构。
 *   - pending（插件未装载）的条目排在后面并带标记，不隐藏 ——
 *     让用户知道"有这个功能，但当前没装"，而不是搜不到以为没有。
 *   - 排序：label 前缀命中 > label 包含 > 其它字段命中；同级按路由表顺序。
 *
 * @param {string} q 关键词（空串返回 []）
 * @returns {Array<{key,label,icon,section,available,pending}>}
 */
function searchRoutes(q) {
  const s = String(q || '').trim().toLowerCase()
  if (s === '') return []
  const hits = []
  for (const r of visibleRoutes()) {
    const label = String(r.label || '').toLowerCase()
    const hay = [label, String(r.short || '').toLowerCase(), String(r.key || '').toLowerCase(), SEARCH_ALIASES[r.key] || ''].join(' ')
    if (!hay.includes(s)) continue
    const rank = label.startsWith(s) ? 0 : label.includes(s) ? 1 : 2
    hits.push({
      key: r.key, label: r.label, icon: r.icon, section: r.section,
      available: isAvailable(r), pending: isPending(r), rank,
    })
  }
  hits.sort((a, b) => (a.rank - b.rank) || ((a.pending ? 1 : 0) - (b.pending ? 1 : 0)))
  return hits
}

export {
  SECTIONS, ROUTES, ROUTE_MAP, DEFAULT_KEY,
  isAvailable, isPending, providerOf, navModel, searchRoutes,
  keyToHash, hashToKey, isValidKey,
}
