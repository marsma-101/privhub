# PrivHub 回归调查与修复报告（2026-12-03，cc）

> 任务：查清 `node tests/run-all.mjs --spawn` 为何跑不全绿，修「确定的测试脚本 bug」，
> 把「产品真 bug」与「待主人拍板」分开列清。**未改任何产品源码、未碰真实数据、未执行 git。**

---

## 一、干净基线（唯一可信数字）

前提核查见 `CC-REGRESSION-BASELINE-20261203.md`：3190 等端口开跑前全部空闲；
`tests/.testroot` 的上一轮残留（40.8 MB、100+ 历史项目）已整体移到
`tests/.testroot-backup-20261203/` 后重建空根。

| 指标 | 干净基线 | 修复后（同一命令、同样清根） |
|---|---|---|
| HTTP 套件（`report()` 汇总行） | 187 通过 / **193** 失败 / 380 | 187 通过 / **190** 失败 / 377 |
| 静态+冷启动批（逐行 ✅/❌） | 1273 通过 / **96** 失败 | 1691 通过 / **119** 失败 |
| **实际执行到的断言合计** | **1460 / 289 / 1749** | **1878 / 309 / 2187** |
| **中途崩溃的脚本数** | **11** | **0** |
| 退出码 | 1 | 1 |

两点必须一起读，否则会误判「失败变多了 = 改坏了」：

1. **执行到的断言从 1749 涨到 2187（+438）**。基线里 11 个脚本在打印完一部分断言后
   直接 ENOENT/ERR_MODULE_NOT_FOUND 崩溃，**后面的断言根本没跑**。修掉崩溃后这些断言
   第一次真正执行，它们的失败（几乎全是已归档功能 404）是「**新暴露**」，不是「新增」。
2. 去重后**确定被修好的失败项 = 41 条失败行 / 18 条唯一断言文本**（见第三节；同一断言在
   不同段落重复出现时按行计 41，按文本计 18）。新增的 45 条唯一失败文本**全部**落在
   基线里崩溃、因而从未执行到的断言上（`/rag/*`、总线总表、D13、A2 等），没有一条是
   本轮改动引入的行为回归。

失败按套件（修复后）：

| 套件 | 通过/总数 | 主因归类 |
|---|---|---|
| first-screen | 4/8 | B·已归档 slot 与插件数阈值 |
| 生产冒烟 | 12/13 | **产品 P0-2**（幽灵 `M.txt` 索引行） |
| security | 4/6 | B·发布页/清单数（publish 归档） |
| hardening | 6/12 | B·邀请码/Office AI（归档）＋ **产品 P0-1**（S9 上传 401） |
| personal-space | 7/11 | **产品 P0-1**（新用户 401 / 管理员越权读到个人空间） |
| personal-rename | 7/10 | **产品 P0-1** |
| agent-sandbox | 3/16 | B·agent 网关已归档（AGENT-4040） |
| taskboard | 23/29 | 待拍板·自定义列已产品级废弃 |
| selfservice | 9/11 | B·搜索归档 ＋ **产品 P0-1** |
| W-A ACL/近似去重 | 0/9 | B·图谱/标签/查重（归档） |
| 查重判定 / Q6 / Q7 | 2/6、3/6、0/5 | B·`/rag/dup`、`/cap/*` 归档 |
| edit-lock | 2/12 | B·文件锁已归档 |
| dashboard | 12/32 | B·project-dashboard 归档 |
| roster | 6/28 | B·roster 归档 |
| refcheck | 3/18 | B·refcheck 归档 |
| link-id | 3/13 | B·svc-links 归档 |
| cap | 3/19 | B·admin-cap 归档（svc-cap 服务本体仍在） |
| model-profiles | 1/16 | B·svc-model 归档 |
| Webhook | 13/23 | **产品 P0-4**（总线→cordis 未转发） |
| butler-lane | 4/14 | B·agent 网关归档 |
| rag「A 批断言」 | 42/100 | B·svc-rag 归档（`/rag/*` 404）＋ P0-1 |
| json-corruption | 54/79 | B·model/invite/dashboard 路由归档 |
| store-config | 40/41 | **产品 P0-6**（密钥拒绝被 crypto 旁路） |
| audit-reliability | 15/16 | **产品 P0-3**（审计 action 前缀） |
| personal-ui | 330/331 | 测试/文档漂移（总线事件总表漏列 upload 族） |
| 前端模板 / 管理控制台 / 交付完整性 / 扩展名 / 预览上限 / nginx / 媒体 / 左栏 / 新层级 / 角色 / 标题碰撞 / 运行时契约 / HTTP 更新源 / dup-upload / MCP | 全绿 | — |

