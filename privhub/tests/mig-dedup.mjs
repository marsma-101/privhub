/**
 * 迁移与查重架构升级回归（蓝图 3-D §2.4-2.5 / §三 / §四）
 *
 * 自包含：起 3194 端口隔离实例，自带数据根 tests/.testroot-migdedup。
 * 覆盖：
 *   · 索引按项目分片：老单文件 fileindex.json 启动时自动转分片、旧文件归档保留；
 *     每项目一个分片文件；重启后分片正常载入。
 *   · 哈希倒排表：老库一次性建表（202 异步 + 进度可见）；哈希 → 索引 id 可查；
 *     重启后倒排表从落盘恢复（无需重建）。
 *   · 迁移查重命中：增量模式下已存在内容跳过搬运并改指向（两条条目共用同一物理字节），
 *     批次汇总 dedupSkipped ≥ 1。
 *   · 全量 / 增量两种模式：全量忽略记录与查重、全部重搬；增量默认。
 *   · 三层渐进式披露：项目清单层只给统计、不给文件明细。
 *
 *   node tests/mig-dedup.mjs
 *
 * @module tests/mig-dedup
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = Number(process.env.PRIVHUB_MIGDEDUP_PORT || 3194)
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-migdedup')
const DATA_FILES = join(TESTROOT, 'data-files')
const DATA = join(TESTROOT, 'data')
const SHARD_DIR = join(DATA, 'fileindex.shards')

process.env.PRIVHUB_TEST_BASE = BASE
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')

let pass = 0
let fail = 0
const failures = []
function okc(cond, msg) {
  if (cond) { pass++ } else { fail++; failures.push(msg) }
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ================= 造数据根 ================= */

rmSync(TESTROOT, { recursive: true, force: true })
for (const p of ['项目A', '项目B', '项目C', '项目D']) {
  mkdirSync(join(DATA_FILES, p), { recursive: true })
}
/* 查重样本：A/B 同名同内容（增量查重命中）；C/D 同内容（全量模式样本）。 */
writeFileSync(join(DATA_FILES, '项目A', 'dup.txt'), 'same-content-abc\n', 'utf8')
writeFileSync(join(DATA_FILES, '项目B', 'dup.txt'), 'same-content-abc\n', 'utf8')
writeFileSync(join(DATA_FILES, '项目C', 'dupC.txt'), 'full-mode-same-xyz\n', 'utf8')
writeFileSync(join(DATA_FILES, '项目D', 'dupD.txt'), 'full-mode-same-xyz\n', 'utf8')
writeFileSync(join(DATA_FILES, '项目A', 'unique.txt'), 'only-here\n', 'utf8')
/* 跨扩展名查重样本（P1 回归）：同内容 .txt / .md 分处两库。
 * 命中判据不含扩展名时，.md 会被改指向到 .txt 的 physicalId，而 resolvePhysical
 * 按 physicalId+'.md' 自拼 → 解析到不存在的文件（悬空 404）。 */
writeFileSync(join(DATA_FILES, '项目A', 'cross.txt'), 'cross-ext-same-zzz\n', 'utf8')
writeFileSync(join(DATA_FILES, '项目B', 'cross.md'), 'cross-ext-same-zzz\n', 'utf8')
/* 同内容同扩展名跨项目样本：必须命中并跳过。 */
writeFileSync(join(DATA_FILES, '项目A', 'sameext.txt'), 'same-ext-cross-qqq\n', 'utf8')
writeFileSync(join(DATA_FILES, '项目B', 'sameext.txt'), 'same-ext-cross-qqq\n', 'utf8')
/* 老库迁移样本：单文件索引里已有一条 legacy 条目。 */
writeFileSync(join(DATA_FILES, '项目A', 'legacy.txt'), 'legacy-entry\n', 'utf8')

/* 旧格式单文件索引（明文 JSON —— storage 读取透明兼容明文）。 */
mkdirSync(DATA, { recursive: true })
const legacyEntry = {
  id: 'Flegacymig0001',
  project: '项目A',
  virtualPath: 'legacy.txt',
  name: 'legacy.txt',
  ext: 'txt',
  isDir: false,
  size: Buffer.byteLength('legacy-entry\n', 'utf8'),
  mtime: Date.now(),
  physicalId: null,
  source: 'legacy',
  legacyPath: 'legacy.txt',
  aliases: [],
  createdAt: Date.now(),
  at: Date.now(),
}
writeFileSync(join(DATA, 'fileindex.json'),
  JSON.stringify({ version: 2, entries: [legacyEntry] }, null, 2), 'utf8')

