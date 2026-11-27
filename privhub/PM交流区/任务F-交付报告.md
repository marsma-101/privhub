# 任务 F · 物理迁移器交付报告

工单：PrivHub 重构 F 项（物理迁移器 privhub-svc-migrator）
执行者：privhub-task-f
日期：2026-11-24
结论：**完成**。新插件交付并挂载，五个缺口三补二有解（见 §三），配套套件 69/0 全绿，全量回归与 C 项基线逐条一致（6 处已知红均非 F 项域），tsc 全绿。

---

## 一、架构决策：独立插件（未并入 storage）

**决策：新建 `plugins/privhub-svc-migrator/`（L2 能力 Service，main.ts 手动挂载 + CORE_PLUGINS 排除自动发现）。**

理由（对照「并入 storeops」选项）：

1. **删除策略不同且互斥**：storeops /move 的删除语义是「deleteSource=true 才删、false 就永久双份」的二值开关；迁移器的语义是「**永不自动删** + 观察期账本 + 运维显式确认」——这是一个独立的状态机（账本、观察期判定、确认清理路由），塞进 storeops 会让 runMove 的循环里同时存在两套删除策略。
2. **形态强制不同**：storeops 的核心卖点是三形态变换（decrypt/encrypt/keep）；迁移器**固定 keep**——老盘坏道上的字节严禁中途解密重加密，任何形态变换都是对坏道数据的额外读写冒险。固定 keep 让迁移器可以走纯 fs 流直通（不依赖 storage 的加解密流），链路更短更稳。
3. **故障域隔离**：迁移是「整卷撤离」的逃生通道，与日常「收敛进池」的搬移并发语义不同（各自单飞闸门，互不感知；真并发由 fileindex 的逐条 reindex + commit 兜底）。独立插件坏了不影响 storeops。
4. **复用照旧**：镜像助手直接 `import` storeops 的 `mirror.ts`（同一份代码，不拷贝不漂移）；扫描走 storeinfo 的公共方法；索引出口走 D4 的 resolvePhysical/setVolume/sharePhysical/commit——没有复制任何已退役 admin 逻辑。

## 二、功能清单与路由

| 路由 | 方法 | 功能 |
|---|---|---|
| `/privhub/api/migrator/migrate` | POST | 启动迁移（源卷→目标卷，后台 202）。参数：sourceVolumeId / targetVolumeId / project / observeDays(1~365，缺省 7)。源=目标卷 400；目标卷停用 400 |
| `/privhub/api/migrator/status` | GET | 进度（running / resumable / lastRun 汇总 / 待清理计数） |
| `/privhub/api/migrator/items` | GET | 逐文件明细（账本全文，可按 state 过滤） |
| `/privhub/api/migrator/resume` | POST | 断点续跑（跨进程：从盘上账本恢复，pending/copied 才重做） |
| `/privhub/api/migrator/cancel` | POST | 协作式取消（逐文件边界生效） |
| `/privhub/api/migrator/pending-deletion` | GET | 待清理清单（expired 过滤；含到期时刻/盘上存在性） |
| `/privhub/api/migrator/pending-deletion/purge` | POST | 确认清理：观察期未满拒绝（force=true 可强制）；无参=清全部已过期 |
| `/privhub/api/migrator/mirror-rebuild` | POST | 缺口②：`<卷根>/.library-view` 清空全量重建（只建本卷条目） |
| `/privhub/api/migrator/scan-legacy` | POST | 缺口①：外部老库任意路径只读扫描登记（幂等，重叠 400） |
| `/privhub/api/migrator/scan-legacy/status` | GET | 扫描进度/结果 |
| `/privhub/api/migrator/scan-legacy/cancel` | POST | 扫描取消 |

全部路由 `roleAtLeast(u.role,'system_admin')`（照 storeops 逐字口径）；待命槽 503。

