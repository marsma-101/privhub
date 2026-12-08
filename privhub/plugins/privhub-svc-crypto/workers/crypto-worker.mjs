/**
 * PHENC1 加密/解密工作线程（issue #7）
 *
 * 纯 Node 内置实现，**不是** tsx 模块：主线程用 `new Worker(url, { execArgv: [] })`
 * 以原生 ESM 加载本文件，避免把 tsx loader 带进工作线程。
 *
 * 协议（与 src/worker-pool.ts 严格对应）：
 *   主 → worker：{ id, op: 'encrypt'|'decrypt', data: Buffer, key: Buffer, hash?: boolean }
 *   worker → 主：{ id, ok: true,  data: Buffer, md5?: string }
 *                { id, ok: false, error: string, name: string }
 *
 * `hash: true` 时在**同一次** CPU 运算里顺带算目标字节的 MD5 一起回传 —— 这样批量
 * 搬移路径不再需要在主线程同步 `createHash('md5')`（32MB 约 36ms，是 issue #7 里
 * 除 AES 之外的第二个阻塞源）。G7 的 ② transform 与 ④ writeAt 都要 MD5，合并到
 * 一次往返即可，且省掉一次 32MB 的跨线程传输。
 *
 * 安全：密钥只经 postMessage 内存传递，**不落盘、不写日志、不回显**。
 * 密文字节格式与 svc-crypto 的同步实现逐字节一致（PHENC1 头 20B + GCM tag 尾 16B）。
 *
 * @module privhub-svc-crypto/workers/crypto-worker
 */

import { parentPort } from 'node:worker_threads'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/** 与 src/index.ts 的 MAGIC / HEADER_LEN / TAG_LEN 保持一致。 */
const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
const HEADER_LEN = MAGIC.length + 12 // 20
const TAG_LEN = 16

function isCipherHead(head) {
  return head.length >= MAGIC.length && head.subarray(0, MAGIC.length).equals(MAGIC)
}

function encryptBytes(plain, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()])
}

function decryptBytes(data, key) {
  /* 无 MAGIC 头 / 长度不足 → 明文透传（与同步实现 decrypt() 同口径）。 */
  if (!isCipherHead(data) || data.length < HEADER_LEN + TAG_LEN) return data
  const iv = data.subarray(MAGIC.length, HEADER_LEN)
  const body = data.subarray(HEADER_LEN, data.length - TAG_LEN)
  const tag = data.subarray(data.length - TAG_LEN)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()])
}

const md5Of = (b) => createHash('md5').update(b).digest('hex')
const sha256Of = (b) => createHash('sha256').update(b).digest('hex')

/** 回传结果；能 transfer 时转移 ArrayBuffer，避免大文件多一次拷贝。 */
function reply(id, buf, md5) {
  const msg = md5 !== undefined ? { id, ok: true, data: buf, md5 } : { id, ok: true, data: buf }
  try {
    if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) {
      parentPort.postMessage(msg, [buf.buffer])
      return
    }
  } catch { /* transfer 失败 → 走普通克隆 */ }
  parentPort.postMessage(msg)
}

parentPort.on('message', (m) => {
  const id = m && m.id
  const op = m && m.op
  try {
    const key = Buffer.isBuffer(m.key) ? m.key : Buffer.from(m.key ?? [])
    const data = Buffer.isBuffer(m.data) ? m.data : Buffer.from(m.data)
    if (op !== 'hash' && key.length !== 32) throw new Error('I6: 密钥必须是 32 字节 Buffer')
    if (op === 'encrypt') {
      const out = encryptBytes(data, key)
      reply(id, out, m.hash ? md5Of(out) : undefined)
    } else if (op === 'decrypt') {
      const out = decryptBytes(data, key)
      reply(id, out, m.hash ? md5Of(out) : undefined)
    } else if (op === 'hash') {
      /* 仅算 MD5（批量路径的「明文形态」分支用：decrypt 模式下目标字节就是明文，
       * 但 G7 ② transform 仍要 MD5 —— 放到 worker 里算，主线程不再同步 createHash）。 */
      parentPort.postMessage({ id, ok: true, md5: md5Of(data) })
    } else if (op === 'sha256') {
      /* 仅算 SHA-256（内容哈希建表用：批量算哈希走线程池，主线程不阻塞）。 */
      parentPort.postMessage({ id, ok: true, sha256: sha256Of(data) })
    } else {
      throw new Error('未知 op：' + String(op))
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (op === 'encrypt') {
      parentPort.postMessage({ id, ok: false, error: 'I6.encrypt: ' + msg, name: 'Error' })
    } else if (op === 'hash') {
      parentPort.postMessage({ id, ok: false, error: 'I6.md5: ' + msg, name: 'Error' })
    } else if (op === 'sha256') {
      parentPort.postMessage({ id, ok: false, error: 'I6.sha256: ' + msg, name: 'Error' })
    } else {
      /* 解密失败统一按「密钥与数据不匹配」报，供 storage.explainKeyMismatch 识别。 */
      parentPort.postMessage({
        id,
        ok: false,
        error: 'I6.decrypt: 解密失败，密钥与数据不匹配（请确认项目密钥/全局密钥来源）：' + msg,
        name: 'PrivHubKeyMismatchError',
      })
    }
  }
})
