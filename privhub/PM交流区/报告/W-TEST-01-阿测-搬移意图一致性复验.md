工单：W-TEST-01
执行者：阿测
结论：成——四场景真实浏览器复验全部通过（场景1 真选冷卷 正常／场景2 强制不一致 正常阻断／场景3 默认库根就地 正常／场景4 B-06 篡改回显 正常告警），契约 B-01~B-08 逐条勾验通过，原数据 MD5 前后一致、零改动。

# W-TEST-01 阿测 · 搬移意图一致性 E2E 复验报告

> 依据：计划 `G:\program\dsh-SQL\PM交流区\计划\改进计划-文件迁移意图一致性-2026-11-30.md` W-TEST-01 节；设计稿 `ARCH-20261130-01` §3.1~§3.7；交付 `W-BE-01-阿后-搬移回显契约.md` / `W-FE-01-阿前-目标卷意图一致性.md`；飞书《子篇3-D》3.1「用户所选 == 请求参数 == 实际落盘 == 页面回显」四处一致。
> 阿测新增检测纪律（主人 2026-11-30）：① 前端按钮 + 真实调用路径，不只发 API；② 从用户角度按业务场景走（登录→管理页→选卷→搬移→看结果）；③ 按业务目标判定，不只看接口 200；④ 区分前端显示/后端返回/数据落盘三层，三者对上才算通过。
> 身份绑定：本会话为 lead 派单子智能体，按工单 §0 fallback 以「阿测」绑定（`dtm_bind` 已记，项目 dsh-SQL）。

## 1. 测试环境

| 项 | 值 |
|---|---|
| 隔离 root | `G:\program\dsh-SQL\privhub\tests\.wtest01_20261130_152654/`（`src/plugins/frontend/node_modules` 为 junction 链回代码根；data/data-files/vol-cold 为独立空目录） |
| 端口 | **3190**（隔离，非 3180/3181）。启动日志 `[store]` 三行实证三个根全指向隔离 root |
| env | `PRIVHUB_ROOT` / `PRIVHUB_DATA_ROOT` / `PRIVHUB_DATA_FILES` / `PRIVHUB_TEST_ROOT` 全指向隔离 root |
| 测试卷（卷配置只登记测试卷） | 系统库根 `V000…`（隔离 data-files，主库（系统））；冷卷 `Vf9d19e2789774223a5a55e2e2e76fb2b`「WTEST01冷卷」→ `vol-cold`（role=cold，flat 布局，字节直接落 vol-cold 根） |
| 测试数据 | `WTEST01_sample_1~4.txt`，每个 2440 B；源 MD5：`64fbe175…88c`/`9f5b8f67…7b`/`c6540fee…3a`/`b9c1d7a8…15` |
| 浏览器 | Playwright Python + chromium headless（`C:\Users\Administrator\AppData\Local\ms-playwright\chromium-1255\chrome-win64\chrome.exe`），1440×960；每场景独立 browser context，网络捕获互不污染 |
| 用户操作路径 | 登录 admin/admin123 → 管理控制台 → 系统运维 → 存储运维（超管）→ 面板 B 物理搬移选目标卷 → 开始搬移 → 本地确认框 → 看结果 |
| 脚本/证据 | `WTEST01_setup.py`（环境准备）、`WTEST01_e2e.py`（四场景）；结构化证据 `WTEST01_setup_result.json` / `WTEST01_e2e_result.json`；截图 `WTEST01_s*.png`；均存本报告同目录（结构化证据与截图已复制） |

### 原数据未动（数据安全铁律 · 证据）
对真实 `privhub\data` 与 `privhub\data-files` 逐文件取 MD5，按「路径|字节数|MD5」排序拼接后取聚合 MD5，测试前后各一次：
```
data:       COUNT=1979  AGG_MD5=4532D6A75B17D25A50C1F3AC215A4D0E  （前=后）
data-files: COUNT=535   AGG_MD5=C6BE0BEF0B3F6A08797E278B972D24BE  （前=后）
比对结果：IDENTICAL — original data untouched
```
证据文件：`WTEST01_realdata_baseline.txt` / `WTEST01_realdata_after.txt`（本报告同目录）。全程未读写/未挂载 3180/3181 真实服务，未碰 `data/secret.key`、`deploy/`、业务源码、`frontend/index.html`，未执行任何 git 操作。

