/**
 * 高危 doctor 修复动作禁用回归（index-pool / pool-orphan / legacy-source）
 *
 * 背景：2026-12-17 独立安全分析（PM交流区/报告/悬空索引安全处置分析-20261217.md）
 * 确认这三个 repair 分支的判据口径错误，一键修复会造成不可逆误删：
 *   - index-pool：漏了 check 侧的 legacyFallback 排除 → 误摘 642 条（含 380 能打开）
 *   - pool-orphan：.pool 伪项目 physicalId 错位 → 删 229 个池文件（含 190 活文件）
 *   - legacy-source：生产 issue#8 的 38901 条 legacy 会被一次性摘光；
 *     且 checkLegacy 的计数被 MAX_SAMPLES 截断成 20，少报诱导误点
 *
 * 本套件用假 fileindex 直接驱动真身 DoctorService（进程内 import .ts，需 tsx），
 * 确定性地制造三处 dangling 状态，断言：
 *   1. runChecks 里这三个 action 一律 fixable:false（只读 check 仍照常报问题与真实总数）
 *   2. repair(id) 对这三个 id 直接拒绝（PRIVHUB_REPAIR_DISABLED），且不删任何字节/索引行
 *   3. 非高危 action（trash）保持 fixable:true 且 repair 仍可执行 —— 改动面=缺陷面
 *   4. legacy 计数报真实数（25），不是被截断的 20
 *
 * 运行：node --import tsx/esm tests/doctor-repair-disabled.mjs
 * @module tests/doctor-repair-disabled
 */

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DoctorService } from '../plugins/privhub-svc-doctor/src/index.ts'

let pass = 0
let fail = 0
const failures = []
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}

const DISABLED = ['index-pool', 'pool-orphan', 'legacy-source']
const CODE = 'PRIVHUB_REPAIR_DISABLED'

const tmp = mkdtempSync(join(tmpdir(), 'ph-doctor-disable-'))
const pool = join(tmp, '.pool')
mkdirSync(pool, { recursive: true })
/* 活池文件（被索引引用）与孤儿池文件（无人引用）—— 验证 repair 被拒后字节仍在。 */
writeFileSync(join(pool, 'alive.pool'), 'alive-bytes')
writeFileSync(join(pool, 'orphan.pool'), 'orphan-bytes')

/* 1 条真悬空 pool 行 + 1 条活 pool 行 + 25 条 legacy 悬空行 + 1 条回收站悬空行。 */
const liveEntries = [
  { id: 'dead-1', project: 'P', virtualPath: 'dead.txt', source: 'pool', physicalId: 'gone', size: 10, isDir: false },
  { id: 'alive-1', project: 'P', virtualPath: 'alive.txt', source: 'pool', physicalId: 'alive', size: 11, isDir: false },
  ...Array.from({ length: 25 }, (_, i) => ({
    id: 'leg-' + i, project: 'L', virtualPath: 'old' + i + '.txt',
    source: 'legacy', physicalId: 'leg' + i, size: 8, isDir: false,
  })),
]
const trashedEntries = [
  { id: 'trash-1', project: 'P', virtualPath: 'old.txt', source: 'pool', physicalId: 'trashgone', size: 5, isDir: false },
]

const removedIds = []
const fi = {
  poolDir: pool,
  /* legacyFallbackPath 用 fileindex.dataFiles 拼老布局路径；指向不存在的临时目录，
   * 于是 dead-1 被判真悬空（而不是"未进池"）。 */
  dataFiles: join(tmp, 'data-files'),
  all: () => liveEntries,
  listTrash: () => trashedEntries,
  resolvePhysical(e) {
    const id = String(e.physicalId || '')
    if (id === 'alive') return join(pool, 'alive.pool')           // 活文件，真实存在
    if (id === 'gone' || id === 'trashgone') return join(pool, id + '.pool') // 不存在 → dangling
    return join(tmp, 'oldroot', id)                                // legacy 老根已搬走 → dangling
  },
  removeEntry(id) { removedIds.push(id); return true },
  async flushNow() {},
}

const ctx = {
  reflect: { get: (key) => (key === 'fileindex' ? fi : null) },
  storage: { fileLibPlain: true, keyOrigin: 'file' },
  privhub: { dataRoot: tmp, codeRoot: tmp },
}
const svc = new DoctorService(ctx)

console.log('── 1. runChecks：高危项 fixable:false，只读报告保留真实数字 ──')
const report = await svc.runChecks()
const byId = Object.fromEntries((report.checks || []).map((c) => [c.id, c]))

for (const id of DISABLED) {
  ok(!!byId[id], '自检报告含 ' + id + ' 项（只读 check 保留）')
  ok(byId[id] && byId[id].fixable === false, id + ' 的 fixable 必须为 false（不可一键修）')
}
ok(byId['index-pool'] && byId['index-pool'].status === 'error', 'index-pool 仍报 error（只读检查不被阉割）')
ok(byId['pool-orphan'] && byId['pool-orphan'].status === 'warn', 'pool-orphan 仍报 warn')
ok(byId['legacy-source'] && byId['legacy-source'].status === 'error', 'legacy-source 仍报 error')
ok(String(byId['legacy-source']?.detail || '').includes('25'),
  'legacy 报真实数 25（截断成 20 会诱导误点）')
ok(!String(byId['legacy-source']?.detail || '').includes('20 个老库条目'),
  'legacy 详情不再出现「20 个老库条目」的少报文案')

/* 非高危项不受影响：回收站有断链 → 仍 warn + fixable:true。 */
ok(byId['trash'] && byId['trash'].fixable === true,
  '非高危项 trash 仍 fixable:true（改动面=缺陷面，未误伤其它修复）')
ok(report.fixableCount === 1 && report.checks.find((c) => c.id === 'trash'),
  'fixableCount 只统计非高危项（实际 ' + report.fixableCount + '）')

console.log('── 2. repair：三个 id 直接拒绝，且零写盘 ──')
for (const id of DISABLED) {
  const r = await svc.repair(id)
  ok(r.ok === false, 'repair(' + id + ') 被拒绝（ok=false）')
  ok(String(r.error || '').includes(CODE), 'repair(' + id + ') 的错误点名 ' + CODE)
}
ok(existsSync(join(pool, 'orphan.pool')), '拒绝后孤儿池文件仍在（未执行删除）')
ok(existsSync(join(pool, 'alive.pool')), '拒绝后活池文件仍在')
ok(removedIds.length === 0, '拒绝后没有任何索引条目被摘除（实际 ' + removedIds.length + '）')

console.log('── 3. 非高危 repair 仍然可用 ──')
const okRepair = await svc.repair('trash')
ok(okRepair.ok === true, 'repair(trash) 仍可执行（高危禁用未波及其它动作）')
ok(removedIds.includes('trash-1'), 'repair(trash) 确实摘除了目标条目')

try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响断言 */ }

console.log(`\n${'='.repeat(56)}`)
console.log(`  高危修复禁用回归：${pass} 通过 / ${fail} 失败`)
if (failures.length) console.log('  失败项：\n    - ' + failures.join('\n    - '))
console.log('='.repeat(56))
process.exit(fail === 0 ? 0 : 1)