---

## 二、逐条判定（三类分开）

### A 类 · 确定-测试脚本 bug（本轮**已修**，41 条 + 11 处崩溃）

| # | 脚本 | 缺陷 | 修法（不删断言） |
|---|---|---|---|
| A1 | frontend-templates.mjs | :316 读 `plugins/privhub-svc-model/src/index.ts`（已归档）→ 整个前端模板套件崩 | 缺文件时**只跳过这一组**并打印 ⏭️；另 :474 读 `files-template` 同理 |
| A2 | personal-ui.mjs | :2303 读 `files-comments/client/index.js` → 崩；READONLY 列表含 5 个已归档插件目录 | 缺目录时跳过对应段落/条目并标注 |
| A3 | integrity.mjs | :177 D10 读 `files-comments/src` → 崩；另 dash/rag/fulltext/agent/refcheck/admin-cap/svc-links/svc-model/svc-rag 十余处 readFileSync | 逐段 `existsSync` 守卫；`[[…]]` 声明方按「产品树里实际存在」过滤；webhook 幽灵事件把归档区 emit 一并算作有主 |
| A4 | rag-resilience.mjs | :314 `srcFrame.data.sources` 未判空（`srcFrame` 为 undefined 时崩） | 改 `(srcFrame && srcFrame.data && srcFrame.data.sources) \|\| []` |
| A5 | model-parsing.mjs | :49 静态 import 已归档 svc-model → ERR_MODULE_NOT_FOUND | 文件缺失时 `exit(0)` 整批跳过并标注 |
| A6 | link-parsing.mjs | :42-44 import 已归档 svc-links 三个 .ts | 同上 |
| A7 | office-doc.mjs | :199 **静态** import 已归档 svc-office（守卫放在前面也拦不住静态解析） | 守卫 + 改为动态 `await import()` |
| A8 | overview-aggregate.mjs | :26 读已归档 project-dashboard/overview.ts | 缺文件整批跳过 |
| A9 | kg-layout.mjs | :21 import 已归档 files-kg client | 缺文件整批跳过（并补 `existsSync/fileURLToPath` import） |
| A10 | mindmap.mjs | :54 读已归档 privhub-mindmap client | 缺文件整批跳过 |
| A11 | layer-nav.mjs | :108 `computed` 混入 `{get,set}` 对象 → `fn.bind is not a function`；且 `moreOpen` 为共享状态后旧断言前提失效 | mount() 支持函数/`{get,set}` 两种形状并装 setter；断言前按生产路径 `closeMore()` |
| A12 | file-exts.mjs | 扫描面把 `_deprecated-review` 当产品源码 → 4 处假「越界」；备案表要求 5 个出处全在（含已归档 files-agent） | 扫描排除 `_deprecated-review`；归档出处不计入覆盖；把 `todo/doing/review/done/low/normal/high/urgent` 等**状态枚举**加入非扩展名白名单（误报会逼人关断言） |
| A13 | runtime-contract.mjs | 3 条「待命期间不运行」读已归档 svc-rag/fulltext/files-agent | 缺文件逐条跳过并标注 |
| A14 | security.mjs | S3×2 / S4 读已归档 files-search / svc-rag client → 3 条 ENOENT | `createSuite` 无法表达「跳过」，故缺文件时**不注册**这两组用例并打印 ⏭️ |
| A15 | storage-migration.mjs | 故障注入点 `svc.readBuffer` 已失效（产品改为写后 `readFile` 回读）→ 13 条假红；「已还原」文案断言锁死单词 | 注入改为「writeBuffer 空操作」触发回滚；文案断言按行为收口 `还原\|回滚` |
| A16 | roles.mjs | 断言找字面量「不可卸载」，产品实为「卸载按钮 `v-if="!isSystemRoot"`」 | 改钉行为：卸载按钮必须被 `!isSystemRoot` 排除 |
| A17 | run-all.mjs | `--spawn` **只 mkdir 不清空**测试根 → 上一轮残留造成同名 409 / 项目名已存在 / rename ENOENT / 「清理后残留 N」等大面积假失败 | 新增 `cleanTestRootData()`：清空 data/data-files/config，**清前整体 rename 备份**（保留最近一份），并带三重安全护栏（必须在 `tests/` 下、目录名 `.testroot*`、不是 tests 本身）；不满足则只告警不清理 |

