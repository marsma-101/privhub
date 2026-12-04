# CC · PrivHub 第②块开发（后端数据一致性）交付报告（2026-12-03）

> 执行：cc（Claude Code 子智能体，有写权限）
> 范围：第②块 4 条后端数据一致性缺陷（上传幽灵索引行 P0-2、审计 action 前缀 P0-3、
> 事件总线 publish 不转发 P0-4、taskboard 非法列 404 P0-6）
> 权威源：`CC-PHASE1-AUDIT-20261203.md`、`CC-PRIVHUB-REGRESSION-20261203.md`、`CC-DEV-BLOCK1-20261203.md`
> 红线遵守：未碰 3180/3181 真实数据、未碰 `data/secret.key`、未动 `deploy/`、`references/engine/`、
> `releases/`、`_deprecated-review/**`；未执行任何 git 命令；未执行写接口类运维动作（doctor/repair、
> store-ops move/scan、gitbackup/commit、加密迁移）；只对隔离测试实例（3190 run-all 自起、
> 3192 审计套件自起）发请求。第①块修复（roles.ts、attachAuthStore、GUARD_PATHS、authorizeById）零回退。

---

## 一、逐条修复

### 1. 上传幽灵索引行（P0-2）— 已修

**根因链**（复核确认）：`privhub-files/src/index.ts:394` → `ctx.store.write` →
`privhub-svc-storage/src/index.ts:1099` 的 `fi.createFile({ virtualPath: 'M.'+ext })` 无条件
adopt 一条**占位行**（无 `snowflake_id`、无 `md5`，`physicalId` 与真实物理名同源）→
`privhub-files/src/index.ts:399` 的 `fi.api.register(...)` 幂等查重要求 `md5` 相等
（`svc-fileindex/src/index-api.ts:202`），占位行无 md5 必不命中 → 走到 `bridgeInsert`
另插一条真实行 → 占位行永久残留（项目根出现 `M.txt` 幽灵条目，统计翻倍）。

**修法（选「原地升级」，不选「事后清占位」）**：

- `plugins/privhub-svc-fileindex/src/index-api.ts:210-254`（`register`）
  - 新增 `physicalIdOf()` 工具（:49），从物理名取主体，与旧内联算法逐字一致。
  - 新插行之前先按 **`physicalId` 命中 J1 暂存行**（判据：非目录 / 无 `snowflake_id` /
    无 `md5` / 同项目 / 未进回收站 / 虚拟路径是裸 `M` 或 `M.<ext>`）；命中则
    `bridgeMutate` **就地补齐**业务元数据（逻辑路径、原名、扩展名、大小、md5、雪花 ID、
    状态位、物理名/路径/卷），并把 `id` 归一为 `F`<雪花>（与新建行同口径）。
  - 未命中（G7/G20 等不经 `store.write` 的登记）仍走原 `bridgeInsert`，行为不变。
- `plugins/privhub-svc-fileindex/src/index-api.ts:345-356`（`repoint`，覆盖 **save 路径**）
  - `files.save` 每次保存也会经 `store.write` 再领一个新物理名、再 adopt 一条占位行；
    `repoint` 完成后按「同项目 + 同 physicalId + 无雪花 ID/md5 + 裸 M 名」摘掉该占位行。
    只摘占位行，不动任何有雪花 ID 的真实条目。
- `plugins/privhub-svc-storage/src/index.ts:1136-1150`（`storeWrite` 失败路径）
  - 失败分支补 `fi.removeEntry(entry.id)`，避免写失败后留幽灵行（对账兜底前先自清）。

**取舍说明（为什么不选「register 成功后由 files 显式清掉」）**：
1. **J2 原子链语义零变化**：领名仍只在 `J1.store.write` 一处裁决，雪花 ID 仍在登记成功时
   发放，`register` 的幂等语义不变；只是把「同一物理字节的第二行」合并成一行。
2. **改动面最小且单点收敛**：幽灵行的产生点在 I3 登记（`register`），在登记处合并即可
   同时覆盖上传（create）与保存（save/repoint）两条路径；若改 files 侧事后清理，save
   路径仍需另写一套，且清理失败会重新留下幽灵行。
3. **失败路径也在同一处收口**：store.write 失败时占位行由 J1 自己摘掉，不依赖上层。

**验证**：
- `tests/production-smoke.mjs` 新增两条断言转绿：
  - 「上传后索引无幽灵占位行（同一文件只有一条）」：同一文件只出现 1 次、无裸 `M`/`M.<ext>` 条目。
  - 「保存后索引无幽灵占位行（repoint 不留旧占位）」：走 `PUT /api/doc` 保存后再查，仍单条、无占位。
- 生产冒烟原「清理测试文件（残留 3）」由 ❌ 转 ✅（该断言测的正是幽灵行导致的残留）。

---

### 2. 审计 action 前缀（P0-3）— 已修

**根因**：`privhub-files/src/index.ts:793` 写入时用 `'audit:' + action`，而
`privhub-admin-audit-panel/client/index.js` 的 `ACTION_LABELS`/筛选下拉、`svc-audit.query()`
的 `action` 过滤、`audit-reliability` 的 `action === 'mkdir'` 统计全部用**裸名** → 查不到。

