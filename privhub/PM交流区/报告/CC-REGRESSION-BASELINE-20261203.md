# PrivHub 回归「干净基线」记录（2026-12-03，cc）

> 这份文件只记录**第 1 步拿基线**的过程与原始数字，供主报告 `CC-PRIVHUB-REGRESSION-20261203.md` 引用。
> 基线必须满足两个前提才可信：端口空闲 + 测试根无残留。两条都逐项核过。

## 0. 前提核查（先做，否则数字是假的）

### 0.1 端口
```
Get-NetTCPConnection -LocalPort 3190,3191,3193,3195,3196 -State Listen
→ 全部 free（无遗留实例）
```
全程只用 3190（run-all 默认）、3187（我自己的探针实例），**从未监听 3180/3181**。

### 0.2 测试根残留
`tests/.testroot` 在开跑前已存在上一轮残留（40.8 MB：`data/` 里 69 条审计、
`data-files/` 里 100+ 个 `S11测试*` / `管家测试*` 历史项目）。按任务书要求：
- 把 `data` / `data-files` / `config` 整体 `Move-Item` 到
  `tests/.testroot-backup-20261203/`（同盘移动，不复制、不删除）；
- 重建空 `data/`、`data-files/{公共,A项目,B项目}`；
- `src/plugins/frontend/node_modules` 四个 junction 原样保留。

### 0.3 已知噪音（不计入失败）
`[fileindex] 降级分支的 MIME 映射…不一致`、`[storage] 文件库明文模式已开启`、
`[shell] barItems 冲突：view "admin"…` —— 均为既有 stderr 告警，与任务书「环境噪音」一致。

## 1. 基线原始数字（`node tests/run-all.mjs --spawn`）

| 批次 | 通过 | 失败 | 合计 |
|---|---|---|---|
| HTTP 套件（`report()` 汇总行） | **187** | **193** | 380 |
| 静态/冷启动批（逐行 ✅/❌ 计数） | **1273** | **96** | 1369 |
| **合计（逐行计数）** | **1460** | **289** | 1749 |

> 静态批的 1273/96 是「已跑到并输出结论的断言」。基线还有 **11 个脚本中途崩溃**，
> 它们的总行数与剩余断言**根本没有产生**（所以 289 这个失败数**低估**了真实红灯量）：
>
> `frontend-templates.mjs:316`、`personal-ui.mjs:2303`、`integrity.mjs:177`、
> `rag-resilience.mjs:314`、`model-parsing.mjs:49`、`link-parsing.mjs:42`、
> `office-doc.mjs:199`、`overview-aggregate.mjs:26`、`kg-layout.mjs:21`、
> `mindmap.mjs`（`outline.js`）、`layer-nav.mjs:108`。

退出码：**1**。完整原始输出：`tests/.baseline-20261203.txt`（本机保留，未入库）。

## 2. 失败分类（基线）

### A 类 · 测试引用已归档插件路径（ENOENT / ERR_MODULE_NOT_FOUND / 脚本自身 bug）
> 插件已被主人 12-01 定案搁置并移入 `plugins/_deprecated-review/`（L3 装配器跳过 `_` 目录），
> 但静态测试仍按原路径 `readFileSync` / `import()`，**直接崩溃并中断整个脚本**。

