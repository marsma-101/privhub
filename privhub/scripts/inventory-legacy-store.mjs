#!/usr/bin/env node
/**
 * scripts/inventory-legacy-store.mjs — 老库状态盘点（只读 / 不靠索引 / 直接读磁盘）
 *
 * 给生产端「没雪花 ID 库的老库」摸底用：不读 fileindex.json、不读任何索引、
 * 直接按磁盘路径遍历每个文件，读文件头 8 字节判 PHENC1（复用 g20 扫描器
 * privhub-g20-migration/src/index.ts:154 hasPhenc1Header 的口径），产出状态清单：
 *
 *   · path       磁盘绝对路径（URL 里的磁盘物理位置）
 *   · url        /f/<编号>[.<ext>] 形态的文件地址；无编号时 null
 *   · id         物理编号（32hex / M+3hex / M+8位日期+6base36 三种口径同 PHYSICAL_ID_RE）
 *   · hasId      有无编号
 *   · legacyId   旧编号（老格式：32hex 或 M+8位日期+3hex；新格式 M+6base36 不算）
 *   · encrypted  明文 / 密文（PHENC1 头）
 *   · size       字节数
 *   · relPath    相对 --root 的路径
 *   · mtimeMs    修改时间
 *
 * 输出：JSONL（--jsonl <path>）+ 人读表格（stdout，默认）。**全程只读**：
 * 只 open(...,'r') 读 8 字节头 + stat，不解密、不改名、不写任何文件。
 *
 * 用法（从 privhub/ 运行）：
 *   node scripts/inventory-legacy-store.mjs --root <dir> [--root <dir> ...]
 *   node scripts/inventory-legacy-store.mjs --root <dir> --jsonl out.jsonl
 *   node scripts/inventory-legacy-store.mjs --root <dir> --json      # 单个 JSON 对象
 *   node scripts/inventory-legacy-store.mjs --root <dir> --limit 50  # 表格最多显示 50 行
 */
import { open, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'

const argv = process.argv.slice(2)
const roots = []
let jsonlPath = null
let asJson = false
let limit = 100
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--root' && argv[i + 1]) roots.push(resolve(argv[++i]))
  else if (a === '--jsonl' && argv[i + 1]) jsonlPath = resolve(argv[++i])
  else if (a === '--json') asJson = true
  else if (a === '--limit' && argv[i + 1]) limit = Math.max(1, Number(argv[++i]) || 100)
  else if (a === '--help') {
    console.log('用法: node scripts/inventory-legacy-store.mjs --root <dir> [--root <dir>]... [--jsonl <file>] [--json] [--limit N]')
    process.exit(0)
  } else {
    console.error('未知参数：' + a + '（用 --help 看用法）')
    process.exit(2)
  }
}
if (roots.length === 0) {
  const files = process.env.PRIVHUB_DATA_FILES?.trim()
    || (process.env.PRIVHUB_DATA_ROOT?.trim() || process.cwd()) + '/data-files'
  roots.push(resolve(files))
}

/* 与 g20 扫描器 privhub-g20-migration/src/index.ts:152 同一魔数：
 * magic 8 字节 = "PHENC1\0\x01"，只读前 8 字节，绝不整读（大卷保护）。 */
const PHENC1_MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])

/** 有无 PHENC1 头（只读 8 字节）。 */
async function hasPhenc1Header(abs) {
  const fh = await open(abs, 'r')
  try {
    const head = Buffer.alloc(PHENC1_MAGIC.length)
    const { bytesRead } = await fh.read(head, 0, head.length, 0)
    return bytesRead >= PHENC1_MAGIC.length && head.equals(PHENC1_MAGIC)
  } finally { await fh.close() }
}

/* 三种编号形状与 core.ts:540 PHYSICAL_ID_RE 一致；老格式另判（g20 index.ts:150）。
 * 命名：M+8位日期+6base36（新）/ M+8位日期+3hex（旧）/ 32hex（旧）。 */
