# 任务 C · 插件家族收敛合并方案（2026-11-24，privhub-task-c 起草）

> 基线：重构前 66 套件全绿（run-all.mjs --spawn）。本文档是 C 项的执行蓝图与凭据表。
> 摸底日期 2026-11-24；基线跑测结果见文末。

## 一、摸底结论（为什么这么合）

装配机制（`src/main.ts`）：
- L1/L2 手动挂载：`CORE_PLUGINS` 集合 + 顶部静态 import。svc-storage / svc-volumes / svc-storeinfo / storeops 都在其中。
- L3 自动发现：扫 `plugins/<目录>/src/index.ts`（按目录名排序）。office 四件、shell-favorites/recent/settings/agent-console 都在 L3。
- 前端：`privhub-shell/server/index.ts` 扫 `plugins/*/client/manifest.json` 聚合；entry = `/privhub-plugins/<目录名>/index.js`；静态资源按目录名映射。

时序红线（合并时必须原样保留的语义）：
1. svc-storage 必须最先挂（所有人 inject 它）。
2. svc-volumes inject 只有 `['storage']`——实例在装配期就建（fileindex 在 core 之前构造，要 reflect 到 volumes），路由延后到 privhub 就绪（apply 内轮询）。
3. svc-storeinfo / storeops inject `['privhub','audit','storage']`，storeops 经 `reflect.get('storeinfo',false)` 探测 storeinfo。
4. shell-recent 监听 `personal:renamed`（eventBus），favorites/recent/settings 都写 data/*.json（复用 core 的 json/readBody/readJsonStore 工具）。

## 二、合并方案表

### office 家族：4 → 1（幸存者 privhub-files-office，改名归位）
| 原插件 | 去向 | 理由 |
|---|---|---|
| privhub-files-office | **幸存者**，目录改名 privhub-files-office-suite | L3 自动发现按目录扫描；office/office-ui/office-ai 都 inject `office`（svc-office 提供），可并；office2 也 inject office+lock。 |
| privhub-files-office-ui | 并入幸存者 | read/write/convert-doc 路由原样搬；client index.js(浮层) 并入幸存者 client。 |
| privhub-files-office-ai | 并入幸存者 | ai/office/* 五路由 + office-api.json 密钥库原样搬。 |
| privhub-files-office2 | 并入幸存者 | office2/lock|raw|save 三路由 + client/vendor(10MB)+view.html 整体移动；viewers.register 声明并入幸存者 client。 |

路由全部保留：/office-preview、/office/read、/office/write、/office/convert-doc、
/ai/office/{schema,read,write,keys}、/office2/{lock,raw,save}。manifest 合一（slots=[office-editor]）。

### shell 家族：6 → 2（幸存者 privhub-shell ＋ privhub-shell-home 不动）
| 原插件 | 去向 | 理由 |
|---|---|---|
| privhub-shell | **幸存者**（骨架） | 骨架红线不动，只增补 server 路由与 client 组件。 |
| privhub-shell-favorites | 并入 privhub-shell | 路由 /favorites、client FavView、manifest barItems 并入。 |
| privhub-shell-recent | 并入 privhub-shell | 路由 /recent、user-area 下拉、personal:renamed 监听并入。 |
| privhub-shell-settings | 并入 privhub-shell | 路由 /settings（含 store.json 双写）+ settings/admin-settings slot 并入。 |
| privhub-shell-agent-console | 并入 privhub-shell | agent-view slot 组件并入（server 侧空壳直接删）。 |
| privhub-shell-home | **不动**（client-only） | index.html:2284/2296 红线点名它；注释可改但槽位挂载名不能改。 |

### 存储运维家族：5 → 2（幸存者 privhub-svc-storage ＋ privhub-store-ops 不动）
| 原插件 | 去向 | 理由 |
|---|---|---|
| privhub-svc-storage | **幸存者** | storage 是全仓最早挂载的 L2，所有人的加密底座；api 形状（readText/writeText/isEncrypted/plainSize/readBuffer…）不变，Context 声明 `storage` 类型不变。 |
| privhub-svc-volumes | 并入幸存者 | **保留 VolumeService 独立类**，改由 storage.apply 内 `new VolumeService(ctx, config.volumes)` 并挂 `ctx.volumes`；保持 inject=['storage'] 语义（实例装配期建，路由延后到 privhub 就绪轮询）。ctx.reflect.get('volumes') 取到的还是同一个实例。 |
| privhub-svc-storeinfo | 并入幸存者 | **保留 StoreInfoService 独立类**，storage.apply 内挂 `ctx.storeinfo`（inject 含 privhub，触发待激活语义——storage 本身无 inject 依赖、storeinfo 挂载点在其后，语义等价原状）。 |
| privhub-storeops | 并入幸存者 | 同上挂 `ctx.storeops`；storeopsOf 探测改从 ctx.storeops 直接取（同进程同文件，无需再走 reflect）。 |
| privhub-store-ops | **不动**（client-only 前端面板） | 路由 key ops/storeops 与 admin-console 路由表解耦（只认 slot 不认目录）；server 端无该目录依赖。 |

main.ts 变更：删 svcVolumes/svcStoreinfo/storeops 三行 import、三行 mount、CORE_PLUGINS 三个名字；
config 透传 volumes/storeinfo/storeops 子配置（保持原 mount 配置值）。
fileindex 的 `volumesOrNull()` reflect 探测拿到的仍是同一实例（VolumeService 在 storage.apply 里挂 ctx）。

## 三、manifest / 前端 slot 调整
- privhub-files-office-suite：slots=[office-editor]（office-ui 的浮层 + office2 的 viewer 声明都挂在它下面）。
- privhub-shell：slots 增加 fav-view / settings / admin-settings / agent-view / user-area(recent 下拉)；barItems 并入 favorites/settings/agent-console 的条目。
- 存储家族：幸存者 svc-storage 无 client；store-ops 的 manifest 不动。

## 四、测试迁移
- storeinfo-verify / storeops-verify / storeops-panel-verify 不在 run-all 清单（run-all 用内嵌 20 套 + 29 静态）；
  `node tests/storeinfo-verify.mjs --import tsx/esm` 等单测仍要手动跑一遍。
- office-doc / file-exts / integrity / personal-ui / hardening（office-ai key 流程）/ format-matrix（office 路由实驱）在 run-all 清单内，
  合并后必须全绿——引用面修改只动「插件 id 字符串」与「目录名」，不动断言逻辑（integrity 对 office-ui/ai 的 readBody 源码断言改为指向幸存者文件）。

## 五、红线自检
- 稳定 ID / 索引表 / 扁平池 / 内存态+显式写回 / 事件广播 / 蓝绿双槽：一律不改逻辑，只搬位置。
- admin 插件、frontend/index.html、加密逻辑：零修改。
- 3180/3181 不碰；deploy/ 不碰；git 命令不执行。

## 六、基线（合并前）
- 待基线跑测结果出来后补记（第一次跑 exit 1，正在复核是否环境噪音）。