> 统一原则：**每处只加守卫/对齐现状，不删断言**。功能若在 v4 复活，把目录移回
> `plugins/` 即自动恢复严格口径（守卫全部是 `existsSync` 分支，不是永久注释掉）。

### B 类 · 套件在测已砍/已归档功能（**只记录，不改产品，不删测试**）

主人 2026-12-01 定案（见 `PM交流区/设计/PrivHub蓝图更新汇总-20261202.md`）：
- 🔴 彻底砍：水印、配额
- 🟡 搁置到 v4：知识图谱+双链、数据视图、文件锁 UI、模板管理 UI、智能体任务记录
- ⚪ AI 相关：v4 方向

对应已归档到 `plugins/_deprecated-review/` 的插件（L3 装配器跳过 `_` 目录）：
`svc-model / svc-rag / svc-links / svc-office / project-dashboard / files-kg / mindmap /
files-comments / files-search / files-agent / roster / files-lock / admin-cap / files-refcheck /
files-tags / files-wiki / files-template / files-dataview / auth-watermark / svc-watermark /
svc-lock / svc-collab / files-invite / files-fulltext / files-export / files-versions /
files-mdpage / files-publish`。

B 类失败的**全部**都是「路由 404 / AGENT-4040 / 断言引用的 slot 与文件已不存在」，
不是产品坏了。清单见附表 `tests/.final-groups.md`。典型：
- agent-sandbox / butler-lane / dashboard 智能体用例：`AGENT-4040`（网关归档）
- edit-lock / cap / model-profiles / refcheck / link-id / W-A / Q6 / Q7 / json-corruption：
  `not found`（对应路由随插件归档）
- first-screen：完整清单 19 < 25、缺 `search-view/tags/template/kg/wiki/rag-view`
- security S2 / hardening S7/S6：publish / invite / office-ai 归档

### C 类 · 测试根残留（本轮已从根上消除）

基线已清根，所以 C 类不再出现；但 `生产冒烟 · 清理测试文件 残留 3` **在清根后仍复现**，
证明它不是残留而是产品 bug（P0-2），已归入「产品真 bug」。

---

## 三、产品真 bug（**只记录不改**，交 lead 派单）

> 红线：不改 `plugins/` 下任何产品源码。以下每条都有我自己的可复现证据。

### P0-1 · core 用户表快照永不刷新 → 新注册用户全站 401；管理员可越权读个人空间
**现象**：`/privhub/api/register` 成功后，新用户 `/api/me` 正常（走 I1），但所有经
`ctx.privhub.requireUser` 的路由（`/api/projects`、`/api/list`、上传、个人空间）一律 401「未登录」。
**根因**：I1（`privhub-auth`）自持 users/sessions；core 的 `users` Map 只在启动
`loadUsers()` 时载入，运行期注册/删除**不回流**。core `me()` 虽有「reflect 取 I1.verify」
降级，但最后 `return this.users.get(entry.username)` —— 本地 Map 没有这个人 → null。
**更严重的一半**：`privhub-admin` 的 user-update/delete 调 `svc.saveUsers()`（core 的），
把**启动时的旧 Map** 写回 `users.json` —— 运行期注册的账号被静默抹掉，重启后彻底消失。
**复现**（探针，已做）：注册 `_clobberX_*` → 成功；`POST /admin/user-update {user1}` →
重启 → 该账号登录 **401**。
**影响面**：personal-space / personal-rename / selfservice / hardening S9 / D13 普通用户
用例；且 `ownerOfPersonalDir` 读不到新用户的 personalDir → **管理员按目录名能 200 读到
他人个人空间**（personal-space「管理员不可访问」实测 200）。
**建议**：注册/删除/改名后刷新 core 快照（事件或直接 `ctx.privhub.loadUsers()`），
或让 core 兼容层彻底改读 I1 权威表；`saveUsers` 写前合并 I1 最新表。

### P0-2 · 每次上传产生一条幽灵 `M.txt` 索引行
**现象**：上传 1 个文件，列表多出 1 条 `M.txt`（size 与被传文件相同），真实文件名也在。
**根因**：`svc-storage.storeWrite()` 先 `fi.createFile({ virtualPath: 'M.'+ext })` 领名占位，
`FileService.create()` 再 `fi.api.register(...)` 写真实行，但**占位行从未移除**。
**复现**：连续上传 3 个文件 → 列表出现 3 条 `M.txt`。
**影响**：生产冒烟「清理后应为空（残留 3）」；项目总览 files 计数虚高；用户看到重复假文件。

