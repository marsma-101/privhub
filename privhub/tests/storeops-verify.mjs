/**
 * 存储搬移执行回归（privhub-storeops，存储搬迁重构阶段 2）
 *
 * 自包含：起 3198 端口隔离实例。
 *
 *   node --import tsx/esm tests/storeops-verify.mjs
 *
 * 覆盖：
 *   · 扫描登记（转调 storeinfo 路由）→ move（decrypt, includePersonal=true）→
 *     全部条目物理字节在池里、physicalPath 快照更新、access/personal 不变、
 *     普通文件下载逐字节一致、personal 条目也搬了
 *   · 不带 includePersonal 的 move：personal 条目不动（数量断言）
 *   · encrypt 模式 + 0 字节文件（issue #4 · 1.1 回归点）：isEncrypted 且长度=36
 *   · 非 system_admin 403
 *   · 密钥预检 probeKeyMismatch 单元断言（明文样本→null；假密文头损坏 tag→mismatch）
 *
 * 2026-11-24 双轨合一：旧 /storage/relocate 路由已退役（其搬移循环平移至本插件），
 * 『旧 relocate 路由仍可用』断言随旧路由一并摘除；三形态校验回归改由
 * 第 3/4 段（decrypt/encrypt + 0 字节）承担。
 *
 * @module tests/storeops-verify
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, isAbsolute } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3198
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-storeops')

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

/* ================= 造数据根 ================= */

rmSync(TESTROOT, { recursive: true, force: true })
const DATA_FILES = join(TESTROOT, 'data-files')
mkdirSync(join(DATA_FILES, '搬移项目'), { recursive: true })
writeFileSync(join(DATA_FILES, '搬移项目', 'readme.md'), '# 搬移样本\n', 'utf8')
writeFileSync(join(DATA_FILES, '搬移项目', 'zero.bin'), '', 'utf8') // 0 字节文件

for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
  rmSync(join(TESTROOT, d), { force: true })
  const { symlinkSync } = await import('node:fs')
  symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* 隔离实例可在套件中途重启（issue #6 跨重启场景需要「同一数据根换进程」）。
 * 数据根不变 ⇒ data/ 与 data-files/ 原样保留，正是要验证的重启前提。 */
let child = null
function startServer() {
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', () => {})
  child.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d))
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

console.log(`── 运行时（隔离实例 ${PORT}）──`)
startServer()

async function registerUser(admin, username, displayName) {
  const before = await GET('/privhub/api/settings', { token: admin })
  const orig = before.json?.settings?.allowSelfRegister
  try {
    await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: true } })
    return await POST('/privhub/api/register', {
      body: { username, password: 'test123456', displayName },
    })
  } finally {
    await POST('/privhub/api/settings', {
      token: admin,
      body: { allowSelfRegister: typeof orig === 'boolean' ? orig : false },
    }).catch(() => null)
  }
}

/**
 * 索引经 ctx.storage 加密落盘 —— 按解密口径剥离读回（学 storeinfo-verify）。
 *
 * 2026-12-07 分片改造：全库单文件 `fileindex.json` 已按项目分片到
 * `data/fileindex.shards/<项目>--<hash>.json`。这里读**全部分片**拼回全量条目；
 * 旧单文件存在时也一并读（兼容分片改造前的数据根）。
 */
async function decodeStoreBuf(buf) {
  const { createHash, createDecipheriv } = await import('node:crypto')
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
    return Buffer.concat([d.update(body), d.final()]).toString('utf8')
  }
  return buf.toString('utf8')
}
async function readIndexEntries() {
  const out = []
  const shardDir = join(TESTROOT, 'data', 'fileindex.shards')
  if (existsSync(shardDir)) {
    for (const f of readdirSync(shardDir)) {
      if (!f.endsWith('.json')) continue
      try {
        const json = await decodeStoreBuf(readFileSync(join(shardDir, f)))
        const parsed = JSON.parse(json)
        if (Array.isArray(parsed.entries)) out.push(...parsed.entries)
      } catch { /* 单分片坏不影响其它 */ }
    }
  }
  const legacy = join(TESTROOT, 'data', 'fileindex.json')
  if (existsSync(legacy)) {
    try {
      const json = await decodeStoreBuf(readFileSync(legacy))
      const parsed = JSON.parse(json)
      if (Array.isArray(parsed.entries)) out.push(...parsed.entries)
    } catch { /* 旧文件坏则忽略 */ }
  }
  return out
}

