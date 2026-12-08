/**
 * 加密工作线程池（issue #7 · 方案 A worker_threads）
 *
 * ## 为什么要它
 *
 * PHENC1 的 AES-256-GCM 加/解密是**同步 CPU 密集**调用（`createCipheriv/Decipheriv`）。
 * 搬移（G7）批量跑时，每个文件都要解密源 + 加密目标，这些同步调用把 Node 单线程
 * 的事件循环按住不动 —— 期间任何普通 API（dashboard/overview 等）都得排队，
 * 生产实测稳定态从 107-319ms 掉到 ~680ms，搬移启动首请求极端 25341ms。
 *
 * 本池把**批量路径**的加解密挪到固定小池的工作线程里，主线程只等 Promise，
 * 事件循环得以在文件之间穿插服务普通请求。架构不动、密文格式不变、密钥不变。
 *
 * ## 设计
 *
 * - **固定小池**：默认 `min(4, max(2, availableParallelism() - 1))` 个线程；
 *   `PRIVHUB_CRYPTO_WORKERS=<n>` 可覆盖；`=0` 显式关闭（回退同步实现，
 *   用于对照测量/极端低配机器）。
 * - **懒启动**：第一次提交任务才 spawn；纯读部署、待命槽、测试实例不付空转成本。
 * - **一 worker 一任务**：空闲线程队列 + FIFO 任务队列，天然限并发 = 池大小，
 *   不会把机器打满（搬移自身的节奏由 orchestrator 控制）。
 * - **密钥传递**：只经 `postMessage` 在进程内存内传给工作线程，**不落盘、不写日志、
 *   不回显**。工作线程随进程退出而终止（`unref` + 退出钩子）。
 * - **单进程一池**：蓝绿双槽各自是独立进程，各持一池，互不共享、无跨进程句柄；
 *   待命槽不跑搬移 ⇒ 不 spawn。
 *
 * @module privhub-svc-crypto/worker-pool
 */

import { Worker } from 'node:worker_threads'
import { availableParallelism } from 'node:os'

/** 解析池大小：0 = 关闭；非法/未设 = 按 CPU 分档。 */
function resolveSize(): number {
  const raw = (process.env.PRIVHUB_CRYPTO_WORKERS ?? '').trim()
  if (raw !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return Math.floor(n)
  }
  let cpu = 2
  try { cpu = availableParallelism() } catch { cpu = 2 }
  /* 分档（issue #7 交付说明 §池大小）：
   *   1 核  → 0（单核开线程只会在核间抢时间，反而更慢；回退同步）
   *   2 核  → 1
   *   3-4 核 → 2-3（cpu-1）
   *   ≥5 核 → 4（上限 4，留核给 HTTP/IO 线程）
   * 用 cpu-1 而非 cpu，是为了给主线程 + libuv 线程池留出至少一个核。 */
  if (cpu <= 1) return 0
  return Math.min(4, cpu - 1)
}

interface Task {
  id: number
  op: 'encrypt' | 'decrypt' | 'hash' | 'sha256'
  data: Buffer
  key: Buffer
  hash: boolean
  resolve: (r: { data: Buffer; md5?: string; sha256?: string }) => void
  reject: (e: Error) => void
}

interface Slot {
  worker: Worker
  busy: Task | null
}

const WORKER_URL = new URL('../workers/crypto-worker.mjs', import.meta.url)

/** 把 worker 回传的字节（transfer 后是 Uint8Array）包成 Buffer **不拷贝**。 */
function asBuffer(v: Buffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(v)) return v
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
  return Buffer.from(v as ArrayBufferLike as ArrayBuffer)
}

export class CryptoWorkerPool {
  private readonly size: number
  private readonly idle: Slot[] = []
  private readonly all = new Set<Slot>()
  private readonly queue: Task[] = []
  private seq = 0
  private closed = false
  private exitHooked = false

  constructor(size?: number) {
    this.size = Math.max(0, Math.floor(size ?? resolveSize()))
  }

  /** 池大小（0 = 已关闭，调用方应回退同步实现）。 */
  get capacity(): number { return this.size }

  get enabled(): boolean { return this.size > 0 && !this.closed }

  /** 当前排队 + 在飞任务数（诊断用）。 */
  get pending(): number {
    let busy = 0
    for (const s of this.all) if (s.busy) busy++
    return this.queue.length + busy
  }

  private hookExit(): void {
    if (this.exitHooked) return
    this.exitHooked = true
    /* 进程退出时尽力终止线程；terminate 是异步的，退出阶段不能 await，
     * 但 worker 已 unref，不会阻止进程正常退出。这里只做资源回收。 */
    process.once('exit', () => { for (const s of this.all) { try { void s.worker.terminate() } catch { /* 已终止 */ } } })
  }