| 脚本 | 崩溃点 | 引用的归档路径 | 后果 |
|---|---|---|---|
| frontend-templates.mjs | :316 | `plugins/privhub-svc-model/src/index.ts` | 崩；后续 60+ 断言未跑 |
| personal-ui.mjs | :2303 | `plugins/privhub-files-comments/client/index.js` | 崩；L 段前全部未跑 |
| integrity.mjs | :177 | `plugins/privhub-files-comments/src/index.ts` | 崩；D10 之后全部未跑 |
| rag-resilience.mjs | :314 | （真实脚本 bug：`srcFrame.data` 未判空） | 崩；58 条断言未跑 |
| model-parsing.mjs | :49 | `plugins/privhub-svc-model/src/index.ts` | ERR_MODULE_NOT_FOUND |
| link-parsing.mjs | :42 | `plugins/privhub-svc-links/src/{linkparse,core,index}.ts` | ERR_MODULE_NOT_FOUND |
| office-doc.mjs | :199 | `plugins/privhub-svc-office/src/index.ts`（静态 import） | ERR_MODULE_NOT_FOUND |
| overview-aggregate.mjs | :26 | `plugins/privhub-project-dashboard/src/overview.ts` | ERR_MODULE_NOT_FOUND |
| kg-layout.mjs | :21 | `plugins/privhub-files-kg/client/index.js` | ERR_MODULE_NOT_FOUND |
| mindmap.mjs | :54 | `plugins/privhub-mindmap/client/*` | ERR_MODULE_NOT_FOUND |
| layer-nav.mjs | :108 | （真实脚本 bug：computed 混入 `{get,set}` 对象 → `fn.bind is not a function`） | 崩 |

另有两处**非崩溃但口径已失效**的 A 类断言：
- `file-exts.mjs`：扫描面把 `_deprecated-review` 当产品源码扫 → 4 处「越界」全是归档件；
  且备案表要求「5 个出处都在」，其中 `files-agent` 已归档 → 2 条恒红。
- `runtime-contract.mjs`：3 条「待命期间不运行」读 svc-rag / fulltext / files-agent → 恒红。
- `security.mjs`：S3×2 / S4 读 files-search / svc-rag 的 client → 3 条 ENOENT 失败。

### B 类 · 套件在测已砍 / 已归档的功能（大面积 404、AGENT-4040）
| 套件 | 通过/总数 | 典型失败 |
|---|---|---|
| first-screen | 4/8 | 完整清单 19 < 25；缺 search-view/tags/template/kg/wiki/rag-view slot |
| security | 4/9 | S2 发布页（publish 已归档）404；S16 清单 19 |
| hardening | 6/12 | 邀请码 404（files-invite 归档）、Office AI Key 404、S9 上传 401 |
| personal-space / personal-rename | 7/11、7/10 | 注册用户 `/api/projects` 401；管理员访问个人空间 200（应 403） |
| agent-sandbox | 3/16 | 全部 `AGENT-4040`（agent 网关已归档） |
| taskboard | 23/29 | 自定义列已废弃（产品明示）；「移到不存在列」404→400 |
| W-A ACL/近似去重 | 0/9 | 图谱/标签/查重接口 404 |
| 查重判定 / Q6 / Q7 | 2/6、3/6、0/5 | `/api/rag/dup`、`/cap/*` 404 |
| edit-lock | 2/12 | lock 插件已归档，全 404 |
| dashboard | 12/32 | project-dashboard 已归档 |
| roster | 6/28 | roster 已归档 |
| refcheck | 3/18 | refcheck 已归档 |
| link-id | 3/13 | svc-links 已归档 |
| cap | 3/19 | admin-cap 已归档（只剩 svc-cap 服务本体） |
| model-profiles | 1/16 | svc-model 已归档 |
| Webhook | 13/23 | file:changed/task:changed 投递收不到（见主报告 P0-4） |
| butler-lane | 4/14 | agent 网关已归档 |
| json-corruption | 54/79 | model/invite/dashboard 路由 404 |
| rag-resilience（A 批断言） | 崩溃 | svc-rag 归档后 `/rag/*` 全 404 |

### C 类 · 测试根残留污染（已消除）
本基线**已清空测试根**，所以基线里的 C 类只剩「上一轮崩溃留下的自然后果」，
例如 `生产冒烟 · 清理测试文件 残留 3`。注意：该条在清根后**仍然复现**，
根因不是残留，而是产品 bug（幽灵 `M.txt` 索引行，见主报告 P0-2）。

## 3. 结论

- 唯一可信基线：**HTTP 187/193/380；静态批 1273/96，另有 11 个脚本崩溃**，退出码 1。
- A 类崩溃是「让套件跑不完」的第一因，必须先修；修完才能看清 B 类的真实规模。
- 修复与复跑对比见主报告 `CC-PRIVHUB-REGRESSION-20261203.md`。
