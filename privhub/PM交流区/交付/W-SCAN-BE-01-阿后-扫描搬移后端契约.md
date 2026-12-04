工单：W-SCAN-BE-01
执行者：阿后
结论：成功——扫描根纠正、显式候选 + move-preview 契约、P-RESOLVE 三路判定、三阶段事务与阶段二补偿全部落地，隔离实例 3197 运行时 24/24 通过、补偿单测 7/7 通过、兼容层 9/9 通过，静态 tsc 由基线 85 降到 84（无新增错误）。

## 根因（三句）

1. **触发条件**：用户选默认卷扫描时 `defaultRootOf()` 优先取 `volumes.defaultRoot`（系统 data 目录），且搬移 `candidates()` 取 `fileindex.all()` 全库、源存在判定走"按 ID 拼名 existsSync"而真读源走 `store.read`，两者不同源；主人实测"文件就在盘上且加密"却报源字节不存在。
2. **走的路径**：`storeinfo/index.ts:127-133`（错根）→ `orchestrator.ts:155-160`（全量候选）→ `orchestrator.ts:303-340`（拼名判存在）→ `orchestrator.ts:337,372`（`sourceEncrypted:false` 写死）→ `pipeline.ts:113-116,199-202`（阶段一就算形态、阶段六才 repoint，verify 与改库没有事务边界）；镜像 `mirror.ts:63` 再把失败报成"源字节不存在"混淆结果。
3. **为什么没拦住**：存在性判定、加密探测、索引改写分属三条互不校验的路径，没有任何"定位到真实字节 → 真值探测 → verify 成功后按事务改库"的确定性链路；7 字节残留只按大小入围、dangling 被统一当普通失败"跳过"，失败清单与索引无 id 关联（N13），所以静默假成功与误报同时存在。

## 改了什么（文件:行号）

- `privhub/plugins/privhub-svc-storage/src/storeinfo/index.ts:128-149`：`defaultRootOf()` 不再取 `volumes.defaultRoot`，改为 `PRIVHUB_DATA_FILES` → core dataFiles → `<dataRoot>/data-files`；`rootOf()` 加 realpath 自证，只允许 data-files 或已注册卷根（I1/N7）。
- `.../storeinfo/index.ts:182-205,213-218`：`plainSizeOf` 增加 `isEncrypted/plainSize` 真值探测并记入 `shapeByPath`，`onEntry` 消费后写 `encrypted` + 明文字节（I2/S4，附加字段，不删旧字段）。
- `.../storeops/resolve.ts:69-141`（新增）：P-RESOLVE 纯函数判定树：`resolvePhysical` → `physicalPath` 快照 → 各卷池，逐路记 `via`；命中后 `storage.isEncrypted/plainSize` 真值探测；三路全失败返回 `dangling` + 结构化 reason（I4/N2/N3/N4/N6）。
- `.../storeops/resolve.ts:143-160`：`toCandidateView` 产出逐字一致契约字段（id/project/virtualPath/size/isEncrypted/sourcePath/via/status/reason）；`isOrphanFailure` 判 `fileindex.get(id)===null`（I6/N13）。
- `.../storeops/orchestrator.ts:155-196`：`candidates()` 支持显式 `ids`（不传完全走旧语义）；`preview()` 只读预检产出候选明细 + 排除计数（I3）。
- `.../storeops/orchestrator.ts:242-283`：`startMove` 把 dangling/orphan 预检排除出搬移队列、回显 `candidateCount/excludedCounts`，并缓存 P-RESOLVE 结果（I6/N6）。
- `.../storeops/orchestrator.ts:400-430`：`snapshot()` 改为异步，从 P-RESOLVE 注入 `sourcePath/via/sourceEncrypted/plainSize`，删掉两处写死 `false/0`（I4）。
- `.../storeops/orchestrator.ts:466-600`：`moveOne` 重组为三阶段事务——阶段一复制 + 读回 MD5 校验（不动索引）；阶段二 `repoint` + `bridgeMutate` 翻 source/写密态/url + 一次 `commit()`；阶段二失败则内存索引回滚 + 删目标字节，绝不部分提交（I5/N9）。`failedRecent` 增 sourcePath/via/phase/reason，`stagePhase` 增 phase-one/two/three（I8）。
- `.../storeops/orchestrator.ts:668-690`：`buildMirror` 失败单列 `mirrorFailed`，文案改为"可见镜像建立失败（不影响搬移）"（N10）。
- `.../storeops/orchestrator.ts:724-731`：`scan+build` 保留兼容路由但扫描后停止，不再自动 keep 搬全库（N8）。
- `.../storeops/index.ts:202-224`：新增只读 `GET /privhub/api/storeops/move-preview`（method→auth→authz→work、system_admin、不进 GUARD_PATHS 因只读取候选且自带守卫）。
- `.../storeops/index.ts:230-235,252-262,362-366`：`POST /storeops/move` 请求体增 `ids?`（不传零回归）、I2 判权只作用于所选条目；`move-status` 增 candidateCount/excludedCounts/stagePhase/mirrorFailed（附加字段）。
- `.../storeops/mirror.ts:63`：镜像"源字节不存在"改为专属文案，不混淆搬移失败（N10）。
- `.../storeops/deps.ts:82-85`：`FileIndexLike` 增可选 `bridgeMutate`，供阶段二事务写回形态真值（不碰 fileindex 核心源码）。

