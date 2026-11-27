# Decision map
repo: privhub | built from: 无 git 历史（本地私有仓，按代码结构推导） | date: 2026-11-22
root problem: 在内网里给一个小团队一个「自己的网盘 + 文档协作台」：私有文件不能交给第三方云、
不能出内网；多个角色（系统管理员 / 管理员 / 普通用户）要按项目共享文件，文件之上还会不断长出
评论、标签、版本、全文检索、知识图谱这类「围绕某个文件」的衍生功能。

## D1. 账号和「谁能动哪个项目」这件事，放在谁手里
- Problem: 一进来就是多人协作——登录、按项目划分可见与可写、个人空间。每个后续功能
  （评论、审计、上传）都需要回答「这个请求是谁发的、他有没有资格」，这份判定不能有两个出处。
- Given: 一个 Node 进程，一个文件库根目录（顶层文件夹即项目），除此之外什么都没有。
- Constraints, in order:
  1. 所有功能看到的「用户」和「权限」必须是同一份，否则同一人在不同功能里身份不一致
     -> breaks: 每个功能插件各自存一份用户表 / 各自判权限的天真设计
  2. 核心自己不该暴露 HTTP 接口——它只提供状态与判定，接口按业务域归属各插件
     -> breaks: 把所有接口都塞进核心文件、核心越长越大的单体设计
  3. 个人空间这类例外（管理员也不可见、不参与索引）必须由核心统一解释，
     不能靠各插件记住特殊规则 -> breaks: 在每个调用点 if-else 特判个人空间
- Decision: "单例核心 Service 门面"。把账号 / 会话 / 文件库根 / 项目权限 / 回收站收敛进一个
  唯一持有共享状态的插件，以单一服务对象挂到框架上下文（ctx.privhub）供所有业务插件消费；
  业务接口分散在各业务插件，路由经统一的 route 注册口复用同一个 webServer。
- Options: ① 各插件自治（口径分裂，被约束 1 否决）② 每个功能直接读写全局 users.json（无判定
  收口，权限漏洞散落）③ 数据库统一管理（对单机小团队引入原生依赖与迁移负担）④ 单例核心门面
  （实际选择：判定一处、接口分散）
- Evidence: files src/main.ts, plugins/privhub-core/src/index.ts
- Where: plugins/privhub-core/src/index.ts::inject = ['webServer', 'storage'] - 核心的依赖声明：自己只吃底层两个服务
- Where: plugins/privhub-core/src/index.ts::canAccess / visibleProjects - 「谁能看哪个项目」的唯一判定出口
- Where: plugins/privhub-files/src/index.ts::requireUser / canAccess 调用处 - 业务插件只经门面取身份与权限

## D2. 功能越加越多，装配方式必须让功能可以独立装卸
- Problem: 功能会一直加（最后有 65 个插件目录）。加一个功能不能要求重写启动入口；
  关掉一个功能最好等于删一个目录；同时功能之间必须能拿到彼此提供的能力（文件插件要加密存储、
  审计、事件）。
- Given: D1 已经把共享状态收敛进核心；现在有一批「能力服务」（加密、审计、ACL、检索……）
  和一批「功能插件」，以及明确的依赖方向：能力先就绪，功能后挂载。
- Constraints, in order:
  1. 核心能力的挂载顺序不能弄错（storage 必须最先、ACL 守卫必须先于注册路由的功能）
     -> breaks: 靠约定口头记顺序、启动顺序随机的天真设计
  2. 新增普通功能不许改装配入口 -> breaks: 在入口文件里为每个功能手写 import + 挂载
  3. 单个功能加载失败不能拖死整个进程（一个插件坏了，其余照常服务）
     -> breaks: 一次 import 全量加载、一个异常全部不启动
  4. 装配失败不能静默（目录指错时「界面只剩骨架、日志一条线索没有」是最难查的故障）
     -> breaks: 扫描不到就静默返回空列表
- Decision: "依赖注入容器 + 三层装配"。入口只手动挂载核心清单（L1 枢纽、L2 能力服务），
  其余功能按目录自动发现动态 import；每个插件声明自己的依赖名（inject），容器保证
  apply 执行时依赖已就绪；挂载逐个计时、失败逐个记录。
- Options: ① 全部手写 import（顺序最明确但每加一个功能改一处入口）② 全自动扫描（入口最薄
  但核心顺序失去控制）③ 静态打包期注册表（引入构建步骤，与本仓无构建原则冲突）④ 核心
  手动 + 功能自动发现（实际选择）