### P0-3 · 审计 action 带 `audit:` 前缀，与面板/查询口径不一致
**现象**：`/api/audit?action=mkdir` 查不到，实际落盘 `audit:mkdir`。
**根因**：`privhub-files` 的审计助手写 `action: 'audit:' + action`；而
`admin-audit-panel` 的 `ACTION_LABELS` 与筛选下拉用裸 `mkdir/upload/...`；
audit-reliability 统计 `action === 'mkdir'` 得 0。
**复现**：建 3 个目录 → `/api/audit` 返回 `audit:mkdir`×3、`mkdir`×0。

### P0-4 · 事件总线 `publish()` 不转发到 cordis `ctx.emit` → Webhook 收不到业务事件
**现象**：Webhook 订阅 `file:changed` 永远收不到投递；订阅 `audit:logged` 能收到。
**根因**：`privhub-svc-events.publish()` 只投递给 `subscribe()` 注册的 handler，
**不调用 `ctx.emit`**；而 `privhub-webhook` 用 `ctx.on(event)` 监听。
`audit:logged` 能到是因为 `svc-audit` 自己 `ctx.emit`（双通道），文件/任务/看板事件只走
`bus.publish`。
**复现**（探针）：订 `audit:logged` → 建目录 → 投递 1 条；订 `file:changed` → 同样操作 →
投递 0 条。

### P0-5（安全/数据不可逆）· 缺密钥时 storage 拒绝、crypto 却照常生成新密钥
**现象**：删掉 `secret.key` 但盘上仍有密文时，日志正确打印「拒绝自动生成新密钥」并
退出；**但 `secret.key` 已被重新写出一把 32B 新密钥**（REQ-2 的保护被旁路）。
**根因**：`svc-storage.doEnsureKey()` 有「有密文 + 无密钥 ⇒ 抛错」守卫；
`svc-crypto.doEnsureKey()`（I6，L3 自动装配）**没有这道守卫**，无条件 `writeFile(..., 'wx')`。
两把 key 文件同路径，crypto 先写成功。
**复现**：首启生成 key → rename 走 → 重启 → 日志拒绝但 key 重新出现（32B）。
**影响**：store-config「没有偷偷生成新的 secret.key」恒红；真实场景下会让旧密文永久不可解。

### P0-6（次要）· taskboard「移到不存在的列」返回 400，测试期望 404
产品注释「自定义列已废弃、固定四列」后，非法列走 400 校验分支。属契约微漂移，
建议 lead 拍板是改产品状态码还是改测试期望。

> 另：`first-run.mjs` 全量跑时报 `EPERM tests/.firstrun/data`（Windows 句柄/junction
> 未释放），**单跑 4/0 全绿**，判定为环境抖动，非产品 bug。

---

## 四、待主人拍板（**不擅自删测试**）

| # | 事项 | 现状 | 建议 |
|---|---|---|---|
| D1 | 已归档功能的套件（agent-sandbox、edit-lock、dashboard、roster、refcheck、link-id、cap、model-profiles、butler-lane、W-A、Q6/Q7、查重判定）是**删 / 归档 / 重写**？ | 仍在 `tests/` 里跑，每次全红 | 建议随插件一起移入 `tests/_deprecated/`（保留可恢复），或按 v4 复活时重写 |
| D2 | first-screen 的「≥25 插件 / 6 个知识类 slot」阈值 | 归档后只剩 19 插件 | 建议按当前功能范围重定阈值，而不是删断言 |
| D3 | taskboard 自定义列 6 条（产品已明示废弃） | 产品 400「自定义列已废弃」 | 建议按「已砍」删/归档，或确认恢复该功能 |
| D4 | personal-ui「总线事件总表」漏列 `file:uploaded / g1:transform / upload:done / upload:progress / upload:retry-failed` | 表在 `viewers.js` 头注释（**产品文件**，本轮禁改） | 建议由产品侧补 5 行（scope=out），或把扫描面收窄到「内容区事件」 |
| D5 | json-corruption 的 25 条（model/invite/dashboard 路由） | 路由随插件归档 | 随 D1 一起处置 |
| D6 | rag「A 批断言」里 53 条 `/rag/*`（含 §1.8 AI 写作） | svc-rag/svc-model 归档 | v4 AI 方向复活时重写 |

