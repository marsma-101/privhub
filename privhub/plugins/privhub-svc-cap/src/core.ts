/**
 * privhub-svc-cap · core —— 功能能力表（纯逻辑，无 IO / 不认识 ctx）。
 *
 * ## 它解决什么
 *
 * 全仓此前把「这个功能给不给普通用户用」写成了 **34 处散落的 `u.role !== 'admin'`**
 * （见 `docs/PrivHub-功能权限开关-2026-10-13.md` 的清单）。想给某个功能对普通用户
 * 开或关，得去改代码。本模块把这件事收成**一张表**：
 *
 *     功能（feature） × 普通用户级别（none / read / write）
 *
 * **管理员恒为 write**（用户口径：「系统内部功能对管理员全部开放」），所以表里
 * 只存普通用户那一列 —— 要调就是调这一列，单点、可逆。
 *
 * ## 默认值必须「保持现状」
 *
 * {@link FEATURES} 里每个功能的 `userDefault` **不是随手定的**，它必须等于「本表
 * 落地之前，普通用户对该功能的实际能力」：
 *   · 此前**管理员专属**的功能 → `'none'`（普通用户本来就进不去）；
 *   · 此前**所有登录用户都能用**的功能 → `'read'` 或 `'write'`（按现状）。
 * 这样开关表上线**本身不改变任何行为**，之后每一次翻转都是用户显式的决定。
 * 「改默认值」与「用户翻转开关」是两件事，不要混。
 *
 * 唯一的例外是**开关表上线之后**新增的用户侧功能：那时没有"上线前行为"可对齐，
 * 按用户口径（「用户理论上能全开放、但要留开关」）默认给 `read`，管理员恒为 `write`；
 * 危险的写能力仍默认 `none`。每个这类功能都要在下方注释里点明它是新增的。
 *
 * @module privhub-svc-cap/core
 */

/** 功能对某个角色的级别。`none` 无权限；`read` 只读；`write` 可读可写。 */
export type Level = 'none' | 'read' | 'write'

/** 级别偏序：none < read < write。 */
export const RANK: Record<Level, number> = { none: 0, read: 1, write: 2 }

/** 合法级别清单（供校验/界面下拉）。 */
export const LEVELS: readonly Level[] = ['none', 'read', 'write']

/** 中文标签（界面与文档共用一处，避免两处漂移）。 */
export const LEVEL_LABEL: Record<Level, string> = { none: '不可用', read: '只读', write: '可读写' }

export interface FeatureSpec {
  /** 稳定 id：`<域>.<名>`，如 `admin.users`。**发布后不可改**（表以 id 为键）。 */
  id: string
  /** 分组（界面按组折叠）。 */
  group: string
  /** 中文标题。 */
  title: string
  /** 一句话说明（界面悬停/副标题）。 */
  desc: string
  /** 普通用户默认级别。**必须等于上线前的实际行为**（见模块头注释）。 */
  userDefault: Level
  /**
   * 该功能所需的**最低角色**（三层角色，2026-11-15）。
   *
   *   'user'         — 普通用户就可能拿到（是否真的给，再看 userDefault 与开关表）
   *   'admin'        — 至少要「管理员」：业务与用户管理、内容治理
   *   'system_admin' — 至少要「系统管理员」：系统本体（存储/更新/迁移/自检/集成/权限开关表）
   *
   * 语义是**天花板**：达到该角色即恒为 write（不再查表），低于它则恒为 none
   * —— 所以这条比 userDefault 更硬，用户能调的只有"给不给普通用户"。
   * 缺省视为 'user'（保持既有功能的原有行为）。
   */
  minRole?: 'user' | 'admin' | 'system_admin'
}

/**
 * 功能清单。
 *
 * 增删功能 = 改这张表（新功能一律登记进来；已下线功能留在表里把默认值改成 `'none'`
 * 更安全，直接删只影响「表里已有该 id 的旧配置」——会被 {@link normalizeTable} 丢掉）。
 */
