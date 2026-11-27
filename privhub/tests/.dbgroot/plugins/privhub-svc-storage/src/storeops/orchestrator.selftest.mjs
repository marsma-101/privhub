/**
 * G7 编排器端到端自检（node --import tsx/esm 直接跑，不进生产装配）
 *
 * 用假依赖跑完整一次「搬移 + 断点续跑」，验证：
 *  ① 六条 I4 原子按序记录、全部 ok
 *  ② J2.repoint 被调用一次（不手写三连）
 *  ③ 索引 commit 每条落位后各一次
 *  ④ 断点续跑：模拟 write 成功后中断，重放只补 delete + repoint，不二次领名/写盘
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const root = await mkdtemp(join(tmpdir(), 'g7-orch-'))
const srcDir = join(root, 'src')
const dstDir = join(root, 'V1', '.pool')
await mkdir(srcDir, { recursive: true })
await mkdir(dstDir, { recursive: true })
const srcFile = join(srcDir, 'M.txt')
await writeFile(srcFile, 'payload-abc')

const md5 = (b) => createHash('md5').update(b).digest('hex')
let nameSeq = 1
const atoms = []
const commits = []
const repoints = []
const deleted = []
let jobSeq = 0
const jobs = new Map()

const entry = {
  id: 'F1', snowflakeId: '1', project: 'p', virtualPath: 'p/M.txt', name: 'M.txt', ext: 'txt',
  physicalId: 'M20260101001', physical_name: 'M20260101001.txt', source: 'pool', volumeId: 'V0',
  isDir: false, mtime: Date.now(), snowflake_id: '1',
}

function makeDeps() {
  return {
    privhub: { requireUser: () => ({ username: 'u' }), route: () => {}, standby: false, dataRoot: root, onActivate: () => () => {} },
    storage: { isEncrypted: async () => false, readBuffer: async () => Buffer.from(''), createForcedWriteStream: async () => ({ stream: {}, done: Promise.resolve() }) },
    store: {
      read: async () => Buffer.from('payload-abc'),
      delete: async (id) => { deleted.push(id); return { ok: true, id } },
    },
    fileindex: {
      get: () => entry,
      all: () => [entry],
      resolvePhysical: () => srcFile,
      commit: async () => { commits.push(Date.now()) },
      api: {
        allocName: () => ({ ok: true, value: { physicalName: 'M20261127' + String(nameSeq++).padStart(3, '0') + '.txt', candidate: 1, date: '20261127' } }),
        repoint: () => ({ ok: true }),
      },
    },
    volumes: {
      list: () => [{ id: 'V1', root: join(root, 'V1'), enabled: true }],
      get: (id) => ({ id, root: join(root, 'V1'), enabled: true }),
      poolDirOf: () => dstDir,
      writeDirOf: () => dstDir,
      defaultVolumeId: 'V1',
      defaultRoot: join(root, 'V1'),
    },
    files: {
      repoint: async (id, vol, name) => { repoints.push({ id, vol, name }); return { ok: true } },
    },
    crypto: {
      encrypt: (b) => b, decrypt: (b) => b, md5,
    },
    storeinfo: null,
    eventBus: { publish() {}, subscribe() { return () => {} }, declareListen() {} },
    ledger: {
      entry: async () => {},
      jobOpen: async () => { const id = 'J' + (++jobSeq); jobs.set(id, []); return id },
      jobAtom: async (id, a) => { atoms.push({ id, ...a }); jobs.get(id)?.push(a) },
      jobClose: async () => true,
      progress: async (id) => {
        const as = jobs.get(id) ?? []
        return {
          jobId: id, status: 'failed', total: as.length,
          ok: as.filter((a) => a.status === 'ok').length,
          failed: as.filter((a) => a.status === 'fail').length,
          atoms: as.map((a, i) => ({ id: 'a' + i, at: i, action: a.action, target: a.target, detail: a.detail, status: a.status })),
        }
      },
    },
    dataRoot: root,
  }
}

const { StoreOpsOrchestrator } = await import('./orchestrator.ts')
const deps = makeDeps()
const orch = new StoreOpsOrchestrator({}, () => deps)

// ① 正常搬移全流程
const r = await orch.startMove({ targetVolumeId: 'V1', mode: 'encrypt', includePersonal: true, actor: 'u', gapMs: 0 })
assert.equal(r.started, true)
await new Promise((res) => setTimeout(res, 200)) // 等后台批次跑完
const first = atoms.filter((a) => a.id === r.jobId)
const okAtoms = first.filter((a) => a.status === 'ok').map((a) => a.action)
assert.deepEqual(okAtoms, ['g7:read', 'g7:transform', 'g7:alloc', 'g7:write', 'g7:delete', 'g7:repoint'])
assert.equal(repoints.length, 1, 'repoint 必须只调用一次')
assert.equal(commits.length, 1, '每条落位后一次 commit')
assert.equal(deleted.length, 1, '删源一次')

// ② 断点续跑：清空记录，造一个「write 已 ok、delete/repoint 未做」的账本
atoms.length = 0; commits.length = 0; repoints.length = 0; deleted.length = 0
nameSeq = 100
const origin = 'JRESUME'
jobs.set(origin, [
  { action: 'g7:read', target: 'F1', status: 'ok', detail: JSON.stringify({ sourcePath: srcFile, bytes: 11 }) },
  { action: 'g7:transform', target: 'F1', status: 'ok', detail: JSON.stringify({ md5: md5(Buffer.from('payload-abc')), encrypted: false, plainSize: 11 }) },
  { action: 'g7:alloc', target: 'F1', status: 'ok', detail: JSON.stringify({ physicalName: 'M20261127050.txt', targetPath: join(dstDir, 'M20261127050.txt') }) },
  { action: 'g7:write', target: 'F1', status: 'ok', detail: JSON.stringify({ physicalName: 'M20261127050.txt', targetPath: join(dstDir, 'M20261127050.txt'), md5: md5(Buffer.from('payload-abc')) }) },
])
// 造已写目标字节（续跑要读它做基准）
await writeFile(join(dstDir, 'M20261127050.txt'), 'payload-abc')

const r2 = await orch.startMove({
  targetVolumeId: 'V1', mode: 'encrypt', includePersonal: true, actor: 'u', gapMs: 0, originJobId: origin,
})
assert.equal(r2.started, true)
await new Promise((res) => setTimeout(res, 200))
const resumed = atoms.filter((a) => a.id === r2.jobId)
const resumedActions = resumed.map((a) => a.action)
assert.deepEqual(resumedActions, ['g7:delete', 'g7:repoint'], '续跑只补 delete+repoint')
assert.equal(nameSeq, 100, '续跑不得二次领名')
assert.equal(repoints.length, 1, '续跑只 repoint 一次')

await rm(root, { recursive: true, force: true })
console.log('G7 orchestrator selftest: ALL PASS (6 atoms + resume)')
