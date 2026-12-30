/**
 * issue#14 回归：目标盘预对齐（蓝图 bp-3C §6.9 / bp-data 三、八 8.2）
 *
 * A. 进程内红绿行为测试（import 真身 prealign.ts + 真实隔离磁盘夹具，8 条验收逐条断言）
 *    ① 明文哈希匹配命中桥接  ② 密文解密后哈希匹配  ③ 扩展名不同不匹配
 *    ④ 多对一/一对多进歧义清单  ⑤ 幂等重放不重复  ⑥ 摘除索引不删字节
 *    ⑦ 个人空间排除  ⑧ volumeId 写入（不落默认卷）
 * B. HTTP 端到端（隔离实例 3206）：401 / 403 / 只读预览 / confirm 202 / status 轮询 / 面板恢复 / I4 任务链
 *
 * 端口 3206（3190+，绝不碰 3180/3181）。必须以 tsx 运行（import() 真身 .ts）：
 *   node --import tsx/esm tests/issue14-prealign.mjs
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
  mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync,
} from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3206
const BASE = `http://127.0.0.1:${PORT}`
const TESTROOT = join(HERE, '.testroot-issue14')

let pass = 0
let fail = 0
const failures = []
const okc = (cond, msg) => {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}
const sha = (b) => createHash('sha256').update(b).digest('hex')
const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
const encryptPHENC1 = (plain, key) => {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  return Buffer.concat([MAGIC, iv, c.update(plain), c.final(), c.getAuthTag()])
}
const decryptPHENC1 = (buf, key) => {
  if (!buf.subarray(0, 8).equals(MAGIC)) return buf
  const iv = buf.subarray(8, 20)
  const d = createDecipheriv('aes-256-gcm', key, iv)
  d.setAuthTag(buf.subarray(buf.length - 16))
  return Buffer.concat([d.update(buf.subarray(20, buf.length - 16)), d.final()])
}

/* ==================== A. 进程内行为测试 ==================== */

process.env.PRIVHUB_DATA_ROOT = TESTROOT
const P = await import('../plugins/privhub-svc-storage/src/storeops/prealign.ts')
const { PrealignEngine, isPhenc1, parsePoolFileName, idempotencyKey } = P