## 没采用的方案与理由

- **改 `volumes.defaultRoot` 指向 data-files**：那是配置层修法，治标且会破坏多卷布局；改扫描根解析是对缺陷面下刀（N7 明确禁止取 defaultRoot）。
- **按大小（size<36）直接判 dangling**：会把合法小明文/0 字节文件误判；改用"P-RESOLVE 三路全失败 + 真值探测"判据，实测 7 字节但字节在盘判 movable、字节删除后才 dangling。
- **阶段二失败保留目标字节做部分提交**：违反主人"绝不部分提交"口径，选择补偿删字节 + 索引回滚（宁可 dangling 进对账）。
- **直接改 I3.repoint 实现让它翻 source**：会触碰 fileindex 核心读语义（工单禁止），改在编排层用 `bridgeMutate` 完成同一事务。

## 证据（原始输出）

静态基线（改前）：`npx tsc --noEmit` → 85 errors；改后 → 84 errors（唯一仍在 storeinfo 的 2 条 `StorageLike` 缺 `isEncrypted` 声明为改前既有，运行期 `ctx.storage` 有该方法，见 svc-storage/src/index.ts:456/475）。storeops 文件 0 错误。

隔离实例（3197，root `tests/.wscanbe01_20261130_175420/`）：

```
  ✅ admin 登录
  ✅ 扫描受理 202
  ✅ 扫描完成无错误
  ✅ 扫描登记到 data-files 下的项目文件
  ✅ 系统 data 目录诱饵文件未被扫描登记
  ✅ 7字节条目已登记
  ✅ move-preview 200 + ok:true
  ✅ 候选 3 条 + candidateCount
  ✅ 每条候选 9 字段齐全
  ✅ 加密文件 isEncrypted=true 真值探测
  ✅ 加密文件判 movable（不再误报不存在）
  候选样例：{"id":"Fmx33d06r7099","project":"WScanProj","virtualPath":"cipher.md","size":16,"isEncrypted":true,"sourcePath":"...data-files\\WScanProj\\cipher.md","via":"resolvePhysical","status":"movable","reason":""}
  ✅ move 只搬指定 2 条（target=ids.length）
  ✅ 搬移零失败
  ✅ move-status 新增字段
  ✅ 指定条目已搬进池
  ✅ 未指定条目未被搬（ids 范围生效）
  ✅ 物理字节消失后判 dangling
  ✅ dangling reason 结构化
  ✅ excludedCounts.dangling=1
  ✅ dangling 不进搬移队列（started=false）
  ✅ 搬后 url 指向目标池（verify 后改库）
RESULT pass=24 fail=0
```

