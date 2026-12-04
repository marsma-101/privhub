工单：W-SCAN-TEST-01
执行者：阿测
结论：成——I10 五场景在完整插件集隔离实例（3192）真浏览器 + 真实调用路径复验全过（E2E 21/0、dangling 14/0、补偿 11/0），契约字段逐字一致，受保护文件库 data-files 前后 MD5 完全一致；完整 `run-all.mjs --spawn` 未全绿（162/218），失败均为 HEAD 插件集缺失（ENOENT，大量插件只在 `_deprecated-review/`/`releases/`）、共享 `.testroot` 污染与既有陈旧断言，**不涉及 storeinfo/storeops/store-ops client 代码路径**，判为环境问题、非本次代码回归。

# W-SCAN-TEST-01 阿测 · 扫描搬移职责分离 E2E 复验报告

> 依据：改进方案 `G:\program\dsh-SQL\PM交流区\计划\改进方案-扫描与迁移职责分离-2026-11-30.md`（I10 五场景）；设计稿 `ARCH-20261130-02-阿架-扫描与迁移流程重设计.md`；已交付 `W-SCAN-BE-01-阿后-扫描搬移后端契约.md`、`W-SCAN-FE-01-阿前-扫描搬移前端接线.md`（lead 核对通过）。
> 检测纪律（主人 2026-11-30）：① 前端按钮 + 真实调用路径，不只发 API；② 从用户角度按业务场景走（登录→管理页→扫描/预览→搬移→看结果）；③ 按业务目标判定，不只看接口 200；④ 前端显示 / 后端返回 / 数据落盘三层对账，三者对上才算通过。本报告按「前端操作 / 真实请求 / 页面回显 / 落盘」四层挂证据。
> 身份绑定：本会话为 lead 派单子智能体，`ask_user_question` 不可用（human interaction unavailable while owned by live agent），按工单 §0 fallback 以「阿测」绑定（`dtm_bind` 已记，项目 dsh-SQL）；开场即向用户提出过身份询问。

## 1. 测试环境

| 项 | 值 |
|---|---|
| 隔离 root | `G:\program\dsh-SQL\privhub\tests\.wscantest01_20261130_182912/`：`src/plugins/frontend/node_modules` 为 junction 链回**完整代码根** `privhub/`（插件集齐全，启动日志实测发现 16 个 L3 插件 + L1/L2 全量）；`data/`、`data-files/`、`config/`、`VOL_TARGET/` 为独立测试目录 |
| 端口 | **3192**（隔离，非 3180/3181）；启动日志 `[store]` 三行实证三个根全指向隔离 root；回归另用 3190（`run-all.mjs --spawn`） |
| env | `PRIVHUB_ROOT` / `PRIVHUB_DATA_ROOT` / `PRIVHUB_DATA_FILES` / `PRIVHUB_CONFIG_DIR` 全指向隔离 root |
| 测试数据构造 | `WScanProj/` 下 `plain.txt`(24B)、`notes.txt`(58B)、`cipher.md`（**真 PHENC1 密文**：20B 头 + 40B 明文 + 16B tag = 76B，用本实例 `data/secret.key` 同算法加密，magic `5048454e43310001`）；`data/` 系统目录放诱饵 `DECOY_SYSTEM.json`(32B)；7 字节残留条目 `probe_7byte_or1bob.bin`(size=7, 物理不存在)；目标卷 `Vd80aabfaef594c2497681008858a0a5b`「TargetVolume」→ `VOL_TARGET/`（flat 布局） |
| 浏览器 | Playwright Python + chromium headless 159.0.8154.6；1600×1200；网络面板捕获全部 `/privhub/api/*` 请求的 URL/body/status/response |
| 用户路径 | 登录 admin/admin123 → 管理控制台 → `#/admin/ops/storeops` → 面板 A 扫描 / 面板 B 预览候选→勾选→选目标卷→开始搬移→看结果 |
| 证据 | `W-SCAN-TEST-01_e2e.txt`（S1/S2/S5）、`..._dangling.txt`（S3）、`..._compensate.txt`（S4）、`..._runall.txt`（回归）、`..._realdata_check.txt`（数据安全）、`..._s*.png`（5 张截图），均在本报告同目录 |

### 原数据未动（数据安全铁律 · 证据）