## 2. 逐场景复验（四层证据）

### 场景 1 · 真选冷卷 → 三层一致 — 判定：正常 ✅
业务目标：用户在「目标卷」下拉选冷卷，请求带冷卷 id，字节真落冷卷，页面回显冷卷结论。

**① 前端操作路径**：登录 → 管理控制台 → 系统运维 → 存储运维（超管）→ 面板 B「目标卷（搬到哪里）」用 `#so-move-target` 选「WTEST01冷卷」→ 页面显示「当前选择：WTEST01冷卷」→ 点「开始搬移」→ 确认框确认。
截图：`WTEST01_s1_selected.png`、`WTEST01_s1_result.png`。

**② 真实请求**（`WTEST01_e2e_result.json` scenarios.s1_cold_consistent.request）：
```
POST /privhub/api/storeops/move
{"targetVolumeId":"Vf9d19e2789774223a5a55e2e2e76fb2b","mode":"keep","includePersonal":false,"deleteSource":false,"setDefault":false}
→ 202 {"ok":true,"started":true,"queued":8,"targetVolumeId":"Vf9d19e2789774223a5a55e2e2e76fb2b",
       "targetLabel":"WTEST01冷卷","targetRoot":"...\\vol-cold","requestedAt":1796024308818,...}
```
网络面板仅捕获 **1 个** `/storeops/move` 请求（S1 独立 context）。

**③ 页面回显**：
```
搬移完成 → WTEST01冷卷（G:\...\vol-cold）：成功 8，跳过 0，失败 0
上次搬移：成功 8，跳过 0，失败 0（共 8）
```
`move-status` 终态：`targetVolumeId=Vf9d19e…fb2b`、`requestedTargetVolumeId=Vf9d19e…fb2b`、`intentMatch=true`、`targetLabel=WTEST01冷卷`。
红色告警 `[data-role=mismatch-alert]` 计数 **0**。

**④ 数据落盘**：冷卷搬前字节文件 0 个；搬后 8 个真实字节文件（4 个源 MD5 各 ×2：`.pool` 主字节 + `.library-view` 硬链接视图保持一致），逐文件 MD5 **全部属于源 4 个 MD5 集合，且 4 个源 MD5 全部出现**（`all-after-in-source=true`、`all-source-present=true`）。
证据：`WTEST01_e2e_result.json` scenarios.s1_cold_consistent.disk（before_count=0 / after_count=8 / md5_match_source 经集合包含校验通过）。

**三层一致性**：前端显示冷卷 ⇄ 请求体冷卷 id ⇄ 冷卷磁盘真实字节 MD5 同源 ⇄ 页面回显冷卷结论，四层对得上 → **正常**。

### 场景 2 · 强制不一致（预检阻断） — 判定：正常 ✅
业务目标：DOM 注入非法目标卷 id（模拟"用户意图与可选卷分叉"），点开始搬移应在预检阶段阻断、**不发请求**、不弹确认框、红色常驻告警。

**① 前端操作路径**：进入存储运维 → 用 `page.evaluate` 给 `#so-move-target` 追加<option value=__WTEST01_WRONG_VOL__>并选中（dispatch change）→ 页面「当前选择：__WTEST01_WRONG_VOL__」→ 点「开始搬移」。
截图：`WTEST01_s2_blocked.png`（红框红字常驻告警 + toast）。

**② 真实请求**：独立 context 网络捕获 `/storeops/move` POST **0 个**（`move_requests=[]`），无任何 202/后端响应。

**③ 页面回显**：`[data-role=mismatch-alert]` 计数 **1**，文本：
```
⚠ 目标卷选择异常：所选目标卷不存在或已停用，已取消搬移，请重新选择目标卷
```
本地确认框 `.so-dialog` 计数 **0**（预检在确认框之前拦下）。

**④ 数据落盘**：无请求自然无落盘；未产生新搬移 job。

**三层一致性**：显示意图（非法卷）→ 预检拦下 → 0 请求 → 0 落盘 → 显式告警，链路自洽 → **正常（阻断生效）**。

### 场景 3 · 默认库根就地 — 判定：正常 ✅
业务目标：目标卷选默认库根，请求体发 null，202 带 warning，页面明示「未换盘」。

