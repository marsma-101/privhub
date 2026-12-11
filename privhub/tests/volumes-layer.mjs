/**
 * tests/volumes-layer.mjs — 第 2 批「三层卷落地」回归断言
 *
 * 覆盖（派工单 §5 五类）：
 *   1. homeVolumeId 归属卷配置（store 字段 / 配置入口 / 下沉优先读它）
 *   2. purpose:'backup' 备份专用标记不参与分层（pickColdVolume / 前端入口 / setHome 拒绝）
 *   3. 上传真传 volumeId（files.create 收到 ut.volumeId）、保存带卷号
 *   4. 前端「设为默认」按钮对所有卷开放（去掉 isSystemRoot 限制）
 *   5. 下沉目标改归属卷 + MIN_TIERING_BYTES 可配默认 0 + 回收站参与搬移 + 空闲信号触发
 *
 * 静态断言钉死防回退；纯函数用真身 import() 实测（走 tsx）——
 * 这些行为需特定卷配置/定时态才端到端触发，静态 + 纯函数实测组合最稳且零副作用。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const src = (p) => readFileSync(join(ROOT, p), 'utf8')

let pass = 0
let fail = 0
function ok(cond, label) {
  if (cond) { pass++; console.log('  ✅ ' + label) }
  else { fail++; console.log('  ❌ ' + label) }
}

console.log('=== 三层卷落地回归 ===')

/* ---- 1. homeVolumeId 归属卷配置 ---- */
const vc = src('plugins/privhub-svc-storage/src/volumes/volumes-core.ts')
ok(/homeVolumeId:\s*string \| null/.test(vc), 'A1 VolumeStore 新增 homeVolumeId 字段（与 defaultVolumeId 区分）')
ok(/minTieringBytes:\s*number/.test(vc), 'A1 VolumeStore 新增 minTieringBytes 可配门槛')
ok(/homeVolumeId:\s*null,\s*\n?\s*minTieringBytes:\s*0/.test(vc), 'A1 emptyVolumeStore 默认 home=null / min=0（不设就用默认，Q6）')
ok(/out\.homeVolumeId = hid !== '' && seen\.has\(hid\)/.test(vc), 'A1 normalize 把悬空 homeVolumeId 当作没配（指向不存在卷自动清空）')
const vi = src('plugins/privhub-svc-storage/src/volumes/index.ts')
ok(/get homeVolumeId\(\): string \| null \{ return this\.store\.homeVolumeId \}/.test(vi), 'A1 VolumeService 暴露 homeVolumeId getter')
ok(/async setHome\(/.test(vi), 'A1 VolumeService 增 setHome 设置入口')
const vr = src('plugins/privhub-svc-storage/src/volumes/routes.ts')
ok(/homeVolumeId: svc\.homeVolumeId/.test(vr), 'A1 volumes/list 下发 homeVolumeId 给前端')
ok(/if \(body\.homeVolumeId !== undefined\)/.test(vr), 'A1 /volumes/settings 接受 homeVolumeId')

/* ---- 2. purpose:'backup' 备份专用标记 ---- */
ok(/export type VolumePurpose = 'backup'/.test(vc), 'A2 新增 VolumePurpose 用途标记类型')
ok(/purpose\?: VolumePurpose/.test(vc), 'A2 VolumeRecord 带 purpose 字段')
ok(/export function isBackupVolume\(/.test(vc), 'A2 导出 isBackupVolume 判定')
ok(/if \(isBackupVolume\(v\)\) return false/.test(vc), 'A2 pickColdVolume 排除备份专用卷（不参与分层写入）')
ok(/if \(isBackupVolume\(v\)\) return \{ ok: false, error: '备份专用卷不能设为归属卷' \}/.test(vi), 'A2 setHome 拒绝备份专用卷')
ok(/purpose: body\.purpose === 'backup'/.test(vr), 'A2 /volumes/add 与 /update 接受 purpose:backup 入口')
const panel = src('plugins/privhub-admin-console/client/storage-panel.js')

/* ---- 3. 上传真传 volumeId / 保存带卷号 ---- */
const files = src('plugins/privhub-files/src/index.ts')
ok(/svc\.create\(\{ bytes, project, logicalPath: vp, actor: u\.username, volumeId: ut\.volumeId \?\? null \}\)/.test(files),
  'A3 上传把 resolveUploadTarget 算出的 volumeId 真传给 create（假开关已修）')
ok(/store\.write\(bytes, project,[\s\S]{0,400}volumeId: entry\.volumeId \?\? null/.test(files),
  'A3 files.save 保存时带条目 volumeId（不再落回默认卷）')

/* ---- 4. 前端「设为默认」按钮对所有卷开放 ---- */
ok(!/v-if="v\.isSystemRoot && data && data\.defaultVolumeId !== v\.id"/.test(panel),
  'A4 前端「设为默认」按钮已去掉 v.isSystemRoot 限制')
ok(/v-if="data && data\.defaultVolumeId !== v\.id"[\s\S]{0,120}@click="setDefault\(v\.id\)"/.test(panel),
  'A4 「设为默认」按钮对所有卷显示（权限仍由后端 adminOnly 控制）')

/* ---- 5. 下沉目标改归属卷 + 门槛 + 回收站 + 空闲触发 ---- */
ok(/if \(store\.homeVolumeId\) \{[\s\S]{0,300}const home = store\.volumes\.find/.test(vc), 'A5 pickColdVolume 优先读 homeVolumeId（归属卷为下沉目标）')
ok(/if \(!worthTiering\(c\.size, this\.store\.minTieringBytes\)\)/.test(vi), 'A5 runTiering 按可配门槛过滤（默认 0，小文件也搬）')
ok(/export function worthTiering\(size: number, threshold = 0\)/.test(vc), 'A5 worthTiering 默认门槛 0')
const tier = src('plugins/privhub-svc-fileindex/src/tiering.ts')
ok(!/e\.trashed !== true/.test(tier), 'A5 分层候选不再排除 trashed（回收站文件参与搬移）')
ok(/getIdle\?: \(\) => boolean/.test(tier), 'A5 createTieringRunner 接受 getIdle 空闲信号')
ok(/IDLE_QUIET_MS|IDLE_COOLDOWN_MS/.test(tier), 'A5 start() 含空闲静默 + 冷却触发逻辑')
const fi = src('plugins/privhub-svc-fileindex/src/index.ts')
ok(/createTieringRunner\([\s\S]{0,1400}writesInFlight/.test(fi), 'A5 空闲闭包读 core.writesInFlight（在途写归零）')
ok(/chunk_sessions\.json/.test(fi.slice(fi.indexOf('createTieringRunner('))), 'A5 空闲闭包读 chunk_sessions.json（无活跃上传）')
ok(/process\.memoryUsage\(\)/.test(fi.slice(fi.indexOf('createTieringRunner('), fi.indexOf('createTieringRunner(') + 2000)), 'A5 空闲闭包查 process.memoryUsage（内存正常）')

/* ---- 纯函数真身实测（import tsx） ---- */
const core = await import('../plugins/privhub-svc-storage/src/volumes/volumes-core.ts')
const mk = (id, role, purpose) => ({
  id, role, root: 'D:\\t-' + id.slice(1, 5), highWatermark: 10, enabled: true, createdAt: 0,
  ...(purpose ? { purpose } : {}),
})
const home = mk('Vaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'any')
const cold = mk('Vbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'cold')
const backup = mk('Vcccccccccccccccccccccccccccccccc', 'cold', 'backup')
const vols = [home, cold, backup]
const stats = new Map(vols.map((v) => [v.id, { online: true, total: 1000, free: 900, used: 100, usedPercent: 10 }]))
const base = { version: 1, volumes: vols, defaultVolumeId: null, minTieringBytes: 0, tieringEnabled: true }
ok(core.pickColdVolume({ ...base, homeVolumeId: home.id }, stats)?.id === home.id,
  'B1 实测：配 homeVolumeId → pickColdVolume 返回归属卷')
ok(core.pickColdVolume({ ...base, homeVolumeId: null }, stats)?.id === cold.id,
  'B1 实测：未配归属卷 → 回退 cold（存量行为不变）')
ok(core.pickColdVolume({ ...base, homeVolumeId: backup.id }, stats)?.id === cold.id,
  'B2 实测：归属卷误指备份专用 → 排除它、回退 cold（备份卷永不被写入）')
ok(core.isBackupVolume(backup) && !core.isBackupVolume(cold), 'B2 实测：isBackupVolume 正确识别 purpose:backup')
ok(core.worthTiering(1, 0) === true && core.worthTiering(1, 1048576) === false,
  'B5 实测：worthTiering 默认 0 搬小文件，配门槛则按门槛')
const norm = core.normalizeVolumeStore({
  version: 1, volumes: [home, backup], homeVolumeId: home.id, minTieringBytes: 2048, defaultVolumeId: 'bogus',
})
ok(norm.homeVolumeId === home.id && norm.minTieringBytes === 2048 && norm.defaultVolumeId === null,
  'B1 实测：normalize 保留 homeVolumeId/minTieringBytes，清掉悬空 defaultVolumeId')
ok(norm.volumes.find((v) => v.id === backup.id)?.purpose === 'backup',
  'B2 实测：normalize 保留 purpose:backup 标记')

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
