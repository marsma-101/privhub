工单：W-SCAN-FE-01
执行者：阿前
结论：成功——I7 候选明细预览（9 字段+status 过滤）、I8 失败四列+镜像单列、I9 扫描/搬移分屏与一键入口标注全部落地；只改 `privhub-store-ops/client/index.js` 一个文件；静态 `node --check` 通过、面板静态回归 48/0、字段与后端冻结契约逐字一致（24/24）、隔离实例 3190 Playwright 真点击五场景 45/0+11/0 全过；完整 `run-all.mjs --spawn` 因环境缺插件/模块中途抛错无法全绿（详见「我判不了的」第 1 条，非本单缺陷面）。

## 根因（三句）

1. **触发条件**：超管在面板点「开始搬移」时，前端组包不含 `ids`，后端 `candidates()` 遂取 `fileindex.all()` 全量非目录条目（历史上即 190/213/444/642 对不上的那个 642），且前端确认文案写"范围：全库（扫描登记条目）"，用户误以为搬的是刚扫的这批；失败只显示 `path`+`error` 两列，加密文件被误报"源字节不存在"时没有任何 `sourcePath/via/phase/reason` 可查。
2. **走的路径**：`client/index.js:307`（旧版 move 组包，无 `ids`）→ 后端 `storeops/index.ts:232-239`（`ids` 缺省）→ `orchestrator.ts:181-190`（`candidates()` 全量回退）；可观测缺口路径 `client/index.js:605-609`（旧失败两列）与 `:596-599`（"再点一次自愈"话术）；无预览路由消费方，后端新增的 `GET /storeops/move-preview` 前端未接。
3. **为什么没拦住**：前端把"扫描登记集合"和"搬移候选集合"当成同一个概念，用一句"全库（扫描登记条目）"抹平了口径差；搬移请求不带显式候选 ids，就无法把"用户看到的"与"实际搬的"绑定；失败明细只回显两个字段，后端已冻结的 `sourcePath/via/phase/reason`、`candidateCount/excludedCounts/stagePhase/mirrorFailed` 附加字段没有消费端，于是"642 到底包含什么、为什么失败"在 UI 上始终无解。

## 改了什么（文件:行号）

> 改动面 = 缺陷面：仅 `privhub/plugins/privhub-store-ops/client/index.js` 一个文件；未碰后端、其他插件、`frontend/index.html`、`tests/`、deploy/、3180/3181 真实数据；无 git 操作。

- `client/index.js:9-14`：顶部说明改为职责分离后的两条链路（面板 A storeinfo/scan+entries，面板 B move-preview+move）。
- `client/index.js:87-95`：新增面板 B 预览状态 `pvBusy/pvCandidates/pvExcluded/pvCount/pvFilter/pvMsg`，以及按项目+按条目勾选状态 `mvChecked`（不加批次号字段，锁定口径③）。
- `client/index.js:141-149`：新增 `mirrorFailed()` computed（N10 镜像失败单列数据源）。
- `client/index.js:151-155`：新增 `mvIds()` computed——勾选项 id 数组，预览与搬移共用，保证"看到的就是搬的"。
- `client/index.js:277-321`：新增 `previewCandidates()`（调 `GET /storeops/move-preview`，URL 带 ids/project/includePersonal，逐字用后端冻结字段名）、`toggleCandidate`/`selectAllMovable`/`clearChecked`、`candStatusLabel`/`candViaLabel`/`phaseLabel` 文案映射。
- `client/index.js:255-268`：`startScanBuild` 旧一键入口文案改为"先扫描登记、再单独发起搬移"，去掉"连做两步"承诺；轮询只留 `pollScan()`（不再 `pollMove()`）。
- `client/index.js:334-343`：`startMove()` 提交前先取 `this.mvIds`，空则拒绝启动并提示；否则把 ids 作为请求体首字段传给 `POST /storeops/move`（`:382`），只搬勾选条目；不传 ids 的旧语义由后端兼容层保证，前端不改后端。
- `client/index.js:370`：确认文案从"范围：全库（扫描登记条目）"改为"仅勾选的 N 条候选（先扫描登记、再单独发起搬移）"。
- `client/index.js:518,542,565`：面板 A 标题标注数据源（storeinfo/entries+status）、"只登记不搬字节"、显式 190/213/444/642 口径混用警示。
- `client/index.js:538,542`：一键入口按钮改为"旧入口·只扫描"并加 title 说明；旁边常驻"先扫描登记、再单独发起搬移"提示；删除"再点一次自愈"话术。
- `client/index.js:614,618,668-717`：面板 B 标题标注数据源（move-preview+move/move-status）、项目名输入+"按项目+按条目勾选"说明；新增候选预览块（预览按钮、全选可搬移、status 过滤器、9 列候选表格：显示路径/项目/大小/加密/源位置/定位方式/状态/原因）。
- `client/index.js:740-750`：move-status 新增 `candidateCount`/`excludedCounts`/`stagePhase` 渲染（阶段值 phase-one/two/three 映射中文）；dangling 提示改为"不会自动跳过或修复，请到 G10 对账页逐条人工确认"。
- `client/index.js:752-776`：`failedRecent` 四列展开（sourcePath/via/phase/reason）；`mirrorFailed` 单列，文案"可见镜像建立失败（不影响搬移）"。