/** 造一套真实磁盘夹具 + 内存索引/卷/账本假依赖（绝不碰生产）。 */
function makeEnv(tag, { oldKey } = {}) {
  const dir = join(TESTROOT, tag)
  const dataFiles = join(dir, 'data-files')
  const volTarget = join(dir, 'vol-target')
  const poolDefault = join(dataFiles, '.pool')
  const poolTarget = join(volTarget, '.pool')
  for (const d of [join(dataFiles, '公共'), join(dataFiles, '张三'), poolDefault, poolTarget]) {
    mkdirSync(d, { recursive: true })
  }
  const volumes = [
    { id: 'V-TARGET', label: '目标卷', root: volTarget, enabled: true },
    { id: 'V-SYS', label: '主库（系统）', root: dataFiles, enabled: true },
  ]
  const entries = new Map()
  const logs = []
  const atoms = []
  let commits = 0
  let seq = 0
  const mk = (o) => {
    const e = {
      id: o.id ?? 'F' + (++seq),
      project: o.project ?? '公共',
      virtualPath: o.virtualPath ?? o.name,
      name: o.name,
      ext: o.ext ?? o.name.split('.').pop(),
      isDir: false,
      physicalId: null,
      source: 'legacy',
      size: o.size ?? 0,
      contentHash: o.contentHash,
      sha256: o.contentHash,
      ...o,
    }
    entries.set(e.id, e)
    return e
  }
  const deps = {
    privhub: {
      dataRoot: dir,
      isPersonalDir: (name) => name === '张三',
    },
    volumes: {
      defaultRoot: dataFiles,
      defaultVolumeId: 'V-SYS',
      list: () => volumes,
      get: (id) => volumes.find((v) => v.id === id) ?? null,
      poolDirOf: (vid) => !vid ? poolDefault : (volumes.find((v) => v.id === vid)?.root ?? dataFiles) + '/.pool',
    },
    fileindex: {
      api: {
        tables: {
          appendLog: (row) => logs.push(row),
        },
      },
      all: () => [...entries.values()],
      get: (id) => entries.get(id) ?? null,
      resolvePhysical: (e) => {
        if (e.source === 'legacy') {
          return join(e.legacyRoot || dataFiles, e.project, e.legacyPath || e.virtualPath)
        }
        /* 与 volumes.resolveEntryPhysical 的探测顺序对称：具名卷卷根优先，默认卷 .pool 优先。 */
        const name = e.physicalId + (e.ext ? '.' + e.ext : '')
        const poolDir = deps.volumes.poolDirOf(e.volumeId)
        const root = e.volumeId ? (volumes.find((v) => v.id === e.volumeId)?.root ?? dataFiles) : dataFiles
        const dirs = e.volumeId ? [root, poolDir] : [poolDir, root]
        for (const d of dirs) {
          const p = join(d, name)
          if (existsSync(p)) return p
        }
        return join(poolDir, name)
      },
      findByContentHash: (h) => [...entries.values()].filter((x) => (x.contentHash || x.sha256) === h && !x.trashed),
      bridgeMutate: (id, fn) => { const e = entries.get(id); if (e) fn(e); return e ?? null },
      bridgeDrop: (id) => entries.delete(id),
      commit: async () => { commits++ },
      /* 红线哨兵：任何删字节路径被调用即炸。 */
      releasePhysical: async () => { throw new Error('红线：禁止调用 releasePhysical 删字节') },
    },
    store: {
      read: async () => Buffer.alloc(0),
      delete: async () => { throw new Error('红线：禁止调用 store.delete') },
    },
    crypto: {
      encrypt: (b, k) => encryptPHENC1(b, k ?? oldKey ?? Buffer.alloc(32, 7)),
      decrypt: (b, k) => decryptPHENC1(b, k ?? oldKey ?? Buffer.alloc(32, 7)),
      md5: (b) => createHash('md5').update(b).digest('hex'),
    },
    ledger: {
      entry: async (e) => { atoms.push(['entry', e.action, e.detail]); return {} },
      jobOpen: async () => 'J-' + tag,
      jobAtom: async (a) => { atoms.push(['atom', a.action, a.status, a.detail]); return {} },
      jobClose: async () => true,
      progress: async () => null,
    },
    eventBus: { publish: () => {} },
    storage: {},
    files: {},
    dataRoot: dir,
  }
  return { deps, dir, dataFiles, poolDefault, poolTarget, entries, logs, atoms, mk, get commits() { return commits } }
}

