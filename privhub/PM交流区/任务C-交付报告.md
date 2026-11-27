# 任务 C · 插件家族收敛合并交付报告

工单：PrivHub 重构 C 项（收敛插件家族）
执行者：privhub-task-c
日期：2026-11-24
结论：**完成**。插件 71 → 61（office 4→1、shell 6→2、存储运维 5→2），全量回归与基线逐条一致（6 处已知红均非 C 项域），typecheck 全绿。

---

## 一、合并方案表（原插件 → 去向）

### office 家族 4 → 1
| 原插件 | 去向 |
|---|---|
| privhub-files-office | **幸存者**（目录名不变，免改 frontend/index.html 注释红线） |
| privhub-files-office-ui | 并入幸存者：服务端 `src/office-ui.ts`（registerOfficeUiRoutes），前端浮层内联进 `client/index.js` |
| privhub-files-office-ai | 并入幸存者：服务端 `src/office-ai.ts`（registerOfficeAiRoutes） |
| privhub-files-office2 | 并入幸存者：服务端 `src/office2.ts`（registerOffice2Routes）；前端 view.html/view.js/vendor(10MB univer)/scripts 移入 `client/` |

### shell 家族 6 → 2
| 原插件 | 去向 |
|---|---|
| privhub-shell | **幸存者**（骨架） |
| privhub-shell-favorites | 服务端 `server/favorites.ts`；前端 `client/favorites.js` |
| privhub-shell-recent | 服务端 `server/recent.ts`；前端 `client/recent.js`（user-area 复合组件，与 TopbarUser 同挂） |
| privhub-shell-settings | 服务端 `server/settings.ts`；前端 `client/settings.js` |
| privhub-shell-agent-console | 前端 `client/agent-console.js`（原插件 server 本就是空壳，删） |
| privhub-shell-home | **不动**（client-only；frontend/index.html 红线点名它的兜底提示，目录名不能变） |

### 存储运维家族 5 → 2
| 原插件 | 去向 |
|---|---|
| privhub-svc-storage | **幸存者**（加密底座，所有人 inject 它） |
| privhub-svc-volumes | 并入幸存者：`src/volumes/{index.ts, routes.ts, volumes-core.ts}`——VolumeService 独立类保留，由 storage.apply 装配（实例装配期建、路由 privhub 就绪后注册，时序与原状一致，fileindex 的 reflect.get('volumes') 拿到同一实例） |
| privhub-svc-storeinfo | 并入幸存者：`src/storeinfo/index.ts`（StoreInfoService 保留） |
| privhub-storeops | 并入幸存者：`src/storeops/{index.ts, mirror.ts}`（StoreOpsService 保留） |
| privhub-store-ops | **不动**（client-only 前端面板；admin-console 路由表只认 slot 不认目录） |

`src/main.ts` 变更：删 3 行 import + 3 行 mount + CORE_PLUGINS 3 个名字（volumes/storeinfo/storeops）。
插件目录总数：**71 → 61**。

## 二、路由变化清单

**删除的路由：0 条。** 全部对外 API 路径原样保留（含 GUARD_PATHS 登记的 8 条 office 路由、volumes 7 条、storeinfo 4 条、storeops 5 条）：

- office：`/office-preview`、`/office/read`、`/office/write`、`/office/convert-doc`、`/ai/office/{schema,read,write,keys}`、`/office2/{lock,raw,save}`（13 条）
- shell：`/shell/manifest`、`/help`（原有）+ 并入 `/favorites`、`/recent`、`/settings`（3 条）
- 存储：`/volumes/{list,add,update,remove,settings,probe,tiering-run}`、`/storeinfo/{scan,status,entries,cancel}`、`/storeops/{move,move-status,move-cancel,scan+build,status}`（16 条）

**唯一 URL 变化**（iframe 内部路径，非 API）：office2 预览页 `/privhub-plugins/privhub-files-office2/view.html` → `/privhub-plugins/privhub-files-office/view.html`（vendor 同步迁移）。
**manifest 合一**：privhub-shell 的 slots 增至 14 个（+fav-view/settings/admin-settings/agent-view），barItems 并入 6 条（收藏/智能体接入/智能体密钥/设置/系统设置）；privhub-files-office manifest slots=[office-editor]。

## 三、测试结果

