# CC · PrivHub 第一期只读审计（2026-12-03）

> 执行：cc（Claude Code 子智能体） · 性质：**只读审计**（未改代码/数据、未碰 3180/3181、未执行写接口、未执行 git）
> 落盘：lead 用宿主工具代为保存（cc 因 don't-ask 权限无法写文件）
> 基准：蓝图更新汇总、第一期 v3 计划、差距汇总与改进清单、根因分析、三级权限映射表、说明书 A/B/C、阿测 DIAG/E2E
> 方法：**静态审计**——逐条读 `src/main.ts` 装配、`plugins/*/src|client`、`frontend/index.html`，用旧报告交叉印证；**未启动服务、未跑浏览器**。标「待真机」者需阿测复验。凡旧报告称已修的，一律以当前代码重新核实。

## 一、第一期功能逐条对照（23 个编号 + 9 项核心）

✅已实现 ｜ 🟡部分实现 ｜ ❌未实现 ｜ ⚠实现有缺陷

| # | 要求 | 状态 | 证据/说明 |
|---|---|---|---|
| I1 | 身份认证 | 🟡 | 登录/登出/改密/停用/改名/注册在（`privhub-auth/src/index.ts:787-803`）。**缺管理员建号**；**I4 记账是空函数**（`:515-520`） |
| I2 | 权限三级 | ⚠ | `canAccess`/`@members` 在（`privhub-core:1298-1336`、`svc-acl:217-270`）。但新角色值域未对齐、ACL roleMatches 不认新值、审计/看板门槛错 → P0-5/P1-3/P1-4 |
| I3 | 索引登记 | 🟡 | 四表+10 API 在；**J1 暂存行不清除**，项目根出现 `M`/`M.md` 幽灵行、统计翻倍 → P1-5 |
| I4 | 日志账本 | 🟡 | 服务+查询面完整；**缺请求级中间件记账**、auth 空记账 → P1-1 |
| I5 | 事件总线 | ✅ | 声明/发布/订阅齐 |
| I6 | 加解密机 | ✅ | `CryptoService extends Service` 正常 provide；明文默认+老能力保留符合定案 |
| J1 | 存储引擎 | ✅ | 六步写原子/分卷/writeAt/形态转换齐 |
| J2 | 文件服务 | ⚠ | 原子链完整，**但 8 条 `/api/files/*` 路由无判权** → P0-1 |
| J3 | 项目管理 | ✅ | 建/删/force 级联/成员双写齐 |
| J4 | 备份引擎 | ✅ | 快照/恢复/列表齐；恢复 UI 与对账缺口见 P1-6/P1-7 |
| G1 | 文件门户 | ✅ | 上传 name/sessionId 已修；transform 走事件到 G7 |
| G2 | 在线编辑 | 🟡 | 路由在、lock 依赖已移除（BUG-C1 已消）；**未真机复验**；版本快照自持 P2-4 |
| G3 | 驾驶舱/项目看板 | ❌ | 后端 overview 在；**前端 dashboard-view 提供者在隔离区**，点看板落「未安装」→ P0-3 |
| G4 | 任务看板 | 🟡 | 四列/拖拽/审核/指派事件在；**指派通知无 UI** → P1-8 |
| G5 | 日历 | ✅ | 快照/SSE/改期回写齐；员工入口受 P0-2 影响 |
| G7 | 文件移动 | ✅ | 六原子/断点/换形态；进度不进 move-status P2-6 |
| G8 | 备份编排 | 🟡 | 定时/补跑/保留齐；**恢复 UI 缺**、**任意登录用户可触发全库备份**、**恢复后不对账** → P1-6/P1-7 |
| G9 | 回收站 | ⚠ | 主链在；**改名恢复框 v-if 在 v-for 外永不渲染** → P0-6 |
| G10 | 系统自检/对账 | 🟡 | check/repair 在（A9 已修）；**无调度/补跑/差异清单/不订阅 backup:restored** → P1-7/P1-9 |
| G11 | 系统更新/蓝绿 | ✅ | 六步+排空+回滚；A12 门控已修 |
| G13 | 状态看板 | ✅ | 分页+独立渲染已修；**门槛写管理员，映射要仅超管** → P1-4 |
| G15 | Webhook | ✅ | 全链路在，门槛 system_admin 与映射一致 |
| G16 | 壳层/管理面/账号管理 | 🟡 | 壳/控制台/停用收口在；**缺新建账号与启停 UI**、**设置页仍 isManager** → P0-4/P1-2 |

