#!/usr/bin/env node
/**
 * scripts/migrate-store.mjs — 存储迁移脚本（默认 dry-run / 只读预演；--apply 需确认守卫）
 *
 * 2026-12-10 第 3 批：把第 1 批骨架补成真能跑的逻辑。按磁盘路径遍历（不按索引，
 * 因 186 个密文文件索引漂移），每个 PHENC1 文件：
 *
 *   解密（PHENC1）→ 写临时名 → 读回比对 sha256 → 改名落位（去 .enc）→
 *   就地升级索引条目（物理名/volumeId/encrypted=false，**绝不新插行**）→ 更新索引分片。
 *
 * 三条硬约束：
 *   1. 默认 dry-run，**一个字节都不写**（只读预演）。
 *   2. `--apply` 必须显式传 **且** 同时传 `--confirm-rehearsed`（确认副本演练过），
 *      否则拒绝退出 2 —— 第 1 批 p0-stopgap 断言"裸 --apply 默认拒绝"继续绿。
 *   3. 索引只走就地升级（按 id / 物理名找到已有行改字段），**绝不 register/insert 新行**，
 *      避免第 1 批记录的"重复插 bug"。
 *
 * 真实生产迁移在第 4 批做，本批只在副本/测试上验证脚本。
 *
 * 用法（从 privhub/ 运行）：
 *   node scripts/migrate-store.mjs                              # 默认 dry-run 预演
 *   node scripts/migrate-store.mjs --root <dir> [--root <dir> ...]
 *   node scripts/migrate-store.mjs --data <data-root> --json
 *   node scripts/migrate-store.mjs --apply --confirm-rehearsed   # 副本演练后才可执行
 *   node scripts/migrate-store.mjs --legacy-key <32B文件>        # 老密钥（默认 data/secret.key）
 */
import { createDecipheriv, createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { readdir, open, rename, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const roots = []
let dataRoot = process.env.PRIVHUB_DATA_ROOT || process.env.PRIVHUB_ROOT || process.cwd()
let asJson = false
let apply = false
let confirmRehearsed = false
let legacyKeyPath = process.env.PRIVHUB_G20_LEGACY_KEY || ''
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--root' && argv[i + 1]) roots.push(resolve(argv[++i]))
  else if (a === '--data' && argv[i + 1]) dataRoot = resolve(argv[++i])
  else if (a === '--json') asJson = true
  else if (a === '--apply') apply = true
  else if (a === '--confirm-rehearsed') confirmRehearsed = true
  else if (a === '--legacy-key' && argv[i + 1]) legacyKeyPath = resolve(argv[++i])
  else if (a === '--help') {
    console.log('用法: node scripts/migrate-store.mjs [--root <dir>]... [--data <dir>] [--json] [--legacy-key <file>] [--apply --confirm-rehearsed]')
    process.exit(0)
  } else {
    console.error('未知参数：' + a + '（用 --help 看用法）')
    process.exit(2)
  }
}
/* 第 1 批 p0-stopgap 断言继续绿：裸 --apply（无确认守卫）必须拒绝。 */
if (apply && !confirmRehearsed) {
  console.error('migrate-store：--apply 需要显式 --confirm-rehearsed（确认已在副本演练过）；裸 --apply 拒绝执行。')
  process.exit(2)
}
if (roots.length === 0) {
  const files = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRoot, 'data-files')
  roots.push(resolve(files))
}

/* PHENC1 头 = magic[8]("PHENC1\0\x01") + iv[12]；尾 16 字节 GCM tag。 */
const PHENC1 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
const PHAUD1 = Buffer.from('PHAUD1', 'latin1')
const HEADER_LEN = 20
const TAG_LEN = 16
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

async function head(file, n) {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(n)
    const { bytesRead } = await fh.read(buf, 0, n, 0)
    return buf.subarray(0, bytesRead)
  } finally { await fh.close() }
}

async function walk(dir, onFile) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue
    const full = join(dir, ent.name)
    if (ent.isDirectory()) { await walk(full, onFile); continue }
    if (ent.isFile()) await onFile(full)
  }
}