- Evidence: files src/main.ts
- Where: src/main.ts::CORE_PLUGINS - 手动挂载的核心清单，其余自动发现
- Where: src/main.ts::discoverL3 - 目录扫描 + 动态 import + 失败/空结果都必须留痕
- Where: src/main.ts::mount - 统一挂载入口，慢挂载告警（启动耗时诊断）

## D3. 文件库在哪、指错了怎么办
- Problem: 文件可能放在任何盘、任何目录；升级换代（换端口、换部署目录）时如果库根解析错了，
  用户看到的是一个「项目全没了」的空平台——这不是崩溃，是更糟的静默错觉。
- Given: D1/D2 之后系统已经有三类数据要放：代码、系统数据（账号/审计/密钥）、用户文件库，
  三者的生命周期完全不同（代码随 release 变，数据不随）。
- Constraints, in order:
  1. 配置升级时不能被覆盖 -> breaks: 把库根硬编码在源码里（本仓真实事故来源）
  2. 解析规则只能有一份——启动器和独立体检脚本必须得到同一答案
     -> breaks: 规则写两份，迟早「体检说没问题、启动用错根」
  3. 显式配置的库根不存在时必须拒绝启动，并提示常见错法（指成父目录）
     -> breaks: 路径错了照样启动、列表空着让用户以为文件全丢
  4. 配置文件写坏（JSON 非法）不能静默回落默认根 -> breaks: catch 后用默认值继续跑
- Decision: "启动期根解析 + fail-fast 自检"。三类根各自独立解析，优先级统一为
  环境变量 > 配置文件 > 默认值；解析器在 import 时把结果回写进程环境（让大量在模块加载期
  读环境变量的插件拿到同一答案）；启动后追加存储自检（库可见性、抽样解密），严格模式下
  自检不过直接拒绝启动。
- Options: ① 硬编码（被真实事故否决）② 只用环境变量（部署形态多，总得有文件兜底）
  ③ SQLite 存配置（引入依赖与「配置库也指错」的递归问题）④ 独立解析模块 + 三级优先级
  （实际选择）
- Evidence: files src/store-paths.mjs, src/main.ts, scripts/verify-store.mjs
- Where: src/store-paths.mjs::pick - 三级优先级的唯一实现
- Where: src/store-paths.mjs::dataFilesExplicit 校验块 - 「指错根 = 空库假象」的正面拦截点
- Where: src/main.ts::storeCheck 调用段 - 装配后自检：顶层项目数、抽样解密、严格模式退出

## D4. 「用户看到的文件」和「磁盘上的字节」必须是两回事
- Problem: 文件会改名、会移动，而评论 / 标签 / 版本 / 收藏 / 检索全都「属于某个文件」。
  如果身份用「项目 + 路径」表示，改一次名，大部分衍生功能的关联就断了，每个插件还得各写一套
  搬迁逻辑；同时列目录每次实时读盘，库一大就慢到不可用。
- Given: D3 之后文件库是一棵普通目录树；衍生功能开始出现并各自记「这条状态属于谁」。
- Constraints, in order:
  1. 列目录不能每次 readdir + 逐条 stat（实测 5000 文件 P50≈287ms，10 万文件外推 5.8s）
     -> breaks: 每次请求实时遍历磁盘当列表来源
  2. 改名 / 移动不能要求十来个插件各自搬迁关联 -> breaks: 用「项目+路径」当关联键
  3. 磁盘访问不能拼接用户可控路径（穿越 / 编码变体攻击面）
     -> breaks: 磁盘目录树直接映射到 URL 与物理路径
  4. 「项目还在吗」不能再问磁盘（扁平化后磁盘上根本没有项目目录）
     -> breaks: 升级后用 existsSync 判项目存在、整个界面打不开
- Decision: "间接层：稳定 ID 索引（identity map）+ 扁平物理池"。引入主索引服务维护
  「虚拟路径 ↔ 稳定 ID ↔ 物理字节」三层；改名字只改索引里的 name，物理 ID 永不动；
  磁盘是扁平池（文件名 = 物理ID），没有用户可控路径；目录是纯虚拟的索引行，磁盘上不存在。
  消费方一律经索引解析物理位置，不许自己拼池内路径。
- Options: ① 保持路径即身份（改名断链，被约束 2 否决）② 每插件自写搬迁逻辑（重复且漏）
  ③ 数据库存元数据（加密事故后放弃明文库，见 D5）④ 主索引 + 扁平池（实际选择）