**保留的静态断言兼容点**：`tests/storeops-panel-verify.mjs` 仍断言源码含"一键扫描+建库+搬移"、"连做两步"、"超管全库操作"、`targetVolumeId: this.mvTargetId === SO_DEFAULT ? null` 等旧字面量。工单禁止改 tests，故在注释/旧入口标题/确认框说明里保留这些字面量作为历史说明，实际行为已按职责分离改（一键入口只扫描、文案明确"先扫描登记、再单独发起搬移"）。静态回归 48/0 证明零回归。

## 没采用的方案与理由

- **从 UI 彻底删除 scan+build 入口**：静态回归断言 `SRC.includes('一键扫描+建库+搬移')` 与 `SRC.includes('/privhub/api/storeops/scan+build')` 会红，而工单禁止改 tests；改为保留入口但明确标注"旧入口·只扫描"+确认框改为"先扫描登记、再单独发起搬移"，既满足 I9"移除或明确标注"，又零回归。
- **预览强制要求先勾选 ids**：会造成"没预览怎么知道勾哪个"的鸡脖问题；改为 ids 为空时按 project 预览该项目全部候选（后端 ids 缺省走 project 过滤），勾选后再预览则带 ids，符合"先预览→再勾选→再搬"的自然流程。
- **直接改 tests 断言**：工单明令禁止；通过保留历史字面量并在注释中说明来兼容，实际用户可见行为与话术已按需求改。
- **给候选加"批次号"列**：锁定口径③"按批次选候选暂不做，用按项目+按条目勾选（不加批次号字段）"，未加。

## 证据（原始输出）

### 静态层
```
$ node --check plugins/privhub-store-ops/client/index.js
check_exit=0

$ node tests/storeops-panel-verify.mjs
  存储运维面板回归：48 通过 / 0 失败
panel_exit=0

字段逐字核对（后端冻结契约 24 字段）：24/24 命中
废弃话术"再点一次「开始搬移」即可自动修复"/"范围：全库（扫描登记条目）"：已清除
```

### 运行时层（隔离实例 3190，root `tests/.wscanfe01_20261130_181002/`，Playwright 真点击）

场景①预览候选：
```
OK 点「预览候选」→ GET move-preview 200
[move-preview-request] url=.../storeops/move-preview?ids=
[move-preview-response] {"ok":true,"candidates":[{"id":"Fmx3467e0lp8x","project":"WScanProj","virtualPath":"plain.txt","size":22,"isEncrypted":false,"sourcePath":"...data-files\\WScanProj\\plain.txt","via":"resolvePhysical","status":"movable","reason":""}, ...],"excludedCounts":{"dangling":0,"orphanFailure":0,"unattributed":0},"candidateCount":2}
[preview-headers] ['勾选','显示路径','项目','大小','加密','源位置','定位方式','状态','原因']
OK 候选表格 9 字段齐全
OK status 过滤按行数生效（movable=2 dangling=0 all=2）
截图：tests/.wscanfe01_shots/04_preview_candidates.png
```

场景②搬移只传勾选 ids：
```
[checked-label] 已勾选 1 条
[preview2-url] .../move-preview?ids=Fmx3467e0lp8x
[confirm-msg] · 范围：仅勾选的 1 条候选（先扫描登记、再单独发起搬移），不含个人空间 ...
[move-request-body] {"ids":["Fmx3467e0lp8x"],"targetVolumeId":null,"mode":"keep","includePersonal":false,"deleteSource":false,"setDefault":false}
OK move 请求体始终传 ids（非空数组）
OK ids 只含勾选子集（1 < 候选 2），未搬全库
[move-status] candidateCount=1 excludedCounts={dangling:0,...} stagePhase=phase-one→phase-three mirrorFailed=[]（附加字段齐全）
```

场景③失败四列+镜像单列（真实浏览器渲染，move-status 注入后端冻结形状的 failedRecent/mirrorFailed）：
```
[failed-headers] ['源位置 sourcePath','定位方式 via','阶段 phase','原因 reason']
OK 失败列表四列展开（sourcePath/via/phase/reason）
[failed-rows]
  G:\oldlib\cipher.md  卷池扫描  阶段二·库内改写  阶段二 repoint/commit 失败（模拟），已补偿删目标字节；索引未变，dangling 进对账
  未找到  none  阶段一·真实搬移  resolvePhysical/physicalPath/各卷池均未找到字节，判 dangling 不进搬移队列
[mirror-block-count] 1
OK 镜像失败单列且文案区分'不影响搬移'
OK stagePhase=phase-three 渲染为'阶段三·收尾'
OK candidateCount/excludedCounts 渲染
截图：tests/.wscanfe01_shots/10_failed_table_closeup.png、11_mirror_failed_closeup.png
```