9 项核心：文件增删改查⚠(P0-1/P1-5)、在线编辑🟡(待真机)、文件移动✅、加解密✅、备份🟡(P1-6/7)、看板🟡(P1-8)、项目看板❌(P0-3)、日历✅、项目权限⚠(P0-5/P1-3/4)。

## 二、问题清单

### 🔴 P0（7 条）

**P0-1 · J2 八个文件 API 无判权，任意登录用户可读写删任意文件（含他人个人空间）**
证据：`privhub-files/src/index.ts:821-884`（save/read/delete/soft-delete/restore/hard-delete/repoint/rename 仅 requireUser）；`admin-acl/src/index.ts:57-135` GUARD_PATHS 只覆盖旧 `/api/*`，不含 `/api/files/*`。对照 `/f/<id>` 有完整判权（`svc-fileindex/src/auth.ts:266-310`），说明是新 API 漏挂。第一期：是。归属：**阿后**（补判权）+ **阿测**（补横向越权用例）。

**P0-2 · 员工级前端导航被功能开关全过滤：看板/日历/收藏/回收站/工作台入口消失**
证据：`frontend/index.html:1896-1900` loadCap 恒置空且不请求；`:1872-1889` capCan 普通用户读空表得 none；`:1903-1917` loadBarItems 过滤 `capFeature` 条目。`svc-cap` 不注册 HTTP 路由，`admin-cap` 在隔离区。受影响：`task.write`（任务/日历）、`nav.favorites`、`nav.trash`、`nav.home`。管理员走 manager 分支不受影响，故历次 E2E 未暴露。第一期：是。归属：**阿前** + **阿后**。

**P0-3 · 项目看板/驾驶舱前端视图无提供者（9 项核心之一整项不可用）**
证据：`frontend/index.html:2309-2321`；`dashboard-view` 唯一提供者在 `_deprecated-review/privhub-project-dashboard`；`privhub-g3-dashboard` 只有后端。⚠ 需主人/lead 裁决：《老插件评估对照表》把 project-dashboard 列「废弃」，与蓝图 G3 ✔ 冲突，两处口径不能并存。归属：**阿前** + **阿后**。

**P0-4 · 账号管理缺「新建用户」：🟡项目级「人员新建」无接口无界面**
证据：`privhub-admin/src/index.ts:101-235` 无 user-create；`privhub-admin/client/index.js:68-157` 无新建按钮；`tests/hardening.mjs:237` 亦记录此缺口。第一期：是。归属：**阿后** + **阿前**。

**P0-5 · 角色值域双轨，core 把 `sys_admin/project_admin` 降级为 `user`**
证据：`privhub-core/src/index.ts:66-73`（Role 仅老三值）、`:970-976`（非法值改 user）、`:1328-1336`；`svc-cap/src/core.ts:202`（ROLE_LEVEL 仅老三值）；`privhub-auth/src/index.ts:63-69,297-302`（归一为新值并落盘）。后果：磁盘上的 project_admin 重启后被降为 user → 🟡项目级全 403；运行时新建 sys_admin 在 cap 判 -1。第一期：是。归属：**阿后**。

**P0-6 · 回收站恢复冲突的「改名并恢复」框永不渲染（差距 P0-10 未修）**
证据：`privhub-trash-ui/client/index.js:144-153` 为 `v-for` 行，`:155` 的 `v-if="renameFor === t.id"` 在 `v-for` 外，`t` 未定义。第一期：是（G9）。归属：**阿前**。

**P0-7 · 项目管理员可重置/删除系统管理员账号（越级提权）**
证据：`privhub-admin/src/index.ts:195-212`（删除仅拦 `username==='admin'`）、`:215-235`（重置无目标角色校验）；对照 `user-update` 有 actorIsSystem/targetIsSystem 防呆（`:158-174`），属遗漏。后果：项目管理员重置 sys_admin 密码后可直接登录为系统管理员。第一期：是（三级权限铁律）。归属：**阿后**。

### 🟠 P1（10 条）