**规格布局的兑现口径（关键架构说明）**：规格原文「目标卷目录布局 = 卷根/项目名/年月/物理ID」落在**归档镜像** `<卷根>/.library-view/<项目>/<YYYY-MM>/<物理ID>.<ext>`（硬链接，同卷同 inode 零额外空间）；**权威字节仍落扁平池** `<卷根>/.pool/<物理ID>.<ext>`。原因：扁平池布局是 fileindex 读路径（resolvePhysical）的硬契约，红线明确「索引表、扁平池骨架不动」——改权威布局等于改整个系统的地基。规格要求的目录形态以镜像层 100% 兑现（演练已断言其存在）。

**事件**：`file:moved`（D9 契约）：payload `{project, path, fileId, fromVolume, toVolume}`，进 core/events.ts 类型契约 + webhook 可订阅目录（integrity 防漂移断言同步绿）。与 file:changed(action=moved) 的分工：本事件描述**字节换卷**，虚拟路径/稳定 ID/物理 ID 全不变，关心「字节在哪块盘」的消费方（备份调度/全文重指向）听它。

**三步安全链（规格逐条）**：复制（keep 直通，密文形态随字节走）→ sha256 源目标全等（全过才继续）→ tmp+rename 原子落位 → 切换前源哈希复验（防只读闸门失效）→ `sharePhysical(同ID no-op)+setVolume` 单文件粒度切索引，改完立即 `commit()` 落盘 → 旧卷源字节原地不动，账本登记待清理（观察期 7 天固化在行上）→ 发 file:moved。失败：索引未动、源文件原地不动、失败清单进账本 failedList。

**源卷只读闸门**：迁移期间包装卷实例的 `pickForWrite`（命中源卷 → 返回 null，写入明确失败不静默换卷）+ `runTiering` 空转（分层也是写路径）；finally 恢复原方法——卷服务源码零改动，闸门生命周期完全在 migrator 内。

## 三、三个缺口的补齐情况

1. **scanLegacyRoot 无路由入口** ✅ 已补：`POST /migrator/scan-legacy`（外部老库任意路径，幂等纯登记；oldRoot 与库根/卷重叠 400 防双登记）。演练：扫 `oldlib/老项目/老文件.txt` → created=1、legacy 形状、legacyRoot 正确。
2. **手动镜像重建路由缺** ✅ 已补：`POST /migrator/mirror-rebuild`（复用 storeops/mirror 的 resetMirror+linkIntoMirror；只建本卷条目，跨卷硬链接不可行不伪造）。演练：linked=2、原名可见入口存在。
3. **跨进程进度落盘** ✅ 已补：账本 `data/migrator-state.json`（经 ctx.storage 加密落盘，800ms 节流 + 逐文件切换后强制 flushNow）。**实测跨进程**：cancel 停在非终态 → 杀进程重启 → 新进程 runId 保持、resumable=true → resume 续跑切换成功、4MB 下载逐字节一致。copied 态续跑只重算目标哈希（verifySha），不回读源盘——坏道保护。

## 四、测试结果

**新套件 `tests/migrator-verify.mjs`（自包含隔离实例 3202，已注册进 run-all 静态段）：69 通过 / 0 失败。** 覆盖：守卫 403×8 + 源=目标 400；主流程 23 断言（真搬字节/哈希一致/索引切换/ID 不变/下载一致/镜像布局/待清理账本）；观察期拒绝+force 删除；失败/跳过路径；**跨进程断点续跑**；缺口①②。

**全量回归 `node tests/run-all.mjs --spawn`（.testroot 清干净后）**：

| 套件 | 本轮 | C 项基线 | 差异 |
|---|---|---|---|
| HTTP 套件段 | 380/0 | 380/0 | webhook 目录断言 8→9 事件（F 项有意扩展，强度不变） |
| migrator-verify | 69/0 | —（新增） | 新套件 |
| rag-resilience（A 批） | 100/1 | 100/1 | 同红：D13 迁移后清单归零（遗留 .bak 计入清单，C 基线日志 `_c-baseline.log` 同红，A 项域） |
| office-doc | 90/4 | 90/4 | 同红：假 .doc ×4（本机无真 Python，环境问题） |
| roles | 93/1 | 93/1 | 同红：系统卷卸载按钮（A 项域） |
| 其余静态套件 | 全绿 | 全绿 | 一致 |