**① 前端操作路径**：进入存储运维 → `#so-move-target` 选「默认库根」（`__default_root__`）→ 页面「当前选择：默认库根」→ 点开始搬移 → 确认。
截图：`WTEST01_s3_selected.png`、`WTEST01_s3_inplace.png`。

**② 真实请求/响应**：
```
POST /privhub/api/storeops/move  {"targetVolumeId":null,"mode":"keep",...}
→ 202 {"ok":true,"targetVolumeId":null,"targetLabel":"默认库根（就地）",
       "targetRoot":"...\\data-files","warning":"未选择目标卷：就地搬移不换盘，文件仍落在默认库根",...}
```
`move-status` 终态：`targetVolumeId=null`、`intentMatch=true`。

**③ 页面回显**：
```
搬移完成 → 默认库根（就地，未换盘）：成功 8，跳过 0，失败 0
```
红色告警计数 **0**。

**④ 数据落盘**：字节留在隔离库根 `.pool` / `.library-view`（就地），未写冷卷（本场景不要求落冷卷）。

**三层一致性**：null 请求 ⇄ 202 warning ⇄ 页面「未换盘」文案，语义一致 → **正常**。

### 场景 4 · B-06 结果核对（拦截篡改 move-status） — 判定：正常 ✅
业务目标：模拟后端回显与用户意图分叉（所选冷卷 / 实际就地），前端必须红色常驻告警，**禁止只显示"成功 N"**。

**① 前端操作路径**：先补种 4 个新文件（`WTEST01_B06_fresh_*.txt`，因 S1 已把原 4 个搬到冷卷、keep 模式无候选），进入存储运维 → 选冷卷 → 用 Playwright `page.route('**/storeops/move-status')` 拦截并篡改响应 `targetVolumeId=null`/`intentMatch=false`/`targetLabel=默认库根（就地）`（共篡改 3 次轮询）→ 点开始搬移 → 确认 → 看结果。
截图：`WTEST01_s4_mismatch.png`。

**② 真实请求**：`POST /storeops/move` **1 个**，`targetVolumeId=冷卷 id`（正常发出）；`move-status` 被拦截篡改 3 次（前端收到的是"实际落点=默认库根"）。

**③ 页面回显**：`[data-role=mismatch-alert]` 计数 **1**，文本：
```
⚠ 搬移异常：实际落点与所选目标不符（所选 WTEST01冷卷 / 实际 默认库根（就地）），文件未搬到所选卷，请核对位置
```
`has_only_success=false` —— 页面虽仍有底部「上次搬移：成功 16…」的历史统计条，但**完成态结论不是"成功 N"**，而是红色常驻告警，符合 B-06「禁止只显示成功 N」判据。

**④ 数据落盘**：本场景聚焦回显核对（篡改的是响应不改真实落盘），实际字节仍按前端请求落冷卷；核查点在于前端"不把分叉讲成成功"。

**三层一致性**：用户所选冷卷 ⇄ 请求冷卷 id ⇄ 后端回显被篡改为"实际就地" ⇄ 前端红色告警（非成功结论），核对生效 → **正常**。

## 3. 契约 B-01~B-08 逐条勾验

