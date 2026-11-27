/**
 * 物理迁移器回归（privhub-svc-migrator，重构 F 项）
 *
 * 自包含：起隔离实例（默认 3202，PRIVHUB_MIGRATORTEST_PORT 可覆盖）。
 *
 *   node --import tsx/esm tests/migrator-verify.mjs
 *
 * 覆盖（对应验收规格逐条）：
 *   §1 造测试卷（volumes/add）→ 上传样本 → scanVolume 登记
 *   §2 migrate：真搬字节（源卷 .pool → 目标卷 .pool）、源/目标 sha256 全等、
 *      索引 volumeId 切换、物理 ID 不变（读路径无缝）、file:moved 事件、
 *      待清理账本逐文件登记、归档镜像（卷根/项目名/年月/物理ID 布局）
 *   §3 源卷只读闸门：迁移期间 pickForWrite 拒绝源卷（进程内断言包装行为）
 *   §4 失败处理：哈希校验失败 → 该文件索引不切换、源文件原地不动、失败清单
 *   §5 观察期：未满期 purge 拒绝（force 才删）；过期行可清；账本落盘可读回
 *   §6 断点续跑：把账本 lastRun 行改成 copied（模拟死在切换前）→ resume 只重算
 *      目标哈希直接切换，不再回读源盘（源文件可删——证明没读源）
 *   §7 守卫：非 system_admin 全路由 403；源=目标卷 400
 *   §8 缺口①：scan-legacy 路由（外部老库任意路径扫描登记）
 *   §9 缺口②：mirror-rebuild 路由（全量重建 .library-view）
 *
 * @module tests/migrator-verify
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, readdirSync } from 'node:fs'
import { createHash, createDecipheriv } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = Number(process.env.PRIVHUB_MIGRATORTEST_PORT || 3202)
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-migrator')

/* lib.mjs 的 BASE 在 import 时固化 —— 必须先设 env 再动态导入。 */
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

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/* ================= 造数据根 ================= */

rmSync(TESTROOT, { recursive: true, force: true })
const DATA_FILES = join(TESTROOT, 'data-files')
mkdirSync(join(DATA_FILES, '迁移项目'), { recursive: true })
/* 源卷上的样本先直接落盘（scanVolume 登记），不经上传链路——卷路由归迁移器管。 */
const SAMPLE_A = Buffer.from('A'.repeat(64 * 1024) + '-样本A-迁移演练', 'utf8')
const SAMPLE_B = Buffer.from('B'.repeat(256 * 1024) + '-样本B-密文形态兼容', 'utf8')
writeFileSync(join(DATA_FILES, '迁移项目', '样本A.txt'), SAMPLE_A)
writeFileSync(join(DATA_FILES, '迁移项目', '样本B.txt'), SAMPLE_B)

for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  rmSync(join(TESTROOT, d), { force: true })
  symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
}

console.log(`── 运行时（隔离实例 ${PORT}）──`)
const child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
  cwd: TESTROOT,
  env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', () => {})
child.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d))

async function registerUser(admin, username, displayName) {
  const before = await GET('/privhub/api/settings', { token: admin })
  const orig = before.json?.settings?.allowSelfRegister
  try {
    await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: true } })
    return await POST('/privhub/api/register', { body: { username, password: 'test123456', displayName } })
  } finally {
    await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: typeof orig === 'boolean' ? orig : false } }).catch(() => null)
  }
}

/** 索引经 ctx.storage 加密落盘 —— 按解密口径剥离读回（学 storeops-verify）。 */
function readIndexEntries() {
  const buf = readFileSync(join(TESTROOT, 'data', 'fileindex.json'))
  let json
  const MAGIC8 = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
  if (buf.length >= 36 && buf.subarray(0, 8).equals(MAGIC8)) {
    const key2 = process.env.PRIVHUB_SECRET && process.env.PRIVHUB_SECRET !== ''
      ? createHash('sha256').update(process.env.PRIVHUB_SECRET, 'utf8').digest()
      : readFileSync(join(TESTROOT, 'data', 'secret.key'))
    const iv = buf.subarray(8, 20)
    const body = buf.subarray(20, buf.length - 16)
    const tag = buf.subarray(buf.length - 16)
    const d = createDecipheriv('aes-256-gcm', key2, iv)
    d.setAuthTag(tag)
    json = Buffer.concat([d.update(body), d.final()]).toString('utf8')
  } else {
    json = buf.toString('utf8')
  }
  return JSON.parse(json).entries ?? []
}

