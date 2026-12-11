#!/usr/bin/env node
/**
 * scripts/verify-plaintext.mjs — 全库明文体检（只读 / dry-run）
 *
 * 2026-12-10 P0 批次骨架：只读文件头，统计 PHENC1 / PHAUD1 / .enc / encrypted 标记，
 * 输出清单。**默认 dry-run，只读，不接真实写**（本批绝不改磁盘）。
 *
 * 用法（从 privhub/ 运行）：
 *   node scripts/verify-plaintext.mjs                    # 默认只读体检，打印报告
 *   node scripts/verify-plaintext.mjs --root <data-files> --data <data-root>
 *   node scripts/verify-plaintext.mjs --json             # 机器可读输出
 *
 * 口径（与 PM交流区/报告 的体检定义一致）：
 *   - 用户文件库（PRIVHUB_DATA_FILES）逐文件只读前 8 字节判 "PHENC1\0\x01"；
 *     扩展卷由 --root 可重复传入；不整读（大卷保护）。
 *   - 账本（<dataRoot>/data 下 *.jsonl）只读前 6 字节判 "PHAUD1"。
 *   - .enc 后缀、索引 encrypted===true 计数留待后续批次（骨架只报路径与头）。
 *   - 符号链接跳过（与 listFiles 一致，防 junction 逃逸）。
 */
import { readdir, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const roots = []
let dataRoot = process.env.PRIVHUB_DATA_ROOT || process.env.PRIVHUB_ROOT || process.cwd()
let asJson = false
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--root' && argv[i + 1]) roots.push(resolve(argv[++i]))
  else if (a === '--data' && argv[i + 1]) dataRoot = resolve(argv[++i])
  else if (a === '--json') asJson = true
  else if (a === '--apply') {
    console.error('verify-plaintext 是只读体检脚本，不支持 --apply；本批次拒绝任何写操作。')
    process.exit(2)
  }
}
if (roots.length === 0) {
  const files = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRoot, 'data-files')
  roots.push(resolve(files))
}

const PHENC1 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
const PHAUD1 = Buffer.from('PHAUD1', 'latin1')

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

const report = { roots, phEnc1: [], encSuffix: [], phAud1: [], errors: [] }

for (const root of roots) {
  await walk(root, async (file) => {
    if (/\.enc$/i.test(file)) report.encSuffix.push(file)
    try {
      const h = await head(file, PHENC1.length)
      if (h.length >= PHENC1.length && h.subarray(0, PHENC1.length).equals(PHENC1)) report.phEnc1.push(file)
    } catch (e) { report.errors.push({ file, error: String(e) }) }
  })
}

/* 账本目录：<dataRoot>/data 下的 *.jsonl（只读 6 字节）。 */
const ledgerDir = join(dataRoot, 'data')
await walk(ledgerDir, async (file) => {
  if (!/\.jsonl$/i.test(file)) return
  try {
    const h = await head(file, PHAUD1.length)
    if (h.equals(PHAUD1)) report.phAud1.push(file)
  } catch (e) { report.errors.push({ file, error: String(e) }) }
})

const summary = {
  dryRun: true,
  phEnc1: report.phEnc1.length,
  encSuffix: report.encSuffix.length,
  phAud1: report.phAud1.length,
  errors: report.errors.length,
}
if (asJson) {
  console.log(JSON.stringify({ summary, ...report }, null, 2))
} else {
  console.log('=== PrivHub 明文体检（只读 / dry-run）===')
  console.log(`PHENC1 用户文件：${summary.phEnc1} 个`)
  for (const f of report.phEnc1.slice(0, 50)) console.log('  PHENC1  ' + f)
  console.log(`.enc 后缀文件：${summary.encSuffix} 个`)
  for (const f of report.encSuffix.slice(0, 50)) console.log('  .enc    ' + f)
  console.log(`PHAUD1 账本文件：${summary.phAud1} 个`)
  for (const f of report.phAud1.slice(0, 50)) console.log('  PHAUD1  ' + f)
  if (summary.errors) console.log(`读取失败：${summary.errors} 个（见 --json）`)
  console.log('（本脚本只读，未改任何文件；encrypted 标记计数留后续批次）')
}
/* 退出码：全 0 才 0，否则 1（供流水线体检用；本批只读不阻断）。 */
process.exit(summary.phEnc1 + summary.encSuffix + summary.phAud1 + summary.errors === 0 ? 0 : 1)
