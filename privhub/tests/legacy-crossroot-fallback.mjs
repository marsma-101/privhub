/**
 * 老库遗留条目「跨卷根兜底定位」回归（bp-data §8.3 / §8.2、bp-3D §2.2 / §2.5）
 *
 * 判据是蓝图的应然，不是 issue 的症状描述：
 *   - 来源=老库遗留 且 无物理位置标识 的条目：快照与原库根都找不到时，必须
 *     遍历所有已配置卷根 + 文件库根，按 <根>/<项目>/<legacyPath> 逐一尝试；
 *   - 命中要走 confirm() 的字节头真值探测（拼名不等于存在），via 可观测；
 *   - 所有已知路径都找不到才判 dangling 交对账；
 *   - 原三路（权威定位 / 快照 / 卷池扫描）与 pool 条目不得被破坏；
 *   - storeinfo 抽样口径必须与 P-RESOLVE 同一套兜底（否则界面仍报密文 0）。
 *
 * 本套件不需要 HTTP 服务，直接以桩依赖驱动真身模块；数据在 tests/ 下的隔离根，
 * 跑完自清。跑法（必须带 tsx，因为要 import .ts 真身）：
 *   node --import tsx/esm tests/legacy-crossroot-fallback.mjs
 *
 * @module tests/legacy-crossroot-fallback
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, sep } from 'node:path'
import { ok, eq, includes } from './lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const { resolvePhysicalSource, legacyCrossRootPaths, toCandidateView } =
  await import('../plugins/privhub-svc-storage/src/storeops/resolve.ts')

/* ---------- 隔离夹具（不碰 3180/3181、不碰真实 data/） ---------- */
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const root = join(HERE, '.issue8-fallback-' + stamp)
if (!resolve(root).startsWith(resolve(HERE) + sep)) throw new Error('夹具根目录越界，拒绝执行')
mkdirSync(root, { recursive: true })

const PROJECT = '引擎班组'
const LEGACY = '初期计划.md'
const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01]) // PHENC1\0\x01

const oldRoot = join(root, 'old-root-missing') // 老库根：故意不创建
const dataFiles = join(root, 'data-files')
const volumeA = join(root, 'volume-A')
const volumeB = join(root, 'volume-B')
const poolDir = join(dataFiles, '.pool')
for (const d of [dataFiles, volumeA, volumeB, poolDir]) mkdirSync(d, { recursive: true })
const roots = [dataFiles, volumeA, volumeB]

/* 真字节落在「另一卷根」：老库整库搬到新盘后索引未更新的形状。 */
const payload = Buffer.from('legacy bytes relocated to volume A', 'utf8')
const hit = join(volumeA, PROJECT, LEGACY)
mkdirSync(dirnameOf(hit), { recursive: true })
writeFileSync(hit, Buffer.concat([MAGIC, Buffer.alloc(12), payload, Buffer.alloc(16)]))

/* 快照命中用的明文文件（第 2 路回归）。 */
const snapHit = join(volumeB, PROJECT, LEGACY)
mkdirSync(dirnameOf(snapHit), { recursive: true })
writeFileSync(snapHit, Buffer.from('plain snapshot bytes', 'utf8'))

function dirnameOf(p) { return p.slice(0, p.lastIndexOf(sep)) }