export const FEATURES: readonly FeatureSpec[] = [
  /* ---- 管理（管理控制台各页） ----
   * 三层角色下的归属（2026-11-15 主人口径）：
   *   管理员 = 数据文件 + 用户与项目权限 + 内容治理；
   *   系统管理员 = 账号体系本身与系统本体（设置/更新/存储/迁移/自检/集成/开关表）。 */
  { id: 'admin.console', group: '管理', title: '管理控制台', desc: '管理控制台入口与其中各管理页', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.users', group: '管理', title: '用户管理', desc: '新建/编辑/删除用户、重置密码', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.project.create', group: '管理', title: '新建项目', desc: '创建新的顶层项目目录', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.project.delete', group: '管理', title: '删除项目', desc: '删除整个项目及其内容', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.invite', group: '管理', title: '邀请码', desc: '生成 / 查看 / 撤销邀请码', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.template', group: '管理', title: '模板管理', desc: '新建 / 编辑 / 删除文件模板（读取模板对所有人开放）', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.trash.clean', group: '管理', title: '清空回收站', desc: '彻底清空回收站（不可恢复）', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.lock', group: '管理', title: '锁管理', desc: '查看锁统计（本期不提供强制解锁他人占用）', userDefault: 'none', minRole: 'admin' },
  /* 系统设置/系统更新是「系统本体」，管理员碰不到（主人明确：这些归系统管理员） */
  { id: 'admin.settings', group: '管理', title: '系统设置', desc: '全局设置：读取对所有人开放，写入仅系统管理员', userDefault: 'none', minRole: 'system_admin' },
  { id: 'admin.update', group: '管理', title: '系统更新', desc: '检查 / 一键更新 / 回滚（仅系统管理员，仅蓝绿部署可用）', userDefault: 'none', minRole: 'system_admin' },

  /* ---- 安全 ---- */
  { id: 'admin.audit', group: '安全', title: '审计日志', desc: '查看 / 导出操作流水', userDefault: 'none', minRole: 'system_admin' },
  /* 文件/目录级 ACL 属「用户可见性」治理 → 管理员；存储加密迁移属系统本体 → 系统管理员 */
  { id: 'admin.acl', group: '安全', title: '权限规则', desc: '文件 / 目录级访问控制规则', userDefault: 'none', minRole: 'admin' },
  { id: 'admin.storage', group: '安全', title: '存储维护', desc: '明文数据清单与加密迁移', userDefault: 'none', minRole: 'system_admin' },

  /* ---- 集成（系统本体） ---- */
  { id: 'admin.webhook', group: '集成', title: 'Webhook 订阅', desc: '事件订阅、投递日志与重放', userDefault: 'none', minRole: 'system_admin' },
  { id: 'admin.rag', group: '集成', title: 'RAG 与模型治理', desc: '语料摄取 / 策展 / 向量化、模型配置与自检', userDefault: 'none', minRole: 'system_admin' },
  { id: 'admin.agent.keys', group: '集成', title: '智能体密钥', desc: '签发 / 吊销 / 轮换 pha_ 密钥', userDefault: 'none', minRole: 'system_admin' },
  { id: 'admin.agent.trash', group: '集成', title: '智能体回收站', desc: '查看 / 恢复 / 清空智能体删除项', userDefault: 'none', minRole: 'system_admin' },
  { id: 'admin.office.ai', group: '集成', title: 'Office AI 密钥', desc: 'Office 写作助手的模型密钥', userDefault: 'none', minRole: 'system_admin' },

  /* ---- 协作（普通用户日常功能） ---- */
  { id: 'task.write', group: '协作', title: '任务看板写入', desc: '建卡 / 改卡 / 拖拽 / 列操作（只读则仅可查看）', userDefault: 'write' },
  { id: 'dashboard.write', group: '协作', title: '项目看板写入', desc: '编辑项目看板（分区/组件）布局', userDefault: 'write' },
  /* 2026-10-16 新增（智能体名册）：与上面两条同类——都是「协作元数据」的写，不碰项目文件、
   * 不涉凭据，故按兄弟项取 'write' 而非新增功能的常规 'read'（见模块头注释的例外说明）。
   * 读名册不设开关（登录即可看）；本开关只闸「登记/编辑/删除条目」。
   * 智能体凭密钥自注册走的是 agent 车道，不受本开关影响（那条车道的闸门是密钥本身）。 */
  { id: 'roster.write', group: '协作', title: '智能体名册写入', desc: '登记 / 编辑 / 删除智能体名册条目（只读则仅可查看）', userDefault: 'write' },

  /* ---- AI（模型能力，管理员恒可） ---- */
  { id: 'ai.params', group: 'AI', title: '模型参数自定义', desc: '问答时可自调 temperature / max_tokens 等生成参数（关闭则一律用管理员配置）', userDefault: 'none' },
  /* 2026-10-15 新增（开关表上线后的用户侧功能，按 core.ts 头注释"新增 → 默认 read"）：
   * 写作助手是「选中一段 → 模型改 → 客户端替换」，服务端不碰文件（落盘走既有 ACL 文件写路由），
   * 故按 read 级能力放行；关成 none 即把编辑器里的 AI 下拉整个摘掉。 */
  { id: 'ai.write', group: 'AI', title: 'AI 写作助手', desc: '文档编辑器的 AI 动作组：润色 / 改写 / 精简 / 扩写 / 摘要 / 排版 / 翻译 / 自定义', userDefault: 'read' },

  /* ---- 查重（Q6/Q7；新功能，用户侧默认按"能用"给、需要时关） ---- */
  { id: 'dup.prompt', group: '查重', title: '上传期重复提示', desc: '上传文件时，若与项目内已有文件内容相同/高度相似，提示"内容重复"（只提示，不阻止、不改写）', userDefault: 'read' },
  { id: 'dup.near.delete', group: '查重', title: '近似/版本族可勾选删除', desc: '在项目查重页，允许勾选「近似 / 版本族」里的文件参与删除（默认不勾、只作提示）', userDefault: 'none' },

  /* ---- 导航（左栏入口的用户侧开关；2026-10-14 新增，配合左栏「项目 / 项目内功能」两级重排） ----
   * 这一组管的是「左栏那个入口给不给普通用户看到」，不是功能本身能不能读写
   * （读写限制仍在各自域里，例如任务写入看 task.write）。默认全 'read'，
   * 等于保持这些入口上线前「所有登录用户都看得到」的现状 —— 开关是给「关」用的。
   * 关掉 = 把入口从图标栏摘掉；用户仍可通过其它路径（如搜索结果）到达部分视图。 */
  { id: 'nav.home', group: '导航', title: '工作台入口', desc: '左栏「工作台」（跨项目的最近打开 / 收藏 / AI 状态）', userDefault: 'read' },
  /* 蓝图 bp-gen.md:88-96 / 118-133：搜索属「后续开放」，权限表不列「搜索」、主导航隐藏。 */
  { id: 'nav.favorites', group: '导航', title: '收藏入口', desc: '左栏「收藏」入口', userDefault: 'read' },
  { id: 'nav.trash', group: '导航', title: '回收站入口', desc: '左栏「回收站」入口（清空权限另由 admin.trash.clean 管）', userDefault: 'read' },
  { id: 'nav.wiki', group: '导航', title: '知识库入口', desc: '左栏「知识库」入口', userDefault: 'read' },
  { id: 'nav.kg', group: '导航', title: '知识图谱入口', desc: '左栏「知识图谱」入口', userDefault: 'read' },
  { id: 'nav.mindmap', group: '导航', title: '思维导图入口', desc: '左栏「思维导图」入口（列出本项目全部 .mindmap：新建 / 打开 / 改名 / 删除）', userDefault: 'read' },
  { id: 'mindmap.global', group: '导航', title: '全局思维导图（仅管理员）', desc: '竖栏一级入口「🌳 全局思维导图」：实例级总览图（不属于任何项目）的入口与读写。默认 none ⇒ 只有管理员看得到 / 改得动', userDefault: 'none' },
  { id: 'nav.tags', group: '导航', title: '标签入口', desc: '左栏「标签」入口（为文件打标签 / 按标签筛选）', userDefault: 'read' },
  { id: 'nav.template', group: '导航', title: '新建文档入口', desc: '左栏「新建文档」入口（用模板建文档；管理模板另由 admin.template 管）', userDefault: 'read' },
  { id: 'nav.refcheck', group: '导航', title: '引用检查入口', desc: '左栏「引用检查」入口（只报告，不改文件）', userDefault: 'read' },
  { id: 'nav.rag', group: '导航', title: 'AI 工具入口', desc: '左栏「AI 工具」入口（对当前项目提问 / 检索）', userDefault: 'read' },
  /* 蓝图 bp-gen.md:127：智能体相关属「后续开放」，不授予本期员工级默认权限、主导航隐藏。 */
  { id: 'nav.agent', group: '导航', title: '智能体接入入口', desc: '左栏「智能体接入」入口（后续开放，本期不开放；签发密钥仍为管理员专属）', userDefault: 'none' },

  /* ---- 管家（宿主机智能体管家车道；2026-10-13 新增，方案见
   *      docs/PrivHub-宿主机智能体管家-MCP-方案-2026-10-13.md） ----
   * 这一组【不是】给普通用户的功能，而是「管家车道」自己的开关：
   * 由宿主机上的智能体持【专用钥匙】（type=butler、仅本机回环 IP、可单独吊销）调用。
   * 车道内部用一个 role≠admin 的伪身份去问 ctx.cap，所以把这些值改成 'none'
   * 就等于关掉那一项 —— 这正是「我要关的时候能关上」。
   * 默认全 'write'：车道的真正闸门是【钥匙本身】（须管理员显式签发、仅本机、可吊销），
   * 没有钥匙什么也做不了；开关是给"关"用的，不是给"开"用的。 */
  { id: 'agent.butler', group: '管家', title: '管家车道总开关', desc: '宿主机智能体管家车道的总闸；关掉则整条车道 403（与普通用户无关）', userDefault: 'write' },
  { id: 'agent.butler.files', group: '管家', title: '管家·内容整理', desc: '管家读写 / 移动 / 重命名 / 删除项目内文件', userDefault: 'write' },
  { id: 'agent.butler.users', group: '管家', title: '管家·用户管理', desc: '管家新建 / 编辑 / 删除用户、重置密码', userDefault: 'write' },
  { id: 'agent.butler.projects', group: '管家', title: '管家·项目管理', desc: '管家新建 / 删除项目', userDefault: 'write' },
  { id: 'agent.butler.switches', group: '管家', title: '管家·开关管理', desc: '管家读写功能权限开关表（含管家自身各项）', userDefault: 'write' },
  { id: 'agent.butler.keys', group: '管家', title: '管家·密钥管理', desc: '管家签发 / 吊销智能体密钥', userDefault: 'write' },
  { id: 'agent.butler.audit', group: '管家', title: '管家·审计', desc: '管家查询 / 导出审计日志', userDefault: 'write' },
  { id: 'agent.butler.model', group: '管家', title: '管家·模型检索', desc: '管家配置模型端点、触发向量化 / 重建索引', userDefault: 'write' },
  { id: 'agent.butler.service', group: '管家', title: '管家·服务运维', desc: '管家看服务状态 / 日志、跑备份、重启服务', userDefault: 'write' },
]

/** 功能 id → 规格。 */
export const FEATURE_BY_ID: ReadonlyMap<string, FeatureSpec> = new Map(FEATURES.map((f) => [f.id, f]))

export function isLevel(x: unknown): x is Level {
  return x === 'none' || x === 'read' || x === 'write'
}

/** 该 id 是否为已登记功能。 */
export function isFeature(id: unknown): boolean {
  return typeof id === 'string' && FEATURE_BY_ID.has(id)
}

/** 默认表（功能 → 普通用户默认级别）。 */
export function defaultTable(): Record<string, Level> {
  const out: Record<string, Level> = {}
  for (const f of FEATURES) out[f.id] = f.userDefault
  return out
}

/**
 * 清洗一份外部传入的表：**只保留已登记功能 + 合法级别**，其余静默丢弃。
 *
 * 保留未登记 id 会让「功能下线后旧配置复活」变得可能；丢弃未登记的则天然向前收敛。
 * 缺失的功能在上层用 {@link userLevelOf} 的默认值补齐，所以这里不必补全。
 */
export function normalizeTable(input: unknown): Record<string, Level> {
  const out: Record<string, Level> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (FEATURE_BY_ID.has(k) && isLevel(v)) out[k] = v
  }
  return out
}