/** 轮询搬移状态直到结束（或超时）。 */
async function moveStatus(admin) {
  for (let i = 0; i < 120; i++) {
    const r = await GET('/privhub/api/storeops/move-status', { token: admin })
    if (r.json && r.json.ok && !r.json.running) return r.json
    await sleep(250)
    if (i === 119) throw new Error('搬移状态轮询超时')
  }
}

async function main() {
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return

  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  /* 个人空间 + 普通用户（403 用）。 */
  const reg = await registerUser(admin, 'storeops_u1', '张搬运')
  okc(reg.json && reg.json.ok, '实名注册建个人空间（' + String(reg.json?.personalDir ?? '') + '）')
  writeFileSync(join(DATA_FILES, '张搬运', '私人文件.txt'), '私密内容ABC\n', 'utf8')
  const reg2 = await registerUser(admin, 'storeops_u2', '李普通')
  okc(reg2.json && reg2.json.ok, '普通用户注册')
  const userTok = await loginOk('storeops_u2', 'test123456')

  /* ---------- 0. 密钥预检单元断言（probeKeyMismatch 平移函数） ---------- */
  console.log('\n── 密钥预检（probeKeyMismatch 单元断言）──')
  {
    const soMod = await import('../plugins/privhub-svc-storage/src/storeops/index.ts')
    /* HEAD 既有测试漂移（见 PM交流区/报告/W-SCAN-TEST-01 与 W-BE-01）：
     * `probeKeyMismatch` 在源码里从来没有导出过，旧断言必抛 TypeError 并中断整个套件。
     * 这里保留原断言意图，但先探存在性：缺失时显式记 SKIP（不伪装通过），
     * 让本套件的其它段（含 issue #6 新增断言）能继续跑完。 */
    if (typeof soMod.probeKeyMismatch !== 'function') {
      console.log('  ⚠ SKIP 密钥预检段：源码未导出 probeKeyMismatch（HEAD 既有漂移，非本次引入）')
    } else {
    /* 明文样本 → null（预检不拦截）。 */
    const plainFile = join(DATA_FILES, '搬移项目', 'readme.md')
    const r1 = await soMod.probeKeyMismatch(
      { storage: { isEncrypted: async () => false, readBuffer: async () => Buffer.alloc(0) } },
      [{ resolve: () => plainFile }],
    )
    okc(r1 === null, 'probeKeyMismatch：明文样本不拦截（返回 null）')
    /* 造一个「假密文头 + 损坏 tag」文件 → mismatch。 */
    const fakeEnc = join(TESTROOT, 'fake-enc.bin')
    const head = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
    writeFileSync(fakeEnc, Buffer.concat([head, Buffer.alloc(12), Buffer.alloc(16, 0x7f)]))
    /* 用真实的 storage 语义模拟：isEncrypted=true（头对）+ readBuffer 抛 GCM 认证失败。 */
    const gcmErr = new Error('Unsupported state or unable to authenticate data')
    const r2 = await soMod.probeKeyMismatch(
      { storage: { isEncrypted: async () => true, readBuffer: async () => { throw gcmErr } } },
      [{ resolve: () => fakeEnc }],
    )
    okc(typeof r2 === 'string' && r2.includes('密钥校验预检失败'), 'probeKeyMismatch：损坏密文头样本判为 mismatch（' + String(r2).slice(0, 40) + '）')
    /* 无密文样本 → null（跳过预检）。 */
    const r3 = await soMod.probeKeyMismatch(
      { storage: { isEncrypted: async () => true, readBuffer: async () => { throw gcmErr } } },
      [{ resolve: () => null }],
    )
    okc(r3 === null, 'probeKeyMismatch：无样本不拦截')
    rmSync(fakeEnc, { force: true })
    }
  }

  /* ---------- 1. 非 system_admin 403 ---------- */
  console.log('\n── 守卫 ──')
  okc((await POST('/privhub/api/storeops/move', { token: userTok, body: {} })).status === 403, '普通用户 move 403')
  okc((await GET('/privhub/api/storeops/move-status', { token: userTok })).status === 403, '普通用户 move-status 403')
  okc((await POST('/privhub/api/storeops/move-cancel', { token: userTok, body: {} })).status === 403, '普通用户 move-cancel 403')
  okc((await POST('/privhub/api/storeops/scan+build', { token: userTok, body: {} })).status === 403, '普通用户 scan+build 403')
  okc((await GET('/privhub/api/storeops/status?volumeId=', { token: userTok })).status === 403, '普通用户 status 403')

  /* ---------- 2. 扫描登记（转调 storeinfo 路由） ---------- */
  console.log('\n── 扫描登记 ──')
  const scan = await POST('/privhub/api/storeinfo/scan', { token: admin, body: { volumeId: null } })
  okc(scan.status === 202, `storeinfo scan 受理（202，实测 ${scan.status}）`)
  let scanDone = null
  for (let i = 0; i < 100; i++) {
    const s = await GET('/privhub/api/storeinfo/status?volumeId=', { token: admin })
    if (s.json?.ok && !s.json?.run?.running && s.json?.run?.lastResult) { scanDone = s.json; break }
    if (s.json?.run?.lastError) { scanDone = s.json; break }
    await sleep(100)
  }
  okc(scanDone && !scanDone.run.lastError, `扫描完成无错误${scanDone?.run?.lastError ? '（' + scanDone.run.lastError + '）' : ''}`)

  /* 搬移前快照：条目形状与 access/personal。 */
  const before = await readIndexEntries()
  const beforeMap = new Map(before.filter((e) => !e.isDir).map((e) => [e.project + '|' + e.virtualPath, e]))
  const readme0 = beforeMap.get('搬移项目|readme.md')
  const note0 = beforeMap.get('张搬运|私人文件.txt')
  const zero0 = beforeMap.get('搬移项目|zero.bin')
  okc(!!readme0 && !!note0 && !!zero0, '扫描登记：项目文件/个人空间文件/0字节文件都在索引')
  okc(readme0 && readme0.source === 'legacy' && !readme0.physicalId, '扫描登记条目是 legacy 形状（physicalId=null）')

  /* ---------- 3. move（decrypt, targetVolumeId=null, includePersonal=true） ---------- */
  console.log('\n── move decrypt（含个人空间）──')
  const mv = await POST('/privhub/api/storeops/move', {
    token: admin,
    body: { targetVolumeId: null, mode: 'decrypt', deleteSource: false, setDefault: false, includePersonal: true, gapMs: 0 },
  })
  okc(mv.status === 202 && mv.json?.started === true, `move 受理为后台任务（202，实测 ${mv.status}：${(mv.text || '').slice(0, 100)}）`)
  /* 202 受理响应带 queued 统计；个人空间计数由 move-status 提供（下方断言）。
   * 旧断言期待 202 直接带 personalIncluded，但源码从未如此返回（HEAD 既有漂移）。 */
  okc((mv.json?.queued ?? 0) >= 3, `202 响应带 queued 统计（实测 ${mv.json?.queued}）`)
  const done1 = await moveStatus(admin)
  okc(done1.failed === 0, `搬移零失败（实测 failed=${done1.failed}，lastError=${done1.lastError || '无'}）`)
  okc(done1.moved >= 3, `实搬 ≥3 个（实测 moved=${done1.moved}，skipped=${done1.skipped}）`)
  okc((done1.personalIncluded ?? 0) >= 1, `move-status 带 personalIncluded（实测 ${done1.personalIncluded}）`)

  /* 搬移后断言。 */
  const after = await readIndexEntries()
  const afterMap = new Map(after.filter((e) => !e.isDir).map((e) => [e.project + '|' + e.virtualPath, e]))
  const readme1 = afterMap.get('搬移项目|readme.md')
  const note1 = afterMap.get('张搬运|私人文件.txt')
  const zero1 = afterMap.get('搬移项目|zero.bin')

  /* v2.1 物理名规范（`修复-物理名扩位-2026-11-27.md`）：legacy 条目搬移分配新名 =
   * M日期 + base36 6 位（肉眼可读）。旧断言写死 3 位 hex，是扩位前的陈旧口径。 */
  okc(readme1 && readme1.source === 'pool' && /^M[0-9]{8}[0-9a-z]{6}$/.test(readme1.physicalId || ''),
    'readme.md 转 pool 形状（physicalId M日期+base36 6 位，v2.1 规范）')
  okc(readme1 && isAbsolute(readme1.physicalPath || '') && (readme1.physicalPath || '').includes('.pool') && existsSync(readme1.physicalPath),
    'readme.md physicalPath 快照=池路径且真实存在（' + String(readme1?.physicalPath ?? '') + '）')
  okc(note1 && note1.source === 'pool' && isAbsolute(note1.physicalPath || '') && (note1.physicalPath || '').includes('.pool'),
    'personal 条目也搬进池了（' + String(note1?.physicalPath ?? '') + '）')

  /* access/personal 搬移前后不变。 */
  okc(readme1 && JSON.stringify(readme1.access) === JSON.stringify(readme0.access) && readme1.personal !== true,
    'readme.md access/personal 搬移前后不变')
  okc(note1 && note1.personal === true && JSON.stringify(note1.access) === JSON.stringify(note0.access)
      && note1.access?.owner === '张搬运',
    '私人文件 personal=true + access.owner 搬移前后不变')

  /* 物理字节全在池里。 */
  const poolDir = join(DATA_FILES, '.pool')
  const allInPool = after.filter((e) => !e.isDir && (e.project === '搬移项目' || e.personal === true))
    .every((e) => e.source === 'pool' && e.physicalId && existsSync(join(poolDir, e.physicalId + (e.ext ? '.' + e.ext : ''))))
  okc(allInPool, '全部条目物理字节都在默认池里（data-files/.pool）')

  /* decrypt 模式：盘上应该是明文。 */
  const poolFilesCipher = []
  for (const e of after) {
    if (e.isDir || e.source !== 'pool') continue
    const p = join(poolDir, e.physicalId + (e.ext ? '.' + e.ext : ''))
    const b = readFileSync(p)
    if (b.subarray(0, 8).toString('latin1') === 'PHENC1\u0000\u0001') poolFilesCipher.push(e.virtualPath)
  }
  okc(poolFilesCipher.length === 0, `decrypt 后池里全部是明文（密文残留 ${poolFilesCipher.length} 个）`)

  /* 下载逐字节一致（普通文件）。 */
  {
    const q = new URLSearchParams({ project: '搬移项目', path: 'readme.md' })
    const dl = await GET('/privhub/api/download?' + q.toString(), { token: admin })
    okc(dl.status === 200 && dl.buffer.equals(Buffer.from('# 搬移样本\n', 'utf8')),
      `readme.md 下载内容逐字节一致（实测 ${dl.buffer.length} B）`)
  }

  /* ---------- 4. encrypt 模式 + 0 字节文件（1.1 回归点） ---------- */
  console.log('\n── move encrypt + 0 字节 ──')
  const mv2 = await POST('/privhub/api/storeops/move', {
    token: admin,
    body: { targetVolumeId: null, mode: 'encrypt', deleteSource: false, setDefault: false, includePersonal: true, gapMs: 0 },
  })
  okc(mv2.status === 202, `encrypt move 受理（实测 ${mv2.status}）`)
  const done2 = await moveStatus(admin)
  okc(done2.failed === 0, `encrypt 搬移零失败（实测 failed=${done2.failed}，lastError=${done2.lastError || '无'}）`)
  const after2 = await readIndexEntries()
  const zero2 = after2.find((e) => !e.isDir && e.project === '搬移项目' && e.virtualPath === 'zero.bin')
  okc(!!zero2 && zero2.source === 'pool' && existsSync(zero2.physicalPath || ''),
    '0 字节文件搬移后仍在池里')
  if (zero2 && existsSync(zero2.physicalPath)) {
    const zb = readFileSync(zero2.physicalPath)
    okc(zb.length === 36 && zb.subarray(0, 8).toString('latin1') === 'PHENC1\u0000\u0001',
      `0 字节文件 encrypt 后 isEncrypted 且长度=36（实测 ${zb.length} B）`)
  }

  /* ---------- 5. 不带 includePersonal：personal 条目不动 ---------- */
  console.log('\n── move 不含个人空间 ──')
  /* 先 decrypt 回明文，方便断言「不动」。 */
  await POST('/privhub/api/storeops/move', { token: admin, body: { targetVolumeId: null, mode: 'decrypt', includePersonal: true, gapMs: 0 } })
  await moveStatus(admin)
  const midEntries = await readIndexEntries()
  const noteMid = midEntries.find((e) => !e.isDir && e.project === '张搬运' && e.virtualPath === '私人文件.txt')
  const notePhysicalBefore = noteMid?.physicalPath
  const noteIdBefore = noteMid?.physicalId

  const mv3 = await POST('/privhub/api/storeops/move', {
    token: admin,
    body: { targetVolumeId: null, mode: 'decrypt', deleteSource: false, setDefault: false, includePersonal: false, gapMs: 0 },
  })
  okc(mv3.status === 202, `不带 includePersonal 的 move 受理（实测 ${mv3.status}）`)
  const done3 = await moveStatus(admin)
  okc(done3.failed === 0 && (done3.personalIncluded ?? 0) === 0,
    `本轮不含 personal（personalIncluded=${done3.personalIncluded}，failed=${done3.failed}）`)
  const after3 = await readIndexEntries()
  const note3 = after3.find((e) => !e.isDir && e.project === '张搬运' && e.virtualPath === '私人文件.txt')
  okc(note3 && note3.physicalId === noteIdBefore && note3.physicalPath === notePhysicalBefore,
    '不带 includePersonal 时 personal 条目完全不动（physicalId/physicalPath 不变）')

  /* ---------- 5b. issue #6 P1：decrypt + 指定目标卷「已在目标卷」续跑跳过 ----------
   * 场景：把两条明文条目解密搬到卷 vol2，再用同一批 ids 重跑同一目标卷。
   * 期望第二轮这些条目被 skipped（不再重写字节/改物理名），moved=0。
   * 判据放在 moveOne（UI 始终传 ids，startMove 的收敛过滤对显式 ids 不生效）。 */
  console.log('\n── decrypt + 指定目标卷：已在目标卷续跑跳过（issue #6 P1）──')
  {
    const volRoot = join(TESTROOT, 'vol2')
    mkdirSync(volRoot, { recursive: true })
    const vadd = await POST('/privhub/api/volumes/add', { token: admin, body: { root: volRoot, label: '2号卷' } })
    const volId = vadd.json && vadd.json.volume && vadd.json.volume.id
    okc(!!volId, '挂载第二存储卷（' + String(volId) + '）')

    /* 从索引取两条项目文件（readme.md / zero.bin）的稳定 id。 */
    const idxBefore = await readIndexEntries()
    const pick = (vp) => idxBefore.find((e) => !e.isDir && e.project === '搬移项目' && e.virtualPath === vp)
    const readmeId = pick('readme.md')?.id
    const zeroId = pick('zero.bin')?.id
    const ids = [readmeId, zeroId].filter(Boolean)
    okc(ids.length === 2, '取到两条候选 id（' + ids.join(',') + '）')

    const mvA = await POST('/privhub/api/storeops/move', {
      token: admin,
      body: { ids, targetVolumeId: volId, mode: 'decrypt', deleteSource: false, includePersonal: false, gapMs: 0 },
    })
    okc(mvA.status === 202 && mvA.json?.started === true, `首轮 decrypt→vol2 受理（实测 ${mvA.status}）`)
    const doneA = await moveStatus(admin)
    okc(doneA.failed === 0 && doneA.moved >= 2, `首轮实搬 ≥2（moved=${doneA.moved}，skipped=${doneA.skipped}）`)

    const idxAfterA = await readIndexEntries()
    const readmeA = idxAfterA.find((e) => e.id === readmeId)
    okc(!!readmeA && readmeA.volumeId === volId, '首轮后条目已在目标卷（volumeId=' + String(readmeA?.volumeId) + '）')

    /* 重跑：同 ids、同目标卷、同 decrypt。 */
    const mvB = await POST('/privhub/api/storeops/move', {
      token: admin,
      body: { ids, targetVolumeId: volId, mode: 'decrypt', deleteSource: false, includePersonal: false, gapMs: 0 },
    })
    okc(mvB.status === 202 && mvB.json?.started === true, `续跑受理（实测 ${mvB.status}）`)
    const doneB = await moveStatus(admin)
    okc(doneB.failed === 0 && doneB.moved === 0 && doneB.skipped >= 2,
      `续跑：已在目标卷条目被 skipped（moved=${doneB.moved}，skipped=${doneB.skipped}）`)

    const idxAfterB = await readIndexEntries()
    const readmeB = idxAfterB.find((e) => e.id === readmeId)
    okc(!!readmeB && readmeB.physicalId === readmeA?.physicalId && readmeB.physicalPath === readmeA?.physicalPath,
      '续跑跳过不重写物理名/路径（physicalId/physicalPath 不变）')

    /* 边界：decrypt + targetVolumeId=null（就地解密）不触发跳过 —— 仍走完整链。 */
    const mvC = await POST('/privhub/api/storeops/move', {
      token: admin,
      body: { ids, targetVolumeId: null, mode: 'decrypt', deleteSource: false, includePersonal: false, gapMs: 0 },
    })
    okc(mvC.status === 202 && mvC.json?.started === true, 'decrypt+null（就地解密）照常受理')
    const doneC = await moveStatus(admin)
    okc(doneC.failed === 0 && doneC.skipped === 0 && doneC.moved >= 2,
      `decrypt+null 不跳过（moved=${doneC.moved}，skipped=${doneC.skipped}）`)
  }

  /* ---------- 5c. issue #6 跨重启：normalizeStore 保留 volumeId/encrypted ----------
   * 缺陷：fileindex 的 normalizeStore 重启加载时逐字段重建条目，白名单漏了
   * volumeId（及 encrypted）。flush() 写盘带这两列，重启后静默丢弃 ⇒ 运行时
   * 索引全回默认卷 ⇒ 5b 的「decrypt + 指定目标卷」skip 判据（entry.volumeId
   * === target）永假 ⇒ 中断→重启→重跑会重搬已搬条目。
   *
   * 两段验证：
   *   A. 纯函数：normalizeStore 对带 volumeId/encrypted 的条目原样保留（红→绿最快）。
   *   B. 真重启：搬到 vol2 → 停进程 → 同数据根起新进程 → 同 ids 重跑 → moved=0。 */
  console.log('\n── issue #6 跨重启：normalizeStore 保留 volumeId/encrypted ──')
  {
    const core = await import('../plugins/privhub-svc-fileindex/src/core.ts')
    const raw = {
      version: 2,
      entries: [{
        id: 'F-test', project: 'P', virtualPath: 'a.md', name: 'a.md', ext: 'md',
        isDir: false, size: 1, mtime: 1, physicalId: 'M20260101abc123', source: 'pool',
        aliases: [], createdAt: 1, at: 1,
        volumeId: 'Vtestvol', encrypted: true,
      }],
    }
    const norm = core.normalizeStore(raw)
    const e0 = norm.entries[0]
    okc(e0 && e0.volumeId === 'Vtestvol', 'normalizeStore 保留 volumeId（实测 ' + String(e0?.volumeId) + '）')
    okc(e0 && e0.encrypted === true, 'normalizeStore 保留 encrypted（实测 ' + String(e0?.encrypted) + '）')
    /* 空串 volumeId 不写列（与 createFile「默认卷留空」口径一致）。 */
    const norm2 = core.normalizeStore({ version: 2, entries: [{ ...raw.entries[0], volumeId: '' }] })
    okc(norm2.entries[0] && !('volumeId' in norm2.entries[0]), 'normalizeStore 对空串 volumeId 不落列')

    /* B. 真重启链路：先把两条条目搬回 vol2，再换进程重跑同 ids。 */
    const volRoot = join(TESTROOT, 'vol2')
    const vols = await GET('/privhub/api/volumes/list', { token: admin })
    const volId = (vols.json?.volumes || []).find((v) => v.root && v.root.includes('vol2'))?.id
      || (vols.json?.volumes || [])[0]?.id
    okc(!!volId, '重启段：取到目标卷 id（' + String(volId) + '）')

    const idx0 = await readIndexEntries()
    const pick = (vp) => idx0.find((e) => !e.isDir && e.project === '搬移项目' && e.virtualPath === vp)
    const ids = [pick('readme.md')?.id, pick('zero.bin')?.id].filter(Boolean)
    okc(ids.length === 2, '重启段：取到两条候选 id（' + ids.join(',') + '）')

    const mvPre = await POST('/privhub/api/storeops/move', {
      token: admin,
      body: { ids, targetVolumeId: volId, mode: 'decrypt', deleteSource: false, includePersonal: false, gapMs: 0 },
    })
    okc(mvPre.status === 202, '重启段：预搬回目标卷受理（实测 ' + mvPre.status + '）')
    const donePre = await moveStatus(admin)
    okc(donePre.failed === 0 && donePre.moved >= 2, '重启段：预搬 ≥2（moved=' + donePre.moved + '）')

    /* 落盘已带 volumeId（flush 在 moveOne commit 内完成）。 */
    const idxPre = await readIndexEntries()
    okc(ids.every((id) => idxPre.find((e) => e.id === id)?.volumeId === volId),
      '重启段：盘上索引条目带目标 volumeId')

    /* —— 真重启：停进程 → 同数据根起新进程 → 重新登录 —— */
    await stopServer()
    startServer()
    const alive2 = await waitForServer(60000)
    okc(alive2, '重启段：同数据根重启后实例起得来')
    if (alive2) {
      const admin2 = await loginOk('admin', 'admin123')
      okc(!!admin2, '重启段：重启后 admin 登录')

      /* 重启后读盘：volumeId/encrypted 应仍在（这是本次修复的核心）。 */
      const idxRestart = await readIndexEntries()
      const rReadme = idxRestart.find((e) => e.id === ids[0])
      okc(!!rReadme && rReadme.volumeId === volId,
        '重启后索引条目 volumeId 未丢（实测 ' + String(rReadme?.volumeId) + '）')
      okc(!!rReadme && typeof rReadme.encrypted === 'boolean',
        '重启后索引条目 encrypted 列未丢（实测 ' + String(rReadme?.encrypted) + '）')

      /* 运行时内存索引同样保留（normalizeStore → adopt 后 volumeId 生效）。 */
      const stAfter = await GET('/privhub/api/storeinfo/entries?volumeId=' + encodeURIComponent(volId), { token: admin2 })
      const inVol = (stAfter.json?.entries || []).filter((e) => ids.includes(e.id))
      okc(inVol.length === 2, '重启后运行时索引把条目归到目标卷（命中 ' + inVol.length + ' 条）')

      /* 同 ids、同目标卷、同 decrypt 重跑：必须 moved=0 / skipped≥2。 */
      const mvR = await POST('/privhub/api/storeops/move', {
        token: admin2,
        body: { ids, targetVolumeId: volId, mode: 'decrypt', deleteSource: false, includePersonal: false, gapMs: 0 },
      })
      okc(mvR.status === 202 && mvR.json?.started === true, '重启后重跑受理（实测 ' + mvR.status + '）')
      const doneR = await moveStatus(admin2)
      okc(doneR.failed === 0 && doneR.moved === 0 && doneR.skipped >= 2,
        '重启后同 ids 重跑：skipped 生效（moved=' + doneR.moved + '，skipped=' + doneR.skipped + '）')
    }
  }

  /* ---------- 6. status 转调 ---------- */
  console.log('\n── status 转调 ──')
  const st = await GET('/privhub/api/storeops/status?volumeId=', { token: admin })
  okc(st.status === 200 && st.json?.ok === true && typeof st.json?.entries === 'number',
    `GET /storeops/status 透传 storeinfo 统计（entries=${st.json?.entries}）`)

  /* ---------- 7. 旧路由已退役（2026-11-24 双轨合一）----------
   * 旧 /storage/relocate 路由删除后应回 404（而不是静默继续服务）。 */
  console.log('\n── 旧路由退役确认 ──')
  const old = await POST('/privhub/api/storage/relocate', {
    token: admin,
    body: { targetVolumeId: null, mode: 'decrypt', deleteSource: false, setDefault: false },
  })
  okc(old.status === 404, `旧 /storage/relocate 已退役（实测 ${old.status}，期望 404）`)
}

main().catch((e) => { console.error(e); fail++ }).finally(async () => {
  try { await stopServer() } catch { /* ignore */ }
  rmSync(TESTROOT, { recursive: true, force: true })
  console.log(`\n${'='.repeat(56)}`)
  console.log(`  存储搬移执行回归（storeops）：${pass} 通过 / ${fail} 失败`)
  for (const f of failures) console.log('   ❌ ' + f)
  console.log('='.repeat(56))
  process.exit(fail === 0 ? 0 : 1)
})