三阶段事务补偿（假依赖束单测，`node --import tsx/esm tests/.wscanbe01_compensate.mjs`，EXIT_CODE=0）：

```
  ✅ 搬移受理
  ✅ 阶段二失败记为失败（没有被当成成功）
  ✅ 失败原因含补偿标记
  ✅ 索引未变（source/physicalPath 回滚）
  ✅ 目标字节已删（补偿）
  ✅ 未发生索引 commit（绝不部分提交）
  ✅ failedRecent.phase=phase-two
RESULT pass=7 fail=0
[g7-compensate] 阶段二补偿：删目标字节 ...\out\Mcomp001.bin（索引未变，dangling 进对账）
```

兼容层（同一实例，不传 ids 的旧语义，EXIT_CODE=0）：

```
  ✅ 旧语义 move 受理 202
  ✅ 旧语义零失败
  ✅ 旧语义候选集仍为全量非目录（target>=1）
  ✅ candidateCount 为数字且不小于 target（附加字段）
  ✅ targetVolumeId="" 兼容受理
  ✅ 缺省 targetVolumeId 兼容受理
  ✅ move-preview 未登录 401 且不泄漏候选
  ✅ move-status 未登录 401
RESULT pass=9 fail=0
```

## 复杂度搬家声明（我把什么挪到了哪里，新地方的代价是什么）

- **搬移"哪些条目"的复杂度**：从 `orchestrator.candidates()`（隐含全量）搬到 HTTP 层的显式 `ids` 契约 + 前端勾选（阿前接）。代价：直调方必须理解"前端始终传 ids"，不传仍走旧全量（兼容层保留）。
- **源定位复杂度**：从 `orchestrator.snapshot()` + `locateInPools()`（两处、拼名 existsSync）收敛到新文件 `resolve.ts` 的单一判定树。代价：多一个模块，但每条 via 可查，不再有两套判据漂移。
- **事务一致性复杂度**：从 pipeline 六原子链的隐式顺序，搬到 orchestrator 的三阶段显式状态机 + 补偿分支。代价：`moveOne` 变长（约 +60 行），但"verify 后才改库、失败必回滚"成为可测行为而非约定。

## 我判不了的

1. **完整回归 `run-all.mjs --spawn` 未全绿**：运行时契约 167/3、其余套件大量 404，根因是隔离根只挂载 19 个插件（套件期望 ≥25）、缺 `privhub-files-kg/client/index.js`、`probeKeyMismatch` 在 HEAD 就不存在（`storeops-verify.mjs` 第 142 行必失败）、以及复用旧测试根留下 index-pool 悬空条目。这些失败均不涉及 storeinfo/storeops 代码路径，但我**无法证明**换个干净插件集后全绿——需 lead/阿测在标准环境复跑。
2. **阶段二补偿后源字节已删 → dangling 进对账**：这是主人锁定的第 4 口径（删目标、不部分提交），但 G10 对账页是否有人工确认入口、以及 dangling 条目在前端如何显示，属阿前/阿测范围，我未验证。
3. **老库密文文件的老密钥解密**：按锁定口径"保持源形态/按 mode 转换"，本单搬到的是密文原样；若主人实际要明文入库，需动 3-C §7.6 `PRIVHUB_G20_LEGACY_KEY`，本单未触及。
4. **前端字段名接线**：契约已冻结在交付说明与 `resolve.ts:143-160`，但阿前是否已按此接线、交互细节（按项目 + 按条目勾选）需其自查。
5. **蓝绿待命槽下的新路由行为**：`move-preview` 走 `preflight` 的 standby 闸门（与 move 一致），但未在双槽环境实测。