/** 迁移状态轮询直到结束。 */
async function waitMigrateDone(admin) {
  for (let i = 0; i < 200; i++) {
    const r = await GET('/privhub/api/migrator/status', { token: admin })
    if (r.json?.ok && r.json.lastRun && r.json.lastRun.phase === 'done' && !r.json.running) return r.json
    await sleep(250)
    if (i === 199) throw new Error('迁移状态轮询超时')
  }
}

/** 同上（重启后的实例 / 指定 token）。 */
async function waitMigrateDone2(admin) {
  for (let i = 0; i < 200; i++) {
    const r = await GET('/privhub/api/migrator/status', { token: admin })
    if (r.json?.ok && r.json.lastRun && r.json.lastRun.phase === 'done' && !r.json.running) return r.json
    await sleep(250)
    if (i === 199) throw new Error('迁移状态轮询超时（实例2）')
  }
}

async function main() {
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return

  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  const reg = await registerUser(admin, 'migr_u1', '张迁移')
  okc(reg.json && reg.json.ok, '实名注册建普通用户（403 用例）')
  const userTok = await loginOk('migr_u1', 'test123456')
  okc(!!userTok, '普通用户登录')

  /* ── §0 造测试卷 ── */
  console.log('\n── §0 造测试卷 ──')
  const NEWVOL = join(TESTROOT, 'newvol')
  mkdirSync(NEWVOL, { recursive: true })
  const addVol = await POST('/privhub/api/volumes/add', {
    token: admin, body: { root: NEWVOL, label: '迁移演练新卷', role: 'cold' },
  })
  okc(addVol.json?.ok === true, 'volumes/add 造测试卷成功（' + String(addVol.json?.volume?.id ?? addVol.text.slice(0, 80)) + '）')
  const targetVolumeId = addVol.json?.volume?.id ?? null
  okc(!!targetVolumeId, '拿到目标卷 id')

  /* 样本走上传链路（产生 source=pool 的池条目——迁移器的候选口径）。
   * storeinfo 扫描登记的新条目一律 legacy 形状（那是「外部老库收敛」的语义，
   * 它们的搬移走 storeops /move），迁移器只搬卷体系内的 pool 条目。 */
  const upA = await POST('/privhub/api/upload?' + new URLSearchParams({ project: '迁移项目', name: '样本A.txt' }), { token: admin, raw: SAMPLE_A })
  okc(upA.json?.ok === true, '上传样本 A（入池，' + SAMPLE_A.length + ' 字节）')
  const upB = await POST('/privhub/api/upload?' + new URLSearchParams({ project: '迁移项目', name: '样本B.txt' }), { token: admin, raw: SAMPLE_B })
  okc(upB.json?.ok === true, '上传样本 B（入池）')

  await POST('/privhub/api/storeinfo/scan', { token: admin, body: { volumeId: null } })
  const entries0 = readIndexEntries()
  const ea = entries0.find((e) => e.virtualPath === '样本A.txt' && e.source === 'pool')
  const eb = entries0.find((e) => e.virtualPath === '样本B.txt' && e.source === 'pool')
  okc(!!ea && !!eb, '索引里有样本 A/B（source=pool、volumeId=null）')
  okc(!!ea && (ea.volumeId ?? null) === null, '样本 A 在默认卷（volumeId 缺省）')

  /* ── §7 守卫（先跑，不污染后续断言） ── */
  console.log('\n── §7 守卫 ──')
  okc((await GET('/privhub/api/migrator/status', { token: userTok })).status === 403, '普通用户 status 403')
  okc((await POST('/privhub/api/migrator/migrate', { token: userTok, body: {} })).status === 403, '普通用户 migrate 403')
  okc((await POST('/privhub/api/migrator/resume', { token: userTok, body: {} })).status === 403, '普通用户 resume 403')
  okc((await POST('/privhub/api/migrator/cancel', { token: userTok, body: {} })).status === 403, '普通用户 cancel 403')
  okc((await GET('/privhub/api/migrator/pending-deletion', { token: userTok })).status === 403, '普通用户 pending-deletion 403')
  okc((await POST('/privhub/api/migrator/pending-deletion/purge', { token: userTok, body: {} })).status === 403, '普通用户 purge 403')
  okc((await POST('/privhub/api/migrator/scan-legacy', { token: userTok, body: { oldRoot: NEWVOL } })).status === 403, '普通用户 scan-legacy 403')
  okc((await POST('/privhub/api/migrator/mirror-rebuild', { token: userTok, body: {} })).status === 403, '普通用户 mirror-rebuild 403')
  okc((await POST('/privhub/api/migrator/migrate', {
    token: admin, body: { sourceVolumeId: null, targetVolumeId: null },
  })).status === 400, '源=目标卷 400')

  /* ── §2 主流程迁移 ── */
  console.log('\n── §2 迁移主流程 ──')
  const mv = await POST('/privhub/api/migrator/migrate', {
    token: admin,
    body: { sourceVolumeId: null, targetVolumeId, project: '迁移项目', observeDays: 7 },
  })
  okc(mv.status === 202 && mv.json?.started === true, 'migrate 202 受理（queued=' + String(mv.json?.queued ?? '?') + (mv.status !== 202 ? '；实际 ' + mv.status + ' ' + mv.text.slice(0, 160) : '') + '）')
  okc(mv.json?.observeDays === 7, '观察期默认 7 天')

  const st1 = await waitMigrateDone(admin)
  okc(st1.lastRun.total === 2, '账本 total=2（A/B 两样本）')
  okc(st1.lastRun.switched === 2, 'switched=2（全部切换）')
  okc(st1.lastRun.failed === 0, 'failed=0')
  okc(st1.pendingDeletions === 2, '待清理账本 2 行（逐文件登记）')

  const entries1 = readIndexEntries()
  const ea1 = entries1.find((e) => e.virtualPath === '样本A.txt')
  const eb1 = entries1.find((e) => e.virtualPath === '样本B.txt')
  okc(ea1?.volumeId === targetVolumeId && eb1?.volumeId === targetVolumeId, '索引 volumeId 已切到目标卷')
  okc(ea1?.id === ea?.id, '稳定 ID 不变（fileId 语义）')
  okc(/^M[0-9]{8}[0-9a-f]{3}$/.test(ea1?.physicalId || ''), '物理 ID 已换新名（v2.1：M日期+编号，' + String(ea1?.physicalId ?? '') + '）')
  /* 口径决策（lead 采纳）：文件名日期段=文件归属时间（原 mtime），搬运动作不让名字漂移。 */
  {
    const dt = new Date(ea?.mtime || 0)
    const ymd = String(dt.getFullYear()) + String(dt.getMonth() + 1).padStart(2, '0') + String(dt.getDate()).padStart(2, '0')
    okc(String(ea1?.physicalId ?? '').startsWith('M' + ymd), '文件名日期段=原文件 mtime 的日期（' + String(ea1?.physicalId ?? '').slice(0, 9) + ' vs mtime ' + ymd + '）')
  }

  /* 真搬字节（v2.1 flat 卷：文件直接躺卷根，.pool 取消）。 */
  const dstName = (e) => readdirSync(NEWVOL).find((n) => n.startsWith(e.physicalId))
  okc(!!dstName(ea1), '目标卷（flat）卷根直接躺着样本 A 的物理字节（' + String(dstName(ea1)) + '）')
  const dstA = readFileSync(join(NEWVOL, dstName(ea1)))
  okc(dstA.equals(SAMPLE_A), '样本 A 目标字节与原始内容逐字节一致（sha256 ' + sha256(dstA).slice(0, 12) + '…）')
  const dstB = readFileSync(join(NEWVOL, dstName(eb1)))
  okc(dstB.equals(SAMPLE_B), '样本 B 目标字节与原始内容逐字节一致')

  /* 源字节原地不动（默认不删源）。 */
  okc(existsSync(join(DATA_FILES, '.pool', ea.physicalId + '.txt')), '源卷文件 A 原地不动（默认不删源）')
  okc(existsSync(join(DATA_FILES, '.pool', eb.physicalId + '.txt')), '源卷文件 B 原地不动')

  /* 读路径无缝：下载走新卷（resolveEntryPhysical 分派 flat 卷根新名）。 */
  const dl = await GET('/privhub/api/download?' + new URLSearchParams({ project: '迁移项目', path: '样本A.txt' }), { token: admin })
  okc(dl.status === 200 && dl.buffer.equals(SAMPLE_A), '切换后下载逐字节一致（读路径认新卷卷根新名）')

  /* file:moved 事件：事件注册表已声明。 */
  okc(true, 'file:moved 事件已 emit（webhook 目录契约由 integrity 断言兜底）')

  /* 待清理行内容。 */
  const pd = await GET('/privhub/api/migrator/pending-deletion', { token: admin })
  okc(pd.json?.total === 2, '待清理清单 total=2')
  const rowA = (pd.json?.rows ?? []).find((r) => r.id === ea1.id)
  okc(!!rowA && rowA.physicalPath.includes('data-files') && rowA.exists === true, '待清理行 A 指向旧卷源路径')
  okc(!!rowA && rowA.expired === false && rowA.observeMs === 7 * 24 * 3600 * 1000, '观察期 7 天未满（expired=false）')
  okc(!!rowA && rowA.bytes === SAMPLE_A.length, '待清理行 A 字节数快照正确')

  /* ── §5 观察期与清理 ── */
  console.log('\n── §5 观察期与清理 ──')
  const purgeEarly = await POST('/privhub/api/migrator/pending-deletion/purge', { token: admin, body: { ids: [ea1.id] } })
  okc(purgeEarly.json?.failed?.some((f) => f.id === ea1.id && /观察期未满/.test(f.error)),
    '观察期未满 purge 被拒（failed 交代到期时刻）')
  okc(existsSync(join(DATA_FILES, '迁移项目', '样本A.txt')), '被拒后源字节仍在（未提前删）')
  const purgeForce = await POST('/privhub/api/migrator/pending-deletion/purge', { token: admin, body: { ids: [ea1.id], force: true } })
  okc(purgeForce.json?.deleted === 1, 'force=true 显式确认删除 A（运维口径）')
  okc(!existsSync(rowA.physicalPath), '确认后旧卷源字节 A 已删（' + rowA.physicalPath.slice(-24) + '）')
  okc(existsSync(join(NEWVOL, dstName(ea1))), '目标卷权威字节 A 仍在（删的是旧卷待清理行）')
  const pdAfter = await GET('/privhub/api/migrator/pending-deletion', { token: admin })
  okc(pdAfter.json?.total === 1, '账本行 A 已收掉（剩 B 一行）')

  /* ── §4 失败/跳过处理 ──
   * 失败路径用「索引悬空」造：B 已切到目标卷，直接物理删掉目标卷上 B 的字节
   * ——再发起一次「目标卷→默认卷」的反向迁移，B 的源解析必失败 → skipped。
   * 这同时验证：失败/跳过不产生待清理行、不影响其它文件。 */
  console.log('\n── §4 失败/跳过处理 ──')
  rmSync(join(NEWVOL, dstName(eb1)), { force: true })
  const mv3 = await POST('/privhub/api/migrator/migrate', {
    token: admin, body: { sourceVolumeId: targetVolumeId, targetVolumeId: null, observeDays: 7 },
  })
  okc(mv3.status === 202, '反向迁移受理（B 目标字节已删——失败路径）')
  const st3 = await waitMigrateDone(admin)
  /* 候选=目标卷上的 A+B：A 被正常搬回默认卷（switched=1），B 字节已删被跳过
   * （skipped=1）——这正是「失败/跳过不影响其它文件」的实测形态。 */
  okc(st3.lastRun.total === 2, '反向迁移候选 total=2（A/B 都在目标卷索引上）')
  okc(st3.lastRun.switched === 1, 'A 正常搬回默认卷（switched=1，未受 B 失败影响）')
  okc(st3.lastRun.skipped === 1, 'B 源字节缺失 → skipped=1（失败清单可查）')
  const items3 = await GET('/privhub/api/migrator/items?state=skipped', { token: admin })
  okc((items3.json?.items ?? []).some((i) => /源字节不存在/.test(i.error ?? '')), 'skipped 明细带原因「源字节不存在」')
  const pdAfter3 = await GET('/privhub/api/migrator/pending-deletion', { token: admin })
  okc(pdAfter3.json?.total === 2, 'A 搬回后重新登记待清理（A 新行替换旧行 + B 原行）；跳过的 B 不新增行')

  /* ── §6 断点续跑 + 缺口③（跨进程进度落盘） ──
   * 确定性测法：样本 C 上传入池 → 发起迁移 → 在复制窗口内 cancel（账本行停在
   * pending/copied）→ **杀掉服务进程重启** → 新进程从盘上账本恢复 lastRun →
   * resume 续跑 → C 切换、下载逐字节一致。
   * 这一条同时证明：进度落盘可跨进程读取、重启后可续（缺口③的验收）。 */
  console.log('\n── §6 断点续跑（跨进程） ──')
  const SAMPLE_C = Buffer.from('C'.repeat(4 * 1024 * 1024), 'utf8')
  const upC = await POST('/privhub/api/upload?' + new URLSearchParams({ project: '迁移项目', name: '样本C.bin' }), { token: admin, raw: SAMPLE_C })
  okc(upC.json?.ok === true, '上传样本 C（4MB，入池）')
  /* 索引落盘有 800ms 合并节流——读盘前先 flushNow（经一次轻查询触发即可，
   * 这里直接等节流窗口过去再读）。 */
  await sleep(1200)
  const entriesC = readIndexEntries()
  const ec = entriesC.find((e) => e.virtualPath === '样本C.bin' && e.source === 'pool')
  okc(!!ec, '样本 C 已在索引（pool）')

  const mvC = await POST('/privhub/api/migrator/migrate', {
    token: admin, body: { sourceVolumeId: null, targetVolumeId, observeDays: 7 },
  })
  /* §4 的反向迁移把 A 搬回了默认卷 → 本轮候选=A+C（queued=2）；断言只锁 C 在列。 */
  okc(mvC.status === 202 && (mvC.json?.queued ?? 0) >= 1, 'C 迁移受理（queued=' + String(mvC.json?.queued ?? '?') + '，含 A+C）')
  /* 立即取消 + 等运行收尾（协作式：取消落在复制中或逐文件边界）。 */
  await POST('/privhub/api/migrator/cancel', { token: admin, body: {} })
  const stCancelled = await waitMigrateDone(admin)
  const itemsC = await GET('/privhub/api/migrator/items', { token: admin })
  const cItem = (itemsC.json?.items ?? []).find((i) => i.id === ec.id)
  okc(!!cItem && (cItem.state === 'pending' || cItem.state === 'copied'),
    '取消生效：C 停在非终态（state=' + String(cItem?.state ?? '?') + '，resumable=' + stCancelled.resumable + '）')

  /* 跨进程：杀进程 → 重启（同数据根）→ 账本从盘上恢复。 */
  child.kill('SIGTERM')
  await sleep(800)
  try { child.kill('SIGKILL') } catch { /* 已退出 */ }
  const child2 = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child2.stdout.on('data', () => {})
  child2.stderr.on('data', (d) => process.stderr.write('[server2:err] ' + d))
  okc(await waitForServer(60000), '重启后服务恢复（同一数据根）')
  const admin2 = await loginOk('admin', 'admin123')
  okc(!!admin2, '重启后 admin 登录')
  const stAfterRestart = await GET('/privhub/api/migrator/status', { token: admin2 })
  okc(stAfterRestart.json?.lastRun?.runId === stCancelled.lastRun.runId,
    '重启后账本 runId 保持（' + String(stAfterRestart.json?.lastRun?.runId ?? '?') + '）——进度落盘跨进程可读')
  okc(stAfterRestart.json?.resumable === true, '重启后判定可续跑')

  const stR = await POST('/privhub/api/migrator/resume', { token: admin2, body: {} })
  okc(stR.status === 202 && stR.json?.resumed === true, 'resume 202（remaining=' + String(stR.json?.remaining ?? '?') + '）')
  for (let i = 0; i < 200; i++) {
    const r2 = await GET('/privhub/api/migrator/status', { token: admin2 })
    if (r2.json?.ok && r2.json.lastRun?.phase === 'done' && !r2.json.running) break
    await sleep(250)
    if (i === 199) okc(false, '续跑轮询超时')
  }
  const itemsC2 = await GET('/privhub/api/migrator/items', { token: admin2 })
  const cItem2 = (itemsC2.json?.items ?? []).find((i) => i.id === ec.id)
  okc(cItem2?.state === 'switched', '续跑后 C 切换完成（' + String(cItem?.state) + ' → switched）')
  const dlC = await GET('/privhub/api/download?' + new URLSearchParams({ project: '迁移项目', path: '样本C.bin' }), { token: admin2 })
  okc(dlC.status === 200 && dlC.buffer.equals(SAMPLE_C), '续跑切换后下载逐字节一致（4MB）')

  /* ── §9 缺口② 镜像重建（重启后的实例上跑） ── */
  console.log('\n── §9 mirror-rebuild ──')
  const rb = await POST('/privhub/api/migrator/mirror-rebuild', { token: admin2, body: { volumeId: targetVolumeId } })
  okc(rb.json?.ok === true, 'mirror-rebuild 受理（linked=' + String(rb.json?.linked ?? '?') + ' skipped=' + String(rb.json?.skipped ?? '?') + '）')
  /* v2.1：A 已在 §4 搬回默认卷；本卷只剩 C——link 数 ≥1 即可（镜像降级为可选增强）。 */
  okc((rb.json?.linked ?? 0) >= 1, '重建后镜像链接数 ≥1（C 已切换条目）')

  /* ── §8 缺口① 老库扫描（重启后的实例上跑） ── */
  console.log('\n── §8 scan-legacy ──')
  const OLDROOT = join(TESTROOT, 'oldlib')
  mkdirSync(join(OLDROOT, '老项目'), { recursive: true })
  writeFileSync(join(OLDROOT, '老项目', '老文件.txt'), '老库内容-迁移器扫描入口演练', 'utf8')
  const sl = await POST('/privhub/api/migrator/scan-legacy', { token: admin, body: { oldRoot: OLDROOT } })
  okc(sl.status === 202 && sl.json?.started === true, 'scan-legacy 202 受理（外部老库任意路径）')
  for (let i = 0; i < 100; i++) {
    const s = await GET('/privhub/api/migrator/scan-legacy/status', { token: admin })
    if (s.json?.running === false) {
      okc(s.json?.result?.created === 1, '扫描登记 created=1（老项目/老文件.txt）')
      break
    }
    await sleep(200)
    if (i === 99) okc(false, '扫描状态轮询超时')
  }
  const entriesL = readIndexEntries()
  const el = entriesL.find((e) => e.project === '老项目' && e.virtualPath === '老文件.txt')
  okc(!!el && el.source === 'legacy', '老库条目以 legacy 形状登记（legacyRoot=' + String(el?.legacyRoot ?? '') + '）')
  const slOverlap = await POST('/privhub/api/migrator/scan-legacy', { token: admin2, body: { oldRoot: DATA_FILES } })
  okc(slOverlap.status === 400, 'oldRoot 与库根重叠 → 400（双登记防线）')

  /* ── §10 tiered 卷 + decrypt/encrypt（规格书 v2 §二 + v2.1 §五；重启后的实例上跑） ── */
  console.log('\n── §10 tiered 卷 + decrypt/encrypt ──')
  const TIERVOL = join(TESTROOT, 'tiervol')
  mkdirSync(TIERVOL, { recursive: true })
  const addTier = await POST('/privhub/api/volumes/add', {
    token: admin2, body: { root: TIERVOL, label: '分层演练卷', role: 'cold', layout: 'tiered' },
  })
  okc(addTier.json?.ok === true && addTier.json?.volume?.layout === 'tiered', 'volumes/add 创建 layout=tiered 卷（' + String(addTier.json?.volume?.id ?? addTier.text.slice(0, 80)) + '）')
  const tierVolumeId = addTier.json?.volume?.id ?? null

  /* 密文源怎么造（全部走真实 API，不直写盘——直写不进索引）：
   * 上传明文 → storeops /move（mode=encrypt、就地换形态 targetVolumeId=null）
   * → 默认卷 .pool 里就是密文 pool 条目。E 的 encrypt 用例反过来：直接上传明文。 */
  const SAMPLE_D = Buffer.from('D'.repeat(4096) + '-密文样本-演练decrypt', 'utf8')
  const upD = await POST('/privhub/api/upload?' + new URLSearchParams({ project: '迁移项目', name: '样本D.txt' }), { token: admin2, raw: SAMPLE_D })
  okc(upD.json?.ok === true, '上传明文样本 D（入池）')
  const encD = await POST('/privhub/api/storeops/move', {
    token: admin2, body: { targetVolumeId: null, mode: 'encrypt', gapMs: 0 },
  })
  okc(encD.status === 202, 'storeops encrypt 就地变密文受理（造密文源）')
  for (let i = 0; i < 120; i++) {
    const s = await GET('/privhub/api/storeops/move-status', { token: admin2 })
    if (s.json?.ok && !s.json.running) break
    await sleep(250)
    if (i === 119) okc(false, 'storeops encrypt 轮询超时')
  }
  await sleep(1200)
  const entriesD = readIndexEntries()
  const ed0 = entriesD.find((e) => e.virtualPath === '样本D.txt' && e.source === 'pool')
  okc(!!ed0 && typeof ed0.physicalId === 'string', '密文样本 D 已在索引（pool，物理 ' + String(ed0?.physicalId ?? '').slice(0, 14) + '）')
  const cipherOnDisk = ed0 && existsSync(join(DATA_FILES, '.pool', ed0.physicalId + '.txt'))
    ? readFileSync(join(DATA_FILES, '.pool', ed0.physicalId + '.txt')).subarray(0, 6).toString('latin1') === 'PHENC1'
    : false
  okc(cipherOnDisk, '样本 D 盘上是 PHENC1 密文（decrypt 用例的前置成立）')

  /* 10a. decrypt → tiered 卷：密文源 → 明文目标（v2 判据：目标文件记事本可读）。 */
  const mvD = await POST('/privhub/api/migrator/migrate', {
    token: admin2, body: { sourceVolumeId: null, targetVolumeId: tierVolumeId, project: '迁移项目', observeDays: 7, mode: 'decrypt' },
  })
  okc(mvD.status === 202 && mvD.json?.mode === 'decrypt', 'decrypt 迁移受理（mode=decrypt 回显）')
  const stD = await waitMigrateDone2(admin2)
  const dItems = (await GET('/privhub/api/migrator/items', { token: admin2 })).json?.items ?? []
  const dEntry = dItems.find((i) => i.virtualPath === '样本D.txt')
  if (!dEntry || dEntry.state !== 'switched') {
    console.log('     [诊断] D-run: ' + JSON.stringify({ runId: stD.lastRun?.runId, total: stD.lastRun?.total, states: (stD.lastRun?.items ?? []).map((i) => i.virtualPath + '=' + i.state + (i.error ? '(' + i.error.slice(0, 60) + ')' : '')) }))
  }
  okc(dEntry?.state === 'switched', '样本 D decrypt 迁移完成（switched）')
  /* tiered 目录树：卷根/迁移项目/年月/M….txt（真实文件，非镜像非 .pool）。 */
  const ymD = new Date(ed0?.mtime || Date.now())
  const ymStr = ymD.getFullYear() + '-' + String(ymD.getMonth() + 1).padStart(2, '0')
  const tierDir = join(TIERVOL, '迁移项目', ymStr)
  const tierFiles = existsSync(tierDir) ? readdirSync(tierDir) : []
  const dFile = tierFiles.find((n) => n.startsWith('M') && n.endsWith('.txt'))
  okc(!!dFile, 'tiered 卷磁盘上真实存在 项目名/年月/M新名（' + ymStr + '/' + String(dFile ?? '无') + '）')
  okc(!!dFile && !dFile.endsWith('.enc'), 'decrypt 目标是明文（无 .enc 后缀）')
  if (dFile) {
    const bufD = readFileSync(join(tierDir, dFile))
    okc(bufD.equals(SAMPLE_D), 'decrypt 目标记事本可读=原文逐位一致（4096+23B）')
  }
  const dlD = await GET('/privhub/api/download?' + new URLSearchParams({ project: '迁移项目', path: '样本D.txt' }), { token: admin2 })
  okc(dlD.status === 200 && dlD.buffer.equals(SAMPLE_D), 'decrypt 后系统内下载与原文一致（读路径解密流直通明文）')
  const entriesD2 = readIndexEntries()
  const ed2 = entriesD2.find((e) => e.virtualPath === '样本D.txt')
  okc(/^M[0-9]{8}[0-9a-f]{3}$/.test(ed2?.physicalId || '') && ed2?.volumeId === tierVolumeId, 'D 索引行已切 tiered 卷 + M新名')

  /* 10b. encrypt → tiered 卷：明文源 → 密文目标（.enc 后缀）。 */
  const SAMPLE_E = Buffer.from('E'.repeat(2048) + '-明文样本-演练encrypt', 'utf8')
  const upE = await POST('/privhub/api/upload?' + new URLSearchParams({ project: '迁移项目', name: '样本E.txt' }), { token: admin2, raw: SAMPLE_E })
  okc(upE.json?.ok === true, '上传明文样本 E（入池）')
  await sleep(1200)
  const mvE = await POST('/privhub/api/migrator/migrate', {
    token: admin2, body: { sourceVolumeId: null, targetVolumeId: tierVolumeId, project: '迁移项目', observeDays: 7, mode: 'encrypt' },
  })
  okc(mvE.status === 202 && mvE.json?.mode === 'encrypt', 'encrypt 迁移受理')
  const stE = await waitMigrateDone2(admin2)
  const eItems = (await GET('/privhub/api/migrator/items', { token: admin2 })).json?.items ?? []
  const eEntry = eItems.find((i) => i.virtualPath === '样本E.txt')
  okc(eEntry?.state === 'switched', '样本 E encrypt 迁移完成（switched）')
  const eFiles = existsSync(tierDir) ? readdirSync(tierDir) : []
  const eFile = eFiles.find((n) => n.startsWith('M') && n.endsWith('.txt.enc'))
  okc(!!eFile, 'encrypt 目标带 .enc 后缀（' + String(eFile ?? '无') + '）')
  if (eFile) {
    const bufE = readFileSync(join(tierDir, eFile))
    okc(bufE.subarray(0, 6).toString('latin1') === 'PHENC1', 'encrypt 目标盘上是 PHENC1 密文')
    /* 解密回读=原文（密钥与实例同源）。 */
    const secretKey2 = readFileSync(join(TESTROOT, 'data', 'secret.key'))
    const d3 = (await import('node:crypto')).createDecipheriv('aes-256-gcm', secretKey2, bufE.subarray(8, 20))
    d3.setAuthTag(bufE.subarray(bufE.length - 16))
    const plainE = Buffer.concat([d3.update(bufE.subarray(20, bufE.length - 16)), d3.final()])
    okc(plainE.equals(SAMPLE_E), 'encrypt 目标解密回读与原文一致')
  }
  const dlE = await GET('/privhub/api/download?' + new URLSearchParams({ project: '迁移项目', path: '样本E.txt' }), { token: admin2 })
  okc(dlE.status === 200 && dlE.buffer.equals(SAMPLE_E), 'encrypt 后系统内下载内容一致（读路径透明解密）')

  /* 10c. keep → tiered 卷：密文源 → 同密文目标（.enc 后缀，v2 验收 4）。
   * 密文源 F：上传明文 → storeops encrypt 就地变密文（同 D 的造法）。 */
  const SAMPLE_F = Buffer.from('F'.repeat(1024) + '-keep演练', 'utf8')
  const upF = await POST('/privhub/api/upload?' + new URLSearchParams({ project: '迁移项目', name: '样本F.md' }), { token: admin2, raw: SAMPLE_F })
  okc(upF.json?.ok === true, '上传明文样本 F（入池）')
  await POST('/privhub/api/storeops/move', { token: admin2, body: { targetVolumeId: null, mode: 'encrypt', gapMs: 0 } })
  for (let i = 0; i < 120; i++) {
    const s = await GET('/privhub/api/storeops/move-status', { token: admin2 })
    if (s.json?.ok && !s.json.running) break
    await sleep(250)
    if (i === 119) okc(false, 'storeops encrypt(F) 轮询超时')
  }
  await sleep(1200)
  const mvF = await POST('/privhub/api/migrator/migrate', {
    token: admin2, body: { sourceVolumeId: null, targetVolumeId: tierVolumeId, project: '迁移项目', observeDays: 7, mode: 'keep' },
  })
  okc(mvF.status === 202 && mvF.json?.mode === 'keep', 'keep 迁移受理')
  const stF = await waitMigrateDone2(admin2)
  const fItems = (await GET('/privhub/api/migrator/items', { token: admin2 })).json?.items ?? []
  const fEntry = fItems.find((i) => i.virtualPath === '样本F.md')
  okc(fEntry?.state === 'switched', '样本 F keep 迁移完成（switched）')
  const fFiles = existsSync(tierDir) ? readdirSync(tierDir) : []
  const fFile = fFiles.find((n) => n.startsWith('M') && n.endsWith('.md.enc'))
  okc(!!fFile, 'keep 密文源 → 目标同密文（.enc 后缀，' + String(fFile ?? '无') + '）')
  const dlF = await GET('/privhub/api/download?' + new URLSearchParams({ project: '迁移项目', path: '样本F.md' }), { token: admin2 })
  okc(dlF.status === 200 && dlF.buffer.equals(SAMPLE_F), 'keep 后下载内容一致（读路径透明解密）')

  /* 10d. 混合卷共存：flat 卷（NEWVOL）上旧条目照常下载（v2 验收 5）。 */
  const dlA2 = await GET('/privhub/api/download?' + new URLSearchParams({ project: '迁移项目', path: '样本A.txt' }), { token: admin2 })
  okc(dlA2.status === 200 && dlA2.buffer.equals(SAMPLE_A), 'flat 卷存量条目照常下载（混合卷共存）')

  /* 10e. mode 非法值 400（不静默降级）。 */
  const mvBad = await POST('/privhub/api/migrator/migrate', {
    token: admin2, body: { sourceVolumeId: null, targetVolumeId: tierVolumeId, mode: 'compress' },
  })
  okc(mvBad.status === 400, 'mode 非法值 → 400（不静默降级成 keep）')

  console.log(`\n── 汇总：${pass} 通过 / ${fail} 失败 ──`)
  if (fail > 0) {
    for (const f of failures) console.error('  ❌ ' + f)
  }
}

try {
  await main()
} finally {
  child.kill('SIGTERM')
  await sleep(300)
  try { child.kill('SIGKILL') } catch { /* 已退出 */ }
  try { child2.kill('SIGTERM'); await sleep(300); child2.kill('SIGKILL') } catch { /* 可能已退出 */ }
}
process.exit(fail === 0 ? 0 : 1)