**零新增红。** 排障记录：首轮 run-all 的 refcheck 组 8 断言红，根因是 `.testroot` 内上轮残留的 `_refcheck_reg` 索引条目污染（solo 跑全绿证明非代码回归），清测试根重跑即与基线对齐——已记入踩坑。

**`npx tsc --noEmit`：0 错误。**

## 五、模拟迁移演练（tests/migrator-verify 内嵌，附数字）

```
§0 造卷：volumes/add 新卷 Va6cd0cb3…（cold 角色）→ 上传样本 A（65,557B）/ B（262,161B）入池
§2 迁移：migrate {源=null 默认卷 → 目标=新卷, observeDays=7} → 202 queued=2
    → switched=2 / failed=0 / skipped=0；待清理账本 2 行
    → 索引 volumeId 切到目标卷；稳定 ID 与物理 ID 不变
    → 目标 .pool 字节 sha256 逐字节一致（A: 4f9a6688ca09…）
    → 源卷文件原地不动；切换后 /api/download 逐字节一致（读路径认新卷）
    → 归档镜像 .library-view/迁移项目/2026-11/<物理ID>.txt 存在
§5 清理：观察期未满 purge 拒绝（交代到期时刻）；force=true 删 A 旧卷字节
    → 目标卷权威字节仍在；账本剩 1 行
§4 失败：反向迁移（B 目标字节已删）→ A 正常搬回（switched=1，未受影响）
    → B skipped=1 带「源字节不存在」；B 不进待清理账本
§6 续跑：4MB 样本 C → cancel 停在 pending → 杀进程重启 → runId 保持
    → resume remaining=2 → C switched → 下载逐字节一致（4MB）
§9 重建：mirror-rebuild linked=2，原名入口存在
§8 老库：scan-legacy created=1（legacy 形状）；重叠 400
```

## 六、阻塞与遗留

1. **无管理界面**（本任务无前端红线允许范围）：9 条路由已全通，前端面板未做。若主人要界面，建议后续并入 store-ops 的 client-only 面板（admin-console 路由表只认 slot 不认目录），不动 frontend/index.html。
2. **fileindex 启动清理不认 `.migrate.tmp`**：fileindex 的 cleanPartialFiles 只清 `.part`/`.relocate.tmp`；migrator 的 tmp 后缀是 `.migrate.tmp`。**已在迁移器内自清**（失败时按 PID 前缀清本进程残留；正常流程 tmp→rename 不残留），故实际无泄漏；是否把 migrate.tmp 纳入启动清理属 fileindex 域，未动（改动面=缺陷面）。
3. **D13 归零红（A 批域）**：迁移备份 `.bak` 被「明文清单」计入导致归零断言红，C 基线已存在。修法明确（migrate 成功后可选清备份或清单排除 bak），但属 A 项域，未动。
4. **file:moved 目前只有 webhook 一个消费方**：全文/图谱按 fileId 关联、字节换卷不影响它们——无需跟随；备份调度类消费方未来可听此事件。
5. **红线自检**：frontend/index.html 未动（mtime 2026-11-17）；admin 插件未动（其 mtime 11:19 是 A 项执行者的既有改动）；加密逻辑零改动（migrator 走纯 fs 直通）；GUARD_PATHS 未动（migrator 路由 system_admin 守卫自带）；未跑 3180/3181、未跑 integrity --release、未执行 git 写命令；全程未触真实数据（测试全在 tests/.testroot-* 隔离根）。

—— 逐处改动凭据（file:line 见 git status；F 项新增/修改 = plugins/privhub-svc-migrator/{package.json, cordis.patch.yml, src/core.ts, src/index.ts}、src/main.ts（import+mount+CORE_PLUGINS 三处）、plugins/privhub-core/src/events.ts（FileMovedPayload+Events 登记）、plugins/privhub-webhook/src/{core.ts,index.ts}（目录+LISTEN 各一行）、tests/{migrator-verify.mjs(新增), run-all.mjs(注册一行), webhook.mjs(目录断言 8→9), rag-resilience.mjs(两行诊断输出，断言未放宽)}）。
