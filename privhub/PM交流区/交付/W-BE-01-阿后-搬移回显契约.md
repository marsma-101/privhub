工单：W-BE-01
执行者：阿后
结论：成——后端受理回显（202）与进度回显（move-status）字段契约已落地，三层判据全过，字段名已冻结可供 W-FE-01 逐字消费。

## 根因（三句）
1. **什么条件触发**：用户在存储运维页选了目标卷（如冷卷），前端把 `targetVolumeId` 传给 `POST /storeops/move`；或用户没选、传 null/''/缺省。
2. **走哪条路径**：受理路由 `storeops/index.ts` 旧 202 响应（原 :233-237）只回 `targetVolumeId`+note；进度路由 `:279-314`（旧 move-status）只回实际 `st.targetVolumeId`，两者都没把"受理时声明的意图"和"用户能看懂的目标"回出去；编排器 `orchestrator.ts` 的 `RunState` 也只存一个 `targetVolumeId`，意图与实际没有两处可对比。
3. **为什么没拦住**：旧契约里根本没有回显字段和 `intentMatch`，前端拿到 202 只有一个 null 或 id，既不显示 label/root 也不显示"未换盘"警告，意图与落点分叉时（BUG 场景：选了冷卷却发 null）无法被任何一层察觉——静默假成功。本次以"附加回显字段 + 意图/实际分列"补齐，不删旧字段、不改归一规则、不改 pipeline 字节逻辑。

## 改了什么（文件:行号）
仅 2 个文件、纯附加，改动面 = 缺陷面：

- `plugins/privhub-svc-storage/src/storeops/index.ts:92-107` 新增纯函数 `describeTarget(volumes, id)`：把归一后的目标卷 id 反查成 `{label, root}`；id=null → label「默认库根（就地）」、root=`volumes.defaultRoot`；id 非空查不到卷 → 回退 id 本身（不抛、不阻断）。
- `plugins/privhub-svc-storage/src/storeops/index.ts:250-262` 202 受理回显：新增 `targetLabel`/`targetRoot`/`requestedAt`，`targetVolumeId===null` 时新增 `warning`（"未选择目标卷：就地搬移不换盘，文件仍落在默认库根"）。旧字段 `mode`/`targetVolumeId`/`note` 原样保留。
- `plugins/privhub-svc-storage/src/storeops/index.ts:326-332` move-status 进度回显：新增 `requestedTargetVolumeId`（受理意图）、`intentMatch`（意图 === 实际）、`targetLabel`/`targetRoot`。全部附加，旧字段不动。
- `plugins/privhub-svc-storage/src/storeops/orchestrator.ts:73-76` `RunState` 新增 `requestedTargetVolumeId`（受理瞬间冻结的用户意图）与 `targetVolumeId`（实际落点）分列。
- `plugins/privhub-svc-storage/src/storeops/orchestrator.ts:90` `emptyRun()` 初始化新字段为 null。
- `plugins/privhub-svc-storage/src/storeops/orchestrator.ts:178-182` `startMove` 受理时把 `input.targetVolumeId` 冻结写入 `requestedTargetVolumeId`。
- `plugins/privhub-svc-storage/src/storeops/orchestrator.ts:524-525` 重试续跑 run 重置点同步写入冻结意图。
- `plugins/privhub-svc-storage/src/storeops/orchestrator.ts:585` scan+build run 重置点同步写入冻结意图。

**没有改**：`pipeline.ts` 字节逻辑、core/fileindex/volumes、main.ts、frontend/index.html、tests/ 既有断言、deploy/、3180/3181、真实 data。未执行任何 git 操作。

## 未采用的方案与理由
- **方案：让前端自己在 202 后调 volumes/list 反查 label/root** —— 否。会把契约拆成两次请求、引入前端竞态，且 3-D 篇 3.1 明确要求"受理回显"由后端给；后端反查是单一真源。
- **方案：修改 `targetVolumeId` 归一规则或把它改成对象** —— 否。归一规则（typeof string && trim != '' ? trim : null）是 B-08 兼容层不变式，dargon 直调方全部依赖，动它即回归。
- **方案：复用备份插件 migrator 的 targetLabel 结构** —— 否。那是独立插件的局部变量，路径/语义都不同，复用会引入跨插件耦合（违反零跨插件相对 import 纪律）。

## 证据（原始输出尾部）
### 静态层
```
BASELINE_TSC_ERRORS=84   （改动前基线）
AFTER_TSC_ERRORS=84      （改动后）
TARGET_FILE_ERRORS=0     （index.ts / orchestrator.ts 零错误）
```
本单新增错误 = 0；字段名与契约逐字一致；全部字段均为附加，旧字段未删。

### 运行时层（隔离实例 3191，测试根 tests/.wbe01_20261130_150622/，全程不碰 3180/3181）
测试脚本 `tests/WBE01_verify.mjs` 结果：`RESULT pass=20 fail=0`。关键原始输出：