---

## 五、实际改动清单（只动 `tests/`，未动 `plugins/ src/ frontend/`）

```
tests/frontend-templates.mjs   守卫 svc-model / files-template / svc-rag 三段
tests/personal-ui.mjs          守卫 comments 段与 READONLY 归档目录
tests/integrity.mjs            十余处 existsSync 守卫 + [[…]]/webhook 口径对齐
tests/rag-resilience.mjs       :314 判空；D13 只对 kind=json 归零
tests/model-parsing.mjs        归档则整批跳过 exit(0)
tests/link-parsing.mjs         同上
tests/office-doc.mjs           守卫 + 静态 import 改动态
tests/overview-aggregate.mjs   归档则整批跳过
tests/kg-layout.mjs            归档则整批跳过（补 import）
tests/mindmap.mjs              归档则整批跳过
tests/layer-nav.mjs            computed 支持 {get,set}；断言前 closeMore
tests/file-exts.mjs            扫描排除 _deprecated-review；状态枚举白名单；归档出处不计覆盖
tests/runtime-contract.mjs     3 条待命写任务缺文件跳过
tests/security.mjs             S3/S4 缺文件不注册用例
tests/storage-migration.mjs    故障注入点改为 writeBuffer 空操作；文案按行为收口
tests/roles.mjs                卸载按钮断言改钉 !isSystemRoot
tests/run-all.mjs              --spawn 清空测试根（带备份与安全护栏）
```

**修前/修后对比**（同一命令、同样清根）：

| | 修前 | 修后 |
|---|---|---|
| 脚本中途崩溃 | 11 个 | **0** |
| 执行到的断言 | 1749 | 2187 |
| 确定修好的失败行 | — | **41 行（18 条唯一文本）** |
| 交付完整性套件 | 崩溃（未跑完） | **199/0** |
| 系统数据迁移 | 49/7 | **56/0** |
| 扩展名收敛 | 崩溃（4 越界+2 缺失） | **79/0** |
| 前端模板 | 崩溃 | **70/0** |
| 左栏/新层级导航 | 69/0、崩溃 | **69/0、90/0** |
| 三层角色 | 93/1 | **94/0** |
| 运行时契约 | 167/3 | **167/0** |
| 安全回归 | 4/9（3 ENOENT） | 4/6（3 条归档跳过） |

---

## 六、修后剩余失败（按主因二分）

### 产品真 bug（需派阿后/阿前，共约 25 条）
- P0-1 core 用户快照 → personal-space 4、personal-rename 3、selfservice 2、hardening S9 1、D13 2
- P0-2 幽灵 `M.txt` → 生产冒烟 1（另会污染总览计数）
- P0-3 审计前缀 → audit-reliability 1
- P0-4 总线不转发 → Webhook 10
- P0-5 crypto 旁路 → store-config 1
- P0-6 taskboard 404/400 契约 → 1

### 待拍板 / 已归档功能（约 284 条）
见第二节 B 类与第四节 D1–D6；全部是「路由 404 / AGENT-4040 / slot 不存在」，
没有一条指向当前范围内的功能损坏。

---

## 七、声明

- **未改任何产品源码**：`plugins/`、`src/`、`frontend/`、`mcp/`、`scripts/` 零改动
  （`find` 按 2026-12-03 15:00 之后核对，无命中）。
- **未碰真实数据**：全程只用 3190（run-all）与 3187（我自己的临时探针），
  从未监听/访问 3180/3181；探针根 `.probe` / `.keyprobe*` 用完即删。
- **未执行任何 git 命令**。
- **未执行任何写接口类运维动作**（doctor/repair、store-ops move/scan、gitbackup/commit、
  加密迁移）；只对隔离测试实例做常规读写。
- **未删任何测试**：所有守卫都是 `existsSync` 分支，文件与断言原样保留；
  「跳过」在输出里以 ⏭️ 明示，不静默。

## 附：原始证据文件（本机 `tests/` 下，未入库）
- `.baseline-20261203.txt` 干净基线完整输出
- `.final2-20261203.txt` 修后完整输出（最终一轮）
- `.baseline-groups.md` / `.final-groups.md` 失败逐条分组
- `.diff-fixed.txt` / `.diff-added.txt` 修前修后差异（41 修好 / 61 新暴露）