/** 老密钥：32B 原始文件（与 g20 legacyKeyOf 一致，不 sha256）→ PRIVHUB_SECRET（sha256）→ data/secret.key。 */
function loadLegacyKey() {
  if (legacyKeyPath && existsSync(legacyKeyPath)) {
    const b = readFileSync(legacyKeyPath)
    if (b.length === 32) return b
    throw new Error('老密钥文件不是 32 字节：' + legacyKeyPath)
  }
  const secret = (process.env.PRIVHUB_SECRET || '').trim()
  if (secret) return createHash('sha256').update(secret, 'utf8').digest()
  const sk = join(dataRoot, 'data', 'secret.key')
  if (existsSync(sk)) {
    const b = readFileSync(sk)
    if (b.length === 32) return b
    throw new Error('secret.key 不是 32 字节：' + sk)
  }
  throw new Error('找不到老密钥（--legacy-key / PRIVHUB_SECRET / data/secret.key 均无）')
}

/** PHENC1 → 明文（无头则原样透传）；GCM 认证失败抛错，逐条跳过不中断整批。 */
function decrypt(raw, key) {
  if (!(raw.length >= HEADER_LEN + TAG_LEN && raw.subarray(0, PHENC1.length).equals(PHENC1))) return raw
  const iv = raw.subarray(PHENC1.length, HEADER_LEN)
  const body = raw.subarray(HEADER_LEN, raw.length - TAG_LEN)
  const tag = raw.subarray(raw.length - TAG_LEN)
  const d = createDecipheriv('aes-256-gcm', key, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(body), d.final()])
}

/* ---------------- 索引就地升级（绝不新插行） ---------------- */

/** 索引分片文件：<dataRoot>/data/fileindex.json（主）+ fileindex-*.json（分片）。 */
function indexShardFiles() {
  const dataDir = join(dataRoot, 'data')
  const out = []
  const main = join(dataDir, 'fileindex.json')
  if (existsSync(main)) out.push(main)
  try {
    for (const e of readdirSync(dataDir)) {
      if (/^fileindex[-.].*\.json$/i.test(e)) out.push(join(dataDir, e))
    }
  } catch { /* 无分片目录 */ }
  return out
}

/**
 * 就地升级一个索引分片：按「旧物理名 / 旧编号」找到已有行，改字段、删 encrypted。
 * **绝不** append/register 新行 —— 没有命中就记 missing，由报告暴露（不静默插行）。
 *
 * @returns {{updated:number, missing:number, shard:string, error?:string}}
 */
function upgradeIndexInPlace(shard, moves) {
  let store
  try { store = JSON.parse(readFileSync(shard, 'utf8')) } catch (e) {
    return { updated: 0, missing: moves.length, shard, error: '索引不可读：' + String(e && e.message || e) }
  }
  const entries = Array.isArray(store.entries) ? store.entries : []
  let updated = 0
  let missing = 0
  for (const m of moves) {
    const oldNames = new Set([m.oldName, m.oldName.replace(/\.enc$/i, ''), m.oldId].filter(Boolean))
    let hit = null
    for (const e of entries) {
      const n = e.physical_name ?? e.physicalId
      const p = typeof e.physical_path === 'string' ? e.physical_path.split(/[\\/]/).pop() : ''
      if ((n && oldNames.has(String(n))) || (p && oldNames.has(p))) { hit = e; break }
    }
    if (!hit) { missing++; continue }
    /* 就地改字段：物理名去 .enc、形态改明文、卷号缺省删列（与 repoint 口径一致）。 */
    hit.physical_name = m.newName
    hit.physical_path = m.newName
    hit.physicalId = m.newId
    if (m.volumeId) hit.volumeId = m.volumeId
    else delete hit.volumeId
    delete hit.encrypted
    hit.at = Date.now()
    updated++
  }
  if (apply && updated > 0) {
    /* 原子写回：临时文件 + rename（仅 --apply 路径，dry-run 绝不落盘）。 */
    const tmp = shard + '.migrate.tmp'
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
    renameSync(tmp, shard)
  }
  return { updated, missing, shard }
}

/* ---------------- 主流程 ---------------- */

const plan = {
  dryRun: !apply,
  roots,
  candidates: [],
  ledgerCandidates: [],
  counts: { phEnc1: 0, encSuffix: 0, phAud1: 0 },
  moves: [],
  indexUpgrades: [],
  errors: [],
}
let key = null
if (apply) {
  try { key = loadLegacyKey() } catch (e) { console.error('老密钥加载失败：' + e.message); process.exit(2) }
}

