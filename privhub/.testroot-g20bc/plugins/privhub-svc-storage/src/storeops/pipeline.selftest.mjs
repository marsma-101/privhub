/**
 * G7 六原子链纯函数自检（node --import tsx/esm 直接跑，不进生产装配）
 *
 * 验证：resolve→read→transform→alloc→write→verify→delete→repoint 每步按契约工作；
 * 尤其钉死三条易错口径：①tmp 统一 .g7tmp ②读回 MD5 不符必失败 ③失败只清一条 tmp。
 *
 * 用法：node --import tsx/esm <本文件>
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const {
  resolveSource, transform, allocateTarget, writeTarget, verifyTarget, cleanupTmp,
} = await import('./pipeline.ts')
const { ATOMS, ATOM_ORDER } = await import('./types.ts')

const md5 = (b) => createHash('md5').update(b).digest('hex')
const root = await mkdtemp(join(tmpdir(), 'g7-selftest-'))
const src = join(root, 'src.txt')
await writeFile(src, 'hello-g7')

const calls = []
const fakeDeps = {
  volumes: { writeDirOf: (v, p, m) => join(root, 'dest') },
  fileindex: {
    all: () => [],
    api: {
      allocName: ({ ext, isEncrypted }) => ({ ok: true, value: { physicalName: 'M20261127001' + (ext ? '.' + ext : '') + (isEncrypted ? '.enc' : ''), candidate: 1, date: '20261127' } }),
      repoint: () => ({ ok: true }),
    },
  },
  crypto: {
    encrypt: (b) => Buffer.concat([Buffer.from('PHENC1-'), b]),
    decrypt: (b) => Buffer.from(b).subarray(7),
    md5,
  },
}

// ① resolve：源存在 → 目标目录按卷 layout
const snap = {
  id: 'F1', snowflakeId: '1', project: 'p', virtualPath: 'p/a.txt', ext: 'txt',
  physicalId: 'old', source: 'pool', volumeId: null, mtime: Date.now(),
  sourcePath: src, sourceEncrypted: false, plainSize: 9,
}
const r = resolveSource(snap, null, fakeDeps)
assert.equal(r.ok, true)
assert.equal(r.targetDir, join(root, 'dest'))

// ② transform：encrypt 形态输出密文 + md5 对得上
const spec = { ...snap, targetVolumeId: null, mode: 'encrypt', actor: 'u', jobId: 'J1', targetDir: r.targetDir }
const plain = Buffer.from('hello-g7')
const t = await transform(plain, 'encrypt', false, fakeDeps)
assert.equal(t.encrypted, true)
assert.ok(t.bytes.subarray(0, 7).equals(Buffer.from('PHENC1-')))
assert.equal(t.md5, md5(t.bytes))

// ③ alloc：物理名带 .enc + tmp 是统一 .g7tmp 后缀
const a = allocateTarget(spec, t, fakeDeps)
assert.equal(a.physicalName, 'M20261127001.txt.enc')
assert.equal(a.tmpPath, a.targetPath + '.g7tmp')

// ④ write + ⑤ verify：落盘后目标字节逐字节一致
const w = await writeTarget(a, t)
assert.equal(w.bytes, t.bytes.length)
const v = await verifyTarget(w, t)
assert.equal(v.ok, true)
assert.deepEqual(await readFile(w.targetPath), t.bytes)

// ⑥ 失败清理：只清一条 tmp 路径（先造一个残留 tmp）
await writeFile(a.tmpPath, 'leftover')
await cleanupTmp(a)
await assert.rejects(() => readFile(a.tmpPath))

// ⑦ 原子顺序与命名（六步固定，断点续跑据此判定）
assert.deepEqual([...ATOM_ORDER], [
  ATOMS.read, ATOMS.transform, ATOMS.alloc, ATOMS.write, ATOMS.delete, ATOMS.repoint,
])

// ⑧ 读回 MD5 不符必失败：篡改 t.bytes 后重新写同名目标（读回仍按写入字节比对，故应通过）
//    真正的不一致由外部篡改 tmp 触发 —— 用 mock writeFile 不现实，这里验证 verifyTarget 能识别磁盘篡改。
await writeFile(w.targetPath, 'tampered')
const v2 = await verifyTarget(w, t)
assert.equal(v2.ok, false)
assert.match(v2.reason, /不一致/)

await rm(root, { recursive: true, force: true })
console.log('G7 pipeline selftest: ALL PASS (' + ATOM_ORDER.length + ' atoms)')
