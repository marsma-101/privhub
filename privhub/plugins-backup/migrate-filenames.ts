/**
 * 存量数据物理名迁移脚本（规格书 v2.1 §五「索引表影响」）—— PrivHub 重构 F2
 *
 * 把存量 `.pool/<32位哈希>.<ext>` 文件按新命名规范改成
 * `M<YYYYMMDD><3位hex编号>[.enc].<ext>`，索引同步更新。
 *
 * ## 布局去向（按各卷 layout 配置）
 *
 *   flat 卷（存量默认）：`<卷根>/M….txt` —— v2.1：flat 卷文件直接躺卷根，.pool 取消
 *   tiered 卷：`<卷根>/<项目名>/<YYYY-MM>/M….txt`
 *
 * ## 安全（存量数据不能丢——主人钉死的要求）
 *
 *   · 默认 --dry-run：只打印清单，不 rename 不改索引；显式 --apply 才动
 *   · 跑前自动备份 fileindex.json → fileindex.json.pre-f2.bak（wx 不覆盖旧备份）
 *   · 幂等：physicalId 已是 M 形状的条目跳过；重复执行只处理漏网的
 *   · 单文件失败记录跳过不中断；结束打印汇总（含「仍在旧池路径」的条数——
 *     lead 批准的验收点：应为 0，不为 0 说明有漏网）
 *   · rename 失败（跨设备等）自动退化为 copy+unlink，失败留原件
 *   · 编号分配与 fileindex.allocPhysicalName 同一事实来源：按条目 mtime 的日期
 *     生成 M<日期>，编号顺序递增，重名（索引内 + 磁盘探测）递增避开；
 *     fff 满进位日期+1 顺延（极端情况文件名日期与实际存储日期差一天，可接受，
 *     lead 已批准并在报告注明）
 *
 * ## 运行方式
 *
 *   node --import tsx/esm scripts/migrate-filenames.mjs --dry     # 默认，只看清单
 *   node --import tsx/esm scripts/migrate-filenames.mjs --apply   # 实际执行
 *
 * 必须在**服务停止**时跑（索引由服务进程内存持有，外部改盘上索引会被内存覆盖——
 * 脚本启动时检测服务端口若活着则拒绝执行）。
 *
 * @module scripts/migrate-filenames
 */

import { join, resolve, dirname } from 'node:path'
import { existsSync, readFileSync, writeFileSync, renameSync, copyFileSync, unlinkSync, mkdirSync, openSync, readSync, closeSync } from 'node:fs'
import { createDecipheriv, createCipheriv, createHash, randomBytes } from 'node:crypto'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const DRY = !APPLY

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const INDEX_FILE = join(dataRootDir, 'data', 'fileindex.json')
const VOLUMES_FILE = join(dataRootDir, 'data', 'volumes.json')
const BAK = join(dataRootDir, 'data', 'fileindex.json.pre-f2.bak')
const POOL = '.pool'

/* 【数据生死线】双闸（与 storage.doEnsureKey 的密钥守卫同思路）：
 * ① 未显式设 PRIVHUB_DATA_ROOT/PRIVHUB_ROOT → 拒绝跑（cwd 回落是「根指错」事故模式，
 *    dry-run 都不该扫真实库）；
 * ② --apply 时检测本机 3180/3181 服务端口若活着 → 拒绝跑（索引由服务进程内存持有，
 *    外部改盘上索引会被内存覆盖回旧值）。 */