- **P1-1** I4 记账缺两轨：`privhub-auth/src/index.ts:515-520` 空函数；`src/web-server.ts` 无请求级钩子。归属：阿后。
- **P1-2** 设置页系统级仍 `isManager`（A13 未落地）：`privhub-shell/client/settings.js:47`，系统区块 `:283-391`。归属：阿前。
- **P1-3** ACL roleMatches 不认新值：`svc-acl/src/index.ts:175-179`，老 deny 规则对 project_admin 失效。归属：阿后。
- **P1-4** 审计/状态看板门槛是 project_admin，映射要仅超管：`svc-audit/src/index.ts:762`、`status-board/src/index.ts:116`。归属：阿后。
- **P1-5** 双索引暂存行未清理：`svc-storage/src/index.ts:1099` + `svc-fileindex/src/index.ts:328-337/882-896`，幽灵 M 行+统计翻倍（差距 P0-2 只修了引用计数）。归属：阿后。
- **P1-6** 备份恢复 UI 缺失 + 任意登录用户可触发全库备份：`admin-console/client/panels.js:616-664`；`git-backup/src/index.ts:519-520/596-610`。归属：阿前 + 阿后。
- **P1-7** G8→G10 恢复后对账断链（差距 P0-6 未修）：`svc-doctor/src/index.ts:656-704` 无订阅。归属：阿后。
- **P1-8** 任务指派通知无前端面板（E 组 BUG-1 仍在）：`task-board/src/index.ts:336/396` 发事件，全仓无消费者。归属：阿前/主人裁决。
- **P1-9** G10 对账调度全缺（差距 P0-8 未修）：无定时/补跑/设时间/差异清单。归属：阿后 + 阿前。
- **P1-10** 工程债：静态套件仍引用已归档插件路径，`run-all` 非全绿。归属：阿测/lead。

### 🟡 P2（10 条，架构/文档漂移/已知待办）
P2-1 界面命名规范未改（主人已定已知待办）；P2-2 蓝图第七章文档漂移；P2-3 项目创建不生成密钥（明文定案可延后）；P2-4 G2 版本快照自持（`files-edit-md:30-34` TODO）；P2-5 G1 分片 put/finish 无二次判权（会话已绑定 user，防御纵深）；P2-6 G7 transform 进度不进 move-status；P2-7 J2.save repoint 写空 volume_id（`files:460`，多卷隐患）；P2-8 `privhub-files-office` inject 已归档的 `'office'` 永不激活（若 G2 含 Office 则升 P1）；P2-9 J3/core 双写（已知兼容层）；P2-10 水印/配额已砍，不算问题。

## 三、口径声明

**已砍/搁置（不算问题）**：页面水印、配额；知识图谱+双链、数据视图/创建界面、文件锁界面、模板管理界面、智能体任务记录；所有 AI；文件加密（明文默认+老能力保留符合定案）。水印入口「已停用」空态是 A10 修复结果。

**已修复（不重复报）**：A1/A2/A5/A6/A7/A9/A10/A11/A12/D1/D2（阿测两轮 E2E 已复验）；经本轮代码核实另已修：`ctx.audit` 别名、`ctx.crypto` 直赋、G16 per-user 档位、A9 后端语义。

**旧报告 vs 本轮确认**：差距 P0-2 只修了引用计数（幽灵行仍在→P1-5）；P0-6 恢复对账、P0-8 对账调度、P0-10 改名框**仍未修**；DIAG A13 **仍未改**；上传链 18/18 与 E_BYTES 9/9 是专项，不覆盖 J2 越权与幽灵行。

## 四、一句话总结

**第一期仍有 7 个 P0、10 个 P1（另 10 条 P2/已知待办）；最该先修：P0-1 J2 八个文件 API 无判权（越权读写删）、P0-7 项目管理员可重置/删除系统管理员（越级提权）、P0-5 角色值域双轨致项目管理员被 core 降级、P0-2 员工级导航被开关表全隐藏；其次补 P0-3 项目看板前端与 P0-4 新建账号。**

---

**给 lead 的说明**：报告原文由 cc 静态审计产出（Write/Bash/PowerShell 因 don't-ask 被拒未能落盘），lead 用宿主工具代存。审计全程只读，未触碰真实数据与任何写接口。**报告为静态分析，P0/P1 各条虽带源码行号证据，但未经真机/浏览器复验，交阿测前需逐条实测确认，不可直接当已证实缺陷。**
