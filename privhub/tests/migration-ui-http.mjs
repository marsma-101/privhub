/**
 * migration-ui-http.mjs — 迁移界面信息展示改造 · 后端字段 HTTP 实测
 *
 * 针对主人 2026-12-18 生产端实测的两个痛点：
 *   1. 「路径漂移 203」无解释、无法点开明细 → storeinfo/status 须带 driftRecent[]
 *   2. 增量迁移「不知道迁了哪些」→ storeops/move-status 须带 movedRecent[]/skippedRecent[]
 *
 * 需要隔离服务在 3190（node tests/run-all.mjs --spawn 拉起的那台）：
 *   node tests/migration-ui-http.mjs
 * 绝不指向 3180/3181。
 */
import { loginOk, GET, ok } from './lib.mjs'

const admin = await loginOk('admin', 'admin123')

const st = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
ok(st.status === 200, 'storeinfo/status 200')
ok(typeof st.json.pathDrift === 'number', 'pathDrift 字段仍在（只改前端文案，不改口径）')
ok(Array.isArray(st.json.driftRecent), 'storeinfo/status 带 driftRecent[]（地址需校正逐条明细）')
if (st.json.driftRecent.length) {
  const d = st.json.driftRecent[0]
  ok(typeof d.virtualPath === 'string' && typeof d.recordedPath === 'string' && typeof d.resolvedPath === 'string',
    'driftRecent 条目含文件/原记位置/现在解析到')
}

const ms = await GET('/privhub/api/storeops/move-status', { token: admin })
ok(ms.status === 200, 'storeops/move-status 200')
ok(Array.isArray(ms.json.movedRecent), 'move-status 带 movedRecent[]（成功搬了哪些）')
ok(Array.isArray(ms.json.skippedRecent), 'move-status 带 skippedRecent[]（跳过明细）')
ok(Array.isArray(ms.json.failedRecent), 'failedRecent[] 仍在（既有失败明细不被替换）')

console.log(`  ✅ HTTP 实测：status.pathDrift=${st.json.pathDrift} driftRecent=${st.json.driftRecent.length} 条；`
  + `move-status.movedRecent=${ms.json.movedRecent.length} skippedRecent=${ms.json.skippedRecent.length} failedRecent=${ms.json.failedRecent.length}`)
