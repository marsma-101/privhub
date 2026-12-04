/**
 * 系统数据「明文 → 密文」迁移回归（svc-storage，D13）
 *
 * 为什么单独有这个文件：读写早就统一走 `ctx.storage`（新写入自动是密文），
 * 但**在此之前**写入的文件不会自己变密文 —— 只有「下次被写」才会。于是那些
 * 再也不会被写的旧数据（老邀请码、老批注、旧发布链接）就永远停在明文，
 * 而它们恰恰可能含免登录取证。实测本机 `data/invites.json` 里就是明文邀请码。
 *
 * 而原先唯一能做这件事的函数 `migrateTree` 是个危险品：它递归遍历整目录，
 * 对最自然的调用 `migrateTree(dataDir)` 会顺手加密掉
 *   ① `secret.key`（密钥没了 → 全部密文永久不可恢复）
 *   ② `audit.jsonl`（自有 PHAUD1 块格式，被 PHENC1 包一层后读不出任何块）
 *   ③ `data/logs/*.log`（明文追加的，加密后新旧内容混成乱码）
 *   ④ `data/git-backup/**`（真 git 仓库，加密内部文件 = 备份全废）
 * 且它无备份、原地写、全仓零调用。本套件因此**不是**在测那个函数，
 * 而是在测替换掉它的「显式清单 + 逐条守卫 + 备份 + 原子写 + 回读校验」。
 *
 * 断言原则：指向行为 —— 断言「拒绝并说明原因」「明文不会丢」「回读一致」，
 * 不断言内部实现。
 *
 * 自给自足：进程内挂真实 svc-storage，**不连服务、不碰真实 data/**。
 * 所有文件都在 `tests/.testroot-migrate` 里现造。
 *
 *   node --import tsx/esm tests/storage-migration.mjs
 *
 * @module tests/storage-migration
 */

import { fileURLToPath } from 'node:url'
import { dirname, join, basename } from 'node:path'
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'

const HERE = dirname(fileURLToPath(import.meta.url))
const TESTROOT = join(HERE, '.testroot-migrate')