export interface Actor {
  username: string
  role: string
}

/**
 * 角色强弱 —— **与 core 的单一来源同口径**（plugins/privhub-core/src/roles.ts）。
 *
 * 2026-12-03 修：此前只认老三值 `user/admin/system_admin`，而 I1 落盘的是新值域
 * `user/project_admin/sys_admin` —— 运行期新建的 sys_admin 在 cap 判 rank=-1（none），
 * 项目管理员也被当成普通用户。现在直接取共享定义（两套值并列兼容），
 * 保证 core / auth / cap / acl 判定完全一致，值域再漂移也只改一处。
 */
import { ROLE_RANK as SHARED_ROLE_RANK } from '../../privhub-core/src/roles'

const ROLE_LEVEL: Record<string, number> = SHARED_ROLE_RANK

/**
 * 求 actor 的权限档位。
 *
 * **非人类账号（如管家车道的 `__butler__`）按「普通用户」档处理**：
 * 它们没有三层角色，权限完全由开关表决定（`agent.butler*` 那组开关就是给它们用的）。
 * 这一点必须保留 —— 三层改造前 `role !== 'admin'` 的伪身份就是走开关表的，
 * 若在这里把未知角色判成 none，管家车道整条会 403（改坏过一次）。
 *
 * 其余未知/非法角色值仍然按 none 处理（最小权限，避免拼错角色名反而提权）。
 */