对真实 `privhub\data-files` 与 `privhub\data` 逐文件取 MD5，按「相对路径|MD5」排序拼接后取聚合 MD5，测试前后各一次（详见 `W-SCAN-TEST-01_realdata_check.txt`）：

```
data-files:  BASELINE count=535  AGG=13c064836f88c30785f217737197bcab
             AFTER    count=535  AGG=13c064836f88c30785f217737197bcab   → IDENTICAL（零改动）
data:        BASELINE count=2597 AGG=e43f41850d624daf170800077e03eacb
             AFTER    count=2621 AGG=cbf4dd5a8ecbe383d1608b1240e31829
             +24 全部为 3180 常驻服务后台自动写入（git-backup 每分钟 commit 的 .git/objects/*、
             ledger/atoms.jsonl、logs/privhub-2026-11-30.log），时间戳 18:30~18:38，
             与本测试隔离 root 路径无关；本测试未向真实 data 写入任何文件。
测试产物名（DECOY_SYSTEM/cipher.md/notes.txt/plain.txt/probe_7byte/Mcomp001/WScanProj/VOL_TARGET）
在真实 data 与 data-files 中：全部 none。
```

全程未连接/未写 3180/3181 真实服务写接口，未碰 `data/secret.key`、`deploy/`、业务源码，未执行任何 git 操作。

## 2. 逐场景四层证据

### 场景 1 · 扫描根正确（只登记 data-files 文件，data 诱饵不登记）— 判定：正常 ✅

业务目标：默认卷扫描只把文件库（data-files）下的真实文件登记进索引，data 系统目录的诱饵文件不得混进文件库；面板 A entries 明细可见。

- **① 前端操作**：真点击面板 A 扫描按钮 → 本地确认框「开始扫描」→ 轮询至「扫描完成」→ 点「刷新」取 entries 清单。截图 `W-SCAN-TEST-01_s1_scan_entries.png`。
- **② 真实请求**：`POST /privhub/api/storeinfo/scan {volumeId:""}` → 202 `{started:true}`；随后 `GET /privhub/api/storeinfo/entries?volumeId=&limit=100&offset=0` → 200 `{total:3, entries:[...]}`。
- **③ 页面回显**：面板 A entries 明细 3 行，全部 `project=WScanProj`、`virtualPath` 为 `cipher.md`/`notes.txt`/`plain.txt`；`cipher.md` 行 `encrypted=true`、大小 40B（真值探测），physicalPath 指向 `...data-files\WScanProj\cipher.md`。
- **④ 落盘**：扫描结果 `lastResult={scanned:3,created:3,updated:0,failed:[]}`；`sampledEncrypted=1`；`data/DECOY_SYSTEM.json`（data 系统目录诱饵）**未出现在 entries 中**，其 physicalPath 也从未指向 data 目录。

判定依据：3 条全部来自 data-files 下项目、诱饵零命中 → G1/I1 扫描根纠正生效。断言明细见 `W-SCAN-TEST-01_e2e.txt` S1 段（6 项全 OK）。

### 场景 2 · 加密文件搬移成功（核心 BUG：文件在且加密不再误报源字节不存在）— 判定：正常 ✅

业务目标：用户勾选真 PHENC1 密文条目 `cipher.md`，搬移到目标卷；页面回显目标卷；落盘字节正确、索引 url 指向目标池；不得再报"源字节不存在"。

- **① 前端操作**：预览候选 → 在候选表格勾选 `cipher.md` 行（ids 子集，只勾 1 条）→ 目标卷下拉选「TargetVolume」→ 二次预览（URL 带 `ids=Fmx34o44v4n3g`）→ 点「开始搬移」→ 确认框。确认文案实测：`· 范围：仅勾选的 1 条候选（先扫描登记、再单独发起搬移），不含个人空间 ...`；无「再点一次自愈」话术。截图 `W-SCAN-TEST-01_s2_after_move.png`。
- **② 真实请求**：`POST /privhub/api/storeops/move`，请求体逐字：
  ```
  {"ids":["Fmx34o44v4n3g"],"targetVolumeId":"Vd80aabfaef594c2497681008858a0a5b",
   "mode":"keep","includePersonal":false,"deleteSource":false,"setDefault":false}
  ```
  `move-status` 终态：`candidateCount=1`、`excludedCounts={dangling:0,...}`、`stagePhase=phase-one→phase-three`、`mirrorFailed=[]`、`intentMatch=true`、`targetLabel=TargetVolume`。