**修法（写入侧统一裸名 + 查询侧归一兼容历史）**：

- `plugins/privhub-files/src/index.ts:804`：写入 action 改为**裸名**（`mkdir`/`upload`/…），
  与全仓其它插件（task-board / edit-md / auth）及同函数广播的 payload 同口径。
  同时删除该函数里多余的 `bus.publish('audit:logged', …)` —— `ledger.entry()` 内部已
  `ctx.emit` 过同一条记录，而 svc-events.publish 现在会转发到 `ctx.emit`，再发一次会让
  每个写操作向 Webhook 投递**两条**审计事件（重复投递）。
- `plugins/privhub-svc-audit/src/index.ts:589-601`（`query()`）：筛选两侧都做
  `replace(/^audit:/, '')` 归一 —— 历史盘上已写入的 `audit:*` 记录按裸名仍可查到，
  调用方传带前缀的值也等价裸名（不强迫上游改调用点）。
- `plugins/privhub-admin-audit-panel/client/index.js:57`：`actionLabel()` 剥前缀再查标签，
  历史记录与新建记录在面板里显示一致。

**验证**：
- `tests/audit-reliability.mjs` 新增两条断言（静态/冷启动套件，自起 3192）：
  - 「审计 action 不得带 audit: 前缀（实际 0 条带前缀）」
  - 「按裸名 action=mkdir 查询应命中新写入的记录（实际 18）」
- 原「新写入的审计记录齐全（期望 ≥18，实际 0）」由 ❌ 转 ✅；套件 15/1 → **18/0 全绿**。

---

### 3. 事件总线 publish 转发（P0-4）— 已修

**根因**：`privhub-svc-events.publish()` 只投递给 `subscribe()` 注册的 handler，
**不调用 `ctx.emit`**；而 Webhook、svc-meta、svc-dup、storeops 编排器等大量既有消费方
用 `ctx.on(event)` 监听。`audit:logged` 之所以「看起来正常」，是 svc-audit 自己额外
`ctx.emit` 过一次（双通道）。

**修法**：
- `plugins/privhub-svc-events/src/index.ts:240-255`：`publish()` 在总线投递之外，
  **同步转发到 `ctx.emit(type, payload)`**，整段 try/catch —— 与「发布失败不阻塞发布方」
  同一军规，转发异常只记 warn、绝不冒回发布方。以事件目录声明为准（`EVENT_TYPES` /
  旧治理基线名），不另立白名单。

**顺带消除的重复/错契约投递**：
- `plugins/privhub-files/src/index.ts:484`：J2 保存完成原本发 **`file:saved`**（载荷
  `{snowflake_id, old_name, new_name, project_id}`，无 `doc`）。`file:saved` 的权威契约
  是 `{project, path, doc}`（带正文，见 `core/events.ts`），由上层编辑面在拿到正文后发布。
  转发打通后，Webhook 会先收到 J2 这条不合契约的同名事件（导致「载荷不放大」断言拿不到
  `docBytes`）。改为发 J2 自己的词汇 **`file:written`**（「写入/落盘完成」），观测面不丢。
- `plugins/privhub-files/src/index.ts:786-788`：同步移除 J2 对 `file:saved` 的
  `declareEmit`（J2 不再发它），保留 `file:written` / `file:deleted` 声明。

**验证**：
- Webhook 套件 **13/10 → 22/1**：投递类用例全部转绿（文件事件签名可验、事件过滤、
  5xx 重试、连不上、4xx 不重试、投递日志、重放、task:changed 三次投递、载荷不放大）。
- `tests/integrity.mjs` 事件目录两条断言仍全绿（目录 9 事件覆盖全部实际 emit、无幽灵事件）。
- 仅剩 1 条 ❌：`dashboard:changed：还原看板投递` → `POST /api/dashboard/reset` **not found**。
  该路由的唯一实现在 `plugins/_deprecated-review/privhub-project-dashboard/src/index.ts:326`
  （G3 项目看板随 12-01 定案归档），属 B 类「已归档功能」，与本块无关、不复活。

---

### 4. taskboard 非法列 404（P0-6）— 已修（改实现侧）

**判定**：目标列不存在是**资源不存在**（列是资源），404 语义正确；缺参数才是请求语法错误 400。
测试断言（`tests/taskboard.mjs:128` 期望 404）合理，改实现侧。

**修法**：
- `plugins/privhub-task-board/src/index.ts:420-427`（`POST /cards/move`）：
  - `toColumnId` 为空 → **400**「缺少目标列」（参数缺失）。
  - 非空但 `statusOfColumn()` 不认 → **404**「目标列不存在」（资源不存在）。
  - 其余鉴权/项目校验顺序不变（method → auth → 403 → 400/404）。