| 阶段 | 套件汇总行 | 失败断言 |
|---|---|---|
| 基线（合并前） | 28 行汇总，66 套件 | 6 处（A批1 / office-doc 假.doc 4 / roles 系统卷按钮 1） |
| office 合并后 | 同上 | 同 6 处 |
| shell 合并后 | 同上 | 同 6 处 |
| 存储合并后（终态） | 同上 | 同 6 处（逐条与基线一致，**零新增红**） |

- 终态 run-all exit 1 的全部原因 = 基线已知红：A 批迁移面板 1（A 项域）、office-doc 假 .doc 4（本机缺 Python 环境所致，`spawn python3 ENOENT`）、roles 系统卷卸载按钮 1（admin 面板 UI 契约，A 项域）。
- 单测补充验证（均绿）：storeinfo-verify 41/0、storeops-verify 38/0、storeops-panel-verify 48/0、storage-migration 56/0、integrity 247/0、personal-ui 373/0、frontend-templates 80/0、iconbar 69/0、layer-nav 90/0。
- `npx tsc --noEmit`：0 错误。

## 四、逐处改动凭据（文件清单）

**office 家族**：`plugins/privhub-files-office/src/{index.ts,office2.ts,office-ui.ts,office-ai.ts}`、`client/{index.js,manifest.json}`、`client/view.html|view.js|vendor/*`（移入）、`package.json`、`scripts/univer-entry.js`（移入）、`.gitignore`、`package-lock.json`（移入）；删 `privhub-files-office2|office-ui|office-ai/` 三目录。
**shell 家族**：`plugins/privhub-shell/server/{index.ts,favorites.ts,recent.ts,settings.ts}`、`client/{index.js,manifest.json,favorites.js,recent.js,settings.js,agent-console.js}`；删 4 目录。
**存储家族**：`plugins/privhub-svc-storage/src/{index.ts,volumes/*,storeinfo/*,storeops/*}`；`src/main.ts`（import/CORE_PLUGINS/mount）；删 3 目录。
**测试同步**（路径迁移 + 桩补 bus + 挂载方式更新，断言逻辑未放宽未删除）：`tests/{office-doc,file-exts,integrity,personal-ui,iconbar,layer-nav,roles,storeinfo-verify,storeops-verify}.mjs`。

## 五、阻塞与遗留

1. **6 处基线已知红未修**（均先于本任务存在，域外：A 批迁移面板 1 + roles 卸载按钮 1 属 A 项；office-doc 假 .doc 4 是本机无真 Python 的环境问题）。修它们超出 C 项边界，未动。
2. **admin/src/index.ts 与 admin-console/routes.js、runtime/control.mjs 里还留着旧插件名的注释**（"由 privhub-svc-storeinfo+storeops 接管"等）——注释提及旧名不影响行为，且 admin 是 A 项地盘，未动，留 A 项顺手更新。
3. **`privhub-svc-storage` 未声明 `inject`（原状如此）**：并入服务的 audit hooks 改走 reflect 探测（audit 不在时静默跳过审计写入）。若日后想让审计强保证，可在 main.ts 给 storage 的 mount 传 inject —— 属行为变更，未做。
4. **删目录用的是文件系统删除**（本仓禁 git 命令）：三个家族共 10 个旧插件目录已从工作区移除；git 状态由主人/A 项收口时确认。
5. office2 viewer 的 `data-viewer` 锚点值保留 `privhub-files-office2`（宿主契约与既有测试认它），仅目录消失——如需把 viewer id 也改成 `privhub-files-office`，涉及 explorer-v3 锚点与 personal-ui 多处断言，收益为零，未做。

## 六、红线自检

- frontend/index.html：未动（mtime 2026-11-17）。
- admin 插件：未动（index.ts 的 9:26 mtime 是 A 项执行者的改动）。
- admin-acl / GUARD_PATHS：未动（office 8 条路由登记原样有效）。
- 加密逻辑：未动（secret.key mtime 2026-08-30；svc-storage 的加解密代码零改动，只在其 apply 末尾追加装配段）。
- 稳定 ID / 索引表 / 扁平池 / 内存态+显式写回 / 事件广播 / 蓝绿双槽：零改动。
- 全程未跑 3180/3181、未跑 integrity --release、未执行 git 命令。