- Evidence: files plugins/privhub-svc-fileindex/src/core.ts, plugins/privhub-svc-fileindex/src/index.ts, plugins/privhub-files/src/index.ts
- Where: plugins/privhub-svc-fileindex/src/core.ts::FileEntry - 一条索引行的全部身份字段（id/virtualPath/physicalId/volumeId）
- Where: plugins/privhub-svc-fileindex/src/index.ts::resolvePhysical - 物理位置的唯一解析出口
- Where: plugins/privhub-files/src/index.ts::'/privhub/api/list' - 列表改为查索引；「项目存在性」改为问索引、索引不可用才回退磁盘

## D5. 系统状态存成什么、放不进数据库
- Problem: 账号、会话、ACL、标签这些「小而关键」的状态需要一个落盘形态：要能被两个进程
  （蓝绿双槽）共享，要能常驻内存保证快，坏一份不能丢全部。
- Given: D4 已经把「文件字节」归入扁平池；剩下的系统状态都是小体量 JSON。
- Constraints, in order:
  1. 宿主机上直接打开文件不能读出内容（曾发生明文库被直接读出全部文件名的事故）
     -> breaks: 明文 SQLite / 明文 JSON 当状态存储
  2. 读多写少的小状态，内存常驻才够快 -> breaks: 每个请求读盘解析
  3. 状态文件被另一槽写过之后，本槽内存态会过期 -> breaks: 「内存即真相」、永不重读
  4. 「派生数据」和「唯一数据」必须区别对待——索引丢了能重建，凭据丢了就没了
     -> breaks: 所有文件用同一种损坏处理策略
- Decision: "内存态 + 加密 JSON 快照 + 显式 reload 协议"。系统 JSON 统一走加密存储服务
  落盘（带 magic 头，读侧自动识别新旧格式）；服务启动时读进内存、按需写回；提供一个
  运行时 reload 端点，把全部内存态的重读动作列成一张显式清单（谁要重读、失败了单独报告），
  供蓝绿切换前调用；派生数据（如索引）用宽容读取，唯一数据用严格读取（见 D7）。
- Options: ① 明文 JSON（被事故否决）② SQLite（一次密文事故：宿主机直开即泄露结构；
  且原生模块跨版本负担）③ 每请求读盘（慢）④ 内存常驻 + 加密快照 + reload 清单（实际选择）
- Evidence: files plugins/privhub-svc-storage/src/index.ts, src/main.ts
- Where: src/main.ts::'/privhub/api/runtime/reload' - 内存态重读的显式清单（users/sessions/acl/cap/meta/links/dup/fileindex/model）
- Where: plugins/privhub-svc-storage/src/index.ts::MAGIC - 加密格式头，读侧自识别密文/明文

## D6. 落盘加密的边界画在哪
- Problem: 加密落盘挡住了宿主机直读，但大文件（几 GB 的视频）如果每个字节都要过进程
  解密转发，局域网直读的带宽优势就全没了；而且密钥一旦和库错配，程序「好心」生成新密钥
  等于把旧库判死刑。
- Given: D5 决定系统状态加密；文件库（扁平池）需要被 web 服务器按 ID 直读，密文做不到。
- Constraints, in order:
  1. 大文件读取不能逐字节过进程 -> breaks: 全库加密、读全部走解密流
  2. 密钥缺失时如果库里有旧密文，绝不能自动生成新密钥继续跑
     -> breaks: 「找不到密钥就新建一个」的天真兜底（不可逆覆盖）
  3. 加密开关必须是「按路径」的：文件库可以明文，系统 JSON 与审计永远加密
     -> breaks: 一个全局开关同时解开系统凭据（安全事故）
- Decision: "按路径的加密边界 + 格式自识别"。加密服务统一提供加解密原语（AES-256-GCM，
  带版本 magic 头，读侧自动识别旧明文并透明兼容）；文件库明文落盘是默认（直读的前提），
  系统 JSON / 审计块在边界内永远加密；启动时先有界地探测「是否已有密文却无密钥」，
  有则拒绝自动生成新密钥。
- Options: ① 全库加密（直读消失，被约束 1 否决）② 全库明文（凭据裸奔，被约束 2/3 否决）
  ③ 外部 KMS / 每文件独立密钥（单机场景过度设计）④ 按路径边界 + 自识别格式（实际选择）