/* 代码 junction */
for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  const { symlinkSync } = await import('node:fs')
  try { symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction') } catch { /* 已存在 */ }
}

let child = null
function startServer() {
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', () => {})
  child.stderr.on('data', (d) => { if (process.env.PRIVHUB_TEST_VERBOSE) process.stderr.write('[server:err] ' + d) })
}
async function stopServer() {
  const c = child
  child = null
  if (!c) return
  const done = new Promise((r) => c.once('exit', r))
  c.kill()
  await Promise.race([done, sleep(3000)])
  if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
}

/* ---------------- 磁盘断言辅助（索引分片走 ctx.storage 加密） ---------------- */

const MAGIC8 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
let _crypto = null
async function decodeStoreFileAsync(file) {
  if (!_crypto) _crypto = await import('node:crypto')
  const buf = readFileSync(file)
  if (buf.length >= 36 && buf.subarray(0, 8).equals(MAGIC8)) {
    const key = readFileSync(join(DATA, 'secret.key'))
    const iv = buf.subarray(8, 20)
    const body = buf.subarray(20, buf.length - 16)
    const tag = buf.subarray(buf.length - 16)
    const d = _crypto.createDecipheriv('aes-256-gcm', key, iv)
    d.setAuthTag(tag)
    return Buffer.concat([d.update(body), d.final()]).toString('utf8')
  }
  return buf.toString('utf8')
}

async function readAllShardEntries() {
  const out = []
  if (!existsSync(SHARD_DIR)) return out
  for (const f of readdirSync(SHARD_DIR)) {
    if (!f.endsWith('.json')) continue
    try {
      const obj = JSON.parse(await decodeStoreFileAsync(join(SHARD_DIR, f)))
      if (Array.isArray(obj.entries)) out.push(...obj.entries)
    } catch { /* 单个分片坏不影响其它 */ }
  }
  return out
}

async function moveStatus(admin, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const r = await GET('/privhub/api/storeops/move-status', { token: admin })
    if (r.json && r.json.ok && !r.json.running) return r.json
    await sleep(250)
  }
  throw new Error('搬移状态轮询超时')
}

async function hashStatus(admin) {
  const r = await GET('/privhub/api/index/hash/status', { token: admin })
  return r.json || {}
}

async function waitHashBuild(admin, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs
  let last = {}
  while (Date.now() < end) {
    last = await hashStatus(admin)
    if (last.ok && !last.building) return last
    await sleep(200)
  }
  return last
}

