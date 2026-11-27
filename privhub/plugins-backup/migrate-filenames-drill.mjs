/**
 * 存量迁移脚本演练（验收第 11 条）：造假数据根 → dry → apply → 验证
 *  rename 完成 / 索引一致 / 旧池归零 / 下载内容不变（脚本层面=文件字节不变）。
 * 跑法：node --import tsx/esm tests/migrate-filenames-drill.mjs
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, copyFileSync } from 'node:fs'
import { createDecipheriv, createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const TESTROOT = join(HERE, '.testroot-f2drill')
const PORT = 3203

rmSync(TESTROOT, { recursive: true, force: true })
const DATA = join(TESTROOT, 'data-files')
/* 造存量形状：.pool/32hex.ext 三个文件（一明一密一零字节），索引同步登记。 */
mkdirSync(join(DATA, '.pool'), { recursive: true })
mkdirSync(join(TESTROOT, 'data'), { recursive: true })
mkdirSync(join(TESTROOT, 'config'), { recursive: true })

const SAMPLE_A = Buffer.from('A'.repeat(1024) + '-存量A-演练', 'utf8')
const SAMPLE_B = Buffer.from('B'.repeat(2048) + '-存量B-演练', 'utf8')

/* 密文文件：用真 storage 口径造（PHENC1 头 + GCM）——直接引 svc-storage 的 encryptBuffer。 */
process.env.PRIVHUB_ROOT = TESTROOT
process.env.PRIVHUB_DATA_ROOT = TESTROOT
const { StorageService } = await import('../plugins/privhub-svc-storage/src/index.ts')
void StorageService

/* 简化：直接用 crypto 造 PHENC1（与 storage 同格式）。 */
const { randomBytes, createCipheriv } = await import('node:crypto')
writeFileSync(join(TESTROOT, 'data', 'secret.key'), randomBytes(32), { flag: 'wx' })
const key = readFileSync(join(TESTROOT, 'data', 'secret.key'))
function enc(buf) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(buf), c.final()])
  return Buffer.concat([Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01]), iv, body, c.getAuthTag()])
}
const MAGIC8 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])

const HA = 'a'.repeat(32)
const HB = 'b'.repeat(32)
const HC = 'c'.repeat(32)
writeFileSync(join(DATA, '.pool', HA + '.txt'), SAMPLE_A)
writeFileSync(join(DATA, '.pool', HB + '.txt.enc'), enc(SAMPLE_B)) // 旧规范无 .enc，但演练容带（脚本两种都认）
writeFileSync(join(DATA, '.pool', HC + '.bin'), Buffer.alloc(0))

const MTIME_A = new Date('2026-08-30T10:00:00').getTime()
const MTIME_B = new Date('2026-11-01T10:00:00').getTime()
const MTIME_C = new Date('2026-11-20T10:00:00').getTime()

const entries = [
  { id: 'Fa', project: '演练项目', virtualPath: '存量A.txt', name: '存量A.txt', ext: 'txt', isDir: false, size: SAMPLE_A.length, mtime: MTIME_A, physicalId: HA, source: 'pool', aliases: [], createdAt: MTIME_A, at: MTIME_A },
  { id: 'Fb', project: '演练项目', virtualPath: '存量B.txt', name: '存量B.txt', ext: 'txt', isDir: false, size: SAMPLE_B.length, mtime: MTIME_B, physicalId: HB, source: 'pool', aliases: [], createdAt: MTIME_B, at: MTIME_B },
  { id: 'Fc', project: '演练项目', virtualPath: '存量C.bin', name: '存量C.bin', ext: 'bin', isDir: false, size: 0, mtime: MTIME_C, physicalId: HC, source: 'pool', aliases: [], createdAt: MTIME_C, at: MTIME_C },
]
/* 索引按明文 JSON 落盘（脚本两种形态都认）。 */
writeFileSync(join(TESTROOT, 'data', 'fileindex.json'), JSON.stringify({ version: 2, entries }), 'utf8')
/* 卷配置：明文双写口径，默认卷=flat（走 dataFiles）。 */
writeFileSync(join(TESTROOT, 'config', 'volumes.json'), JSON.stringify({ volumes: [] }), 'utf8')

for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
}

