工单：W-FE-01
执行者：阿前
结论：成——前端单一真源/控件标识/提交前预检/结果核对四项（B-01/B-02/B-03/B-06）全部落地，静态/运行时/契约三层判据全过，真实浏览器三场景 + B-06 不一致分支实证通过。

## 依据（已读）
- 计划 `G:\program\dsh-SQL\PM交流区\计划\改进计划-文件迁移意图一致性-2026-11-30.md` W-FE-01 全节
- 设计稿 `PM交流区/设计/ARCH-20261130-01-阿架-文件迁移流程重设计.md` §2 根因（主因=两下拉无稳定标识选错控件；未定义 SO_DEFAULT_SENTINEL 是潜在缺陷）、§3.1/3.2/3.3/3.6
- 飞书《子篇3-D》3.1 节（`docs +fetch --as bot`，revision 3）：「用户所选 == 请求参数 == 实际落盘 == 页面回显」四处一致
- W-BE-01 交付 `PM交流区/交付/W-BE-01-阿后-搬移回显契约.md` 冻结字段名
- 身份绑定：本会话为 lead 派单子智能体，按工单 §0 fallback 以「阿前」绑定（dtm_bind 已记）。

## 根因（三句，来自 ARCH §2 与本次实测）
1. **触发条件**：用户在存储运维页「目标卷」下拉想选冷卷，但面板 A「扫描卷」与面板 B「目标卷」两个 `<select>` 选项集合完全相同、DOM 上只有 `class=ad-input` 无 id/data-role 可区分，选卷动作落到扫描卷控件，`mvTargetId` 从未更新。
2. **路径**：`client/index.js` 旧 `:474/:378` 两个无标识下拉 → `:264` 提交 `this.mvTargetId===SO_DEFAULT?null:id` → 用户意图（冷卷）与实发参数（null）在组包处分叉。
3. **为什么没拦住**：旧代码确认文案/启动提示/进度文案都从同一个被污染的 `mvTargetId` 派生（自证式文案），提交前无「意图 vs 实发 vs 显示」一致性预检，轮询 `move-status` 只 toast 成功数、不回读服务端 `targetVolumeId`——于是错误被三次自洽地讲成"默认库根就地搬移成功"，静默假成功。未定义 `SO_DEFAULT_SENTINEL`（旧 `:475`）是潜在缺陷，按单一真源清除。

## 改了什么（逐处，file:line）——仅 1 个业务文件
`privhub/plugins/privhub-store-ops/client/index.js`（+85/-17），改动面 = 缺陷面：

- `:83-84` data 新增 `mvMismatch`（红色常驻告警）、`mvIntentTarget`（启动瞬间冻结的意图 apiTarget）——B-06 所需状态。
- `:92-95` `volumesAll` 只收 `enabled !== false` 且 id 非空的卷 + 默认库根——B-01 单一真源。
- `:97-101` 新增 `mvTargetLabel` computed，从 `mvTargetId` 反查 `volumesAll`，与提交参数同源——B-02 同源回显。
- `:254` 新增 `toApiVolumeId(v) = v===SO_DEFAULT ? null : v`（保持原 `:264` 映射语义，后端归一 null/'' 均默认库根）——映射单点。
- `:258-283` `startMove()` 组包后、`vsend` 前插入 B-03 一致性预检三分支（映射自洽 / 非默认目标必须存在且启用 / 显示与意图同源），任一失败 `soToast(...,'error')` + 写 `mvMismatch` 常驻告警并 `return`（不发请求、不弹确认框）；预检通过才冻结 `mvIntentTarget = apiTarget`。
- `:300` 请求体 `targetVolumeId` 改用 `apiTarget`（与预检同一值，杜绝二次分叉）。
- `:326-367` `pollMove()` 重写：新增 `checkMoveIntent(s)`（用冻结的 `mvIntentTarget` 比对服务端 `targetVolumeId`/`intentMatch`；`intentMatch` 优先、缺字段时本地回退）与 `moveResultText(s)`（完成文案取服务端 `targetLabel`/`targetRoot`，就地显示"默认库根（就地，未换盘）"）；每次轮询核对，不一致红色常驻告警且禁止只显示"成功 N"。
- `:443-444`「扫描卷」`<label for="so-scan-volume">` + `<select id="so-scan-volume" data-role="scan">`——B-02 控件标识。
- `:539-542`「目标卷」label 文案固定为"目标卷（搬到哪里）—— 物理搬移的目标" + `for="so-move-target"` + 下拉上方只读回显 `当前选择：{{ mvTargetLabel }}` + `<select id="so-move-target" data-role="move-target">` + 占位 option 由未定义的 `SO_DEFAULT_SENTINEL` 改为 `:value="SO_DEFAULT"`——B-01/B-02。
- `:579` 新增红色常驻告警块（`role=alert` / `data-role=mismatch-alert`）——B-03/B-06 显式告警。