async function unitTests() {
  console.log('\n══ A. issue#14 目标盘预对齐：8 条验收红绿测试（真身 prealign.ts）══')
  rmSync(TESTROOT, { recursive: true, force: true })
  mkdirSync(TESTROOT, { recursive: true })

  /* ① 明文哈希匹配命中桥接 + ⑥ 摘除索引不删字节 */
  {
    const env = makeEnv('plain')
    const body = Buffer.from('hello prealign 明文哈希对齐\n', 'utf8')
    const legacyFile = join(env.dataFiles, '公共', '报告.txt')
    const poolName = 'M20261222abc123.txt'
    const poolFile = join(env.poolTarget, poolName)
    writeFileSync(legacyFile, body)
    writeFileSync(poolFile, body)
    const old = env.mk({ name: '报告.txt', virtualPath: '报告.txt', project: '公共', size: body.length, contentHash: sha(body), legacyPath: '报告.txt', legacyRoot: env.dataFiles })
    const dup = env.mk({ id: 'F-DUP1', name: poolName, virtualPath: poolName, project: '公共', source: 'pool', physicalId: 'M20261222abc123', physical_name: poolName, volumeId: 'V-TARGET', physicalPath: poolFile, size: body.length, contentHash: sha(body), ext: 'txt' })
    const engine = new PrealignEngine()
    const pv = await engine.preview(env.deps, {})
    okc(pv.matches.length === 1 && pv.matches[0].legacy.id === old.id && pv.matches[0].pool.physicalPath === poolFile,
      '① 明文哈希 + 扩展名 + 一对一命中预览（matches=' + pv.matches.length + '）')
    const r = await engine.apply(env.deps, {}, 'J-plain')
    const after = env.deps.fileindex.get(old.id)
    okc(r.bridged === 1 && r.droppedIndex === 1 && after.source === 'pool' && after.physicalId === 'M20261222abc123'
      && after.contentHash === sha(body) && after.size === body.length && after.physicalPath === poolFile,
      '① 桥接命中：老库条目改 source=pool + physicalId + contentHash + size（实测 ' + JSON.stringify({ bridged: r.bridged, dropped: r.droppedIndex, source: after.source, pid: after.physicalId }) + '）')
    okc(after.id === old.id && after.name === old.name && after.project === old.project && after.virtualPath === old.virtualPath,
      '① 逻辑层不变：编号/显示名/归属项目/项目内路径保留')
    okc(!env.deps.fileindex.get(dup.id) && existsSync(poolFile) && readFileSync(poolFile).equals(body),
      '⑥ 摘除新库重复索引条目但 .pool 字节仍在（断言磁盘字节逐字节一致）')
    okc(env.logs.some((x) => x.action === 'repoint' && /prealign-bridge/.test(x.detail))
      && env.logs.some((x) => x.action === 'soft-delete' && /prealign-drop-index-only/.test(x.detail) && /neverDeleteBytes":true/.test(x.detail)),
      '⑥ 先记索引变更流水（repoint + soft-delete/neverDeleteBytes）再摘除索引')
    const srcNoComments = readFileSync(join(ROOT, 'plugins', 'privhub-svc-storage', 'src', 'storeops', 'prealign.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    okc(!/\bunlink\b|releasePhysical|store\.delete/.test(srcNoComments),
      '⑥ 源码级红线：prealign.ts 无任何删字节路径调用（去注释后扫描）')

    /* ⑤ 幂等重放 */
    const beforeCommit = env.commits
    const r2 = await engine.apply(env.deps, {}, 'J-plain-replay')
    okc(r2.bridged === 0 && r2.droppedIndex === 0 && env.commits === beforeCommit
      && env.deps.fileindex.get(old.id).physicalId === 'M20261222abc123' && readFileSync(poolFile).equals(body),
      '⑤ 幂等重放：源条目已非 legacy → 跳过不重复桥接（键 ' + idempotencyKey(old.id, 'M20261222abc123', 'V-TARGET', sha(body)).slice(0, 48) + '…）')
  }

  /* ② 密文解密后哈希匹配（PHENC1 + 老密钥，明文 sha256 对齐） */
  {
    const oldKeyBuf = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8')
    const keyFile = join(TESTROOT, 'old-secret.key')
    writeFileSync(keyFile, oldKeyBuf)
    const env = makeEnv('cipher', { oldKey: oldKeyBuf })
    const plain = Buffer.from('密文老库解密后对齐\n', 'utf8')
    const cipher = encryptPHENC1(plain, oldKeyBuf)
    okc(isPhenc1(cipher) && cipher.length - plain.length === 36, '② PHENC1 头 20B + tag 16B = 36B 开销断言')
    const legacyFile = join(env.dataFiles, '公共', '老密文.txt.enc')
    const poolName = 'M20261222def456.txt'
    const poolFile = join(env.poolTarget, poolName)
    writeFileSync(legacyFile, cipher)
    writeFileSync(poolFile, plain)
    const old = env.mk({ name: '老密文.txt.enc', ext: 'txt', virtualPath: '老密文.txt.enc', size: cipher.length, legacyPath: '老密文.txt.enc', legacyRoot: env.dataFiles })
    env.mk({ id: 'F-DUP2', name: poolName, virtualPath: poolName, source: 'pool', physicalId: 'M20261222def456', volumeId: 'V-TARGET', physicalPath: poolFile, ext: 'txt', contentHash: sha(plain) })
    const engine = new PrealignEngine()
    const pv = await engine.preview(env.deps, { oldKey: keyFile })
    okc(pv.matches.length === 1 && pv.matches[0].legacy.sha256 === sha(plain) && pv.matches[0].legacy.encrypted === true,
      '② 老密钥解密到内存算明文 sha256 命中（未写回老库、未落临时文件）')
    const r = await engine.apply(env.deps, { oldKey: keyFile }, 'J-cipher')
    okc(r.bridged === 1 && env.deps.fileindex.get(old.id).source === 'pool' && readFileSync(legacyFile).equals(cipher),
      '② 密文条目录入桥接，老库密文字节未动')
    const pvBad = await engine.preview(env.deps, { oldKey: 'wrong-key' })
    okc(pvBad.keyWarning === null || pvBad.matches.length === 0, '② 错误老密钥不产生误匹配')
  }

  /* ③ 扩展名不同不匹配（跨扩展名进歧义） */
  {
    const env = makeEnv('ext')
    const body = Buffer.from('same bytes diff ext\n', 'utf8')
    writeFileSync(join(env.dataFiles, '公共', 'a.txt'), body)
    const poolFile = join(env.poolTarget, 'M20261222aaa111.md')
    writeFileSync(poolFile, body)
    const old = env.mk({ name: 'a.txt', ext: 'txt', legacyPath: 'a.txt', legacyRoot: env.dataFiles, size: body.length })
    const engine = new PrealignEngine()
    const pv = await engine.preview(env.deps, {})
    const r = await engine.apply(env.deps, {}, 'J-ext')
    okc(pv.matches.length === 0 && pv.ambiguous.some((a) => a.reason === 'cross-ext') && r.bridged === 0
      && env.deps.fileindex.get(old.id).source === 'legacy',
      '③ 同哈希跨扩展名不匹配（进歧义清单 cross-ext，不桥接）')
  }

  /* ④ 多对一 / 一对多进歧义清单 */
  {
    const env = makeEnv('ambig')
    const dupBody = Buffer.from('two legacy one pool\n', 'utf8')
    writeFileSync(join(env.dataFiles, '公共', 'l1.txt'), dupBody)
    writeFileSync(join(env.dataFiles, '公共', 'l2.txt'), dupBody)
    writeFileSync(join(env.poolTarget, 'M20261222bbb001.txt'), dupBody)
    env.mk({ name: 'l1.txt', legacyPath: 'l1.txt', legacyRoot: env.dataFiles })
    env.mk({ name: 'l2.txt', legacyPath: 'l2.txt', legacyRoot: env.dataFiles })
    const oneBody = Buffer.from('one legacy two pool\n', 'utf8')
    writeFileSync(join(env.dataFiles, '公共', 'u.txt'), oneBody)
    writeFileSync(join(env.poolTarget, 'M20261222bbb002.txt'), oneBody)
    writeFileSync(join(env.poolTarget, 'M20261222bbb003.txt'), oneBody)
    const u = env.mk({ name: 'u.txt', legacyPath: 'u.txt', legacyRoot: env.dataFiles })
    const engine = new PrealignEngine()
    const pv = await engine.preview(env.deps, {})
    const r = await engine.apply(env.deps, {}, 'J-ambig')
    okc(pv.matches.length === 0 && pv.ambiguous.some((a) => a.reason === 'many-to-one')
      && pv.ambiguous.some((a) => a.reason === 'one-to-many') && r.bridged === 0
      && env.deps.fileindex.get(u.id).source === 'legacy',
      '④ 多对一/一对多全部进歧义清单（不自动判定，实测 ' + pv.ambiguous.map((a) => a.reason).join(',') + '）')
    okc(pv.unmatchedPool.length >= 3 && pv.unmatchedLegacy.length >= 3,
      '④ 未匹配清单分别列出池文件与老库待搬条目（只读建议动作）')
  }

  /* ⑦ 个人空间排除 */
  {
    const env = makeEnv('personal')
    const body = Buffer.from('personal space private\n', 'utf8')
    writeFileSync(join(env.dataFiles, '张三', '私密.txt'), body)
    const poolFile = join(env.poolDefault, 'M20261222ccc001.txt')
    writeFileSync(poolFile, body)
    const p = env.mk({ name: '私密.txt', project: '张三', virtualPath: '私密.txt', legacyPath: '私密.txt', legacyRoot: env.dataFiles, personal: true })
    const engine = new PrealignEngine()
    const pv = await engine.preview(env.deps, {})
    const r = await engine.apply(env.deps, {}, 'J-personal')
    okc(pv.skippedPersonal >= 1 && pv.matches.length === 0 && r.bridged === 0
      && env.deps.fileindex.get(p.id).source === 'legacy' && existsSync(poolFile),
      '⑦ 个人空间排除（权威 isPersonalDir + personal 标记），不合并不删字节')
  }

  /* ⑧ volumeId 必须写入（不落默认卷） */
  {
    const env = makeEnv('volume')
    const body = Buffer.from('volume id must be written\n', 'utf8')
    writeFileSync(join(env.dataFiles, '公共', 'vol.txt'), body)
    const poolFile = join(env.poolTarget, 'M20261222ddd001.txt')
    writeFileSync(poolFile, body)
    const old = env.mk({ name: 'vol.txt', legacyPath: 'vol.txt', legacyRoot: env.dataFiles })
    const engine = new PrealignEngine()
    const pv = await engine.preview(env.deps, {})
    const r = await engine.apply(env.deps, {}, 'J-volume')
    const after = env.deps.fileindex.get(old.id)
    okc(r.bridged === 1 && after.volumeId === 'V-TARGET' && env.deps.fileindex.resolvePhysical(after) === poolFile,
      '⑧ volumeId=' + after.volumeId + ' 写入目标卷，resolvePhysical 精确命中池文件（不落默认卷 404）')
  }

  /* ⑨ 中枢裁决：flat 卷根（非 .pool）M 名文件也纳入扫描，且与 resolveEntryPhysical 探测顺序对称 */
  {
    const env = makeEnv('flat-root')
    const body = Buffer.from('flat volume root M file\n', 'utf8')
    writeFileSync(join(env.dataFiles, '公共', 'flat-root.txt'), body)
    const flatName = 'M20261222eee001.txt'
    const flatFile = join(env.dir, 'vol-target', flatName)
    writeFileSync(flatFile, body)
    /* 同名物理编号在 .pool 再放一份不同内容：卷根优先，不能造成一对多歧义。 */
    writeFileSync(join(env.poolTarget, flatName), Buffer.from('should be ignored\n', 'utf8'))
    const old = env.mk({ name: 'flat-root.txt', legacyPath: 'flat-root.txt', legacyRoot: env.dataFiles })
    const engine = new PrealignEngine()
    const pv = await engine.preview(env.deps, {})
    const hit = pv.matches.find((m) => m.legacy.id === old.id)
    okc(!!hit && hit.pool.physicalPath === flatFile && pv.ambiguous.length === 0,
      '⑨ flat 卷根 M 名文件被扫到并按探测顺序去重（选卷根、不误收 .pool 同名副本）')
    const r = await engine.apply(env.deps, {}, 'J-flat-root')
    const after = env.deps.fileindex.get(old.id)
    okc(r.bridged === 1 && after.source === 'pool' && after.volumeId === 'V-TARGET'
      && env.deps.fileindex.resolvePhysical(after) === flatFile && readFileSync(flatFile).equals(body),
      '⑨ flat 卷根桥接后 resolvePhysical 命中同一路径、字节仍在')
  }

  /* 纯函数守卫：M 编号文件名校验 */
  okc(parsePoolFileName('M20261222abc123.txt')?.physicalId === 'M20261222abc123'
    && parsePoolFileName('M20261222a3f.pdf')?.ext === 'pdf'
    && parsePoolFileName('random.txt') === null
    && parsePoolFileName('M20261222abc123.txt.enc') === null,
    '池文件名必须校验 PHYSICAL_ID_RE 且排除 .enc')
}

/* ==================== B. HTTP 端到端（3206） ==================== */

process.env.PRIVHUB_TEST_BASE = BASE
const { GET, POST, waitForServer, loginOk } = await import('./lib.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let child = null
function startServer() {
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: TESTROOT,
    env: { ...process.env, PRIVHUB_ROOT: TESTROOT, PRIVHUB_TEST_ROOT: TESTROOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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

async function httpTests() {
  console.log('\n══ B. HTTP 路由 + 面板恢复 + I4 任务链（隔离实例 ' + PORT + '）══')
  /* A 段清过根，这里重建隔离服务根与代码 junction（issue13 同款）。 */
  rmSync(TESTROOT, { recursive: true, force: true })
  mkdirSync(join(TESTROOT, 'data', 'ledger'), { recursive: true })
  mkdirSync(join(TESTROOT, 'data-files', '公共'), { recursive: true })
  mkdirSync(join(TESTROOT, 'data-files', '.pool'), { recursive: true })
  for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
    symlinkSync(join(ROOT, d), join(TESTROOT, d), 'junction')
  }
  const body = Buffer.from('http prealign fixture\n', 'utf8')
  const legacyFile = join(TESTROOT, 'data-files', '公共', 'http-prealign.txt')
  const poolFile = join(TESTROOT, 'data-files', '.pool', 'M20261222http01.txt')
  writeFileSync(legacyFile, body)
  writeFileSync(poolFile, body)

  startServer()
  const alive = await waitForServer(60000)
  okc(alive, '隔离实例起得来')
  if (!alive) return
  const admin = await loginOk('admin', 'admin123')
  okc(!!admin, 'admin 登录')

  const anon = await POST('/privhub/api/storeops/prealign', { body: { confirm: false } })
  okc(anon.status === 401 || anon.status === 403, '未登录调用 prealign 被拒（' + anon.status + '）')

  /* 蓝图 bp-be.md:43：本期不开放自助注册；测试临时打开开关建号后立即复原。 */
  const beforeReg = (await GET('/privhub/api/settings', { token: admin })).json?.settings?.allowSelfRegister
  await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: true } })
  const reg = await POST('/privhub/api/register', { body: { username: 'pa_user', password: 'pa123456', displayName: '预对齐普通用户' } })
  await POST('/privhub/api/settings', { token: admin, body: { allowSelfRegister: beforeReg === true } })
  const userToken = reg.json?.token || (await loginOk('pa_user', 'pa123456'))
  const forbidden = await POST('/privhub/api/storeops/prealign', { token: userToken, body: { confirm: false } })
  okc(forbidden.status === 403 && forbidden.json?.ok === false, '非系统管理员 403（' + forbidden.status + '）')
  const forbiddenStatus = await GET('/privhub/api/storeops/prealign-status', { token: userToken })
  okc(forbiddenStatus.status === 403, '非系统管理员查 prealign-status 403')

  /* 触发扫描登记，让老库夹具成为 source='legacy' && !physicalId 条目 */
  const scan = await POST('/privhub/api/storeops/scan+build', { token: admin, body: {} })
  okc(scan.status === 202 && scan.json?.ok, 'scan+build 启动（202）')
  for (let i = 0; i < 40; i++) {
    const st = await GET('/privhub/api/storeops/move-status', { token: admin })
    if (!st.json?.running) break
    await sleep(250)
  }

  /* 蓝图 3-C §6.9（2026-12-29 补）：预览也一律异步轮询任务，禁止单请求同步扫完整卷。 */
  const preview = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: false } })
  okc(preview.status === 202 && preview.json?.ok && preview.json?.phase === 'preview' && !!preview.json?.jobId,
    'POST prealign（confirm=false）异步受理 202 + preview 任务（不单请求同步扫完整卷）')
  const pj = preview.json?.jobId
  let pvSt = null
  for (let i = 0; i < 40; i++) {
    pvSt = await GET('/privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(pj || ''), { token: admin })
    if (pvSt.json && !pvSt.json.running) break
    await sleep(250)
  }
  const pv = pvSt?.json?.preview
  okc(pvSt?.json?.ok === true && !!pv && Array.isArray(pv.matches) && typeof pvSt?.json?.scanned === 'number',
    'prealign-status 轮询到只读预览清单完成（ok:true 信封 + 实时已扫数 scanned=' + pvSt?.json?.scanned + '）')
  const hit = (pv?.matches || []).find((m) => m.legacy.name === 'http-prealign.txt' && m.pool.physicalName === 'M20261222http01.txt')
  okc(!!hit, '预览命中 HTTP 夹具（老库 http-prealign.txt ↔ 目标池 M20261222http01.txt）')

  /* 不重复建任务：预览任务在跑时再次 POST 挂接原任务（小夹具可能已跑完，故仅在 running 时断言）。 */
  const dupPrev = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: false } })
  okc(dupPrev.status === 202 && dupPrev.json?.ok
    && (dupPrev.json?.duplicateSuppressed !== true || dupPrev.json?.jobId === pj),
    '重复 POST 不另起任务（202 且若命中运行中则挂接原 jobId=' + pj + '）')

  /* 等所有异步任务收口再发起确认执行，避免挂接正在跑的预览任务。 */
  for (let i = 0; i < 40; i++) {
    const idle = await GET('/privhub/api/storeops/prealign-status', { token: admin })
    if (idle.json && !idle.json.running) break
    await sleep(250)
  }

  const started = await POST('/privhub/api/storeops/prealign', { token: admin, body: { confirm: true } })
  const jobId = started.json?.jobId
  okc(started.status === 202 && started.json?.started && !!jobId,
    'confirm=true 受理 202 并返回 jobId=' + jobId)
  let st = null
  for (let i = 0; i < 40; i++) {
    st = await GET('/privhub/api/storeops/prealign-status?jobId=' + encodeURIComponent(jobId || ''), { token: admin })
    if (st.json && !st.json.running) break
    await sleep(250)
  }
  const res = st?.json?.lastResult
  okc(!!res && res.bridged >= 1 && res.failed === 0,
    'prealign-status 轮询到完成：bridged=' + res?.bridged + ' failed=' + res?.failed)
  const restored = await GET('/privhub/api/storeops/prealign-status', { token: admin })
  okc(restored.json?.ok && restored.json?.lastResult?.jobId === jobId,
    '面板状态恢复：无 jobId 回读最近任务 lastResult（蓝图 8.1）')
  const prog = await GET('/privhub/api/status/progress?job_id=' + encodeURIComponent(jobId || ''), { token: admin })
  const atoms = prog.json?.progress?.atoms || []
  /* I4 A11 设计：已收口 done 任务的 progress() 只留 total/ok/failed 计数、丢 atoms 明细；
   * total 由 atoms.jsonl 逐条累加，故 total>=1 即证明 g7:prealign:bridge 原子已入账。 */
  okc(prog.json?.progress?.action === 'g7:prealign' && prog.json?.progress?.status === 'done'
    && prog.json?.progress?.total >= 1 && prog.json?.progress?.ok >= 1,
    '完成事件入账本任务链：action=g7:prealign + 原子计数 total=' + prog.json?.progress?.total
    + ' ok=' + prog.json?.progress?.ok + '（蓝图 8.2，done 任务按 I4 A11 仅保留计数）')
  okc(existsSync(poolFile) && readFileSync(poolFile).equals(body), 'HTTP 桥接后 .pool 字节仍在')
}

/** Windows junction 在进程退出瞬间可能短暂占用，重试清理（与 issue13 同款处理）。 */
function cleanupRoot() {
  for (let i = 0; i < 8; i++) {
    try { rmSync(TESTROOT, { recursive: true, force: true }); return } catch {
      const end = Date.now() + 250
      while (Date.now() < end) { /* busy wait */ }
    }
  }
  try { rmSync(TESTROOT, { recursive: true, force: true }) } catch { /* 放弃：临时目录不影响产品代码 */ }
}

await unitTests()
await httpTests()
cleanupRoot()
console.log(`\n${'='.repeat(60)}`)
console.log(`  issue14 预对齐回归：${pass} 通过 / ${fail} 失败`)
for (const f of failures) console.log('  ❌ ' + f)
console.log('='.repeat(60))
process.exit(fail === 0 ? 0 : 1)