/* ---------- 桩依赖：只实现真身读到的那几个方法 ---------- */
const fi = {
  resolvePhysical(e) {
    if (e.source === 'legacy' && e.legacyPath) {
      return join(e.legacyRoot || roots[0], e.project, e.legacyPath)
    }
    if (e.source === 'pool' && e.physicalId) {
      /* primaryMissing：模拟「池字节实际在扩展卷池」——第 3 路要能补上。 */
      if (e.primaryMissing) return join(oldRoot, e.project, e.virtualPath)
      return join(poolDir, e.physicalId + (e.ext ? '.' + e.ext : ''))
    }
    return null
  },
  get: () => null,
  /* status() 的抽样断言只针对本用例的目标条目；其它桩条目由 resolve 用例直接传入。 */
  all: () => [legacy],
}
const storage = {
  isEncrypted: async (p) => {
    try { return readFileSync(p).subarray(0, 8).equals(MAGIC) } catch { return false }
  },
  plainSize: async (p) => Math.max(0, (await stat(p)).size - 36),
}
const deps = {
  fileindex: fi,
  volumes: {
    list: () => [volumeA, volumeB].map((r, i) => ({ id: 'vol-' + (i + 1), root: r })),
    defaultRoot: dataFiles,
    poolDirOf: () => poolDir,
  },
  storage,
}

/* ---------- 条目 ---------- */
const legacy = {
  id: 'F-L1', project: PROJECT, virtualPath: LEGACY, name: '初期计划', ext: 'md',
  physicalId: null, source: 'legacy', size: payload.length,
  legacyPath: LEGACY, legacyRoot: oldRoot,
  physicalPath: join(oldRoot, PROJECT, LEGACY), // 陈旧快照，不存在
}
const allMiss = {
  ...legacy, id: 'F-L2', legacyPath: 'nowhere.md',
  physicalPath: join(oldRoot, PROJECT, 'nowhere.md'),
}
const pid = 'a'.repeat(32)
writeFileSync(join(poolDir, pid + '.md'), Buffer.from('pool bytes', 'utf8'))
const poolEntry = {
  id: 'F-P1', project: '公共', virtualPath: 'p.md', name: 'p', ext: 'md',
  physicalId: pid, source: 'pool', size: 9,
}
const primaryHitPool = { ...poolEntry, id: 'F-P2' }
const poolViaScan = { ...poolEntry, id: 'F-P3', primaryMissing: true }
const snapshotEntry = {
  ...legacy, id: 'F-S1', legacyPath: 'another.md',
  legacyRoot: oldRoot, physicalPath: snapHit,
}

/* ---------- 迷你测试跑器 ---------- */
const results = []
async function test(name, fn) {
  try { await fn(); results.push([true, name]); console.log('  PASS  ' + name) }
  catch (e) { results.push([false, name]); console.log('  FAIL  ' + name + '\n        ' + (e && e.message)) }
}

console.log('[bp-data §8.3 / bp-3D §2.5] 老库遗留跨卷根兜底定位')

/* ① 蓝图 8.3 正向：legacy + pid=null + 老根/快照漂移 → 跨卷根命中 + 真值探测 */
await test('legacy+pid=null 跨卷根命中 → found / via=legacy-crossroot-fallback / 字节头真值', async () => {
  const r = await resolvePhysicalSource(deps, legacy)
  eq(r.kind, 'found', '应定位成功')
  eq(r.via, 'legacy-crossroot-fallback', 'via 必须标识新分支')
  eq(r.path, hit, '命中路径应是另一卷根下的 <根>/<项目>/<legacyPath>')
  eq(r.encrypted, true, '密文真值必须来自字节头，不写死')
  eq(r.plainSize, payload.length, '明文长度应扣除封装开销')
  eq(toCandidateView(legacy, r).status, 'movable', '预览候选应为可搬移')
})

/* ② 蓝图 8.3 反向：所有已知路径都没有字节 → 才判 dangling 交对账 */
await test('所有卷根/文件库根都找不到 → dangling / via=none（阴性对照）', async () => {
  const r = await resolvePhysicalSource(deps, allMiss)
  eq(r.kind, 'dangling', '确实全找不到才允许 dangling')
  eq(r.via, 'none', 'dangling 的 via 应为 none')
  eq(r.path, null, 'dangling 不应带命中路径')
  includes(r.reason, '均未找到字节', '原因应结构化说明三路+兜底全失败')
})