for (const root of roots) {
  await walk(root, async (file) => {
    let kind = null
    const oldName = file.split(/[\\/]/).pop()
    if (/\.enc$/i.test(oldName)) { plan.counts.encSuffix++; kind = 'enc-suffix' }
    let isEnc = false
    try {
      const h = await head(file, PHENC1.length)
      if (h.length >= PHENC1.length && h.subarray(0, PHENC1.length).equals(PHENC1)) {
        isEnc = true
        kind = 'PHENC1'
        if (!/\.enc$/i.test(oldName)) plan.counts.phEnc1++
      }
    } catch (e) { plan.errors.push({ file, error: '读头失败：' + String(e && e.message || e) }) }
    if (!kind) return
    const stem = oldName.replace(/\.enc$/i, '')
    const dot = stem.lastIndexOf('.')
    const oldId = dot > 0 ? stem.slice(0, dot) : stem
    plan.moves.push({
      file,
      oldName,
      oldId,
      newName: oldName.replace(/\.enc$/i, ''),
      action: isEnc ? 'PHENC1 解密→明文落位（去 .enc）' : '仅去 .enc 后缀（盘上已是明文）',
      encrypted: isEnc,
      dryRun: !apply,
    })
    plan.candidates.push({ path: file, kind, action: plan.moves[plan.moves.length - 1].action })
  })
}

/* 账本候选（PHAUD1）——本批只报路径，真实迁移留第 4 批 */
const ledgerDir = join(dataRoot, 'data')
await walk(ledgerDir, async (file) => {
  if (!/\.jsonl$/i.test(file)) return
  try {
    const h = await head(file, PHAUD1.length)
    if (h.equals(PHAUD1)) plan.candidates.push({ path: file, kind: 'PHAUD1', action: 'auditScan→JSONL（第 4 批实现）' })
  } catch { /* 同上 */ }
})

/* -- apply 路径：解密 → 临时名 → 回读 sha256 → 落位 → 就地升级索引 -- */
if (apply) {
  const migrated = []
  for (const m of plan.moves) {
    try {
      const raw = await readFile(m.file)
      const plain = decrypt(raw, key)
      const tmp = m.file + '.migrate.tmp'
      await writeFile(tmp, plain)
      const back = await readFile(tmp)
      if (sha256(back) !== sha256(plain)) throw new Error('临时文件回读 sha256 不一致，拒绝落位')
      /* 落位：源保留不删（回滚靠清单 + 删新字节），目标已存在则报错跳过 */
      const target = join(dirname(m.file), m.newName)
      if (existsSync(target) && target !== m.file) throw new Error('目标已存在，拒绝覆盖：' + target)
      if (target === m.file) {
        /* PHENC1 但无 .enc 后缀：就地替换（备份原件，回滚靠 .migrate.bak） */
        renameSync(m.file, m.file + '.migrate.bak')
      }
      await rename(tmp, target)
      m.migrated = true
      m.sha256 = sha256(plain)
      migrated.push(m)
    } catch (e) {
      plan.errors.push({ file: m.file, error: String(e && e.message || e) })
    }
  }
  const shards = indexShardFiles()
  for (const shard of shards) {
    const out = upgradeIndexInPlace(shard, migrated)
    plan.indexUpgrades.push(out)
  }
}

if (asJson) {
  console.log(JSON.stringify({ dryRun: !apply, apply, confirmRehearsed, ...plan }, null, 2))
} else {
  console.log('=== PrivHub 存储迁移' + (apply ? '（--apply 已执行）' : '预演（dry-run，未写任何文件）') + '===')
  console.log(`候选 ${plan.candidates.length}：PHENC1=${plan.counts.phEnc1} / .enc=${plan.counts.encSuffix} / PHAUD1 账本=${plan.ledgerCandidates.length}`)
  for (const c of reportSlice(plan.candidates)) console.log(`  [${c.kind}] ${c.path}`)
  if (apply) {
    console.log('索引就地升级：' + JSON.stringify(plan.indexUpgrades))
    if (plan.errors.length) console.log('失败 ' + plan.errors.length + ' 条，首条：' + plan.errors[0].error)
  } else {
    console.log('--apply 需显式传 --confirm-rehearsed（确认副本演练过）才可执行；本批默认只读预演。')
  }
}
function reportSlice(arr) { return arr.slice(0, 50) }
process.exit(0)