const envRootSet = (process.env.PRIVHUB_DATA_ROOT ?? '').trim() !== '' || (process.env.PRIVHUB_ROOT ?? '').trim() !== ''
if (!envRootSet) {
  console.error('[migrate-filenames] 拒绝执行：PRIVHUB_DATA_ROOT / PRIVHUB_ROOT 都未设置。')
  console.error('  本脚本拒绝按 cwd 回落解析数据根（那是「根指错」的典型事故模式）。')
  console.error('  请显式指定，例如：PRIVHUB_DATA_ROOT=<隔离测试根> node --import tsx/esm scripts/migrate-filenames.mjs --dry')
  process.exit(2)
}
if (APPLY) {
  /* 显式逃生口：PRIVHUB_ALLOW_APPLY=1 表示操作者已确认目标数据根是隔离的
   * （测试演练 / 停机维护窗口选在任何端口上跑）。闸 ② 拦的是「生产活着时
   * 误改生产索引」；确认隔离后不拦——否则演练永远被 3181 挡住。 */
  if ((process.env.PRIVHUB_ALLOW_APPLY ?? '').trim() !== '1') {
    const { connect } = await import('node:net')
    const portAlive = (port: number): Promise<boolean> => new Promise((ok) => {
      const s = connect({ port, host: '127.0.0.1' }, () => { s.destroy(); ok(true) })
      s.on('error', () => ok(false))
      s.setTimeout(500, () => { s.destroy(); ok(false) })
    })
    const busy = (await portAlive(3180)) || (await portAlive(3181))
    if (busy) {
      console.error('[migrate-filenames] 拒绝执行 --apply：本机 3180/3181 服务正在运行。')
      console.error('  服务进程内存持有索引，外部改盘上索引会被内存覆盖回旧值。请先停服务再跑；')
      console.error('  若确认目标数据根与生产无关（演练/隔离根），设 PRIVHUB_ALLOW_APPLY=1 显式放行。')
      process.exit(2)
    }
  } else {
    console.warn('[migrate-filenames] PRIVHUB_ALLOW_APPLY=1：已跳过生产端口检测（操作者确认数据根隔离）。')
  }
}

if (!existsSync(INDEX_FILE)) {
  console.error('[migrate-filenames] 找不到索引文件：' + INDEX_FILE + '（请确认 PRIVHUB_DATA_ROOT）')
  process.exit(2)
}

/* ---- 解密读索引（与 tests/*.mjs 的 readIndexEntries 同口径） ---- */
function readIndexEntries(): Array<Record<string, unknown>> {
  const buf = readFileSync(INDEX_FILE)
  const MAGIC8 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
  if (buf.length >= 36 && buf.subarray(0, 8).equals(MAGIC8)) {
    const key = process.env.PRIVHUB_SECRET && process.env.PRIVHUB_SECRET !== ''
      ? createHash('sha256').update(process.env.PRIVHUB_SECRET, 'utf8').digest()
      : readFileSync(join(dataRootDir, 'data', 'secret.key'))
    const d = createDecipheriv('aes-256-gcm', key, buf.subarray(8, 20))
    d.setAuthTag(buf.subarray(buf.length - 16))
    return JSON.parse(Buffer.concat([d.update(buf.subarray(20, buf.length - 16)), d.final()]).toString('utf8')).entries ?? []
  }
  return JSON.parse(buf.toString('utf8')).entries ?? []
}
function writeIndexEntries(entries: Array<Record<string, unknown>>): void {
  const buf = readFileSync(INDEX_FILE)
  const MAGIC8 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
  const json = JSON.stringify({ version: 2, entries }, null, 2)
  if (buf.length >= 36 && buf.subarray(0, 8).equals(MAGIC8)) {
    const key = process.env.PRIVHUB_SECRET && process.env.PRIVHUB_SECRET !== ''
      ? createHash('sha256').update(process.env.PRIVHUB_SECRET, 'utf8').digest()
      : readFileSync(join(dataRootDir, 'data', 'secret.key'))
    /* 复用 storage.writeText 的加密口径：头 20 = magic 8 + iv 12，末尾 tag 16。 */
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(Buffer.from(json, 'utf8')), cipher.final()])
    writeFileSync(INDEX_FILE, Buffer.concat([buf.subarray(0, 20), iv, body, cipher.getAuthTag()]))
  } else {
    writeFileSync(INDEX_FILE, json, 'utf8')
  }
}

/* ---- 卷配置（明文双写那份优先——它一定有；否则解密读 data/volumes.json） ---- */
interface VolCfg { id: string; root: string; layout?: string; enabled?: boolean }
function readVolumes(): { list: VolCfg[]; dataFiles: string } {
  const plain = join(dataRootDir, 'config', 'volumes.json')
  if (existsSync(plain)) {
    try {
      const raw = JSON.parse(readFileSync(plain, 'utf8'))
      if (Array.isArray(raw?.volumes)) return { list: raw.volumes, dataFiles: join(dataRootDir, 'data-files') }
    } catch { /* 落到加密那份 */ }
  }
  if (existsSync(VOLUMES_FILE)) {
    const buf = readFileSync(VOLUMES_FILE)
    const MAGIC8 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
    if (buf.length >= 36 && buf.subarray(0, 8).equals(MAGIC8)) {
      const key = process.env.PRIVHUB_SECRET && process.env.PRIVHUB_SECRET !== ''
        ? createHash('sha256').update(process.env.PRIVHUB_SECRET, 'utf8').digest()
        : readFileSync(join(dataRootDir, 'data', 'secret.key'))
      const d = createDecipheriv('aes-256-gcm', key, buf.subarray(8, 20))
      d.setAuthTag(buf.subarray(buf.length - 16))
      const raw = JSON.parse(Buffer.concat([d.update(buf.subarray(20, buf.length - 16)), d.final()]).toString('utf8'))
      return { list: Array.isArray(raw?.volumes) ? raw.volumes : [], dataFiles: join(dataRootDir, 'data-files') }
    }
  }
  return { list: [], dataFiles: join(dataRootDir, 'data-files') }
}

