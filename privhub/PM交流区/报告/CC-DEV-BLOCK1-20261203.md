# CC · PrivHub 第①块开发（后端安全与身份）交付报告（2026-12-03）

> 执行：cc（Claude Code 子智能体，有写权限）
> 范围：第①块 7 条后端安全/身份缺陷（用户表快照回流、/api/files/* 判权、角色值域统一、越级防呆、ACL roleMatches、审计/看板门槛、crypto 缺密钥守卫）
> 红线遵守：未碰 3180/3181 真实数据、未碰 data/secret.key、未动 deploy/、references/engine/、releases/、_deprecated-review/；未执行任何 git 命令；未执行写接口类运维动作（doctor/repair、store-ops、gitbackup、加密迁移）；只对隔离测试实例（3190/3197/3198/3199 及 run-all 自起实例）发请求。功能已砍项（水印/配额/AI/图谱/文件锁/模板/agent 记录）一律未实现未恢复。

---

## 一、逐条修复

### 1. 用户表快照回流（最高优先）— 已修

**问题**：I1（privhub-auth）注册/改密只写自己的内存表，core 的 `users` 是启动快照 → 新注册用户全站 401；admin 的 user-update/delete 用 core 旧快照整表回写 users.json → 运行期改动重启后丢失；`ownerOfPersonalDir` 读旧表 → 管理员越权读到他人个人空间。

**改法**（根修：两表合一，不是"注册后同步一下"）：
- `plugins/privhub-core/src/index.ts`
  - `PrivHubStore` 新增 `attachAuthStore({users, retiredDirs, saveUsers, loadUsers, initialLoad})`：core 直接**采用 I1 的 users / retiredDirs Map 引用**（同一实例），此后任一侧增删改对另一侧立即可见，不存在快照。接上后 `saveUsers()` 转调 I1 的 `saveUsers()`（users.json 唯一写入口）；`me()` / `requireUser()` 走 `userOf()`（即共享表）。
  - `ready` 合并 I1 的 `init`（`initialLoad`），保证 listen 前「表真的填好」；`reloadUsers()` 供蓝绿 reload（接上 I1 则调 I1 重读，否则退回本地 loadUsers）。
  - `loadUsers()` 原地 `clear()+set`（不再整体换 Map 引用，否则 core 脱离共享表）。
- `plugins/privhub-auth/src/index.ts`
  - `apply` 内 `attachToCore()`（reflect 取 core，带重试）；`init` 提前到 attach 之前，attach 复用同一 promise，避免两次并行 loadUsers 竞争。
  - `loadUsers()` 原地重填共享表；补上**从未被调用**的 `loadRetired()`（此前 I1 侧退休表恒空，旧名越权防护失效）。
- `src/main.ts`：`/runtime/reload` 的 `users` 改为 `ctx.privhub.reloadUsers()`（蓝绿语义：新加共享可写状态必须有 reload 且登记进清单）。

**验证**：新注册用户 `/me` 200、`/projects` 200；管理员读他人个人空间 403；重启后 project_admin 仍是 project_admin；admin 改密后重启不丢。

---

### 2. 8 条 /api/files/* 补判权 — 已修

**问题**：save/read/delete/soft-delete/restore/hard-delete/repoint/rename 只有 `requireUser`，任意登录用户可读写删任意文件（含他人个人空间）。

**改法**：
- `plugins/privhub-files/src/index.ts`
  - 新增 `authorizeById(res, u, id)`：主索引查行（不存在 404）→ `canAccess(project)` → 个人空间归属（`isPersonalDir` + `ownerOfPersonalDir !== u.username` → 403，管理员同样拒绝；覆盖退休旧名）。索引未就绪时放行，交 J2 自身 I3.resolve 给结构化错误（与 `/f/<id>` 同口径）。
  - 8 条路由在进入业务前调用它（create/tree/chunk-init 原本已有 canAccess，不动）。
- `plugins/privhub-admin-acl/src/index.ts`
  - `GUARD_PATHS` 补 `/privhub/api/files/*` 11 条：create/tree/chunk-init 走 body/query，save/read/delete/soft-delete/restore/hard-delete/repoint/rename 按文件 id 反查 project/path（新增 `resolveIndexEntry` + GET 分支 `resolveQuery`）。
  - 注意：ACL 层判的是「规则拒绝」，canAccess 与个人空间归属由 files 路由自身判（双层防线）。

**验证**：管理员/他人对个人空间文件 files/read、save、delete 全部 403；本人 200；管理员读普通项目文件 200。

---

### 3. 角色值域统一 — 已修

**问题**：auth 归一为 `sys_admin/project_admin/user` 落盘，core 的 `Role` 仅老三值、非法值改 `user`（把 project_admin 降级），svc-cap 的 `ROLE_LEVEL` 仅老三值（sys_admin 判 -1）。

**改法**：
- **新增单一来源** `plugins/privhub-core/src/roles.ts`：`Role`（新老两套并列）、`ROLE_RANK`、`roleRank`、`isRole`、`normalizeRole`（已知值原样保留）、`canonicalRole`（归一到新值域）、`roleAtLeast`、`isManagerRole`、`isSystemRole`。
- `privhub-core/src/index.ts`：删除内联 Role/ROLE_RANK/isRole/roleAtLeast/isManagerRole 定义，改为从 `./roles` 再导出（保留 `export type Role = 'system_admin' | 'admin' | 'user' | 'project_admin' | 'sys_admin'` 字面供旧契约）；`loadUsers` 角色归一走 `normalizeRole`（**project_admin 原样保留**，不再降级），系统管理员兜底同时认 `sys_admin`。
- `privhub-auth/src/index.ts`：Role/ROLE_RANK/isRole/roleAtLeast/isManagerRole 全部改为 `./roles` 的再导出；`normalizeRole` 走 `canonicalRole`（单一实现）。
- `privhub-svc-cap/src/core.ts`：`ROLE_LEVEL = SHARED_ROLE_RANK`（导入 `./roles`），sys_admin/system_admin=2、project_admin/admin=1。

**验证**：磁盘 project_admin → 重启后 `/me` 仍 project_admin（进程内重启实测）；cap 对 sys_admin 判最高级。

---

### 4. 越级防呆 — 已修

**问题**：admin 删除用户只拦 `username==='admin'`；重置密码无目标角色校验。项目管理员可重置/删除超管 → 提权。

**改法**：`plugins/privhub-admin/src/index.ts`
- user-delete：**越级判定先于**「不能删除主管理员」特判 —— `targetIsSystem && !actorIsSystem` → 403；再判最后一位超管（409）；再判删自己（400）。
- user-reset-password：`sysRole(rec.role) && !actorIsSystem` → 403。
- 与既有 user-update 的 actorIsSystem/targetIsSystem 同一套口径。

**验证**：project_admin 重置/删除超管均 403；超管原密码仍可登录（未被越级重置）。

---

### 5. ACL roleMatches 认新值 — 已修

**问题**：`svc-acl` 老规则对 project_admin 失效（roleMatches 只认 admin/system_admin 精确匹配）。

**改法**：`plugins/privhub-svc-acl/src/index.ts`
- `roleMatches` 改用共享 `roleRank`：完全相同命中；`user`(rank0) 规则只匹配 user（保持历史语义，不外溢管理层）；管理层规则(rank1) 匹配 ≥1（project_admin/admin/sys_admin 均命中）；超管规则(rank2) 只匹配超管。
- `rankOf` 改用共享 `roleRank`。

**验证**：老值 `admin` deny 规则对 project_admin 生效（403）；`user` deny 只拦普通用户、不误伤 project_admin；`sys_admin` deny 不误伤 project_admin。

---

### 6. 审计/状态看板门槛改超管 — 已修

**改法**：
- `plugins/privhub-svc-audit/src/index.ts:759-764`：`adminOnly` 门槛 `project_admin` → `sys_admin`（错误文案「仅系统管理员」）；`roleAtLeast` 改用共享实现。
- `plugins/privhub-status-board/src/index.ts:113-121`：同上；`roleAtLeast` 改用共享实现。

**验证**：普通用户审计 403；超管审计 200。

---

### 7. svc-crypto 缺密钥守卫 — 已修

**问题**：有密文但缺 secret.key 时 storage 正确拒启，但 svc-crypto 无守卫照常生成新密钥（旁路 REQ-2，旧密文永久不可解）。

**改法**：`plugins/privhub-svc-crypto/src/index.ts`
- 新增与 storage 同口径的 `findCiphertextFile()`（有界、跳符号链接、识别 PHENC1/PHAUD1 头）。
- `doEnsureKey()` 在 `writeFile(...,'wx')` 之前：密钥不存在且未设 `PRIVHUB_ALLOW_NEW_KEY=1` 时，扫描 data/ 与库根找密文；找到则抛错「检测到已有加密数据，但找不到对应密钥，拒绝自动生成新密钥」，绝不写新 key。

**验证**：删 secret.key 后重启 → 进程拒绝启动（exit 1）、日志明确拒绝、`secret.key` 未被重新生成；store-config 套件「没有偷偷生成新的 secret.key」由 ❌ 转 ✅。

---

## 二、附带修复（同一根因/相关链路，非清单但本块套件要求）

- **I1 `/me/display-name` 改名漏同步主索引**（personal-rename A 真实缺陷）：`plugins/privhub-auth/src/index.ts` 改名成功后补 `fileIndex.renameProject(oldDir, next)`，失败路径回滚索引 —— 否则扁平池下改名后列目录为空（「文件夹还在、文件全没了」）。core 的 changeDisplayName 本有此步，I1 此前漏。
- **前端角色徽标只认老值**：`plugins/privhub-shell/client/index.js` `roleBadgeText` 改走 `PrivHub.roleLabel`（新老两套值），此前 sys_admin 超管被显示成「用户」。

---

## 三、回归数字（修前 → 修后，同一命令 `node tests/run-all.mjs --spawn`）

| 指标 | 修前 | 修后 |
|---|---|---|
| HTTP 套件汇总行 | 187 通过 / 190 失败 / 377 | **202 通过 / 182 失败 / 384** |
| 全量断言（含静态批） | 1874 ✅ / 309 ❌ | **1907 ✅ / 298 ❌** |
| 退出码 | 1 | 1（剩余为已砍功能套件 + 与本块无关项） |

关键套件：

| 套件 | 修前 | 修后 | 说明 |
|---|---|---|---|
| personal-space | 7/4 | **12/0** | 全绿；新增 P0-1 files/* 判权断言 |
| personal-rename | 7/3 | **8/2** | A（改名后文件不丢）转绿；剩 2 条为 `/api/versions/*` 路由已归档（B 类） |
| hardening | 6/6 | **8/5** | S9 真实判别转绿；新增 P0-7 越级防呆用例转绿；剩 5 条为邀请码/Office AI 归档（B 类） |
| me-rules | 10/0 | **10/0** | 全绿 |
| roles（静态） | 94/0 | **101/0** | 新增值域/ACL/门槛/crypto 源码契约断言 |
| store-config（静态） | 40/1 | **41/0** | 「没有偷偷生成新的 secret.key」转绿 |
| acl-role-values（新增） | — | **6/0** | 老值 ACL 规则对新值 project_admin 生效 |
| security | 4/2 | 4/2 | 剩余 2 条：publish 归档 + 清单数阈值（B 类，非本块） |
| selfservice | 9/2 | 9/2 | 剩余 2 条：`/api/fulltext/search` 归档（B 类） |

> 说明：`security`/`selfservice`/`personal-rename` 的剩余失败均为**已归档功能路由 404**（publish / fulltext / versions），与审计报告 B 类一致，不归本块。`cap`/`model-profiles` 等套件失败仍是 admin-cap/svc-model 归档，本块未触碰。审计可靠性静态套件「新写入的审计记录齐全」修前修后均失败（同一条，与本块无关）。

---

## 四、改动文件清单

**产品源码**
```
plugins/privhub-core/src/roles.ts                 （新增：角色值域单一来源）
plugins/privhub-core/src/index.ts                 （共享账号表 attachAuthStore/reloadUsers、角色归一、me/userOf、ready 合并）
plugins/privhub-auth/src/index.ts                 （共享表接入、loadRetired 补调、角色再导出、改名同步索引、init 单飞）
plugins/privhub-admin/src/index.ts                （删除/重置密码越级防呆）
plugins/privhub-files/src/index.ts                （authorizeById + 8 条路由判权、PrivHubLike 补 isPersonalDir/ownerOfPersonalDir）
plugins/privhub-admin-acl/src/index.ts            （GUARD_PATHS 补 files/*、resolveIndexEntry、GET resolveQuery）
plugins/privhub-svc-acl/src/index.ts              （roleMatches/rankOf 走共享 roleRank）
plugins/privhub-svc-cap/src/core.ts               （ROLE_LEVEL 走共享 ROLE_RANK）
plugins/privhub-svc-audit/src/index.ts            （门槛 sys_admin、roleAtLeast 共享）
plugins/privhub-status-board/src/index.ts         （门槛 sys_admin、roleAtLeast 共享）
plugins/privhub-svc-crypto/src/index.ts           （缺密钥守卫 + findCiphertextFile）
plugins/privhub-shell/client/index.js             （角色徽标认新值）
src/main.ts                                       （reload users 走 reloadUsers）
```

**测试**
```
tests/roles.mjs                （值域单一来源/ACL/门槛/crypto 源码契约断言；原 ROLE_RANK 断言指向 roles.ts）
tests/personal-space.mjs       （P0-1 files/* 按 id 判权：他人个人空间 403、本人 200）
tests/hardening.mjs            （P0-7 project_admin 不得重置/删除超管）
tests/acl-role-values.mjs      （新增：老值 ACL 规则对新值 project_admin 生效）
tests/run-all.mjs              （注册 acl-role-values 套件，置于末尾避免 ACL 残留污染）
```

**未动**：tests/run-all.mjs 的 `cleanTestRootData` 护栏逻辑（仅追加套件注册）；已砍功能套件断言语义；隔离区。

---

## 五、声明

- **未碰真实数据**：全程只用 3190（run-all 自起）与临时探针 3197/3198/3199（均已停止并清理）；从未监听/访问 3180/3181；未读写仓库真实 `data/`、`data-files/`、`data/secret.key`。
- **未执行任何 git 命令**。
- **未动隔离区**：`_deprecated-review/**`、`references/engine/**`、`releases/**`、`deploy/**` 零改动。
- **未执行写接口类运维动作**（doctor/repair、store-ops、gitbackup/commit、加密迁移）。
- **未删任何测试**：所有套件断言保留；新增断言均按现有 createSuite/ok/eq 手写风格，未引入框架。
- **蓝绿语义**：共享账号表新增可写内存态，已暴露 `reloadUsers()` 并登记进 main.ts `/runtime/reload` 清单。