function runScript(extraArgs) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--import', 'tsx/esm', 'scripts/migrate-filenames.ts', ...extraArgs], {
      cwd: ROOT,
      env: { ...process.env, PRIVHUB_DATA_ROOT: TESTROOT, PRIVHUB_ALLOW_APPLY: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { out += d })
    p.on('exit', (code) => resolve({ code, out }))
  })
}

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✅ ' + msg) } else { fail++; console.log('  ❌ ' + msg) } }

/* ① dry-run：不动字节 */
const dry = await runScript(['--dry'])
ok(dry.code === 0, 'dry-run 退出 0')
ok(existsSync(join(DATA, '.pool', HA + '.txt')), 'dry-run 后旧池文件原样（未动字节）')
ok(/候选 3 条/.test(dry.out), 'dry-run 识别 3 条候选')

/* ② apply */
const apply = await runScript(['--apply'])
ok(apply.code === 0, 'apply 退出 0')
ok(!existsSync(join(DATA, '.pool', HA + '.txt')), '旧池哈希文件已改名（.pool 归零）')
const after = readdirSync(DATA).filter((n) => !n.startsWith('.'))
ok(after.length === 3, '卷根（flat）直接躺着 3 个新名文件：' + JSON.stringify(after))
const namesOk = after.every((n) => /^M\d{8}[0-9a-f]{3}(\.txt|\.txt\.enc|\.bin)$/.test(n))
ok(namesOk, '文件名形状全部符合 M日期+3位hex 规范')
ok(after.some((n) => n.endsWith('.txt.enc')), '密文文件带 .enc 后缀')

/* ③ 索引一致 */
const idxRaw = readFileSync(join(TESTROOT, 'data', 'fileindex.json'))
let idx
if (idxRaw.subarray(0, 8).equals(MAGIC8)) {
  const d = createDecipheriv('aes-256-gcm', key, idxRaw.subarray(8, 20))
  d.setAuthTag(idxRaw.subarray(idxRaw.length - 16))
  idx = JSON.parse(Buffer.concat([d.update(idxRaw.subarray(20, idxRaw.length - 16)), d.final()]).toString('utf8'))
} else {
  idx = JSON.parse(idxRaw.toString('utf8'))
}
const eA = idx.entries.find((e) => e.id === 'Fa')
const eB = idx.entries.find((e) => e.id === 'Fb')
ok(/^M\d{8}[0-9a-f]{3}$/.test(eA?.physicalId ?? ''), '索引 physicalId 已更新为 M 形状（A: ' + (eA?.physicalId ?? '') + '）')
ok(existsSync(String(eA?.physicalPath ?? '')), '索引 physicalPath 快照指向新文件')
ok(/20260830|20261101/.test(String(eA?.physicalId ?? '') + String(eB?.physicalId ?? '')), '文件名日期段=原文件 mtime 的日期（20260830/20261101）')

/* ④ 内容不变（验收第 11 条「下载内容不变」的脚本层等价断言） */
const newA = readdirSync(DATA).find((n) => n.startsWith('M') && n.endsWith('.txt'))
const bufA = readFileSync(join(DATA, newA))
ok(bufA.equals(SAMPLE_A), '明文文件字节逐位一致（迁移前后）')
const newB = readdirSync(DATA).find((n) => n.startsWith('M') && n.endsWith('.txt.enc'))
const bufB = readFileSync(join(DATA, newB))
/* 解密对比 */
const d2 = createDecipheriv('aes-256-gcm', key, bufB.subarray(8, 20))
d2.setAuthTag(bufB.subarray(bufB.length - 16))
const plainB = Buffer.concat([d2.update(bufB.subarray(20, bufB.length - 16)), d2.final()])
ok(plainB.equals(SAMPLE_B), '密文文件解密后与原文逐位一致')

/* ⑤ 幂等：再跑一遍 apply 应零候选 */
const again = await runScript(['--apply'])
ok(/候选 0 条/.test(again.out), '幂等：重跑候选 0 条（已是 M 形状的跳过）')
ok(/仍在旧 .pool 路径的条目：0/.test(again.out), '旧池路径残留 = 0（lead 批准的验收点）')

/* ⑥ 备份存在 */
ok(existsSync(join(TESTROOT, 'data', 'fileindex.json.pre-f2.bak')), '跑前索引备份已生成')

console.log(`\n── 演练汇总：${pass} 通过 / ${fail} 失败 ──`)
rmSync(TESTROOT, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