| 编号 | 需求 | 结果 | 证据 |
|---|---|---|---|
| B-01 | 哨兵清除、占位 option 改 SO_DEFAULT、volumesAll 仅 enabled 卷 | ✅ | 静态层：`grep SO_DEFAULT_SENTINEL` 前端源码 **0 处**；`node --check index.js` EXIT=0；S2 注入非法卷即被预检拦下说明卷白名单生效（`:value=SO_DEFAULT` + volumesAll 单一真源） |
| B-02 | 控件独立标识 + 同源回显 | ✅ | 静态层：`id="so-move-target"`/`data-role="move-target"`/`id="so-scan-volume"` 齐全；S1 真实 `#so-move-target` 选中冷卷后页面「当前选择：WTEST01冷卷」与请求 id 同源 |
| B-03 | 提交前一致性预检，阻断不发请求 + 告警 | ✅ | 场景 2：0 个 `/storeops/move` 请求、0 个确认框、红色常驻告警 1 个 |
| B-04 | 202 增 targetLabel/targetRoot/requestedAt，null 增 warning | ✅ | 场景 1 202 含 `targetLabel=WTEST01冷卷`/`targetRoot=…vol-cold`/`requestedAt`；场景 3 202 含 `warning` 含「就地搬移不换盘」 |
| B-05 | move-status 增 requestedTargetVolumeId/intentMatch/targetLabel/targetRoot | ✅ | 场景 1 终态 status 四字段齐全：`requestedTargetVolumeId=冷卷id`、`intentMatch=true`、`targetLabel/targetRoot` 正确 |
| B-06 | 结果核对：不一致红色告警、禁止只显示成功 N | ✅ | 场景 4：篡改 `intentMatch=false`/`targetVolumeId=null` 后红色常驻告警 1 个，`has_only_success=false` |
| B-07 | 回显字段名一致（前后端逐字） | ✅ | 本单全程浏览器实测消费 `targetVolumeId`/`intentMatch`/`targetLabel`/`targetRoot` 均与 W-BE-01 冻结清单逐字一致；字段名无漂移（字段名清单见 W-BE-01 交付 §末） |
| B-08 | 兼容层零回归：null/''/缺省对直调方有效 | ✅ | 场景 3 前端发 null → 202 started=true 正常（未 400）；后端 W-BE-01 场景 C/D 实证缺省/非法卷语义；本单未改任何源码/tests，兼容层不变 |

### 静态层汇总
```
SO_DEFAULT_SENTINEL 出现次数      : 0
#so-move-target / data-role        : 存在
#so-scan-volume / data-role        : 存在
[data-role=mismatch-alert] 模板    : 存在
node --check plugins/.../index.js : EXIT=0
浏览器 pageerror / console error   : 0（WTEST01_e2e_result.json errors=[]）
```

## 4. 发现的异常清单

**无功能性异常。** 四场景按业务目标判定均达成，契约 B-01~B-08 全通过。

## 5. 我判不了的

1. **真实冷卷物理挂载差异**：本单用隔离 root 下 `vol-cold` 目录模拟冷卷（flat 布局），验证了"选冷卷→请求带冷卷 id→字节真实落该目录→页面回显"四层一致；真实 NAS/异地盘的挂载、跨盘写入性能、RO 卷失败分支未覆盖（沿用阿前/阿后交付"我判不了的"口径）。
2. **中文 label 编码**：终端 GBK 控制台把中文显示为 `WTEST01???`，但 DOM value / 截图 / JSON（UTF-8）中中文正常，id 比对不受影响；不同 locale 下的显示稳定性未在更多环境复验。
3. **蓝绿激活态**：`mvIntentTarget` 为前端内存态（刷新即清空）、`requestedTargetVolumeId` 为后端 run 内存态（未纳入 main.ts reload）；搬到一半刷新页面/切活动槽的核对口径沿用既有语义，未单独测。
4. **`move-status` 外部严格 schema 消费者**：本单用真实浏览器验证前端消费字段，未穷举仓库外是否有脚本对全量字段做严格 schema 校验（W-BE-01 §我判不了的#3 同口径）。
5. **截图顶部 toast**：场景 2/4 截图顶部的 toast 是全局 toast 容器的最近一条 error（预检告警），与页面红色常驻面板是两处独立 UI，不影响结论判定；仅作说明。

## 6. 清理确认

- 已停止隔离服务（3190，job `pwsh-695e520cc9dd4d0d`，先前的 `pwsh-e9cf2d1e6bcf45c5` 亦已停止）。
- 已删除整个测试 root `G:\program\dsh-SQL\privhub\tests\.wtest01_20261130_152654/`（含 data、data-files、vol-cold、config/volumes.json 明文卷映射、fixtures、WTEST01_*.py 脚本、WTEST01_server.log、junction 链接）——测试卷配置与测试卷目录、测试脚本全部清除，无残留。
- 已通过 `job_kill` 终止后台服务；端口 3190 已释放。
- **保留**：本报告与同目录证据文件 `WTEST01_s*.png`（6 张截图）、`WTEST01_setup_result.json`、`WTEST01_e2e_result.json`、`WTEST01_server.log`、`WTEST01_realdata_baseline.txt`、`WTEST01_realdata_after.txt`（交付物）。
- 原数据复核：data 1979/1979、data-files 535/535 文件 MD5 前后聚合值一致（见第 1 节证据）。**未执行任何 git 操作。**