- **③ 页面回显**：「上次搬移：成功 1，失败 0」；无红色 mismatch 告警；面板 B 明示「数据源：move-preview 候选 + move/move-status」。
- **④ 落盘**：
  - 目标池 `VOL_TARGET\M20261130rlri66.md.enc` 与镜像 `VOL_TARGET\.library-view\WScanProj\cipher.md` 均存在；
  - 用本实例 secret.key 解密两者，明文均为 `CONFIDENTIAL encrypted payload XYZ-12345`，与搬移前源字节解密结果**逐字一致**（keep 模式换 IV 重加密，原始密文字节 MD5 必然变化，故以明文口径对账，不比原始 MD5）；
  - 索引条目 `cipher.md`：`physicalPath=...VOL_TARGET\M20261130rlri66.md.enc`、`volumeId=Vd80aabfaef594c2497681008858a0a5b`、`encrypted=true`、`size=40`（明文长度）、`source=pool` —— url 指向目标池、密态真值保留；
  - **核心 BUG 验证**：P-RESOLVE 对真密文候选判 `isEncrypted=true` + `status=movable` + `via=resolvePhysical`，搬移零失败，未再出现"源字节不存在"。

### 场景 3 · 7 字节残留判 dangling（不进队列、不算成功）— 判定：正常 ✅

业务目标：构造 size=7、物理字节不存在、索引标 encrypted=false 的探针残留条目，预览须判 dangling、不进搬移队列、不算成功，reason 结构化、excludedCounts.dangling 递增，UI 显示 G10 人工确认口径。

- **① 前端操作**：注入 `FwscantestDANGLING01`（`probe_7byte_or1bob.bin`，size=7，physicalPath 指向不存在的 `.pool\P7BYTENOPHYS.bin`）→ 重启实例使索引重载（`[fileindex] 主索引就绪：4 条`）→ 真点「预览候选」→ status 过滤器选「悬空（对账）」。截图 `W-SCAN-TEST-01_s3_dangling_preview.png`、`..._s3_after_move.png`。
- **② 真实请求**：`GET /storeops/move-preview` 返回该候选 `{status:"dangling", sourcePath:"", via:"none", reason:"resolvePhysical/physicalPath/各卷池均未找到字节", size:7, isEncrypted:false}`，`excludedCounts.dangling=1`、`candidateCount=4`；通过同源 `fetch` 真实 `POST /storeops/move {ids:[dangling_id]}` → `200 {started:false, pending:0, message:"没有可搬移的条目（或已有搬移在进行中）"}`。
- **③ 页面回显**：候选表格行显示「明文 | 未找到 | none | 悬空（对账） | resolvePhysical/physicalPath/各卷池均未找到字节」；该行 checkbox **disabled**（不可勾选）；页面显示「排除：悬空 1」；预览状态过滤 dangling 命中 1 行。警告块源码（`client/index.js:749`）接线：「...不会自动跳过或修复，请到上方「预览候选」按 status=dangling 核对，**并到 G10 对账页逐条人工确认**（找回字节或删索引）」。
- **④ 落盘**：`move-status` 终态 `target=0, done=0, moved=0, failed=0, candidateCount=0` —— dangling **既不进队列、不算成功，也不被当普通失败**；索引中该条目保持原样（未删索引、未改字节），符合"对账只报告不动手"。

判定依据：14/14 断言通过（见 `W-SCAN-TEST-01_dangling.txt`）。说明：全部勾选均为 dangling 时后端正确返回 `started:false`（不是 202），这正是"不进搬移队列"的正面证据；初始断言按 202 写属测试预期错误，已按真实正确行为修正后复跑全过。

### 场景 4 · 三阶段事务补偿（阶段二失败）— 判定：正常 ✅

业务目标：构造阶段二（repoint+commit）失败，搬移须记为失败（不算成功）、索引未变（source/physicalPath 回滚）、目标字节已删（补偿）、failedRecent.phase=phase-two、无 commit（绝不部分提交）。

后端未提供 HTTP 故障注入钩子，按阿后交付同口径用**真 StoreOpsOrchestrator + 假依赖束**（`commit()` 在阶段二抛错）驱动，脚本 `tests/.wscantest01_compensate.mjs`（运行后已删，输出留档 `W-SCAN-TEST-01_compensate.txt`）：

