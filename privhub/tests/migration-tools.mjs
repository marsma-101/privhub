/**
 * tests/migration-tools.mjs — 第 3 批「迁移工具 + 独立通道 + 老库盘点」回归断言
 *
 * 覆盖（派工单 §4）：
 *   1. 老库盘点只读输出：直接读磁盘、判 PHENC1、出 /f/<编号> URL、JSONL+表格，**不写数据**
 *   2. 迁移脚本 dry-run 无误写：默认预演一个字节都不动
 *   3. 索引就地升级不重复插：apply 后 entry 数不变、encrypted 清掉、无新行
 *   4. 裸 --apply 仍拒绝（p0-stopgap 原断言不放宽）+ --apply --confirm-rehearsed 才可执行
 *   5. 独立通道：空闲触发 / 背压暂停 / 单写者清单（worker 不写索引）/ 三条线统一入口
 *
 * 前 4 类用隔离临时目录（scratch）+ child_process 跑真脚本；第 5 类用 tsx
 * import 真身 migration-channel.ts + 假依赖驱动（零副作用）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const src = (p) => readFileSync(join(ROOT, p), 'utf8')

let pass = 0
let fail = 0
function ok(cond, label) {
  if (cond) { pass++; console.log('  ✅ ' + label) }
  else { fail++; console.log('  ❌ ' + label) }
}

console.log('=== 迁移工具与独立通道回归（第 3 批）===')

/* ---------------- 静态源码断言（钉死防回退） ---------------- */
const inv = src('scripts/inventory-legacy-store.mjs')
ok(/hasPhenc1Header/.test(inv) && /PHENC1_MAGIC/.test(inv), '盘点：复用 g20 扫描器的只读 8 字节 PHENC1 头判定')
ok(/writeFile\(jsonlPath/.test(inv) && /JSON\.stringify\(f\)/.test(inv), '盘点：输出 JSONL')
ok(/\/f\/' \+ id/.test(inv), '盘点：给出 /f/<编号> 文件地址')
ok(!/PRIVHUB_SECRET|createDecipheriv|secret\.key/.test(inv), '盘点：不读密钥、不解密，只读（无 createDecipheriv / secret.key）')

const mig = src('scripts/migrate-store.mjs')
ok(/if \(apply && !confirmRehearsed\)/.test(mig), '迁移：裸 --apply 拒绝（确认守卫，p0-stopgap 原断言不放宽）')
ok(/sha256\(back\)/.test(mig) && /await rename\(tmp, target\)/.test(mig), '迁移：写临时名→回读 sha256→改名落位')
ok(/delete hit\.encrypted/.test(mig) && /!\*\* append/.test(mig) === false || /绝不\*\* append|绝不 register|绝不新插行/.test(mig), '迁移：就地升级索引（删 encrypted、不新插行）')

const chan = src('plugins/privhub-svc-fileindex/src/migration-channel.ts')
ok(/getIdle: \(\) => boolean/.test(chan), '通道：注入 getIdle 空闲信号（复用第 2 批）')
ok(/getBackpressure\?: \(\) => boolean/.test(chan), '通道：背压闸门（writesInFlight / 上传 / 内存）')
ok(/单写者/.test(chan) && /worker 不写/.test(chan), '通道：单写者清单（worker 不写索引）')
ok(/kind === 'g20-reclaim'/.test(chan), '通道：g20 收编作为流水线分支')
ok(/'enqueueHotToHome'|enqueueHotToHome/.test(chan) && /enqueueHomeToHome/.test(chan) && /enqueueG20Reclaim/.test(chan), '通道：三条线统一入口')
ok(/Promise\.all\(slices\.map/.test(chan) && /batchGapMs/.test(chan), '通道：进程内 worker 线程池 + 批间间隔')

/* ---------------- 隔离 scratch：真脚本行为断言 ---------------- */
const scratch = join(ROOT, '.testroot-migration-tools')
rmSync(scratch, { recursive: true, force: true })
const filesDir = join(scratch, 'files')
const dataDir = join(scratch, 'data')
mkdirSync(filesDir, { recursive: true })
mkdirSync(dataDir, { recursive: true })

const key = Buffer.alloc(32, 7)
writeFileSync(join(dataDir, 'secret.key'), key)
const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
function encrypt(plain) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  return Buffer.concat([MAGIC, iv, Buffer.concat([c.update(plain), c.final()]), c.getAuthTag()])
}
const plain = Buffer.from('migration-tools regression sample — 明文样本', 'utf8')
writeFileSync(join(filesDir, 'M20261210000001.enc'), encrypt(plain))
const entry = {
  id: 'Freg001', project: 'P', virtualPath: 'P/a.txt', name: 'a.txt', ext: 'txt', isDir: false,
  size: plain.length, mtime: Date.now(), physicalId: 'M20261210000001',
  physical_name: 'M20261210000001.enc', physical_path: 'M20261210000001.enc',
  source: 'pool', encrypted: true, aliases: [], createdAt: Date.now(), at: Date.now(),
}
const indexFile = join(dataDir, 'fileindex.json')
writeFileSync(indexFile, JSON.stringify({ version: 2, entries: [entry] }, null, 2))

function run(args) {
  return execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/* 1. 老库盘点：JSONL 只读输出 + PHENC1 判定 + /f/ URL */
const jsonl = join(scratch, 'inventory.jsonl')
const invOut = run(['scripts/inventory-legacy-store.mjs', '--root', filesDir, '--jsonl', jsonl])
ok(existsSync(jsonl), '盘点：JSONL 文件已生成')
const invLines = readFileSync(jsonl, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
ok(invLines.length === 1 && invLines[0].encrypted === true && invLines[0].hasId === true, '盘点：PHENC1 文件被判为密文且识别出编号')
ok(invLines[0].url === '/f/M20261210000001', '盘点：/f/<编号> 地址形状正确（.enc 是密文后缀，URL 用目标物理名）')
ok(/明文|密文/.test(invOut) && /磁盘路径/.test(invOut), '盘点：stdout 有人读表格')
const diskBefore = readdirSync(filesDir).sort().join('|')
run(['scripts/inventory-legacy-store.mjs', '--root', filesDir, '--jsonl', jsonl])
ok(readdirSync(filesDir).sort().join('|') === diskBefore, '盘点：重跑后磁盘零变化（只读）')

/* 2. 迁移 dry-run：一个字节都不写 */
const dry = JSON.parse(run(['scripts/migrate-store.mjs', '--root', filesDir, '--data', scratch, '--json']))
ok(dry.dryRun === true && dry.candidates.length >= 1, '迁移：默认 dry-run 且识别出候选')
ok(readdirSync(filesDir).sort().join('|') === diskBefore, '迁移：dry-run 后磁盘零变化（无误写）')
ok(JSON.parse(readFileSync(indexFile, 'utf8')).entries[0].encrypted === true, '迁移：dry-run 后索引未改')

/* 3. 裸 --apply 仍拒绝（p0-stopgap 原断言语义继续绿） */
let bareExit = 0
try { run(['scripts/migrate-store.mjs', '--apply', '--root', filesDir, '--data', scratch]) } catch (e) { bareExit = e.status }
ok(bareExit === 2, '迁移：裸 --apply 退出码 2（确认守卫）')

/* 4. --apply --confirm-rehearsed：就地升级不重复插 */
const applied = JSON.parse(run(['scripts/migrate-store.mjs', '--root', filesDir, '--data', scratch, '--apply', '--confirm-rehearsed', '--json']))
const idxAfter = JSON.parse(readFileSync(indexFile, 'utf8'))
ok(idxAfter.entries.length === 1, '迁移：apply 后索引条目数仍为 1（不重复插行）')
ok(idxAfter.entries[0].physical_name === 'M20261210000001' && idxAfter.entries[0].encrypted === undefined,
  '迁移：apply 后物理名去 .enc、encrypted 标记清除')
ok(applied.indexUpgrades.some((u) => u.updated === 1 && u.missing === 0), '迁移：索引就地升级命中 1 条、无 missing')
ok(existsSync(join(filesDir, 'M20261210000001')) && existsSync(join(filesDir, 'M20261210000001.enc')),
  '迁移：明文落位且源 .enc 保留（回滚靠清单 + 删新字节，源不删）')

/* ---------------- 独立通道：真身 import + 假依赖 ---------------- */
const channelMod = await import('../plugins/privhub-svc-fileindex/src/migration-channel.ts')

{
  /* 空闲触发：getIdle=false → 不动；true → 处理 */
  const appliedIndex = []
  const moved = []
  let idle = false
  const ch = channelMod.createMigrationChannel({
    getIdle: () => idle,
    readQueue: async () => queue,
    writeQueue: async (q) => { queue = q },
    planPhysicalName: (t) => 'NEW-' + t.id,
    verifyAt: () => true,
    applyIndex: (t, name, vol) => { appliedIndex.push({ id: t.id, name, vol }) },
    moveBytes: async (t, name) => { moved.push(name) },
    batchGapMs: 0, workerCount: 1,
  })
  let queue = []
  await ch.enqueue(channelMod.makeTask('hot-to-home', 'src-a', 'Vhome', 1000))
  const s0 = await ch.runBatch()
  ok(s0.processed === 0 && moved.length === 0, '通道：非空闲时一批不动（getIdle=false 闸门）')
  idle = true
  const s1 = await ch.runBatch()
  ok(s1.moved === 1 && moved.length === 1, '通道：空闲后处理 1 条（getIdle=true 触发）')
  ok(appliedIndex.length === 1 && appliedIndex[0].name === 'NEW-hot-to-home:src-a:Vhome',
    '通道：索引由主服务 applyIndex 改（worker 只 moveBytes）')
}

{
  /* 背压暂停：getBackpressure=true → 不动 */
  let queue = [channelMod.makeTask('home-to-home', 'src-b', 'Vhome2', 1000)]
  const ch = channelMod.createMigrationChannel({
    getIdle: () => true,
    getBackpressure: () => true,
    readQueue: async () => queue,
    writeQueue: async (q) => { queue = q },
    planPhysicalName: (t) => 'N-' + t.id,
    verifyAt: () => true,
    applyIndex: () => {},
    moveBytes: async () => {},
    batchGapMs: 0,
  })
  const s = await ch.runBatch()
  ok(s.processed === 0 && queue[0].status === 'pending', '通道：背压为真时暂停（writesInFlight/上传/内存闸门）')
}

{
  /* at 乐观校验：false → 跳过且索引不改 */
  let queue = [channelMod.makeTask('hot-to-home', 'src-c', 'Vhome', 1000, { expectedAt: 1 })]
  let idxWrites = 0
  const ch = channelMod.createMigrationChannel({
    getIdle: () => true,
    readQueue: async () => queue,
    writeQueue: async (q) => { queue = q },
    planPhysicalName: (t) => 'N-' + t.id,
    verifyAt: () => false,
    applyIndex: () => { idxWrites++ },
    moveBytes: async () => {},
    batchGapMs: 0,
  })
  const s = await ch.runBatch()
  ok(s.skipped === 1 && idxWrites === 0, '通道：at 校验失败跳过，索引零改（乐观校验生效）')
}

{
  /* 三条线统一入口：adapters 产出正确 kind */
  let enqueued = []
  const fakeChannel = { enqueue: async (t) => { enqueued.push(t) } }
  channelMod.enqueueHotToHome(fakeChannel, [{ id: 'F1', volumeId: 'Vhot', physicalId: 'P1', at: 1 }], 'Vhome', 1000)
  channelMod.enqueueHomeToHome(fakeChannel, [{ id: 'F2', physicalId: 'P2', at: 2 }], 'Vhome', 'Vhome2', 1000)
  channelMod.enqueueG20Reclaim(fakeChannel, [{ legacyPath: 'E:\\old\\a.md' }], 'Vhome', 1000)
  await Promise.all([])
  /* adapters 的 enqueue 是同步调用（返回 Promise），此处已 push */
  ok(enqueued.length === 3, '通道：三条线都经统一 enqueue 入口')
  ok(enqueued[0].kind === 'hot-to-home' && enqueued[1].kind === 'home-to-home' && enqueued[2].kind === 'g20-reclaim',
    '通道：三条线 kind 正确（热盘→归属卷 / 归属卷→归属卷 / g20 收编）')
  ok(enqueued[2].legacyPath === 'E:\\old\\a.md', '通道：g20 分支携带老库路径（解密+改名+平铺+登记的入参）')
}

rmSync(scratch, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
