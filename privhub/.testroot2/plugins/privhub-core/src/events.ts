/**
 * PrivHub 事件契约 —— 全项目自定义事件的【单一来源】。
 *
 * 背景（为什么需要这个文件）：
 *   cordis 的事件总线是强类型的——`ctx.emit<K extends keyof Events>(name: K, ...)`，
 *   只有登记进 cordis `Events` 接口的事件名才允许 emit / on。本项目的自定义事件
 *   最初 5 个【从未登记】，于是类型检查一打开就是一片 `'"x" is not assignable to
 *   keyof Events'`。更根本的问题不是报错，而是：发事件方与听事件方【各写各的载荷形状】
 *   （例如 `file:saved` 的监听方手写 `{ project?: string; path?: string; doc?: string }`），
 *   没有任何地方能强制两边一致——这正是多轮评审指出的「契约各写各的、连错了不吭声」。
 *
 * 本文件通过 TypeScript 模块增强把事件登记进 cordis `Events`，并把载荷类型
 * 作为具名接口导出。此后：
 *   - emit 的实参、on 的回调形参，双方都按这里的唯一类型校验；
 *   - 改名/改形状只需改这一处，编译器会在所有调用点报出漂移。
 *
 * 与 `privhub-svc-events` 的关系：那是运行期的「声明登记簿」（declareEmit/declareListen，
 * 用于生成事件总表与自检）；本文件是编译期的类型契约。二者描述同一组事件，互为镜像。
 *
 * 注意：这里【不含】`'dispose'`。cordis 并不派发名为 `dispose` 的事件；卸载清理的
 * 正确写法是 `ctx.effect(() => 清理函数)`。此前全项目 5 处 `ctx.on('dispose', ...)`
 * 是历史误用（清理永远不会执行），已随本批一并改正。
 *
 * @module privhub-core/events
 */

/* 载荷类型取自各自权威定义，不复制字段——避免"再抄一份"的老毛病。
 * type-only 导入：编译期存在、运行期被擦除，不引入运行时依赖或环。 */
import type { AuditEntry } from '../../privhub-svc-audit/src/index'
import type { Context } from '@deepseek-ai/cordis'

/** 文件发生变化（增删改移）时广播。action 为 upload/delete/rename/mkdir/restore/saved/created 等。 */
export interface FileChangedPayload {
  project: string
  path: string
  action: string
  /** 重命名/移动后的新路径（仅 action 为 rename/move 类时给出）。 */
  newPath?: string
  /**
   * 主索引里的稳定文件 ID（`ctx.fileindex` 条目的 `id`）。
   *
   * 为什么放进事件：`project + path` 是**会变的身份**（改名即断），而 ID 不变。
   * 带上它之后，凡按 ID 关联的侧车状态（评论/标签/版本/收藏/最近/全文/RAG/KG）
   * 都不必各自再写一套「改名跟随」的搬迁逻辑。
   *
   * **可选、尽力而为**：索引是派生数据，未挂载/未就绪/查不到条目时这里就是
   * undefined。消费方必须把「没有 fileId」当作必须支持的正常情况。
   */
  fileId?: string
  /** 该文件当前是否在回收站里（仅 delete/restore/purge 类动作给出，其余省略）。 */
  trashed?: boolean
}

/** 主索引服务对事件方要求的最小面（只用到 getByPath，避免拖入 svc-fileindex 的运行时依赖）。 */
interface FileIndexLookup {
  getByPath(project: string, virtualPath: string): { id?: string } | null
}

/**
 * 查主索引拿条目的稳定 ID，供 `file:changed` 的 `fileId` 用。
 *
 * ## 容错是硬要求
 *
 * 索引是**派生数据**（文件本身才是事实）。因此下面五种情况一律返回
 * `undefined`，**绝不抛错**，调用方（各写路径）绝不因此失败：
 *   1. `ctx.fileindex` 未挂载（例如装卸插件、单测直连、将来的精简装配）；
 *   2. 服务已注册但尚未就绪（`ready` 还没 resolve）；
 *   3. 索引里没有这条（老库尚未扫描 / 条目被淘汰 / 路径对不上）；
 *   4. 条目存在但 id 为空；
 *   5. 查询本身抛异常（索引损坏、内部实现变更……）。
 *
 * ## 为什么用 `ctx.reflect.get` 而不是 `ctx.fileindex`
 *
 * cordis 的上下文代理对**未 inject 的服务**是「取就抛」
 * （`cannot get property "x" without inject`）。而这里的需求恰好相反：
 * 拿不到就当没有。`ctx.reflect.get(name, false)` 直接读服务表、缺失返回
 * undefined、不触发依赖判定。第二个参数 `false` = 不要求提供方 fiber 处于
 * active 态：索引是纯内存派生数据，待命/切换中的槽读它没有副作用。
 *
 * 直取 `ctx.fileindex` 作为兜底分支，只为兼容「reflect 被裁剪」的极端装配；
 * 它可能抛，所以整段包在 try/catch 里。
 */
export function lookupFileId(ctx: Context, project: string, path: string): string | undefined {
  try {
    let idx: FileIndexLookup | undefined
    try {
      idx = ctx.reflect?.get?.('fileindex', false) as FileIndexLookup | undefined
    } catch { idx = undefined }
    if (!idx) idx = (ctx as unknown as { fileindex?: FileIndexLookup }).fileindex
    if (!idx || typeof idx.getByPath !== 'function') return undefined
    const entry = idx.getByPath(project, path)
    const id = entry?.id
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    /* 索引出任何问题都只让 fileId 留空，不影响写文件。 */
    return undefined
  }
}

/** 文本类文件保存成功（供全文索引 / RAG 语料增量更新）。doc 为落盘后的文本内容。 */
export interface FileSavedPayload {
  project: string
  path: string
  doc: string
}

