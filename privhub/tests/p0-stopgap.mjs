/**
 * tests/p0-stopgap.mjs — 2026-12-10 P0 止血批次回归断言（静态源码级，不需要服务）
 *
 * 覆盖：
 *   D2  files.save 判据改 encrypted；repoint 同步清/置 encrypted 标记；
 *   D1  ensureBlockFormat 在 plainAll 下早退；auditEncryptBlock 在 plainAll 下返回明文行；
 *   D3  admin /storage/migrate 与 storeops encrypt 在 plainAll 下拒绝；前端隐藏按钮；启动催促日志不打印；
 *   总开关  Config.plainAll 默认 false + env PRIVHUB_PLAIN_ALL + 四个写入口前置判断；
 *   备份   orchestrator 的定时条件不再 !catchUp 恒真，due 不再绑死 catchUp；
 *   脚本   verify-plaintext / migrate-store 存在且默认 dry-run、--apply 拒绝。
 *
 * 静态源码级断言的理由：这些守卫都是编译期分支，行为需特定开关/迁移态才能端到端触发，
 * 本批（第 1 批：止血 + 开关骨架）只交付代码与骨架，不接真实写；用源码断言钉死防回退。
 */
import { readFileSync, existsSync } from 'node:fs'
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

console.log('=== P0 止血回归（静态源码级）===')

/* ---- D2: files.save 判据 ---- */
const files = src('plugins/privhub-files/src/index.ts')
ok(/store\.write\(bytes,\s*project,\s*input\.isEncrypted === true \|\| entry\.encrypted === true/.test(files),
  'D2 files.save 用 entry.encrypted===true 判加密（不再用 md5 判据）')
ok(!/entry\.md5 !== undefined/.test(files), 'D2 files.save 里 md5 误判据已消失')

/* ---- D2 配套: repoint 同步 encrypted 标记 ---- */
const ia = src('plugins/privhub-svc-fileindex/src/index-api.ts')
const repointBlock = ia.slice(ia.indexOf('repoint(input:'), ia.indexOf('/* ========== 6. softDelete'))
ok(/if \(\/\\\.enc\$\/i\.test\(input\.physical_name\)\) x\.encrypted = true/.test(repointBlock),
  'D2 repoint 新名 .enc → 置 encrypted=true')
ok(/else delete x\.encrypted/.test(repointBlock), 'D2 repoint 新名明文 → 删 encrypted 标记')

/* ---- D1: 审计明文模式早退 + 明文块 ---- */
const audit = src('plugins/privhub-svc-audit/src/index.ts')
const doMigrate = audit.slice(audit.indexOf('private async doMigrate'), audit.indexOf('private async readStore'))
ok(/\.plaintextAll === true\) return/.test(doMigrate), 'D1 doMigrate 在 plainAll 下直接 return（不重新加密明文账本）')

/* ---- 总开关: Config 默认关 + env + 四写入口 ---- */
const storage = src('plugins/privhub-svc-storage/src/index.ts')
ok(/plainAll: z\.boolean\(\)\.default\(false\)/.test(storage), '总开关 plainAll 默认 false（保持现状可回滚）')
ok(/process\.env\.PRIVHUB_PLAIN_ALL/.test(storage), '总开关读 env PRIVHUB_PLAIN_ALL')
ok(/get plaintextAll\(\): boolean \{ return this\.plainAll \}/.test(storage), '总开关暴露 plaintextAll getter 供审计/admin 读')
ok(/if \(!this\.enabled \|\| this\.plainAll\) return plain/.test(storage), '写入口 encryptBuffer 在 plainAll 下明文直通')
ok(/if \(!this\.enabled \|\| this\.plainAll \|\| this\.isPlainPath\(file\)\)/.test(storage), '写入口 createWriteStream 在 plainAll 下走裸流')
ok(/if \(!encrypt \|\| this\.plainAll\)/.test(storage), '写入口 createForcedWriteStream 在 plainAll 下忽略强制加密')
ok(/if \(this\.plainAll\) return Buffer\.from\(plain \+ '\\n', 'utf8'\)/.test(storage), '写入口 auditEncryptBlock 在 plainAll 下返回明文行+换行')
const auditEnc = storage.slice(storage.indexOf('async auditEncryptBlock'))
ok(/if \(this\.plainAll\)/.test(auditEnc), 'auditEncryptBlock 明文分支位于函数起始（先于 ensureKey）')
ok(!/this\.plainAll/.test(storage.slice(storage.indexOf('async decryptBuffer('), storage.indexOf('issue #7：线程池版解密'))),
  '读路径 decryptBuffer 不含 plainAll 分支（存量密文照常解，回滚可读）')

/* ---- D3: admin /storage/migrate 410 + storeops encrypt 410 + 前端隐藏 + 启动催促消失 ---- */
const admin = src('plugins/privhub-admin/src/index.ts')
const migBlock = admin.slice(admin.indexOf("'/privhub/api/storage/migrate'"), admin.indexOf("}, 'storage-migrate')"))
ok(/\.plaintextAll === true\)/.test(migBlock) && /json\(res, 410/.test(migBlock), 'D3 admin /storage/migrate 在 plainAll 下返回 410')
const ops = src('plugins/privhub-svc-storage/src/storeops/index.ts')
ok(/mode === 'encrypt' && .*plaintextAll === true/.test(ops) && /json\(res, 410/.test(ops),
  'D3 storeops move mode=encrypt 在 plainAll 下返回 410')
ok((ops.match(/mode === 'encrypt' && .*plaintextAll === true/g) || []).length >= 2,
  'D3 storeops move 与 transform 两处 encrypt 都被 410 守卫')
const panel = src('plugins/privhub-admin-console/client/storage-panel.js')
ok(/v-if="!plainAll && plainFiles\.total > 0"/.test(panel), 'D3 前端「一键迁移为密文」按钮在 plainAll 下隐藏')
ok(/this\.plainAll = !!/.test(panel), 'D3 前端从 settings effective.plainAll 读取开关')
const settings = src('plugins/privhub-shell/server/settings.ts')
ok(/effective: \{[\s\S]{0,300}plainAll:/.test(settings), 'D3 settings.effective 下发 plainAll 给前端')
ok(/if \(svc\.plaintextAll\) return/.test(storage), 'D3 启动明文催促日志在 plainAll 下不打印')

/* ---- 备份 60s bug ---- */
const orch = src('plugins/privhub-git-backup/src/orchestrator.ts')
ok(!/if \(!catchUp \|\| due\)/.test(orch), '备份：旧 !catchUp||due 恒真条件已移除')
ok(/const due = Date\.now\(\) - state\.lastRunAt >= periodMs/.test(orch), '备份：due 不再绑死 catchUp（按 interval 判定）')
ok(/if \(due\) \{/.test(orch), '备份：只有 due 为真才跑全量')

/* ---- 两个脚本骨架 ---- */
for (const s of ['verify-plaintext.mjs', 'migrate-store.mjs']) {
  ok(existsSync(join(ROOT, 'scripts', s)), '脚本存在：scripts/' + s)
  const body = src('scripts/' + s)
  ok(/--apply/.test(body) && /process\.exit\(2\)|拒绝/.test(body), '脚本 ' + s + ' --apply 默认拒绝（本批不接真实写）')
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