/* ③ 原三路不破坏：权威定位 / 快照 / 卷池扫描 */
await test('原第1路 resolvePhysical 不变（pool 条目）', async () => {
  const r = await resolvePhysicalSource(deps, primaryHitPool)
  eq(r.kind, 'found', '权威定位应命中')
  eq(r.via, 'resolvePhysical', 'via 不得漂移')
})
await test('原第2路 physicalPath 快照不变（legacy 条目）', async () => {
  const r = await resolvePhysicalSource(deps, snapshotEntry)
  eq(r.kind, 'found', '快照应命中')
  eq(r.via, 'physicalPath-snapshot', 'via 不得漂移')
})
await test('原第3路 pool-scan 不变（有 physicalId 的 pool 条目）', async () => {
  const r = await resolvePhysicalSource(deps, poolViaScan)
  eq(r.kind, 'found', '卷池扫描应命中')
  eq(r.via, 'pool-scan', 'via 不得漂移')
})

/* ④ 共享候选生成器：三处口径同源；pool / 有 pid 的条目不得走兜底 */
await test('legacyCrossRootPaths 只服务 legacy+pid=null，且跨根去重', async () => {
  const cands = legacyCrossRootPaths(legacy, [dataFiles, volumeA, volumeB, volumeA])
  ok(cands.includes(hit), '候选应包含另一卷根下的目标路径')
  ok(cands.includes(join(oldRoot, PROJECT, LEGACY)), '候选应包含登记的老库根路径')
  eq(cands.length, new Set(cands).size, '重复根必须去重')
  eq(legacyCrossRootPaths({ ...legacy, physicalId: pid }, roots).length, 0, '有物理标识的 legacy 不走第4路')
  eq(legacyCrossRootPaths(poolEntry, roots).length, 0, 'pool 条目不走第4路')
})

/* ⑤ status() 抽样口径同步：同一 legacy 漂移条目应被抽样认出密文 */
await test('storeinfo.status() 抽样与 P-RESOLVE 同口径（不再恒报密文 0）', async () => {
  const { StoreInfoService } = await import('../plugins/privhub-svc-storage/src/storeinfo/index.ts')
  const ctx = {
    reflect: {
      get: (name) => {
        if (name === 'fileindex') return fi
        if (name === 'volumes') return { list: deps.volumes.list, defaultRoot: dataFiles }
        if (name === 'privhub') return { dataRoot: root, dataFiles }
        return undefined
      },
    },
    storage: { isEncrypted: storage.isEncrypted },
  }
  const saved = process.env.PRIVHUB_DATA_FILES
  delete process.env.PRIVHUB_DATA_FILES
  let status
  try {
    /* 私有方法 defaultRootOf 由原型提供；桩实例用自己的实现指向隔离文件库根。 */
    status = await StoreInfoService.prototype.status.call({ ctx, defaultRootOf: () => dataFiles }, null)
  } finally {
    if (saved !== undefined) process.env.PRIVHUB_DATA_FILES = saved
  }
  eq(status.sampled, 1, '抽样条数应包含漂移的 legacy 条目')
  eq(status.sampledEncrypted, 1, '抽样必须认出跨根命中处的密文字节')
})

/* ⑥ 读源侧口径契约：必须复用同一个候选生成器，不能留两套实现 */
await test('读源侧 storeReadImpl 复用同一兜底候选生成器（口径同步契约）', async () => {
  const src = readFileSync(join(ROOT, 'plugins/privhub-svc-storage/src/index.ts'), 'utf8')
  includes(src, 'legacyCrossRootPaths(', 'store.read 必须调用共享候选生成器，避免预览认、读源不认')
})

/* ---------- 收尾 ---------- */
const failed = results.filter(([p]) => !p).length
console.log(`\n[结果] ${results.length - failed}/${results.length} 通过，失败 ${failed}`)
rmSync(root, { recursive: true, force: true })
if (failed) process.exitCode = 1