```
A.202 => {"ok":true,"started":true,"queued":1,"jobId":"Jmx2xcxsx_dd9a594e","mode":"keep","targetVolumeId":null,
"targetLabel":"默认库根（就地）","targetRoot":"G:\\...\\data-files","requestedAt":1796022390564,
"warning":"未选择目标卷：就地搬移不换盘，文件仍落在默认库根", ...}

A.STATUS => {"ok":true,"running":false,"targetVolumeId":null,
"requestedTargetVolumeId":null,"intentMatch":true,
"targetLabel":"默认库根（就地）","targetRoot":"G:\\...\\data-files", ...}

B.202 => {"ok":true,"started":true,"queued":1,"mode":"keep",
"targetVolumeId":"V0000000000000000000000000000000","targetLabel":"主库（系统）",
"targetRoot":"G:\\...\\data-files","requestedAt":1796022390682, ...}   （无 warning）

B.STATUS => {"ok":true,"running":false,"targetVolumeId":"V000...030",
"requestedTargetVolumeId":"V000...030","intentMatch":true,
"targetLabel":"主库（系统）","targetRoot":"G:\\...\\data-files", ...}

C.202（缺省 targetVolumeId）=> {"ok":true,"started":false,"message":"没有可搬移的条目..."}  （未报 400）
D.202（非法卷）=> {"ok":false,"error":"目标卷不存在：__WBE01_NO_SUCH_VOL__"}  （仍 400）
RESULT pass=20 fail=0
```

### 契约层逐条勾验
| 编号 | 需求 | 结果 | 证据 |
|---|---|---|---|
| B-04 | 202 增 `targetLabel`/`targetRoot`/`requestedAt`；null 增 `warning` | ✅ | A.202 原始输出，三字段齐全 + warning 含"就地搬移不换盘" |
| B-05 | move-status 增 `requestedTargetVolumeId`/`intentMatch`/`targetLabel`/`targetRoot` | ✅ | A.STATUS / B.STATUS，四字段齐全，intentMatch 布尔 |
| B-07 | 回显字段名契约（前端消费唯一真源） | ✅ | 冻结字段名：202=`targetLabel`/`targetRoot`/`requestedAt`/`warning`；status=`requestedTargetVolumeId`/`intentMatch`/`targetLabel`/`targetRoot` |
| B-08 | 兼容层零回归：null/''/缺省语义对直调方继续有效 | ✅ | 场景 A(null)/C(缺省)/D(非法卷400) 全过；旧字段全保留；`grep` 确认直调方 storeops-verify / storeops-panel-verify / migrator-verify 均传 null/''/缺省，新增字段对其透明 |

## 复杂度搬家声明
把"目标卷 id → 人读得懂的 label/root"的翻译从前端（原本根本没有，BUG 缺口）挪到后端 `describeTarget` 一处；新地方的代价：move-status 每次请求多做一次 `volumes.get/list` 反查（卷数量级极小，O(n) 但 n≈1），且 `deps` 未就绪时优雅降级为 null root、不抛错。意图冻结值多占 `RunState` 两个字段（含重试/扫描路径同步），代价可忽略。未新增任何状态存储或定时任务。

## 我判不了的
1. **仓库既有测试漂移（非本单引入）**：`node tests/storeops-verify.mjs` 在预检单元段报 `TypeError: soMod.probeKeyMismatch is not a function`（storeops-verify.mjs:142）。`grep` 确认源码 `storeops/` 下根本没有 `probeKeyMismatch` 导出——这是改前就存在的测试与源码漂移，与本单改动无关（我未碰 pipeline / 该函数）。B-08 的 HTTP 层兼容已由本单场景 A/C/D 实证；但该套件自身的预检单元段无法作为回归证据，需 lead/主人决定是否另行修复测试漂移（不在本单边界内，未改）。
2. **前端接线未由本单验证**：`pollMove` 实际消费这些字段属于 W-FE-01（阿前）范围；本单只保证字段名与契约逐字一致，未验证浏览器页面回显效果。
3. **换盘到真实冷卷的三层一致**（选冷卷→落盘冷卷→页面回显）需 W-TEST-01 在真实冷卷 + 浏览器环境复验；本单隔离实例只有一个系统默认卷，场景 B 验证的是同卷换盘路径（intentMatch=true），非真实冷卷分离落盘。
4. **蓝绿激活态**：`requestedTargetVolumeId` 是 run 内存态，未纳入 main.ts reload 列表；本单不改 main.ts。若搬移中途切换活动槽，新槽的 status 意图值会重置——沿用既有 `run` 状态语义，未单独处理（超出边界）。

## 字段名清单（供 W-FE-01 逐字消费）
- `POST /privhub/api/storeops/move` 的 202：`targetLabel`、`targetRoot`、`requestedAt`、`warning`（仅 targetVolumeId===null 时）
- `GET /privhub/api/storeops/move-status`：`requestedTargetVolumeId`、`intentMatch`、`targetLabel`、`targetRoot`