/** 文件/目录标签变更（供知识图谱等失效重算）。 */
export interface MetaChangedPayload {
  project: string
  path: string
  tags: string[]
}

/** 用户改名：个人空间目录随名迁移（退休旧名），监听方据此同步引用。 */
export interface PersonalRenamedPayload {
  username: string
  oldName: string
  newName: string
}

/**
 * 任务看板变更。
 *
 * 载荷**刻意只带标识与动作，不带整板快照**：一份看板的全部卡片可能上百张，
 * 但事件消费方（Webhook / 通知 / 镜像）要的通常是「哪个项目的哪张卡变成了什么」，
 * 拿 `cardId` 去读接口才是鉴权正确且带一致性的路。整板快照还会让一次拖拽
 * 产生几十 KB 的广播，广播放大在 LAN 里也同样是问题。
 */
export interface TaskChangedPayload {
  project: string
  /** card-create / card-update / card-delete / card-move / column-create / column-update / column-delete */
  action: string
  /** 受影响的卡片 id（列操作不带）。 */
  cardId?: string
  /** 卡片标题或列名（便于消费方直接展示，不必再查一次）。 */
  title?: string
  /** 相关列 id：建卡/移动时是卡片所在的列，列操作时是被操作的那一列。 */
  columnId?: string
  /** 移动前所在列（仅 card-move 且**确实跨列**时给出；列内排序不带）。 */
  fromColumnId?: string
  /**
   * 审核动作（仅 `card-review` 时给出）：`submit` 提交审核 / `approve` 通过 / `reject` 退回。
   *
   * 为什么必须在这里声明：task-board 一直在发这个字段，但契约里没有它 ——
   * 于是 TS 的过量属性检查把 emit 判成不匹配（编译期报错），而运行期事件照发，
   * 消费方（webhook）收到一个「文档里不存在」的字段。声明后两端口径一致。
   */
  review?: string
}

/** 项目看板（纵向分区页）变更。 */
export interface DashboardChangedPayload {
  project: string
  /** write（人/智能体写入）| reset（还原默认） */
  action: string
  /** 写入后的版本号（每次写入 +1，可用于消费方去重/排序）。 */
  revision: number
  /** 分区数量（消费方一眼看出「变大了还是变小了」）。 */
  sections: number
}

/**
 * 物理迁移完成（PrivHub 重构 F 项，privhub-svc-migrator）。
 *
 * 与 `file:changed`（action='moved'，虚拟路径移动）不同：本事件描述的是
 * **物理字节换卷**——虚拟路径、稳定 ID、物理 ID 全都不变，只有 `volumeId`
 * 换了、旧卷字节进入待清理观察期。虚拟路径层因此**不需要**任何跟随动作；
 * 关心「字节在哪块盘」的消费方（备份调度 / 全文索引重指向 / 外部同步）听它。
 */
export interface FileMovedPayload {
  project: string
  /** 虚拟路径（迁移不改变它——列出它是为了让消费方免查索引）。 */
  path: string
  /** 主索引里的稳定文件 ID（fileindex 条目 id）。 */
  fileId: string
  /** 原所在卷 id（null=默认卷）。 */
  fromVolume: string | null
  /** 新所在卷 id（null=默认卷）。 */
  toVolume: string | null
}

/** 智能体名册（全局一份）变更。 */
export interface RosterChangedPayload {
  /** create（新登记）| update（改条目）| delete（移除）。 */
  action: string
  /** 条目 id（删除后即不存在，仅供消费方定位）。 */
  id: string
  /** 智能体名（名册内唯一，也是任务卡 assignee 用的名字）。 */
  name: string
  /** 变更后条目数（删除场景为删除后的数量）。 */
  total: number
}

/**
 * 蓝绿待命槽被控制层激活（解除 standby）。
 *
 * **内部生命周期事件，不进 Webhook 目录**：它描述的是「进程切换」而不是
 * 「用户数据变化」，外部订阅者拿到它没有任何可执行语义。emit 方是 core，
 * 监听方是那些在 core 之前挂载、拿不到 `ctx.privhub.standby` 的 L2 服务
 * （目前是 svc-audit 的定时清理）。
 */
export interface RuntimeActivatedPayload {
  /** 激活时刻（毫秒）。 */
  at: number
  /** 新活跃槽的进程号（控制层据此核对是否切到了预期进程）。 */
  pid: number
  /** 本次激活执行的延后钩子数量（0 = 该槽没有需要延后的后台任务）。 */
  hooks: number
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** 审计条目落盘后广播（S1 闭环：内存环形缓冲等实时消费方）。 */
    'audit:logged': (entry: AuditEntry) => void
    /** 文件发生变化。 */
    'file:changed': (payload: FileChangedPayload) => void
    /** 文本文件保存成功。 */
    'file:saved': (payload: FileSavedPayload) => void
    /** 标签变更。 */
    'meta:changed': (payload: MetaChangedPayload) => void
    /** 用户改名。 */
    'personal:renamed': (payload: PersonalRenamedPayload) => void
    /** 任务看板变更（卡片/列增删改、拖拽）。 */
    'task:changed': (payload: TaskChangedPayload) => void
    /** 项目看板（纵向分区页）变更。 */
    'dashboard:changed': (payload: DashboardChangedPayload) => void
    /** 物理迁移完成（字节换卷；虚拟路径与稳定 ID 不变）。 */
    'file:moved': (payload: FileMovedPayload) => void
    /** 智能体名册（全局一份）变更。 */
    'roster:changed': (payload: RosterChangedPayload) => void
    /** 蓝绿待命槽被激活（内部生命周期事件，不进 Webhook 目录）。 */
    'runtime:activated': (payload: RuntimeActivatedPayload) => void
  }
}