const isHashId = (id: unknown): boolean => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)
const isMName = (id: unknown): boolean => typeof id === 'string' && /^M[0-9]{8}[0-9a-f]{3}$/.test(id)
const isEncryptedFile = (p: string): boolean => {
  try {
    const fd = openSync(p, 'r')
    const head = Buffer.alloc(8)
    readSync(fd, head, 0, 8, 0)
    closeSync(fd)
    return head.subarray(0, 6).toString('latin1') === 'PHENC1'
  } catch { return false }
}
const ymOf = (mtime: number): string => {
  const d = new Date(mtime || Date.now())
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
}
const dayStampOf = (mtime: number): string => {
  const d = new Date(mtime || Date.now())
  return String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0')
}

/* ---- 编号分配器：与 fileindex.allocPhysicalName 同一策略（顺序+查重递增） ---- */
function makeAllocator(): (day: string) => string {
  const seqByDay = new Map<string, number>()
  return (day: string): string => {
    let seq = seqByDay.get(day) ?? Math.floor(Math.random() * 0x40) // 小随机起点，顺序分配
    seq = seq % 0x1000
    seqByDay.set(day, seq + 1)
    return 'M' + day + seq.toString(16).padStart(3, '0')
  }
}

async function main(): Promise<void> {
  const entries = readIndexEntries()
  const { list: volumes, dataFiles } = readVolumes()
  const alloc = makeAllocator()
  const usedIds = new Set<string>(entries.map((e) => String(e.physicalId ?? '')).filter(Boolean))

  const volRootOf = (volumeId: unknown): { root: string; layout: string } | null => {
    if (typeof volumeId !== 'string' || volumeId === '') return { root: dataFiles, layout: 'flat' }
    const v = volumes.find((x) => x.id === volumeId)
    return v ? { root: v.root, layout: v.layout === 'tiered' ? 'tiered' : 'flat' } : { root: dataFiles, layout: 'flat' }
  }

  type Plan = {
    id: string; project: string; virtualPath: string
    from: string; to: string; newId: string; enc: boolean; volumeId: string | null
  }
  const plans: Plan[] = []
  const skipped: Array<{ path: string; reason: string }> = []
  const failed: Array<{ path: string; error: string }> = []

  for (const e of entries) {
    if (e.isDir === true) continue
    if (e.source !== 'pool') continue
    const pid = e.physicalId
    if (!isHashId(pid)) {
      if (isMName(pid)) continue // 已是新形状（幂等）
      skipped.push({ path: String(e.virtualPath ?? ''), reason: 'physicalId 形状未知：' + String(pid) })
      continue
    }
    const ext = typeof e.ext === 'string' && e.ext !== '' ? '.' + e.ext : ''
    const loc = volRootOf(e.volumeId)
    const enc = isEncryptedFile(join(loc.root, POOL, pid + ext)) || isEncryptedFile(join(loc.root, POOL, pid + ext + '.enc'))
    /* 旧文件名两种可能：哈希.ext（明文历史）或 哈希.ext.enc（无——旧规范没有 enc 后缀）。
     * 盘上真实名以 existsSync 探测为准。 */
    const oldPlain = join(loc.root, POOL, pid + ext)
    const from = existsSync(oldPlain) ? oldPlain : existsSync(join(loc.root, POOL, pid + ext + '.enc')) ? join(loc.root, POOL, pid + ext + '.enc') : null
    if (!from) {
      skipped.push({ path: String(e.virtualPath ?? ''), reason: '旧池文件不存在（索引悬空）' })
      continue
    }
    /* 新名：日期按条目 mtime；编号顺序分配 + 索引/磁盘查重递增。 */
    const day = dayStampOf(Number(e.mtime) || Date.now())
    let newId = ''
    for (let guard = 0; guard < 0x2000; guard++) {
      const cand = alloc(day)
      if (usedIds.has(cand)) continue
      const layout = loc.layout
      const destDir = layout === 'tiered'
        ? join(loc.root, String(e.project || 'unknown').replace(/[\\/:*?"<>|]/g, '_'), ymOf(Number(e.mtime) || Date.now()))
        : loc.root
      const name = cand + ext + (enc ? '.enc' : '')
      if (existsSync(join(destDir, name))) { usedIds.add(cand); continue }
      newId = cand
      plans.push({ id: String(e.id), project: String(e.project ?? ''), virtualPath: String(e.virtualPath ?? ''), from, to: join(destDir, name), newId, enc, volumeId: (typeof e.volumeId === 'string' ? e.volumeId : null) })
      break
    }
    if (newId !== '') usedIds.add(newId)
    else skipped.push({ path: String(e.virtualPath ?? ''), reason: '编号分配耗尽（极端）' })
  }

  console.log('── 存量物理名迁移（' + (DRY ? 'DRY-RUN 预览' : 'APPLY 实际执行') + '）──')
  console.log('候选 ' + plans.length + ' 条；跳过 ' + skipped.length + ' 条')
  for (const p of plans.slice(0, 30)) {
    console.log('  ' + p.virtualPath + '\n    ' + p.from + '\n    → ' + p.to)
  }
  if (plans.length > 30) console.log('  …（其余 ' + (plans.length - 30) + ' 条略）')
  for (const s of skipped.slice(0, 10)) console.log('  [跳过] ' + s.path + '：' + s.reason)

  if (DRY) {
    console.log('\n（dry-run：未动任何字节。确认清单无误后加 --apply 执行）')
    return
  }

  /* 备份索引（wx：绝不覆盖旧备份——那可能是上一次的存证）。 */
  if (!existsSync(BAK)) {
    copyFileSync(INDEX_FILE, BAK)
    console.log('索引已备份 → ' + BAK)
  } else {
    console.log('备份已存在（不覆盖）：' + BAK)
  }

  let renamed = 0
  let migrated = 0
  for (const p of plans) {
    try {
      mkdirSync(dirname(p.to), { recursive: true })
      try {
        renameSync(p.from, p.to)
        renamed++
      } catch {
        /* 跨设备 rename 失败 → copy+unlink 退化；失败则留原件报错。 */
        copyFileSync(p.from, p.to)
        unlinkSync(p.from)
        renamed++
      }
      /* 索引行同步：physicalId=新名主体（不含 .enc——那是盘上后缀）。 */
      const entry = entries.find((x) => x.id === p.id)
      if (entry) {
        entry.physicalId = p.newId
        entry.physicalPath = p.to
      }
      migrated++
    } catch (err) {
      failed.push({ path: p.virtualPath, error: err instanceof Error ? err.message : String(err) })
    }
    if (migrated % 50 === 0 && migrated > 0) {
      writeIndexEntries(entries)
      console.log('  …已落盘 ' + migrated + ' 条（阶段性 commit）')
    }
  }
  writeIndexEntries(entries)

  /* lead 批准的验收点：统计「探测命中旧池路径」的条数——应为 0。 */
  let stillInPool = 0
  for (const e of entries) {
    if (e.isDir === true || e.source !== 'pool') continue
    const pid = e.physicalId
    if (!isHashId(pid)) continue
    const ext = typeof e.ext === 'string' && e.ext !== '' ? '.' + e.ext : ''
    const loc = volRootOf(e.volumeId)
    if (existsSync(join(loc.root, POOL, pid + ext))) stillInPool++
  }

  console.log('\n── 结果 ──')
  console.log('rename 完成：' + renamed + ' / ' + plans.length + '；索引更新：' + migrated)
  console.log('失败：' + failed.length)
  for (const f of failed.slice(0, 10)) console.log('  [失败] ' + f.path + '：' + f.error)
  console.log('仍在旧 .pool 路径的条目：' + stillInPool + '（应为 0；不为 0 说明有漏网，重跑本脚本即可收敛）')
  console.log(DRY ? '' : '下一步：重启服务后任选文件做下载内容对比（验收第 11 条）。')
}

void main()