- Evidence: files plugins/privhub-svc-storage/src/index.ts, src/main.ts
- Where: plugins/privhub-svc-storage/src/index.ts::plainFileLib 配置 - 「按路径」开关的语义与默认值
- Where: plugins/privhub-svc-storage/src/index.ts::findCiphertextFile - 有界扫描：有密文无密钥时拒绝生成新密钥
- Where: src/main.ts::plainFromSettings 解密段 - 在 storage 就绪前自解 settings.json（含 magic 长度踩坑记录）

## D7. 数据文件坏掉的那一瞬间，程序该干什么
- Problem: 状态文件会坏（截断、解不开、被并发写花）。最直觉的处理「读失败就当空数据继续」
  会连锁成灾难：界面显示空列表（没人去修），下一次「读-改-写」把可能还能恢复的原文永久盖掉。
- Given: D5 之后所有关键状态都是「启动读进内存、之后写回」的 JSON 文件。
- Constraints, in order:
  1. 「文件不存在」和「文件坏了」必须分开——前者合法，后者致命
     -> breaks: if (!exists) return {} 加 catch { return {} } 的惯用写法
  2. 严格数据（凭据、回收站、版本历史）损坏必须中止操作而不是降级
     -> breaks: 返回空对象让后续写入覆盖现场
  3. 损坏内容必须留证（隔离），且同一份内容只隔离一次、每次都留（内容变了要留新的）
     -> breaks: 按「路径只隔离一次」的内存表去重（会丢最新现场）
  4. 「内存里留着、以后才写回」的服务在损坏后必须拒绝写回
     -> breaks: 构造期 catch 吞掉错误、稍后写回覆盖
  5. 面向用户的错误要能抵达界面（中文原因原样回显），其余异常不泄露细节
     -> breaks: 所有异常统一回 internal error、用户无从下手
- Decision: "fail-fast + 损坏隔离（quarantine）"。统一读取入口区分三种情况：不存在返回
  fallback；空文件返回 fallback；损坏则先把原始字节按内容哈希另存为存证文件、再抛
  「用户可见错误」，由 web 层兜底识别该标记并原样回显；另设宽容变体只给可重建的派生数据；
  内存型服务写回前先自查健康标记。
- Options: ① catch 当空（两次真实事故的根因）② 只抛错不隔离（现场被下一次写覆盖）
  ③ 只隔离不抛错（用户不知道坏了）④ 隔离 + 抛错 + 写回闸门（实际选择）
- Evidence: files plugins/privhub-core/src/json-store.ts, src/web-server.ts
- Where: plugins/privhub-core/src/json-store.ts::loadStore - 三分判定与统一损坏出口
- Where: plugins/privhub-core/src/json-store.ts::quarantine - 按内容哈希命名的隔离存证（wx 幂等）
- Where: plugins/privhub-core/src/json-store.ts::assertStoreWritable - 内存型服务写回前的健康闸门
- Where: src/web-server.ts::兜底 catch - 识别 UserVisibleError、原样回显中文原因

## D8. 权限判定怎么保证不被某个新接口忘掉
- Problem: 每个插件都会注册自己的接口，靠每个作者「记得判权」必然出漏子；但权限规则又是
  分层的（路由级的项目权限 vs 文件级的细粒度规则），不能一刀切全拦。
- Given: D2 的容器让任意插件都能注册路由；D1 的核心提供统一判权函数。
- Constraints, in order:
  1. 敏感接口的判权不能依赖每个作者自觉 -> breaks: 在每个 handler 里手写判权
  2. 包装必须可逆（插件卸载后路由恢复原样），且对插件作者零感知
     -> breaks: 改 webServer 全局入口、侵入所有路由
  3. 文件级细粒度 ACL 不适合塞进路由表（路径无限、规则动态），
     由读路径显式调用 -> breaks: 试图用静态路径表覆盖所有文件操作
- Decision: "路由包装守卫（wrapper middleware）"。ACL 守卫插件在装配早期把路由注册函数
  本身包装一层：其后所有插件注册的路由先对一张显式的「路径 × 方法」守卫表做角色检查再放行，
  卸载时还原原函数；文件级规则走另一条显式通道，由索引读路径逐请求判定。
- Options: ① 每个接口手写判权（会漏）② 全局拦截所有路由（误伤公开接口）③ 声明式装饰器
  （框架不支持，引入复杂度）④ 包装注册函数 + 显式守卫表（实际选择）