function rankOf(role: string | null | undefined): number {
  if (typeof role !== 'string' || role === '') return -1
  if (ROLE_LEVEL[role] !== undefined) return ROLE_LEVEL[role]
  /* 非人类身份：视作普通用户档（受开关表管辖） */
  return NON_HUMAN_ROLES.has(role) ? ROLE_LEVEL.user : -1
}

/** 已知的非人类身份（没有三层角色，按开关表走）。 */
const NON_HUMAN_ROLES = new Set(['agent', 'butler', 'system', 'scheduler'])

/**
 * 求某角色对某功能的**有效级别**（三层角色，2026-11-15）。
 *
 * ## 关键口径：`minRole` 管的是「**管理层内部**谁够格」，不是「谁能用」
 *
 * 开关表（capabilities.json）从第一天起就是**普通用户那一列**的唯一真源：
 * 把 `admin.audit` 设成 read，普通用户就该能用 —— 这是既有契约（cap.mjs 钉死的）。
 * 所以分层不能把普通用户挡在表外面，否则「管理员想把审计开放给某个人」就失效了。
 *
 * 判定顺序：
 *   1. 未登录 / 未登记功能 → none。
 *   2. 普通用户 → **只看开关表**（表值 → userDefault）。与三层改造前完全一致。
 *   3. 管理层（admin / system_admin）：
 *      · 角色 ≥ 该功能的 `minRole` → **write**（够格就全开，不必逐项查表）；
 *      · 角色 <  `minRole` → **none**（管理员碰不到系统本体）。
 *
 * 一句话：`minRole` 是**管理层内部的天花板**，不是对普通用户的墙。
 */