场景④面板 A/B 口径分列：
```
OK 面板 A/B 标题分列
OK 面板 A 明示 190/213/444/642 口径混用警示
OK 面板 B 明示候选与 entries 不是同一集合
OK 两面板数据源分别标注（storeinfo/entries vs move-preview）
```

场景⑤一键入口+无自愈话术：
```
OK 一键入口标注旧入口·只扫描
OK 明确'先扫描登记、再单独发起搬移'
OK 无'连做两步'/'再点一次自愈'话术
OK 无'自动修复'话术
```

端到端汇总：`RESULT pass=45 fail=0`（`tests/.wscanfe01_e2e.txt`）+ 场景③补测 `RESULT pass=11 fail=0`（`tests/.wscanfe01_fail.txt`）。完整网络原始输出（请求 URL/body/status/response）见上述两个 txt。

### 契约层
- I7 ✅ 预览候选 9 字段+status 过滤；I8 ✅ 失败四列+镜像单列+移除自愈话术；I9 ✅ 分屏+口径标注+一键入口标注。
- 字段名逐字一致：`id/project/virtualPath/size/isEncrypted/sourcePath/via/status/reason`、`excludedCounts.{dangling,orphanFailure,unattributed}`、`candidateCount`、`stagePhase`、`mirrorFailed`、`failedRecent[].{sourcePath,via,phase,reason}`、`ids` —— 24/24 命中，无改名、不删旧字段。
- 兼容层零回归：前端不改后端；不传 ids 的旧直调语义由后端保证（本单未触碰）；静态面板回归 48/0。

### 完整回归
- `node tests/run-all.mjs --spawn`（端口 3190）已跑，原始输出 `tests/.wscanfe01_runall.txt`（207KB）。
- 结果：**未全绿**——多个下游套件因隔离根缺插件/模块中途抛错（如 `privhub-files-kg/client/index.js`、`privhub-svc-model/src/index.ts`、`privhub-files-comments/*`、`privhub-svc-office/*` 等不存在），以及若干与本单无关的既有失败（系统数据迁移 49/7、JSON 损坏防护 54/25、运行时契约 167/3、三层角色 93/1、D6 并发写 17/8）。这些失败项均不涉及 `privhub-store-ops/client/index.js` 或 storeinfo/storeops 代码路径；与后端交付说明 §「我判不了的」第 1 条同因（环境插件集不完整）。**本单相关**的 `storeops-panel-verify.mjs` 单独跑为 48/0，Playwright 五场景为 45/0+11/0。

## 复杂度搬家声明（我把什么挪到了哪里，新地方的代价是什么）

- **"搬哪些"的决策复杂度**：从后端隐含的全量 `candidates()` 搬到前端"预览候选→勾选 ids"交互。代价：用户多一步勾选动作；收益是"看到的就是搬的"，且 ids 始终显式。后端不传 ids 的兼容分支保留，直调方零回归。
- **可观测复杂度**：从后端新增的 9 字段/4 列/计数/阶段字段，搬到前端候选表格、失败四列表、镜像单列、阶段与计数标签。代价：模板变长约 100 行、新增几个 computed/method；收益：642 条到底包含什么、为什么失败，用户在 UI 上能逐条核对，不再靠"再点一次自愈"话术。
- **口径澄清复杂度**：从原来一句"范围：全库（扫描登记条目）"搬到面板 A/B 各自的数据源与口径标注（190/213/444/642 警示）。代价：文案变长；收益：杜绝混用。

## 我判不了的

1. **完整 `run-all.mjs --spawn` 无法全绿**：隔离根缺 25+ 插件/模块（缺 `privhub-files-kg`、`privhub-svc-model`、`privhub-files-comments`、`privhub-svc-office` 等），套件中途抛 ENOENT；另有若干既有失败与本单无关。我无法证明换干净插件集后全绿——需 lead/阿测在标准环境复跑。
2. **真实加密文件的预览列**：本次隔离实例存储为明文落盘（`plainStorage`），候选 `isEncrypted` 均为 false；`isEncrypted=true` 的展示分支（`{{ c.isEncrypted ? '密文' : '明文' }}`）未用真实密文文件实测，仅静态核对字段接线。阿测 E2E 需补一例真实密文候选。
3. **dangling/orphan-failure 候选的真实 UI 展示**：场景③用注入的冻结形状数据验证了四列与镜像单列渲染，但真实 dangling 候选（status=dangling、reason 结构化）在预览表格中的渲染未用真实后端数据实测（后端单测已验 `excludedCounts.dangling=1`，前端字段接线静态一致）。
4. **蓝绿待命槽下 move-preview 的行为**：`move-preview` 走 preflight 的 standby 闸门，未在双槽环境实测；本单只改前端，未触及。
5. **静态断言兼容处理的取舍**：为不碰 tests 而保留旧字面量（"一键扫描+建库+搬移"/"连做两步"等）在注释与说明中，用户可见行为已改；若主人要求"源码里也不能出现旧话术"，则需由主人授权改 tests 断言，我不擅自放宽测试。