async function main() {
  startServer()
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return

  /* ---------- 1. 分片迁移转换（启动时自动） ---------- */
  console.log('\n── 分片迁移转换 ──')
  okc(existsSync(SHARD_DIR), '启动后分片目录存在：data/fileindex.shards')
  const shardFiles = existsSync(SHARD_DIR) ? readdirSync(SHARD_DIR).filter((f) => f.endsWith('.json')) : []
  okc(shardFiles.length >= 1, `按项目分片：至少 1 个分片文件（实测 ${shardFiles.length}）`)
  okc(!existsSync(join(DATA, 'fileindex.json')), '旧单文件索引已移走（不再原地更新）')
  const archived = existsSync(DATA)
    ? readdirSync(DATA).filter((f) => f.startsWith('fileindex.json.migrated-'))
    : []
  okc(archived.length >= 1, `旧单文件索引归档保留（实测 ${archived.join(',') || '无'}）`)

  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  const listA = await GET('/privhub/api/list?' + new URLSearchParams({ project: '项目A' }), { token: admin })
  const legacyVisible = (listA.json?.entries || []).some((e) => e.name === 'legacy.txt')
  okc(legacyVisible, '旧条目迁移到分片后仍可列出（legacy.txt）')

  /* 分片内项目字段自证：每个分片只含一个项目。 */
  {
    let perShardOk = true
    for (const f of shardFiles) {
      try {
        const obj = JSON.parse(await decodeStoreFileAsync(join(SHARD_DIR, f)))
        const projects = new Set((obj.entries || []).map((e) => e.project))
        if (projects.size > 1) perShardOk = false
      } catch { perShardOk = false }
    }
    okc(perShardOk, '每个分片文件只含一个项目的条目')
  }

  /* ---------- 2. 扫描登记（把真实文件登记进索引） ---------- */
  console.log('\n── 扫描登记 ──')
  const scan = await POST('/privhub/api/storeinfo/scan', { token: admin, body: { volumeId: null } })
  okc(scan.status === 202, `扫描受理 202（实测 ${scan.status}）`)
  for (let i = 0; i < 100; i++) {
    const s = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
    if (s.json?.ok && !s.json?.run?.running && s.json?.run?.lastResult) break
    if (s.json?.run?.lastError) break
    await sleep(100)
  }

  const entriesResp = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=500&offset=0', { token: admin })
  const entries = entriesResp.json?.entries || []
  const byKey = new Map(entries.map((e) => [e.project + '|' + e.virtualPath, e]))
  okc(!!byKey.get('项目A|dup.txt') && !!byKey.get('项目B|dup.txt'), '查重样本两条都已登记')
  okc(!!byKey.get('项目C|dupC.txt') && !!byKey.get('项目D|dupD.txt'), '全量模式样本两条都已登记')

  /* ---------- 3. 哈希倒排表：一次性建表（202 + 进度） ---------- */
  console.log('\n── 哈希倒排表建表 ──')
  /* 3.8.3 bugfix：在首次建表前注入一条悬空条目（分片名带哈希，按 project 字段找）。
   * 它的 physicalId 合法但盘上无字节 ⇒ 首次建表必然走 ENOENT 分支。 */
  {
    const dangling = {
      id: 'Fmissing00000001', project: '项目A', virtualPath: 'dangling.txt', name: 'dangling.txt',
      ext: 'txt', isDir: false, size: 7, mtime: Date.now(),
      physicalId: 'M99999999zzzzzz', source: 'pool', aliases: [], createdAt: Date.now(), at: Date.now(),
    }
    let shard = ''
    for (const f of readdirSync(SHARD_DIR)) {
      if (!f.endsWith('.json')) continue
      try {
        const obj = JSON.parse(await decodeStoreFileAsync(join(SHARD_DIR, f)))
        if ((obj.entries || []).some((e) => e.project === '项目A')) { shard = f; break }
      } catch { /* 坏分片跳过 */ }
    }
    if (shard) {
      const p = join(SHARD_DIR, shard)
      const sh = JSON.parse(await decodeStoreFileAsync(p))
      sh.entries.push(dangling)
      writeFileSync(p, JSON.stringify(sh), 'utf8')
      await stopServer(); startServer(); await waitForServer(60000)
    }
  }
  const build = await POST('/privhub/api/index/hash/build', { token: admin, body: {} })
  okc(build.status === 202, `建表受理 202（实测 ${build.status}）`)
  const built = await waitHashBuild(admin)
  okc(built.ok === true && built.building === false, '建表完成（building=false）')
  okc((built.totalHashes ?? 0) >= 2, `倒排表有哈希桶（实测 ${built.totalHashes}）`)
  okc((built.entries ?? 0) >= 6, `已算内容哈希的文件条目 ≥ 6（实测 ${built.entries}）`)
  /* 3.8.3：ENOENT 悬空条目计 missing、不写 lastError（不误弹异常框）。 */
  okc((built.progress?.missing ?? 0) >= 1, `ENOENT 悬空条目计 missing（实测 ${built.progress?.missing}）`)
  okc(built.lastError === null || built.lastError === '', `ENOENT 不写 lastError（实测 ${JSON.stringify(built.lastError)}）`)
  okc(/缺失/.test(built.summary || ''), `后端 status 汇总含缺失跳过（实测 ${JSON.stringify(built.summary)}）`)

  const { createHash } = await import('node:crypto')
  const dupHash = createHash('sha256').update('same-content-abc\n').digest('hex')
  const lookup = await GET('/privhub/api/index/hash/lookup?' + new URLSearchParams({ hash: dupHash }), { token: admin })
  okc(lookup.json?.ok === true && Array.isArray(lookup.json?.ids) && lookup.json.ids.length >= 2,
    `哈希反查命中两条（实测 ${JSON.stringify(lookup.json?.ids || [])}）`)

  /* 分片里条目带 contentHash。 */
  {
    const all = await readAllShardEntries()
    const withHash = all.filter((e) => typeof e.contentHash === 'string' && /^[0-9a-f]{64}$/.test(e.contentHash))
    okc(withHash.length >= 6, `分片条目已写入 contentHash（实测 ${withHash.length}）`)
  }

  /* ---------- 3b. 审计可见性（bugfix 3.8.3） ----------
   * 现场症状：点重建报 ENOENT "异常"，且审计看不到。
   * 悬空条目的 missing 计数已挪到首次建表（条目在首次建表前注入，必走 ENOENT 分支）。
   * 这里核对审计流水：建表落盘后有 action=index:hash-build 的 entry，detail 带汇总，actor 是管理员。 */
  console.log('\n── 建表审计可见性（3.8.3 bugfix）──')
  {
    const audit = await GET('/privhub/api/audit?' + new URLSearchParams({ action: 'index:hash-build', limit: 20 }), { token: admin })
    const hit = (audit.json?.entries || []).find((e) => e.action === 'index:hash-build')
    okc(!!hit, `建表有审计流水（实测 ${JSON.stringify((audit.json?.entries || []).map((e) => e.action))}）`)
    if (hit) {
      okc(/"missing":\d+/.test(String(hit.detail || '')) && String(hit.user || '') === 'admin',
        `审计 detail 含 missing 且 actor=admin（实测 ${hit.detail} / ${hit.user}）`)
    }
  }

  /* ---------- 4. 增量迁移：查重命中跳过 + 改指向 ---------- */
  console.log('\n── 增量迁移查重命中 ──')
  const dupIds = [byKey.get('项目A|dup.txt').id, byKey.get('项目B|dup.txt').id]
  const mv = await POST('/privhub/api/storeops/move', {
    token: admin,
    body: {
      ids: dupIds, targetVolumeId: null, mode: 'keep',
      deleteSource: true, includePersonal: true, gapMs: 0,
      migrationMode: 'incremental',
    },
  })
  okc(mv.status === 202 && mv.json?.started === true, `增量搬移受理 202（实测 ${mv.status}）`)
  const done = await moveStatus(admin)
  okc(done.failed === 0, `增量搬移零失败（实测 failed=${done.failed}）`)
  okc((done.dedupSkipped ?? 0) >= 1, `查重命中跳过数 ≥1（实测 dedupSkipped=${done.dedupSkipped}）`)
  okc((done.skipped ?? 0) >= 1, `批次汇总 skipped ≥1（实测 ${done.skipped}）`)

  const afterDedup = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=500&offset=0', { token: admin })
  const afterMap = new Map((afterDedup.json?.entries || []).map((e) => [e.project + '|' + e.virtualPath, e]))
  const aDup = afterMap.get('项目A|dup.txt')
  const bDup = afterMap.get('项目B|dup.txt')
  okc(!!aDup && !!bDup && aDup.physicalPath && aDup.physicalPath === bDup.physicalPath,
    `两条同内容条目改指向同一份物理字节（A=${aDup?.physicalPath || '无'} / B=${bDup?.physicalPath || '无'}）`)

  /* ---------- 4b. 跨扩展名不命中（P1 回归） ----------
   * 同内容但 .txt/.md 扩展名不同：命中判据必须带 ext，否则改指向后源条目仍保留
   * 自己的 ext，resolvePhysical 按 physicalId+'.'+ext 自拼 → 指向不存在的文件。 */
  console.log('\n── 跨扩展名查重不命中 ──')
  {
    const crossA = byKey.get('项目A|cross.txt')
    const crossB = byKey.get('项目B|cross.md')
    okc(!!crossA && !!crossB, '跨扩展名样本两条都已登记')

    const mvCross = await POST('/privhub/api/storeops/move', {
      token: admin,
      body: {
        ids: [crossA.id, crossB.id], targetVolumeId: null, mode: 'keep',
        deleteSource: true, includePersonal: true, gapMs: 0,
        migrationMode: 'incremental',
      },
    })
    okc(mvCross.status === 202 && mvCross.json?.started === true, `跨扩展名搬移受理 202（实测 ${mvCross.status}）`)
    const doneCross = await moveStatus(admin)
    okc(doneCross.failed === 0, `跨扩展名搬移零失败（实测 failed=${doneCross.failed}）`)
    okc((doneCross.dedupSkipped ?? 0) === 0, `跨扩展名不命中查重（实测 dedupSkipped=${doneCross.dedupSkipped}）`)
    okc((doneCross.moved ?? 0) >= 2, `跨扩展名两条各自正常重搬（实测 moved=${doneCross.moved}）`)

    const afterCross = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=500&offset=0', { token: admin })
    const crossMap = new Map((afterCross.json?.entries || []).map((e) => [e.project + '|' + e.virtualPath, e]))
    const cTxt = crossMap.get('项目A|cross.txt')
    const cMd = crossMap.get('项目B|cross.md')
    okc(!!cTxt?.physicalPath && !!cMd?.physicalPath && cTxt.physicalPath !== cMd.physicalPath,
      `跨扩展名各自独立物理副本（txt=${cTxt?.physicalPath || '无'} / md=${cMd?.physicalPath || '无'}）`)

    const dlTxt = await GET('/privhub/api/download?' + new URLSearchParams({ project: '项目A', path: 'cross.txt' }).toString(), { token: admin })
    const dlMd = await GET('/privhub/api/download?' + new URLSearchParams({ project: '项目B', path: 'cross.md' }).toString(), { token: admin })
    okc(dlTxt.status === 200 && dlTxt.buffer.equals(Buffer.from('cross-ext-same-zzz\n', 'utf8')),
      `跨扩展名 .txt 移动后可下载且内容正确（实测 ${dlTxt.status} / ${dlTxt.buffer.length} B）`)
    okc(dlMd.status === 200 && dlMd.buffer.equals(Buffer.from('cross-ext-same-zzz\n', 'utf8')),
      `跨扩展名 .md 移动后可下载且内容正确（实测 ${dlMd.status} / ${dlMd.buffer.length} B）`)

    /* preview 判据对齐：两条都已落池、同内容不同扩展名，预检也不得计跳过。 */
    const pv = await GET('/privhub/api/storeops/move-preview?' + new URLSearchParams({
      ids: crossA.id + ',' + crossB.id, migrationMode: 'incremental',
    }).toString(), { token: admin })
    okc(pv.json?.ok === true && (pv.json?.dedupSkip ?? -1) === 0,
      `preview 判据同样排除跨扩展名（实测 dedupSkip=${pv.json?.dedupSkip}）`)
  }

  /* ---------- 4c. 同内容同扩展名跨项目：命中跳过 ---------- */
  console.log('\n── 同扩展名查重命中 ──')
  {
    const sa = byKey.get('项目A|sameext.txt')
    const sb = byKey.get('项目B|sameext.txt')
    okc(!!sa && !!sb, '同扩展名样本两条都已登记')
    const mvSame = await POST('/privhub/api/storeops/move', {
      token: admin,
      body: {
        ids: [sa.id, sb.id], targetVolumeId: null, mode: 'keep',
        deleteSource: true, includePersonal: true, gapMs: 0,
        migrationMode: 'incremental',
      },
    })
    okc(mvSame.status === 202 && mvSame.json?.started === true, `同扩展名搬移受理 202（实测 ${mvSame.status}）`)
    const doneSame = await moveStatus(admin)
    okc(doneSame.failed === 0, `同扩展名搬移零失败（实测 failed=${doneSame.failed}）`)
    okc((doneSame.dedupSkipped ?? 0) >= 1, `同扩展名命中跳过 ≥1（实测 dedupSkipped=${doneSame.dedupSkipped}）`)

    const afterSame = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=500&offset=0', { token: admin })
    const sameMap = new Map((afterSame.json?.entries || []).map((e) => [e.project + '|' + e.virtualPath, e]))
    const s1 = sameMap.get('项目A|sameext.txt')
    const s2 = sameMap.get('项目B|sameext.txt')
    okc(!!s1?.physicalPath && !!s2?.physicalPath && s1.physicalPath === s2.physicalPath,
      `同扩展名命中后共用同一物理字节（A=${s1?.physicalPath || '无'} / B=${s2?.physicalPath || '无'}）`)

    const dl1 = await GET('/privhub/api/download?' + new URLSearchParams({ project: '项目A', path: 'sameext.txt' }).toString(), { token: admin })
    const dl2 = await GET('/privhub/api/download?' + new URLSearchParams({ project: '项目B', path: 'sameext.txt' }).toString(), { token: admin })
    okc(dl1.status === 200 && dl1.buffer.equals(Buffer.from('same-ext-cross-qqq\n', 'utf8')), `同扩展名 A 下载内容正确（实测 ${dl1.status}）`)
    okc(dl2.status === 200 && dl2.buffer.equals(Buffer.from('same-ext-cross-qqq\n', 'utf8')), `同扩展名 B 下载内容正确（实测 ${dl2.status}）`)
  }

  /* ---------- 5. 全量模式：忽略记录与查重，全部重搬 ---------- */
  console.log('\n── 全量迁移（忽略查重） ──')
  const fullIds = [byKey.get('项目C|dupC.txt').id, byKey.get('项目D|dupD.txt').id]
  const mvFull = await POST('/privhub/api/storeops/move', {
    token: admin,
    body: {
      ids: fullIds, targetVolumeId: null, mode: 'keep',
      deleteSource: false, includePersonal: true, gapMs: 0,
      migrationMode: 'full',
    },
  })
  okc(mvFull.status === 202 && mvFull.json?.started === true, `全量搬移受理 202（实测 ${mvFull.status}）`)
  const doneFull = await moveStatus(admin)
  okc(doneFull.failed === 0, `全量搬移零失败（实测 failed=${doneFull.failed}）`)
  okc((doneFull.dedupSkipped ?? 0) === 0, `全量模式不做查重跳过（实测 dedupSkipped=${doneFull.dedupSkipped}）`)
  okc((doneFull.moved ?? 0) >= 2, `全量模式两条都搬（实测 moved=${doneFull.moved}）`)

  const afterFull = await GET('/privhub/api/storeinfo/entries?volumeId=&limit=500&offset=0', { token: admin })
  const fullMap = new Map((afterFull.json?.entries || []).map((e) => [e.project + '|' + e.virtualPath, e]))
  const cDup = fullMap.get('项目C|dupC.txt')
  const dDup = fullMap.get('项目D|dupD.txt')
  okc(!!cDup?.physicalPath && !!dDup?.physicalPath && cDup.physicalPath !== dDup.physicalPath,
    '全量模式同内容文件各自保留独立物理副本（未共用）')

  /* ---------- 6. 三层渐进式披露：项目清单层只含统计 ---------- */
  console.log('\n── 项目清单层（只统计） ──')
  const summary = await GET('/privhub/api/index/summary', { token: admin })
  const rows = summary.json?.projects || []
  okc(summary.json?.ok === true && rows.length >= 2, `项目清单返回 ≥2 个项目（实测 ${rows.length}）`)
  okc(rows.every((r) => typeof r.project === 'string' && typeof r.files === 'number' && typeof r.bytes === 'number'),
    '项目清单每行只有 project/files/bytes 统计字段')
  okc(rows.every((r) => !('entries' in r) && !('virtualPath' in r)), '项目清单不含文件明细（无 entries/virtualPath）')

  /* ---------- 7. 重启：分片 + 倒排表恢复 ---------- */
  console.log('\n── 重启后恢复 ──')
  await stopServer()
  startServer()
  const alive2 = await waitForServer(60000)
  okc(alive2, '同数据根重启后实例起得来')
  const admin2 = await loginOk('admin', 'admin123')
  const st2 = await hashStatus(admin2)
  okc(st2.ok === true && st2.building === false, '重启后倒排表未触发重建（building=false）')
  okc((st2.totalHashes ?? 0) >= 2, `重启后倒排表从落盘恢复（实测 totalHashes=${st2.totalHashes}）`)
  const lookup2 = await GET('/privhub/api/index/hash/lookup?' + new URLSearchParams({ hash: dupHash }), { token: admin2 })
  okc(lookup2.json?.ok === true && (lookup2.json?.ids || []).length >= 2, '重启后哈希反查仍命中两条')

  const listA2 = await GET('/privhub/api/list?' + new URLSearchParams({ project: '项目A' }), { token: admin2 })
  okc((listA2.json?.entries || []).some((e) => e.name === 'dup.txt'), '重启后分片索引仍可列出文件')
  okc((listA2.json?.entries || []).some((e) => e.name === 'legacy.txt'), '重启后老条目仍在（归档不丢数据）')

  await stopServer()
}

main().catch((e) => { console.error(e); fail++ }).finally(async () => {
  await stopServer()
  rmSync(TESTROOT, { recursive: true, force: true })
  console.log(`\n${'='.repeat(56)}`)
  console.log(`  迁移与查重架构升级回归：${pass} 通过 / ${fail} 失败`)
  for (const f of failures) console.log('   ❌ ' + f)
  console.log('='.repeat(56))
  process.exit(fail === 0 ? 0 : 1)
})