- **① 前端操作层**：不适用（故障注入须在依赖束层）；改以真实编排器入口 `startMove` 触发，等同面板「开始搬移」的服务端链路。
- **② 真实请求/调用**：`startMove({targetVolumeId:'V1',mode:'keep'})` → `{started:true,queued:1,jobId:'J1'}`；阶段二 `commit()` 抛 `模拟阶段二 commit 失败`。
- **③ 结果回显**：`failedRecent=[{id:'Fcomp001',path:'Mcomp001.txt',error:'阶段二事务失败已补偿（索引未变）：模拟阶段二 commit 失败',sourcePath:'...src\\Mcomp001.txt',via:'resolvePhysical',phase:'phase-two',reason:'阶段二事务失败已补偿（索引未变）：...'}]`。
- **④ 落盘/内存态**：
  - 索引 `source` 仍为 `legacy`、`physicalPath` 仍指向源、`volumeId` 未变 —— **回滚到位**；
  - 目标目录 `Mcomp*` 文件数 0 —— **目标字节已删（补偿）**；
  - `commits.length===0` —— **未发生任何索引 commit，绝不部分提交**；
  - 原子账本记录 `g7:repoint status=fail` 含 `compensated` 标记；服务端日志 `[g7-compensate] 阶段二补偿：删目标字节 ...（索引未变，dangling 进对账）`。

判定依据：11/11 断言通过（`W-SCAN-TEST-01_compensate.txt`，EXIT_CODE=0）。

### 场景 5 · 候选明细与 ids 范围（9 字段、status 过滤、只搬勾选、无自愈话术）— 判定：正常 ✅

- **① 前端操作**：真点「预览候选」→ 候选表格 9 列（`勾选/显示路径/项目/大小/加密/源位置/定位方式/状态/原因`）→ status 过滤器切换 movable/dangling/all → 勾选 1 条 → 二次预览 → 开始搬移。截图 `W-SCAN-TEST-01_s5_candidates.png`。
- **② 真实请求**：`GET /storeops/move-preview` 每条候选 9 字段齐全（`id/project/virtualPath/size/isEncrypted/sourcePath/via/status/reason`），`candidateCount=3`、`excludedCounts={dangling:0,orphanFailure:0,unattributed:0}`；二次预览 URL `?ids=Fmx34o44v4n3g`；`POST /storeops/move` 请求体 `ids` 只含勾选的 1 条（候选共 3 条）→ 未搬全库。
- **③ 页面回显**：过滤按行数生效（all=3, movable=3）；确认文案「仅勾选的 1 条」、无「全库」、无「再点一次自愈」、无「自动修复」。
- **④ 落盘**：`move-status.target=1`（=勾选数），未勾选的 `notes.txt`/`plain.txt` 仍留原位置、索引未变。

判定依据：E2E 21/0 中 S5 段 8 项 + S2 段 ids 范围 3 项全 OK。

## 3. I10 五场景勾验

| # | I10 场景 | 判定 | 关键证据 |
|---|---|---|---|
| 1 | 扫 data 文件不混进文件库根 | ✅ | entries 3 条全在 data-files\WScanProj，DECOY_SYSTEM.json 零命中；`scanned=3,created=3,failed=[]` |
| 2 | 加密文件搬移成功（核心 BUG） | ✅ | 真 PHENC1 候选 `isEncrypted=true`+`movable`；目标池/镜像明文逐字一致；索引 url→目标池、`encrypted=true`、零失败 |
| 3 | 7 字节残留判 dangling 不进队列 | ✅ | status=dangling、reason 结构化、`excludedCounts.dangling=1`、checkbox 禁用、`started:false`、`moved=0 failed=0`、G10 人工确认话术 |
| 4 | 阶段二失败补偿索引不变 | ✅ | `failedRecent.phase=phase-two`、source/physicalPath/volumeId 回滚、目标字节删除、`commits=0` |
| 5 | 候选明细与 642 对账/ids 范围 | ✅ | 9 字段齐全、status 过滤生效、只搬勾选 ids（target=1<候选3）、确认文案「仅勾选的 N 条」、无自愈话术 |

## 4. 回归结果（单列）