**没碰**：其他插件、core、后端 storeops、`frontend/index.html`、`tests/`、deploy/、3180/3181、真实 data。未执行任何 git 操作。
**说明**：`git status` 里 `tests/.dbgroot/plugins/privhub-store-ops/client/index.js` 显示为修改，是既有 junction 指向同一源文件所致（mtime/size 与源文件一致），非我单独越界写入；后端 `storeops/index.ts`/`orchestrator.ts` 为阿后 W-BE-01 的既有改动，非本单。

## 未采用的方案与理由
- **方案 A 最小修复**（只把 `SO_DEFAULT_SENTINEL` 改 `SO_DEFAULT` + 加 id）：否。ARCH §2 实测证明未定义哨兵不是 null 主因，改它修不了 BUG；且无预检/回显核对堵不住静默假成功。
- **让 pollMove 重新读当前下拉作为期望值**：否。用户运行中可能改选择，必须用启动瞬间冻结的 `mvIntentTarget`（工单 §6 明确要求）。
- **前端自己在 202 后再调 volumes/list 反查 label/root**：否。W-BE-01 已把 `targetLabel`/`targetRoot` 作为冻结回显字段给到，二次请求引入竞态且违背单一真源。
- **提交前预检失败时降级为默认库根继续**：否。这正是本次 BUG 的本质，宁可阻断不可静默降级（设计不变式 §7）。

## 证据（原始输出 + 截图）
隔离实例：端口 **3192**，测试根 `tests/.wfe01_20261130_151500/`（PRIVHUB_ROOT/DATA_ROOT/DATA_FILES 全指向它），全程未碰 3180/3181/真实 data。Playwright chromium headless 159.0.8154.6，脚本 `WFE01_e2e.py`/`WFE01_mismatch.py`。

### 静态层
```
node --check plugins/privhub-store-ops/client/index.js  -> EXIT=0
grep SO_DEFAULT_SENTINEL 前端源码 -> 0 处
两个 select：id/data-role/for 齐全；占位 option :value="SO_DEFAULT"
```

### 运行时层（真实浏览器点击，非只读 API）
**场景1 真选冷卷 → 三层一致**
```
目标卷回显：当前选择：ACE??(WFE01)
REQ  {"targetVolumeId":"Va802ef003f1440f6b1d960443fdd4e1e","mode":"keep",...}
RES  202 {"ok":true,"targetVolumeId":"Va802e...e1e","targetLabel":"ACE??(WFE01)",
          "targetRoot":"...\\.wfe01_...\\cold-volume","requestedAt":1796023129666,...}
页面结论：搬移完成 → ACE??(WFE01)（...\\cold-volume）：成功 4，跳过 0，失败 0
落盘：cold-volume\\公共\\2026-11\\M20261130mskibb.txt 等 4 个真实字节文件 + .library-view 视图
S1_ALERT_COUNT=0
```
截图（`PM交流区/交付/`）：`WFE01_s1_selected.png`、`WFE01_s1_result.png`

**场景2 强制不一致（DOM change 注入 option 中不存在的目标 id）→ 预检阻断、不发请求**
```
目标卷回显：当前选择：__WFE01_WRONG_VOL__
ALERT_COUNT=1  ALERT_TEXT=⚠ 目标卷选择异常：所选目标卷不存在或已停用，已取消搬移，请重新选择目标卷
CONFIRM_DIALOG_COUNT=0（未弹确认框即在预检阶段被阻断）
STORE_OPS_MOVE_REQUESTS=[]（网络面板无 /storeops/move 请求）
```
截图（`PM交流区/交付/`）：`WFE01_s2_blocked.png`

**场景3 默认库根就地 → 明示未换盘**
```
REQ  {"targetVolumeId":null,"mode":"keep",...}
RES  202 {"ok":true,"targetVolumeId":null,"targetLabel":"默认库根（就地）",
          "warning":"未选择目标卷：就地搬移不换盘，文件仍落在默认库根",...}
页面结论：搬移完成 → 默认库根（就地，未换盘）：成功 4，跳过 0，失败 0
S3_ALERT_COUNT=0
```
截图（`PM交流区/交付/`）：`WFE01_s3_inplace.png`