**验证**：
- 原「移到不存在的列 → 404」由 ❌ 转 ✅。
- 新增「移动缺目标列 → 400（参数缺失与资源不存在分开）」→ ✅，把 400/404 的边界钉住。
- 任务看板 23/6 → 25/5；剩余 5 条全部是「自定义列已废弃（批次4：固定四列）」的
  已砍功能断言（新建列/改列/WIP/删列），属 B 类，与本块无关、不删测试。

---

## 二、修前 / 修后套件数字（同一命令 `node tests/run-all.mjs --spawn`）

| 指标 | 修前基线 | 修后（最终） |
|---|---|---|
| HTTP 套件汇总行 | 202 通过 / 182 失败 / 384 | **216 通过 / 171 失败 / 387** |
| 全量断言（含静态批） | 1908 ✅ / 298 ❌ | **1925 ✅ / 286 ❌** |
| 唯一失败断言文本 | — | **新增 0 条，修好 12 条** |
| 退出码 | 1 | 1（剩余为 B 类已砍功能 + 与本块无关项） |

本块涉及的套件：

| 套件 | 修前 | 修后 | 说明 |
|---|---|---|---|
| 生产冒烟（索引/幽灵行） | 12/1 | **15/0** | 幽灵行清零；新增 2 条幽灵行断言转绿 |
| Webhook 订阅 | 13/10 | **22/1** | 投递类全绿；剩 1 条为 dashboard/reset 已归档（B 类） |
| 任务看板 taskboard | 23/6 | **25/5** | 404 转绿 + 新增 400 断言；剩 5 条为自定义列已废弃（B 类） |
| 审计可靠性 audit-reliability | 15/1 | **18/0** | 裸名筛选/前缀清零断言转绿 |
| 上传上限 / 分片上传 | 7/0、4/0 | **7/0、4/0** | 保持全绿 |
| 个人空间 / 改名 | 12/0、8/2 | **12/0、8/2** | 保持（改名剩 2 条为 versions 路由归档，B 类） |
| 交付完整性 integrity | 199/0 | **199/0** | 事件目录断言保持全绿 |

**零回归证明**：对修前/修后失败断言文本做 `comm` 去重比对 ——
**新增失败 0 条**，修好 12 条；唯一有变动且**失败数下降**的「M 内容区总线事件总表」
（27/2 → 30/1）是新增断言执行到位（文件总数变多），其剩余 1 条与本块无关。

---

## 三、新增 / 修改的测试

**新增断言（手写 createSuite/ok/eq 风格，无框架）**
- `tests/production-smoke.mjs`：
  - 「上传后索引无幽灵占位行（同一文件只有一条）」
  - 「保存后索引无幽灵占位行（repoint 不留旧占位）」
  - （`import` 补 `PUT`）
- `tests/taskboard.mjs`：「移动缺目标列 → 400（参数缺失与资源不存在分开）」
- `tests/audit-reliability.mjs`：「审计 action 不得带 audit: 前缀」「按裸名 action=mkdir 查询应命中」

**未动**：`tests/run-all.mjs` 的 `cleanTestRootData` 护栏逻辑（零改动）；已砍功能套件的断言语义；
隔离区。

---

## 四、改动文件清单

**产品源码**
```
plugins/privhub-svc-fileindex/src/index-api.ts     （P0-2：register 原地升级占位行 + repoint 清占位 + physicalIdOf）
plugins/privhub-svc-storage/src/index.ts           （P0-2：storeWrite 失败路径摘占位行）
plugins/privhub-files/src/index.ts                 （P0-3：审计写裸名、去重复审计广播；P0-4：file:saved→file:written + 声明调整）
plugins/privhub-svc-audit/src/index.ts             （P0-3：query 筛选归一兼容历史 audit: 前缀）
plugins/privhub-admin-audit-panel/client/index.js  （P0-3：actionLabel 剥前缀）
plugins/privhub-svc-events/src/index.ts            （P0-4：publish 转发到 ctx.emit）
plugins/privhub-task-board/src/index.ts            （P0-6：非法列 404 / 缺参数 400）
```

**测试**
```
tests/production-smoke.mjs    （+2 幽灵行断言；import PUT）
tests/taskboard.mjs           （+1 缺目标列 400 断言）
tests/audit-reliability.mjs   （+2 审计前缀/裸名筛选断言）
```

---

## 五、声明

- **未碰真实数据**：全程只用 3190（run-all 自起）与 3192（audit-reliability 自起）；
  从未监听/访问 3180/3181；未读写仓库真实 `data/`、`data-files/`、`data/secret.key`。
- **未执行任何 git 命令**。
- **未动隔离区**：`_deprecated-review/**`、`references/engine/**`、`releases/**`、`deploy/**` 零改动
  （dashboard/reset 等归档路由未复活）。
- **未执行写接口类运维动作**（doctor/repair、store-ops、gitbackup/commit、加密迁移）。
- **未删任何测试**：所有断言保留；新增断言均按现有手写风格，未引入框架。
- **第①块修复零回退**：`roles.ts`、`attachAuthStore`、`GUARD_PATHS`、`authorizeById` 未触碰、未重写。
- **蓝绿语义**：本块无新增可写内存态，无需新增 `reload()` 登记。