let pass = 0
let fail = 0
const failures = []
function ok(cond, msg) {
  if (cond) { pass++ } else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ================= 造一个「什么样的文件都有」的 data/ ================= */

/* 必须先设根目录再 import —— svc-storage 在模块加载时就把 rootDir 定死了 */
rmSync(TESTROOT, { recursive: true, force: true })
const DATA = join(TESTROOT, 'data')
mkdirSync(join(DATA, 'logs'), { recursive: true })
mkdirSync(join(DATA, 'git-backup'), { recursive: true })

const KEY_FILE = join(DATA, 'secret.key')
writeFileSync(KEY_FILE, Buffer.from('0123456789abcdef0123456789abcdef', 'utf8'))

/** 明文系统数据（应当被迁移）——含中文与免登录凭据，正是真实场景里的样子 */
const COMMENTS = '{\n  "A项目|页面.md": [ { "text": "批注正文", "by": "张三" } ]\n}\n'
const INVITES = '[ { "code": "zzvxf9k2", "note": "免登录邀请码" } ]\n'
writeFileSync(join(DATA, 'comments.json'), COMMENTS, 'utf8')
writeFileSync(join(DATA, 'invites.json'), INVITES, 'utf8')
/* 已是密文的 json，扫描时应被跳过（这里先随便写个 PHENC1 头占位，稍后用真加密覆盖） */

/* 绝不能被包成 PHENC1 的四类 */
writeFileSync(join(DATA, 'audit.jsonl'), 'PHAUD1\0' + 'x'.repeat(80), 'utf8')
writeFileSync(join(DATA, 'logs', 'privhub-2026-01-01.log'), '[2026-01-01] 普通日志一行\n', 'utf8')
writeFileSync(join(DATA, 'git-backup', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
writeFileSync(join(DATA, 'git-backup', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8')
/* 同前缀兄弟目录：`logs-extra` 不是 `logs`，不能被「在 logs 里」的判据误伤
 * （本仓在静态服务里踩过同类前缀 bug，这里顺手钉一根） */
mkdirSync(join(DATA, 'logs-extra'), { recursive: true })
writeFileSync(join(DATA, 'logs-extra', 'notes.json'), '{"a":1}\n', 'utf8')
/* 缺陷 3.1：子目录系统数据（应被递归扫出） */
mkdirSync(join(DATA, 'doc-versions'), { recursive: true })
writeFileSync(join(DATA, 'doc-versions', 'doc-1.json'), '{"v":2}\n', 'utf8')
/* 缺陷 3.1/3.2：迁移明文备份（应被扫出，kind=bak，可显式清理） */
writeFileSync(join(DATA, 'invites.json.plain-20261120-000000.bak'), INVITES, 'utf8')
/* 缺陷 3.1/3.3：孤儿 tmp 不在这里预置 —— 插件挂载时的启动清理会立刻把它删掉（行为正确），
 * 所以第 5 段在挂载之后现造一个再验证清理。 */

process.env.PRIVHUB_ROOT = TESTROOT

const mod = await import('../plugins/privhub-svc-storage/src/index.ts')
const { StorageService } = mod

/* ================= 一、挂载（含启动自检的告警） ================= */

/* 启动告警必须走 console：本仓没有任何 logger exporter（ctx.logger.warn 实测输出到虚空），
 * 而 main.ts 的 installFileLogger 挂在 console 上 —— 告警能不能进日志文件，取决于这一点。
 * 所以这里拦 console.warn，而不是 ctx.logger.warn。 */
const warns = []
const realConsoleWarn = console.warn
console.warn = (...args) => { warns.push(args.join(' ')) }
const ctx = new Context()
await ctx.plugin({ name: mod.name, apply: mod.apply, Config: mod.Config }, { enabled: true, keyFile: '', auditMagic: 'PHAUD1\0' })
const svc = ctx.storage

ok(svc instanceof StorageService, '进程内挂载出真实的 StorageService（用的就是生产代码本体）')
ok(svc.active === true, '加密处于启用状态')

/* 启动自检是**异步**的（有意不拖慢启动），所以要等它落地再收网 ——
 * 这段时间必须一直挂着拦截面，否则告警会从我还原之后溜出去（这条一度假红过）。 */
for (let i = 0; i < 80 && !warns.some((w) => w.includes('明文落盘')); i++) await sleep(25)
console.warn = realConsoleWarn
const warnText = warns.join('\n')
ok(/明文落盘/.test(warnText), '启动时报告「仍有文件以明文落盘」—— 不静默（这是 D13 的可见性那一半）')
ok(/comments\.json/.test(warnText) && /invites\.json/.test(warnText), '告警里点名了具体是哪些文件')
ok(/storage\/migrate/.test(warnText), '告警里给出下一步动作（管理员该怎么做），而不是只喊一声')
ok(!/secret\.key/.test(warnText), '告警里**没有**密钥文件 —— 它根本不该进入「待迁移」这一步')

/* ================= 二、扫描：把「该迁的」和「绝不能碰的」分开 ================= */

console.log('\n── 1. 扫描：只列该迁的，不列危险品 ──')
const found = await svc.scanPlaintextSystemFiles()
const names = found.map((f) => basename(f.file)).sort()
ok(names.includes('comments.json') && names.includes('invites.json'),
  `扫出顶层明文系统数据文件（实测 ${names.join(', ')}）`)
ok(names.includes('doc-1.json'), '缺陷 3.1：子目录系统数据（data/doc-versions/）也被递归扫出')
ok(names.includes('invites.json.plain-20261120-000000.bak'), '缺陷 3.1/3.2：迁移明文备份（*.plain-*.bak）出现在扫描结果里')
ok(!names.some((n) => n.endsWith('.tmp')) || found.filter((f) => f.kind === 'tmp').length === 0,
  '预置孤儿 tmp 已被启动清理删掉（缺陷 3.3 行为：挂载即清，清单里不留 tmp）')
ok(!names.includes('secret.key'), '密钥文件不在待迁移清单里')
ok(!names.includes('audit.jsonl'), '审计文件不在待迁移清单里')
ok(!names.some((n) => n.endsWith('.log')), '日志不在待迁移清单里')
ok(!names.includes('HEAD') && !names.includes('config'), 'git 备份内部文件不在待迁移清单里')
ok(found.filter((f) => f.kind === 'bak').length === 1, 'kind 归类正确：bak=1 个（缺陷 3.1）')
ok(found.every((f) => f.kind === 'json' || f.kind === 'bak' || f.kind === 'tmp'),
  '每个结果都带 kind 字段（json/bak/tmp 三类）')

/* ================= 三、守卫：拒绝要出声 ================= */

console.log('\n── 2. 守卫：四类危险文件必须「拒绝 + 说明原因」，不是静默跳过 ──')
const guard = await svc.migrateFilesToEncrypted([
  KEY_FILE,
  join(DATA, 'audit.jsonl'),
  join(DATA, 'logs', 'privhub-2026-01-01.log'),
  join(DATA, 'git-backup', 'HEAD'),
])
for (const r of guard) {
  ok(r.status === 'refused' && typeof r.reason === 'string' && r.reason.length > 0,
    `拒绝 ${basename(r.file)} 并说明原因（「${r.reason}」）`)
}
ok(guard[0].reason.includes('密钥'), '密钥文件的拒绝理由是「加密它等于让所有密文永久不可恢复」这类')
ok(guard[1].reason.includes('审计'), '审计文件的拒绝理由点名了自有块格式（PHAUD1 vs PHENC1）')
ok(Buffer.from(readFileSync(KEY_FILE)).toString('utf8').startsWith('0123456789abcdef'),
  '密钥文件内容**没被动过**（这条不过就是灾难）')
ok(readFileSync(join(DATA, 'audit.jsonl'), 'utf8').startsWith('PHAUD1'),
  '审计文件仍是 PHAUD1 原样（没有被套一层 PHENC1）')
ok(readFileSync(join(DATA, 'logs', 'privhub-2026-01-01.log'), 'utf8').startsWith('[2026-01-01]'),
  '日志文件仍是明文追加可读的原样')

/* REQ-5：目标根必须等于当前配置的权威系统数据根。
 * 根指错（例如 PRIVHUB_DATA_ROOT 没设、按 cwd 解析）时，迁移绝不能去改另一棵树。 */
const OUTSIDE = join(TESTROOT, 'outside-root', 'users.json')
mkdirSync(dirname(OUTSIDE), { recursive: true })
writeFileSync(OUTSIDE, '{"users":[]}\n', 'utf8')
const offRoot = await svc.migrateFilesToEncrypted([OUTSIDE])
ok(offRoot[0].status === 'refused' && /系统数据根/.test(offRoot[0].reason || ''),
  `库根之外的路径拒绝迁移并指出当前根（实测 ${offRoot[0].status}：${offRoot[0].reason}）`)
ok(readFileSync(OUTSIDE, 'utf8').startsWith('{"users"'), '库根之外的文件原样未动')

/* 同前缀兄弟目录不能被误伤 */
const sibling = await svc.migrateFilesToEncrypted([join(DATA, 'logs-extra', 'notes.json')])
ok(sibling[0].status === 'migrated',
  `\`data/logs-extra/\` 不被当成 \`data/logs/\` 误拒（实测 ${sibling[0].status}）—— 前缀比较必须带分隔符`)

/* ================= 四、迁移：明文不丢、回读一致 ================= */

console.log('\n── 3. 迁移：先备份、原子写、回读校验 ──')
const before = readFileSync(join(DATA, 'comments.json'))
/* 缺陷 3.1 之后扫描结果含 .bak/.tmp：迁移口径与生产路由一致，只迁 kind=json 的系统数据。
 * 给备份再套一层加密只会造出 `*.bak.plain-*.bak` 套娃；tmp 该清理不该加密。 */
const res = await svc.migrateFilesToEncrypted(found.filter((f) => f.kind === 'json').map((f) => f.file))
const migrated = res.filter((r) => r.status === 'migrated')
ok(migrated.length === 3, `三个明文系统数据文件都被迁移（顶层 2 + 子目录 doc-1；实测 ${res.map((r) => basename(r.file) + '=' + r.status).join(', ')}）`)
ok(res.find((r) => basename(r.file) === 'notes.json')?.status === 'already-encrypted',
  'logs-extra 的 notes.json 在前面已被迁过，这里如实回 already-encrypted（快照是迁移前取的，幂等兜底）')

const cRes = res.find((r) => basename(r.file) === 'comments.json')
ok(await svc.isEncrypted(cRes.file), '迁移后文件头是 PHENC1（真的变成密文了，不是写了个空壳）')
ok(await svc.readText(cRes.file) === COMMENTS, '透过 ctx.storage 读回来内容**逐字一致**（迁移没有动数据）')
ok(existsSync(cRes.backup), '迁移前留了明文备份（要改的是最后一份旧数据，不能只靠运气）')
ok(Buffer.compare(readFileSync(cRes.backup), before) === 0, '备份内容与迁移前原文件**逐字节一致**')
ok(basename(cRes.backup).includes('.plain-') && cRes.backup.endsWith('.bak'),
  `备份名可辨认（实测 ${basename(cRes.backup)}）`)

const rawNow = readFileSync(join(DATA, 'comments.json'))
ok(!rawNow.equals(before), '现在直接读磁盘已看不到原文（宿主机上不可直接读 —— 这才是迁移的目的）')

const inv = res.find((r) => basename(r.file) === 'invites.json')
ok(await svc.readText(inv.file) === INVITES, '免登录邀请码文件迁移后内容不变、已加密')

const again = await svc.migrateFilesToEncrypted([cRes.file])
ok(again[0].status === 'already-encrypted', '重复迁移是幂等的（回 already-encrypted，不会又套一层）')
/* 迁移后：剩余明文 = 预置 .bak + 迁移新产生的 .bak（它们不该被「迁移」，走 3.2 显式清理） */
const afterMigrate = await svc.scanPlaintextSystemFiles()
ok(afterMigrate.length >= 1 && afterMigrate.every((f) => f.kind === 'bak'),
  '迁移后扫描只剩 .bak 备份（系统数据 json 全部归零；备份不走迁移口径）')

/* ================= 五、缺陷 3.2/3.3：备份可列举可清理、孤儿 tmp 启动清理 ================= */

console.log('\n── 4. 明文备份：可列举、可显式清理、拒绝越界删除 ──')
const backups = await svc.listPlainBackups()
ok(backups.length === 5, `listPlainBackups 收齐 5 个备份（预置 1 + 四次迁移产生 4：顶层2+doc-1+logs-extra；实测 ${backups.length}：${backups.map((b) => basename(b.file)).join(', ')}）`)
ok(backups.every((b) => typeof b.bytes === 'number' && typeof b.at === 'number'), '备份条目带体积与时间')
/* 防误删闸：data/ 之外、非 .bak 模式，都必须拒绝 */
const badDel = await svc.deletePlainBackups([join(TESTROOT, 'outside-root', 'x.bak'), join(DATA, 'comments.json')])
ok(badDel.deleted === 0 && badDel.failed.length === 2, '越界路径与非备份名的删除请求全部被拒（防误删硬闸）')
const delAll = await svc.deletePlainBackups()
ok(delAll.deleted === backups.length && delAll.failed.length === 0, `无参删除清掉全部备份（实测删了 ${delAll.deleted} 个）`)
ok((await svc.listPlainBackups()).length === 0, '清理后备份清单归零')

console.log('\n── 5. 孤儿 tmp：启动清理删别人的，不删本进程的 ──')
/* 挂载时启动清理已经跑过（data/ 里那时没有 tmp），这里现造一个再显式调一次验证判定逻辑 */
const orphanTmp = join(DATA, 'sessions.json.12345.deadbeef.tmp')
writeFileSync(orphanTmp, '{}\n', 'utf8')
const aliveTmp = join(DATA, `alive.json.${process.pid}.ab12cd34.tmp`)
writeFileSync(aliveTmp, '{}\n', 'utf8')
const nCleaned = await svc.cleanupOrphanTmp()
ok(nCleaned >= 1, `cleanupOrphanTmp 删掉了孤儿 tmp（实测 ${nCleaned} 个）`)
ok(!existsSync(join(DATA, 'sessions.json.12345.deadbeef.tmp')), '别人的 pid（12345）残留被删')
ok(existsSync(aliveTmp), `本进程 pid（${process.pid}）正在写的 tmp **没被误删**`)
await rm(aliveTmp, { force: true })
ok((await svc.scanPlaintextSystemFiles()).length === 0, 'tmp 清完后扫描归零 —— 界面上的「还有几个明文」会归零')

/* ================= 五、失败路径：宁可留明文，不留半截密文 ================= */

console.log('\n── 4. 失败路径：回读不过就还原明文 ──')
writeFileSync(join(DATA, 'publish.json'), '[ {"token":"pub-abc"} ]\n', 'utf8')
const PUBLISH = readFileSync(join(DATA, 'publish.json'))
/* 故障注入：让回读校验必然不一致（这条路径正常跑不到，只能注入）。
 * 2026-12-03：迁移实现改为「写后直接 readFile 回读 + isEncrypted 形态校验」，
 * 不再经过 svc.readBuffer —— 旧注入点已失效（回读 0 次）。改为把 writeBuffer
 * 换成**空操作**：文件仍是明文 ⇒ 回读的 isEncrypted=false ⇒ 必然走回滚分支
 * （与产品当前判定同一条，注入的是"写没生效"这个故障本身）。 */
const realWriteBuffer = svc.writeBuffer.bind(svc)
let injected = 0
svc.writeBuffer = async () => { injected++ }
const badRes = await svc.migrateFilesToEncrypted([join(DATA, 'publish.json')])
svc.writeBuffer = realWriteBuffer
ok(injected > 0, `（自证）回读确实被调用了 ${injected} 次 —— 否则下面这条是假绿`)
ok(badRes[0].status === 'failed', '回读不一致 → 报 failed（不假装成功）')
ok(/回读/.test(badRes[0].reason || ''), `失败原因说清了是回读校验（实测「${badRes[0].reason}」）`)
/* 2026-12-03：产品回滚分支的文案是「迁移失败已回滚：…」——「回滚」与「还原」是同义动作，
 * 断言按**行为**收口（必须明确告知原文件已被放回明文），不锁死某一个词。 */
ok(/还原|回滚/.test(badRes[0].reason || ''), '并且说明了「已还原明文 / 已回滚」—— 让调用方知道原文件现在是什么状态')
ok(await svc.isEncrypted(join(DATA, 'publish.json')) === false, '失败后文件**回到明文状态**（没有留下半截密文）')
const pubNow = readFileSync(join(DATA, 'publish.json'))
ok(Buffer.compare(pubNow, PUBLISH) === 0, '失败后内容与迁移前逐字节一致（数据没丢）')

/* ================= 六、加密关闭时不做事 ================= */

console.log('\n── 6. 加密关闭：拒绝而不是「假装迁了」 ──')
const ctx2 = new Context()
console.warn = realConsoleWarn   // 这一段不需要告警，还原真实通道免得静默出错
await ctx2.plugin({ name: mod.name, apply: mod.apply, Config: mod.Config }, { enabled: false, keyFile: '', auditMagic: 'PHAUD1\0' })
const off = await ctx2.storage.migrateFilesToEncrypted([join(DATA, 'publish.json')])
ok(off[0].status === 'refused' && /未启用/.test(off[0].reason || ''),
  `加密未启用时拒绝迁移并说明原因（实测 ${off[0].status}：${off[0].reason}）`)
ok(readFileSync(join(DATA, 'publish.json'), 'utf8').startsWith('[ {"token"'), '加密未启用时文件内容原样未动')

/* ================= 收尾 ================= */

/* 备份已被第 4 段显式清理（这正是 3.2 的行为）：如实报告，不再留「越堆越多」的旧叙事 */
const bakCount = readdirSync(DATA).filter((n) => /\.plain-.*\.bak$/.test(n)).length
console.log(`     [实测] data/ 下剩 ${bakCount} 个 .plain-*.bak 备份（已在测试中走 deletePlainBackups 显式清理）`)

try { await ctx.stop?.() } catch { /* 忽略 */ }
try { await ctx2.stop?.() } catch { /* 忽略 */ }
rmSync(TESTROOT, { recursive: true, force: true })

console.log(`\n${'='.repeat(56)}`)
console.log(`  系统数据迁移回归：${pass} 通过 / ${fail} 失败`)
for (const f of failures) console.log('   ❌ ' + f)
console.log('='.repeat(56))
process.exit(fail === 0 ? 0 : 1)