- Evidence: files plugins/privhub-admin-acl/src/index.ts, plugins/privhub-svc-acl/src/index.ts
- Where: plugins/privhub-admin-acl/src/index.ts::GUARD_PATHS - 「路径 × 方法 → 最低角色」显式表
- Where: plugins/privhub-admin-acl/src/index.ts::wrappedRoute - 包装 svc.route、卸载可逆还原
- Where: plugins/privhub-svc-acl/src/index.ts::can - 文件级规则的判定入口（读路径显式调用）

## D9. 插件之间怎么知道「文件变了」
- Problem: 全文索引要跟着文件增删改、知识图谱要跟着文档保存、webhook 要广播、评论要挂在
  对的文件上——它们都不能去轮询磁盘，也不能被硬编码进文件插件内部。
- Given: D4 之后文件有了稳定 ID；D2 的容器里有事件机制可用。
- Constraints, in order:
  1. 发送方不能 import 每个订阅方（文件插件不应该认识全文检索插件）
     -> breaks: 直接函数调用 / 显式依赖订阅方
  2. 事件名和「谁发谁听」必须可查（否则字符串事件散落成不可维护的暗线）
     -> breaks: 裸字符串 emit/on、契约只存在于口口相传
  3. 事件负载里按 ID 关联的字段必须允许缺席（索引没就绪时也要能发事件）
     -> breaks: 强制要求每个事件都带 fileId、把索引故障变成文件操作的故障
- Decision: "领域事件广播 + 声明式契约"。文件操作完成后广播一条变更事件（负载带项目、
  路径、动作，尽力附带稳定 ID 与回收站标记）；事件注册表服务让发方/听方各自声明
  「我发什么/我听什么」，形成一张可查的契约快照；订阅方各自消费（增量索引、图谱、webhook）。
- Options: ① 轮询磁盘（慢且费）② 直接调用订阅方（耦合，加一个订阅方改一次发方）
  ③ 只靠数据库变更日志（没有统一库，见 D5）④ 事件广播 + 声明契约（实际选择）
- Evidence: files plugins/privhub-svc-events/src/index.ts, plugins/privhub-svc-fulltext/src/index.ts
- Where: plugins/privhub-svc-events/src/index.ts::事件契约注释 - file:changed 等事件的发方/听方/负载全表
- Where: plugins/privhub-svc-events/src/index.ts::declareEmit / declareListen - 声明式注册
- Where: plugins/privhub-svc-fulltext/src/index.ts::事件监听处 - 订阅方按事件增量维护索引

## D10. 更新不能停服：两份进程共享一份数据
- Problem: 平台在被人使用时也要升级。直接重启 = 用户掉线 + 在途写丢失；而「新进程起在旁边」
  又带来新问题：两个进程内存里各有一份会话 / ACL / 索引，磁盘是同一份，切流时机错了就会出现
  「刚登录的用户查不到会话、刚改的规则不生效」。
- Given: D5 决定了状态是「内存常驻 + 加密快照 + reload 清单」；D3 的存储自检已经能判断
  「这个进程看见的库对不对」。
- Constraints, in order:
  1. 切流前新槽的内存态必须重读到磁盘最新版本 -> breaks: 起来就直接接流量（旧内存态服务新请求）
  2. 待命槽预热期间不能跑后台写任务（会和正在服务的旧槽抢写）
     -> breaks: 新槽启动即全速运行
  3. 切流前必须先确认新槽「看得见老库」（存储自检闸门），不过就取消切换
     -> breaks: 先切再说（切到一个空库实例，用户以为文件全没了）
  4. 顺序不能颠倒：先 reload、再 activate、最后才切流量 -> breaks: 任意顺序的自由编排
- Decision: "蓝绿双槽 + 状态接力协议"。稳定控制层管理两个槽：新槽以待命态预热（不写盘、
  不跑后台任务），控制层先调它的状态重载端点刷新全部内存态，再解除待命、恢复后台任务，
  最后才让反向代理切流量；切换前有存储自检闸门，不通过即取消。回滚 = 把流量切回旧槽。
- Options: ① 停服重启（最简单，用户掉线）② 单进程热重载模块（状态混乱，半新半旧）
  ③ 共享内存 / 外部状态服务（引入新依赖，违背单机轻量）④ 蓝绿 + 接力协议（实际选择）
- Evidence: files src/main.ts, runtime/control.mjs, 部署说明.md
- Where: src/main.ts::'/privhub/api/runtime/reload' - 待命槽切流前的内存态重载清单
- Where: src/main.ts::standby 判定与 activate - 仅待命槽可 reload / 解除待命恢复后台任务
- Where: runtime/control.mjs::serve - 控制层编排：预热 → reload → activate → 切流 → 自检闸门