const ID_RE = /^(M[0-9]{8}[0-9a-z]{6}|M[0-9]{8}[0-9a-f]{3}|[0-9a-f]{32})$/
const LEGACY_ID_RE = /^(M[0-9]{8}[0-9a-f]{3}|[0-9a-f]{32})$/

/** 从文件名提取编号：优先整名（去扩展名后匹配），不匹配时尝试前缀（如 32hex.md 已去扩展）。
 * 编号本身不含点，所以只需要取 basename 去掉最后一段扩展名。 */
function idOf(name) {
  const stem = name.replace(/\.enc$/i, '')
  const noExt = extname(stem) ? basename(stem, extname(stem)) : stem
  if (ID_RE.test(noExt)) return noExt
  return null
}

/** /f/<编号>[.<ext>] —— 与 frontend/index.html:1947 / utils.js:231 同一口径（带扩展名，裸 /f/ 会退化 octet-stream）。 */
function fileUrl(id, name) {
  if (!id) return null
  const rawExt = extname(name.replace(/\.enc$/i, '')).replace(/^\./, '')
  return '/f/' + id + (rawExt ? '.' + rawExt : '')
}

async function walk(dir, root, out, errors) {
  let ents
  try { ents = await readdir(dir, { withFileTypes: true }) } catch (e) { errors.push({ dir, error: String(e) }); return }
  for (const ent of ents) {
    if (ent.isSymbolicLink()) continue // 与 listFiles 一致，防 junction 逃逸
    const full = join(dir, ent.name)
    if (ent.isDirectory()) { await walk(full, root, out, errors); continue }
    if (!ent.isFile()) continue
    try {
      const [encrypted, st] = await Promise.all([hasPhenc1Header(full), stat(full)])
      const id = idOf(ent.name)
      out.push({
        path: full,
        relPath: relative(root, full).replace(/\\/g, '/'),
        url: fileUrl(id, ent.name),
        id,
        hasId: id !== null,
        legacyId: id && LEGACY_ID_RE.test(id) ? id : null,
        encrypted,
        form: encrypted ? '密文' : '明文',
        size: st.size,
        mtimeMs: st.mtimeMs,
      })
    } catch (e) { errors.push({ file: full, error: String(e) }) }
  }
}

const files = []
const errors = []
for (const root of roots) await walk(root, root, files, errors)
files.sort((a, b) => a.path.localeCompare(b.path))

const summary = {
  roots,
  total: files.length,
  encrypted: files.filter((f) => f.encrypted).length,
  plaintext: files.filter((f) => !f.encrypted).length,
  withId: files.filter((f) => f.hasId).length,
  withoutId: files.filter((f) => !f.hasId).length,
  legacyId: files.filter((f) => f.legacyId).length,
  errors: errors.length,
}

if (jsonlPath) {
  const lines = files.map((f) => JSON.stringify(f)).join('\n') + (files.length ? '\n' : '')
  await writeFile(jsonlPath, lines, 'utf8')
}

if (asJson) {
  console.log(JSON.stringify({ summary, errors, files }, null, 2))
} else {
  console.log('=== PrivHub 老库状态盘点（只读 / 不靠索引 / 直接读磁盘）===')
  console.log(`根：${roots.join(' | ')}`)
  console.log(`文件 ${summary.total}：密文(PHENC1) ${summary.encrypted} / 明文 ${summary.plaintext}`
    + `；有编号 ${summary.withId}（老编号 ${summary.legacyId}）/ 无编号 ${summary.withoutId}；读失败 ${summary.errors}`)
  console.log('')
  const head = ['形态', '编号', '旧编号', '大小', 'URL', '磁盘路径']
  const rows = files.slice(0, limit).map((f) => [
    f.form,
    f.id || '—',
    f.legacyId || '—',
    String(f.size),
    f.url || '—',
    f.path,
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  console.log(head.map((h, i) => h.padEnd(widths[i])).join('  '))
  for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i])).join('  '))
  if (files.length > limit) console.log(`… 其余 ${files.length - limit} 条见 --jsonl / --json`)
  if (jsonlPath) console.log(`JSONL 已写：${jsonlPath}`)
}
process.exit(0)