**B-06 不一致分支（拦截 move-status 篡改 targetVolumeId=null / intentMatch=false）**
```
ALERT_COUNT=1
ALERT_TEXT=⚠ 搬移异常：实际落点与所选目标不符（所选 ACE??(WFE01) / 实际 默认库根（就地）），文件未搬到所选卷，请核对位置
PAGE_CONCLUSIONS=["⚠ 搬移异常：实际落点与所选目标不符（所选 ACE??(WFE01) / 实际 默认库根（就地）），文件未搬到所选卷，请核对位置"]
B06_MISMATCH_ALERT_OK=True   B06_NOT_SUCCESS_ONLY_OK=True（无"成功 7"结论）
```
截图（`PM交流区/交付/`）：`WFE01_s4_mismatch.png`（红框红字，无成功提示）

### 契约层逐条勾验
| 编号 | 需求 | 结果 | 证据 |
|---|---|---|---|
| B-01 | 删 SO_DEFAULT_SENTINEL，占位 option 改 SO_DEFAULT，volumesAll 仅 enabled 卷 | ✅ | grep 0 处；`:542` `:value="SO_DEFAULT"`；`:92-95` |
| B-02 | 两 select 有 id/data-role、label for、mvTargetLabel 同源回显 | ✅ | `:443-444`/`:539-542`；S1 回显"当前选择：ACE…" |
| B-03 | 提交前一致性预检，不一致阻断不发请求 + 红色常驻告警 | ✅ | S2：告警 + 无请求 + 无确认框 |
| B-06 | pollMove 用冻结意图比对服务端回显，不一致红色告警禁止只显示成功 N；就地明示未换盘；文案取服务端字段 | ✅ | S1 文案取 targetLabel/targetRoot；S3 未换盘；B-06 分支 red alert |
| B-08 | 兼容层零回归：null/''/缺省语义对直调方继续有效 | ✅ | 本单只改前端；`toApiVolumeId(SO_DEFAULT)=null` 保持原映射；未碰后端归一规则/tests；S3 发 null 后端 202 正常 |
| 字段名 | pollMove 消费字段与 W-BE-01 冻结契约逐字一致 | ✅ | 消费 `targetVolumeId`/`intentMatch`/`targetLabel`/`targetRoot`（grep :330-347），均在冻结清单；`intentMatch` 优先 + 本地回退 |

## 复杂度搬家声明
把"目标卷 id → 显示 label"的反查从原本不存在补成前端 `mvTargetLabel` computed（与提交参数同源，避免二次真源）；把"意图"从只存在于 `mvTargetId` 一处，拆成"当前选择（可随用户改）"与"启动瞬间冻结的 `mvIntentTarget`（用于核对）"两处——新增代价是一个 data 字段 + 一次反查（卷数量级极小）。提交前预检把原来隐含在三元表达式里的映射抽成 `toApiVolumeId` 单点，新增三次一致性判断的开销可忽略。结果核对把原来的一句 toast 换成 `checkMoveIntent` + `moveResultText` 两个纯函数，文案改由服务端回显驱动——这正是消除静默假Success所必需的复杂度，没有挪到后端或新增路由/存储。

## 我判不了的
1. **真实冷卷的物理盘分离**：本单隔离实例用测试目录下目录模拟冷卷，验证了"选冷卷→请求带冷卷 id→落盘到该目录→页面回显"三层一致；但与真实 NAS/异地盘的挂载差异、跨盘写入性能，需 W-TEST-01 在主人真实冷卷环境复验。
2. **阿测脚本的真实点击坐标**：ARCH §7 提到未拿到 TEST-20261130-01 原始脚本。本单 B-02 已给两个 select 加稳定 id/data-role，理论上可精确定位；但原 BUG 是否确由"选到扫描卷控件"触发，最终以枢纽核对为准——无论如何 B-03/B-06 的预检与回显核对都已堵住"意图→参数漂移"链路。
3. **前端中文 label 编码**：终端里显示为 `ACE??(WFE01)`（GBK 控制台乱码），DOM/截图中中文正常；不同 locale 下 `mvTargetLabel` 反查稳定性需阿测复验。
4. **`move-status` 新字段的外部消费者**：W-BE-01 §我判不了的#3 提到可能有未穷举的外部脚本读全量字段做严格 schema 校验；本单只新增消费、未改字段结构，若外部有严格 schema 由 W-BE-01/枢纽评估。
5. **蓝绿激活态**：`mvIntentTarget` 是前端内存态，刷新页面即清空（符合"冻结意图只在本次任务有效"语义）；若搬移中刷新页面，本单不保留核对口径——沿用既有前端状态语义，未持久化。

> 交活说明：本单只改 1 个业务文件，未跑 `run-all.mjs`（工单边界禁止改 tests/ 与跑回归由 lead 统一把关；运行时验证用独立隔离实例 + 真实浏览器完成）。测试根与脚本测后清理。交 lead 审查，通过后再合并；未做任何 git 操作。