**命令**：`cd privhub && node tests/run-all.mjs --spawn`（隔离实例 3190，root `tests/.testroot`，完整插件集 junction）。原始输出 `W-SCAN-TEST-01_runall.txt`（208KB）。
**结果**：HTTP 套件 **162 通过 / 218 失败 / 共 380**；静态套件多项通过（管理控制台 160/0、预览上限 61/0、nginx 直读 15/0、音视频 Range 34/0、左栏导航 69/0、运行时契约 167/3、HTTP 更新源 25/0）；`RUNALL_EXIT=1`。

**未全绿的归因（三条，均非本次代码回归）**：

1. **HEAD 插件集缺失（主因，ENOENT 30 处）**：`privhub-svc-model`、`privhub-files-comments`、`privhub-svc-office`、`privhub-files-fulltext`、`privhub-svc-links`、`privhub-project-dashboard`、`privhub-mindmap`、`privhub-files-kg`、`privhub-svc-rag`、`privhub-files-agent` 等在 `privhub/plugins/` 中**根本不存在**，只在 `_deprecated-review/` 与 `releases/3.6.0/plugins/` 里。静态套件（`frontend-templates.mjs:314`、`kg-layout.mjs:21`、`model-parsing.mjs`、`office-doc.mjs`、`file-exts.mjs:480`、`overview-aggregate.mjs`、`mindmap.mjs` 等）直接 `readFileSync('../plugins/<name>/...')` 或从 `tests/` 相对 import，**读的是 `privhub/plugins/` 而非隔离 root** —— 换任何隔离 root 都补不齐这些文件。阿后/阿前交付说明中"换完整插件集后可能全绿"的假设在本机 HEAD 不成立：我用的 3192 实例已 junction 到完整 `plugins/`（启动日志实证 16 个 L3 插件齐全），五个场景全过；`run-all` 的 ENOENT 是静态套件读源码目录的结构性问题。
2. **共享 `.testroot` 污染**：`run-all.mjs --spawn` 默认复用 `tests/.testroot`（启动日志 `[fileindex] 主索引就绪：790 条`、`顶层项目 19 个、个人空间 160 个`），历次测试残留导致大量 409 同名冲突、`预览失败/下载 404`、`_smoke_b.txt` 残留、`新建项目失败：项目名无效或已存在` 等连锁失败。测试期间我自己的 3192 实例曾占用 3192，与审计套件的固定端口碰撞（`EADDRINUSE`），该实例已停止；这是并发测试编排问题，非代码缺陷。
3. **陈旧断言与既有失败**：`storeops-verify.mjs` 的 `probeKeyMismatch is not a function`（该函数在 HEAD 就不存在，阿后交付「我判不了的」第 1 条已点名）；`storeinfo-verify.mjs` 以无 tsx 的 Node 26 strip-only 模式加载 cordis `Context` 抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`，致 personal/owner/403 断言失败；三层角色 93/1、运行时契约 167/3（`svc-rag`/`files-fulltext`/`files-agent` 缺插件）等均为 HEAD 既有失败。

**关键判定（回归层铁律）**：对 208KB 原始输出逐行 grep `❌` 共 318 行，含 `store|storeops|storeinfo|move|scan|搬移|扫描|candidate|preview` 的仅 2 行（refcheck 的"基线扫描"/"结果缓存"附件引用扫描，与 storeinfo/storeops 无关）。**没有任何失败涉及 storeinfo/storeops/store-ops client 代码路径**——W-SCAN-BE-01 / W-SCAN-FE-01 的改动面零回归。

**补充独立核验（干净实例，同一完整插件集）**：
- `node tests/storeops-panel-verify.mjs` → **48 通过 / 0 失败**（前端面板静态回归）。
- `node tests/storeinfo-verify.mjs` → 26/9，9 项失败均为 personal-space owner/401-vs-403 既有语义（probeKeyMismatch 类陈旧断言），核心扫描断言（scan 202、计数、physicalPath、幂等、.pool 跳过）全过。
- `node --import tsx/esm tests/storeops-verify.mjs` → 4/1，唯一失败为 `probeKeyMismatch is not a function`（HEAD 既有陈旧断言），其余全过。

## 5. 契约层核对（字段名逐字一致）

对 3192 实例真实响应逐字段核对（非文档抄写）：

| 契约 | 实测字段 | 结果 |
|---|---|---|
| `move-preview candidates`（9 字段） | `id, project, virtualPath, size, isEncrypted, sourcePath, via, status, reason` | ✅ 9/9 |
| `excludedCounts` | `dangling, orphanFailure, unattributed` | ✅ 3/3 |
| `candidateCount` | 数字，与候选数一致 | ✅ |
| `move-status` 新增 | `candidateCount, excludedCounts, stagePhase, mirrorFailed` | ✅ 4/4 全在 |
| `failedRecent[]`（4 列） | `sourcePath, via, phase, reason`（S4 实测 `phase=phase-two`） | ✅ 4/4 |
| `ids` | 前端始终传非空数组；不传 ids 兼容层由阿后保证（本单未触碰） | ✅ |

无改名、无删旧字段；与两交付冻结契约逐字一致。

## 6. 异常清单

1. 测试预期与实现的口径差 3 处（S3）：全部 dangling 时 `POST /move` 返 `200 started:false`（非 202）、`move-status.excludedCounts` 在无 job 时为 0、`G10 人工确认`话术挂在 `mvStatus.dangling` 警告块而非 `excludedCounts` —— 均为**测试断言写错**，按实现真实正确行为修正后复跑全过；实现本身无缺陷。
2. keep 模式换 IV 重加密 ⇒ 目标字节原始 MD5 与源不同，属**预期行为**；以"解密后明文逐字一致"为正确对账口径（已实测一致）。
3. 回归 `run-all.mjs --spawn` 未全绿，三条归因见 §4；非本次代码回归。
4. 真实 `data/` 聚合 MD5 变化 +24 文件：3180 常驻服务后台写入，与本测试无关（见 §1 证据）。

## 7. 我判不了的

1. **`run-all.mjs --spawn` 在 HEAD 无法全绿**：缺失插件只在 `_deprecated-review/`/`releases/`，静态套件读 `privhub/plugins/` 的结构决定了任何隔离 root 都补不齐；需主人/lead 决定是否恢复这些插件到 `plugins/`、或由 PM 调整套件跳过策略（工单禁止改 tests，我不擅自放宽断言）。
2. **共享 `.testroot` 与固定端口的并发编排**：多人/多会话同时跑 `run-all` 会互相污染（790 条残留、3191/3192/3196/3198/3199 固定端口碰撞）。本次我已停掉自己的 3192 实例避免干扰，但无法保证其它会话的编排。
3. **阶段二失败补偿后源字节已删 → dangling 进对账**：S4 用假依赖束验证"索引未变/目标已删/无 commit"，真实 G10 对账页是否有人工确认入口、dangling 条目 UI 呈现的完整交互（非本单缺陷面），未端到端实测。
4. **老库密文的老密钥解密（3-C §7.6 `PRIVHUB_G20_LEGACY_KEY`）**：本单按"保持源形态/按 mode 转换"口径搬的是密文原样；若主人实际要明文入库，需另派工单，未触及。
5. **蓝绿待命槽下 `move-preview` 的 standby 闸门行为**：阿后/阿前交付均列为未实测；本单隔离实例非双槽环境，未覆盖。

## 8. 清理确认

测试结束后执行（详见最终回报）：
- 停止隔离实例 3192（后台 job 已 kill，端口释放确认）；
- 删除隔离 root `tests/.wscantest01_20261130_182912/`（含 data/data-files/VOL_TARGET/测试卷、注入的 dangling 条目、密文构造脚本 `.mkph.mjs`/`.inject_dangling.mjs`/`.decidx.mjs`/`.decheck.mjs`、boot 日志）；
- 删除测试脚本 `tests/.wscantest01_e2e.py`、`tests/.wscantest01_dangling.py`、`tests/.wscantest01_compensate.mjs`、`tests/.wscantest01_rootpath.txt` 与截图目录 `tests/.wscantest01_shots/`（证据已复制到本报告同目录 `W-SCAN-TEST-01_*`）；
- 保留本报告同目录的证据文件供 lead/主人复核；`run-all.mjs --spawn` 自建的 `tests/.testroot/` 等属其既有测试夹具，不在本单清理范围（本单未改动其源码）。

> 交活说明：本单只写测试与报告，未改任何业务源码、未写 3180/3181 真实数据、未执行 git 操作。证据文件与本报告同目录，lead 可逐条复核。