export function levelFor(actor: Actor | null | undefined, feature: string, table: Record<string, Level>): Level {
  const spec = FEATURE_BY_ID.get(feature)
  if (!actor) return 'none'
  if (!spec) return 'none'                     // 未登记功能默认关闭（比默认打开安全）

  const got = rankOf(actor.role)
  if (got < 0) return 'none'                   // 角色值非法/未知 → 一律不放行

  /* ① 普通用户：开关表说了算（既有契约，不因三层角色而改变） */
  if (got === ROLE_LEVEL.user) {
    if (table[feature] !== undefined) return table[feature]
    return spec.userDefault
  }

  /* ② 管理层：达到该功能最低角色即全开，否则完全不可用 */
  const need = ROLE_LEVEL[spec.minRole ?? 'user'] ?? 0
  return got >= need ? 'write' : 'none'
}

/** 该角色是否能看见这个功能（read 及以上）。界面据此渲染入口。 */
export function visibleFor(actor: Actor | null | undefined, feature: string, table: Record<string, Level>): boolean {
  return allows(levelFor(actor, feature, table), 'read')
}

/** 级别是否满足所需（`need` 默认为 `read`）。 */
export function allows(level: Level, need: Level = 'read'): boolean {
  return RANK[level] >= RANK[need]
}