  private spawn(): Slot {
    const worker = new Worker(WORKER_URL, { execArgv: [] })
    const slot: Slot = { worker, busy: null }
    /* 空闲时不阻止进程退出；派发任务时 ref（见 dispatch），任务结束回空闲再 unref（见 next）。 */
    worker.unref()
    worker.on('message', (m: { id: number; ok: boolean; data?: Buffer; md5?: string; sha256?: string; error?: string; name?: string }) => {
      const task = slot.busy
      slot.busy = null
      if (task && m && m.id === task.id) {
        if (m.ok && (m.data || m.md5 !== undefined || m.sha256 !== undefined)) {
          task.resolve({ data: m.data ? asBuffer(m.data) : Buffer.alloc(0), md5: m.md5, sha256: m.sha256 })
        } else {
          const err = new Error(m.error || 'crypto worker 失败')
          if (m.name) err.name = m.name
          task.reject(err)
        }
      }
      this.next(slot)
    })
    const onDead = (err?: Error): void => {
      this.all.delete(slot)
      const idx = this.idle.indexOf(slot)
      if (idx >= 0) this.idle.splice(idx, 1)
      const task = slot.busy
      slot.busy = null
      if (task) task.reject(err ?? new Error('crypto worker 意外退出'))
      /* 还有待办任务且池未关闭 → 补一个线程继续（懒恢复）。 */
      if (!this.closed && this.queue.length > 0) this.next(this.spawn())
    }
    worker.on('error', onDead)
    worker.on('exit', (code) => { if (code !== 0) onDead(new Error('crypto worker 退出，code=' + code)) })
    this.all.add(slot)
    this.hookExit()
    return slot
  }

  /** 把任务交给空闲线程，并把它标为忙。 */
  private dispatch(slot: Slot, task: Task): void {
    slot.busy = task
    try {
      /* 任务在飞期间 ref：防止主线程等 Promise 时事件循环因线程全 unref 而提前退出。 */
      slot.worker.ref()
      slot.worker.postMessage({ id: task.id, op: task.op, data: task.data, key: task.key, hash: task.hash })
    } catch (e) {
      slot.busy = null
      try { slot.worker.unref() } catch { /* 忽略 */ }
      task.reject(e instanceof Error ? e : new Error(String(e)))
      this.next(slot)
    }
  }

  /** 一个线程空了：取下一个排队任务，没有就回空闲队列（并 unref 不阻止退出）。 */
  private next(slot: Slot): void {
    if (this.closed) return
    const task = this.queue.shift()
    if (!task) {
      try { slot.worker.unref() } catch { /* 忽略 */ }
      this.idle.push(slot)
      return
    }
    this.dispatch(slot, task)
  }

  private submit(op: 'encrypt' | 'decrypt' | 'hash' | 'sha256', data: Buffer, key: Buffer, hash: boolean): Promise<{ data: Buffer; md5?: string; sha256?: string }> {
    if (!this.enabled) return Promise.reject(new Error('crypto worker 池已关闭'))
    return new Promise<{ data: Buffer; md5?: string; sha256?: string }>((resolve, reject) => {
      const task: Task = { id: ++this.seq, op, data, key, hash, resolve, reject }
      const slot = this.idle.pop()
      if (slot) { this.dispatch(slot, task); return }
      if (this.all.size < this.size) { this.dispatch(this.spawn(), task); return }
      this.queue.push(task)
    })
  }

  /** 加密；`hash` 为 true 时同一次往返返回目标字节的 MD5（省掉主线程同步 md5）。 */
  encrypt(bytes: Buffer, key: Buffer, hash = false): Promise<{ data: Buffer; md5?: string }> {
    return this.submit('encrypt', bytes, key, hash)
  }

  /** 解密；`hash` 语义同上。 */
  decrypt(bytes: Buffer, key: Buffer, hash = false): Promise<{ data: Buffer; md5?: string }> {
    return this.submit('decrypt', bytes, key, hash)
  }

  /** 仅算 MD5（明文形态分支用）；返回 { data: 空 Buffer, md5 }。 */
  md5(bytes: Buffer): Promise<{ data: Buffer; md5?: string }> {
    return this.submit('hash', bytes, Buffer.alloc(0), false)
  }

  /** 仅算 SHA-256（内容哈希建表用）；返回 { data: 空 Buffer, sha256 }。 */
  sha256(bytes: Buffer): Promise<{ data: Buffer; sha256?: string }> {
    return this.submit('sha256', bytes, Buffer.alloc(0), false)
  }

  /** 优雅关闭：拒绝排队任务、终止全部线程。幂等。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const t of this.queue.splice(0)) t.reject(new Error('crypto worker 池已关闭'))
    const slots = [...this.all]
    this.all.clear()
    this.idle.length = 0
    await Promise.all(slots.map((s) => s.worker.terminate().catch(() => 0)))
  }
}

/* ---------------- 进程级单例 ---------------- */

let singleton: CryptoWorkerPool | null = null

/** 取本进程的加密线程池（懒建；`PRIVHUB_CRYPTO_WORKERS=0` 时 capacity=0）。 */
export function getCryptoWorkerPool(): CryptoWorkerPool {
  if (!singleton) singleton = new CryptoWorkerPool()
  return singleton
}

/** 关闭并丢弃单例（测试/优雅停机用）。 */
export async function closeCryptoWorkerPool(): Promise<void> {
  const p = singleton
  singleton = null
  if (p) await p.close()
}
