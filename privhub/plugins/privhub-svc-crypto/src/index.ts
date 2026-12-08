/**
 * PrivHub I6 加解密机（privhub-svc-crypto）
 *
 * 无状态原子 + 项目级密钥管理。从 privhub-svc-storage 抽出 PHENC1 格式与密钥派生逻辑，
 * 密文字节格式**逐字节不变**（老数据完全兼容）：
 *   头 20 字节 = MAGIC[8]("PHENC1\0" + ver=1) + IV[12]；尾 16 字节 = GCM tag。
 *   无 MAGIC 头的数据视为明文直接透传。
 *
 * 零相对 import：本插件只依赖 cordis / schemastery / node 内置。
 * 由 main.ts 的 L3 自动发现装配（src/index.ts + name/apply）。storage 通过
 * ctx.reflect.get('crypto', false) 可选探测；探测不到时用等价内置 fallback，
 * 故「不装本插件」的老部署照常工作。
 *
 * 密钥共存模型（重要，见交付说明）：
 *   · 全局密钥 = env PRIVHUB_SECRET（sha256 派生）或 <dataRoot>/data/secret.key（32B）——
 *     这是 storage 既有单密钥模型的同一把钥匙，老项目/系统 JSON/审计块都用它。
 *   · 项目级密钥 = 每项目一把 32B 随机密钥，存于 <dataRoot>/data/crypto-project-keys.json，
 *     该文件本身用全局密钥以 PHENC1 包裹加密（密钥环不落明文）。
 *   · crypto.encrypt(bytes, key?) 的 key 参数优先；未传 key 时由 keyFor(project) 决定，
 *     该项目有项目级密钥就用它，否则回退全局密钥（老项目沿用 secret.key）。
 *   · 因此「新项目可项目级、老项目沿用全局」两种形态共存，且互不破坏既有密文。
 *
 * @module privhub-svc-crypto
 */

import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir, readdir, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Dirent } from 'node:fs'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { getCryptoWorkerPool, closeCryptoWorkerPool } from './worker-pool'

/** 密文文件头：magic 8 字节 + IV 12 字节 = 20；tag 16 字节在末尾（与 storage 旧实现一致）。 */
export const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01])
export const HEADER_LEN = MAGIC.length + 12 // 20
export const TAG_LEN = 16

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const dataFilesDir = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')
const defaultKeyFile = process.env.PRIVHUB_SECRET_KEY_FILE?.trim() || join(dataRootDir, 'data', 'secret.key')

/** 是否 PHENC1 密文头（只读前 8 字节）。 */
export function isCipherHead(head: Buffer): boolean {
  return head.length >= MAGIC.length && head.subarray(0, MAGIC.length).equals(MAGIC)
}

/** 把任意 key 归一化成 32 字节 Buffer（string→sha256；Buffer 32B 原样）。 */
export function normalizeKey(key: Buffer | string): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length !== 32) throw new Error('I6: 密钥必须是 32 字节 Buffer')
    return key
  }
  const s = String(key ?? '')
  if (s === '') throw new Error('I6: 密钥不能为空')
  return createHash('sha256').update(s, 'utf8').digest()
}

export interface Config {
  /** 全局密钥文件；空 = data/secret.key（与 storage 同一把）。 */
  keyFile: string
  /** 项目级密钥环文件；空 = data/crypto-project-keys.json。 */
  projectKeyFile: string
}
export const Config: z<Config> = z.object({
  keyFile: z.string().default(''),
  projectKeyFile: z.string().default(''),
})

/* 注意：不在 module augmentation 里声明 ctx.crypto —— privhub-git-backup 已声明
 * `crypto?: CryptoLike`（可选、不同类型），重复声明会造成 TS2717 冲突。
 * 本插件通过 ctx.reflect.get('crypto', false) 供 storage 可选探测，自身用实例即可。 */

/** 活跃角色值域（auth 归一后）+ core 旧值兼容。 */
type Role = 'user' | 'project_admin' | 'sys_admin' | 'admin' | 'system_admin'
const RANK: Record<Role, number> = { user: 0, project_admin: 1, admin: 1, sys_admin: 2, system_admin: 2 }
function roleAtLeast(a: unknown, b: 'project_admin' | 'sys_admin'): boolean {
  const rank = RANK[String(a ?? '') as Role] ?? -1
  return rank >= RANK[b]
}

/** 密钥环落盘形状（明文只在内存，落盘整体 PHENC1 包裹）。 */
interface KeyRing { version: number; keys: Record<string, string> } // project → base64(32B)

/**
 * 在目录树里找第一个密文文件（有界：最多看 maxFiles 个文件，符号链接一律跳过）。
 *
 * 用途与 storage 的 findCiphertextFile **完全一致**：密钥缺失时判断「这里是不是
 * 已经有密文」。crypto 是 L3 自动装配、且先于 storage 的密钥守卫执行
 * （storage.ensureKey 是 fire-and-forget，crypto.apply 里同样 fire-and-forget，
 * 但 crypto 的 doEnsureKey 无守卫会先 `writeFile(...,'wx')` 成功），
 * 所以必须在 crypto 这一侧也做同样的检查，否则 REQ-2 的保护会被旁路：
 * 旧密文从此永久解不开，而服务看起来一切正常（不可逆，比看不见库更糟）。
 */
async function findCiphertextFile(root: string, maxFiles = 500): Promise<string | null> {
  let seen = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let entries: Dirent[]
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue // 与 storage 同口径：防跑出数据根
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue
        stack.push(full)
        continue
      }
      if (!ent.isFile()) continue
      if (++seen > maxFiles) return null
      try {
        const fh = await open(full, 'r')
        try {
          const head = Buffer.alloc(8)
          const { bytesRead } = await fh.read(head, 0, 8, 0)
          if (bytesRead >= 6 && isCipherHead(head)) return full
        } finally { await fh.close() }
      } catch { /* 单个文件读不了不影响判断 */ }
    }
  }
  return null
}

export class CryptoService extends Service {
  private readonly keyFile: string
  private readonly projectKeyFile: string
  private key: Buffer | null = null
  private keyPromise: Promise<Buffer> | null = null
  private ring: KeyRing | null = null
  private ringPromise: Promise<KeyRing> | null = null

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'crypto')
    this.keyFile = (config?.keyFile ?? '').trim() !== '' ? config.keyFile : defaultKeyFile
    this.projectKeyFile = (config?.projectKeyFile ?? '').trim() !== ''
      ? config.projectKeyFile
      : join(dataRootDir, 'data', 'crypto-project-keys.json')
  }

  /* ================= 无状态原子（P0：I6 三 API） ================= */

  /** 加密 bytes → PHENC1 密文（格式逐字节兼容 storage 旧实现）。 */
  encrypt(bytes: Buffer, key?: Buffer | string): Buffer {
    const k = key !== undefined ? normalizeKey(key) : this.key
    if (!k) throw new Error('I6.encrypt: 密钥尚未就绪（先 await ensureKey）')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', k, iv)
    const body = Buffer.concat([cipher.update(bytes), cipher.final()])
    return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()])
  }

  /** 异步便捷版（不带 key 时确保全局密钥就绪）。 */
  async encryptAsync(bytes: Buffer, key?: Buffer | string): Promise<Buffer> {
    if (key === undefined) await this.ensureKey()
    return this.encrypt(bytes, key)
  }

  /** 解密 PHENC1 密文；无 MAGIC 头则明文透传（老数据兼容）。 */
  decrypt(bytes: Buffer, key?: Buffer | string): Buffer {
    if (!isCipherHead(bytes) || bytes.length < HEADER_LEN + TAG_LEN) return bytes
    const k = key !== undefined ? normalizeKey(key) : this.key
    if (!k) throw new Error('I6.decrypt: 密钥尚未就绪（先 await ensureKey）')
    const iv = bytes.subarray(MAGIC.length, HEADER_LEN)
    const body = bytes.subarray(HEADER_LEN, bytes.length - TAG_LEN)
    const tag = bytes.subarray(bytes.length - TAG_LEN)
    const decipher = createDecipheriv('aes-256-gcm', k, iv)
    decipher.setAuthTag(tag)
    try {
      return Buffer.concat([decipher.update(body), decipher.final()])
    } catch (e) {
      const err = new Error('I6.decrypt: 解密失败，密钥与数据不匹配（请确认项目密钥/全局密钥来源）：' + msgOf(e))
      err.name = 'PrivHubKeyMismatchError'
      throw err
    }
  }

  async decryptAsync(bytes: Buffer, key?: Buffer | string): Promise<Buffer> {
    if (key === undefined) await this.ensureKey()
    return this.decrypt(bytes, key)
  }

  /* ================= 线程池版（issue #7：批量搬移路径专用） =================
   *
   * 与上面的同步 encrypt/decrypt 输出**逐字节一致**（同一 MAGIC/IV/tag 布局、
   * 同一把 key），区别只是把 CPU 密集的 GCM 运算交给工作线程，主线程只等 Promise。
   * 仅 storeops 批量路径（P-RESOLVE 预检、六原子链 ②）调用；普通用户 API 的
   * 小体量加解密仍走同步版（不阻塞、零额外开销）。
   *
   * 池关闭（PRIVHUB_CRYPTO_WORKERS=0）或线程异常时**回退同步实现** —— 语义不变，
   * 只是重新变成阻塞（可接受的降级，而不是报错）。
   */

  /** 线程池加密（批量路径用）。密钥语义与 encrypt 完全一致；`hash` 时同程返回 MD5。 */
  async encryptPooled(bytes: Buffer, key?: Buffer | string, hash = false): Promise<{ data: Buffer; md5?: string }> {
    const k = key !== undefined ? normalizeKey(key) : this.key
    if (!k) { await this.ensureKey(); return this.encryptPooled(bytes, key, hash) }
    const pool = getCryptoWorkerPool()
    if (!pool.enabled) {
      const data = this.encrypt(bytes, k)
      return { data, md5: hash ? this.md5(data) : undefined }
    }
    try { return await pool.encrypt(bytes, k, hash) }
    catch {
      const data = this.encrypt(bytes, k)
      return { data, md5: hash ? this.md5(data) : undefined }
    }
  }

  /** 线程池解密（批量路径用）。明文透传口径与 decrypt 一致；`hash` 时同程返回 MD5。 */
  async decryptPooled(bytes: Buffer, key?: Buffer | string, hash = false): Promise<{ data: Buffer; md5?: string }> {
    if (!isCipherHead(bytes) || bytes.length < HEADER_LEN + TAG_LEN) {
      /* 明文透传：字节原样；要 MD5 也走池，别在主线程同步 createHash。 */
      return { data: bytes, md5: hash ? await this.md5Pooled(bytes) : undefined }
    }
    const k = key !== undefined ? normalizeKey(key) : this.key
    if (!k) { await this.ensureKey(); return this.decryptPooled(bytes, key, hash) }
    const pool = getCryptoWorkerPool()
    if (!pool.enabled) {
      const data = this.decrypt(bytes, k)
      return { data, md5: hash ? this.md5(data) : undefined }
    }
    try { return await pool.decrypt(bytes, k, hash) }
    catch {
      /* 线程池失败（含密钥不匹配）→ 用同步实现复算一次，得到与旧路径一致的错误语义
       * （PrivHubKeyMismatchError 等）；若同步也失败，抛出同步的规范化错误。 */
      const data = this.decrypt(bytes, k)
      return { data, md5: hash ? this.md5(data) : undefined }
    }
  }

  /** 线程池 MD5（批量路径明文形态分支用）。失败/关闭时回落同步 md5。 */
  async md5Pooled(bytes: Buffer): Promise<string> {
    const pool = getCryptoWorkerPool()
    if (!pool.enabled) return this.md5(bytes)
    try { const r = await pool.md5(bytes); return r.md5 ?? this.md5(bytes) }
    catch { return this.md5(bytes) }
  }

  /**
   * 线程池 SHA-256（内容哈希建表用，蓝图 3-D §3.1）。
   * 批量算存量文件哈希时主线程不被同步 createHash 按住；失败/关闭时回落同步。
   */
  async sha256Pooled(bytes: Buffer): Promise<string> {
    const pool = getCryptoWorkerPool()
    if (!pool.enabled) return this.sha256(bytes)
    try { const r = await pool.sha256(bytes); return r.sha256 ?? this.sha256(bytes) }
    catch { return this.sha256(bytes) }
  }

  /** SHA-256（hex）—— 内容哈希（查重口径）。 */
  sha256(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex')
  }

  /** 线程池诊断（不含密钥）。 */
  workerPoolInfo(): { enabled: boolean; capacity: number; pending: number } {
    const pool = getCryptoWorkerPool()
    return { enabled: pool.enabled, capacity: pool.capacity, pending: pool.pending }
  }

  /** MD5（hex）—— 供 J1 写入原子链的双保险校验。 */
  md5(bytes: Buffer): string {
    return createHash('md5').update(bytes).digest('hex')
  }

  /** 只读探测密文（不整读）。 */
  isEncrypted(bytes: Buffer): boolean { return isCipherHead(bytes) }

  /* ================= 全局密钥（与 storage 同一把） ================= */

  /** 加载/生成全局密钥；env PRIVHUB_SECRET 优先，否则 secret.key（原子创建+单飞，与 storage 旧实现同口径）。 */
  async ensureKey(): Promise<Buffer> {
    if (this.key) return this.key
    if (!this.keyPromise) {
      this.keyPromise = this.doEnsureKey().catch((e) => { this.keyPromise = null; throw e })
    }
    return this.keyPromise
  }

  private async doEnsureKey(): Promise<Buffer> {
    const env = process.env.PRIVHUB_SECRET
    if (env && env.trim() !== '') {
      this.key = createHash('sha256').update(env.trim(), 'utf8').digest()
      return this.key
    }
    await mkdir(dirname(this.keyFile), { recursive: true })
    /* 【数据生死线 · REQ-2】密钥缺失时，先确认这里是不是「已经有密文」。
     *
     * 此前本插件（I6，L3 自动装配）**没有** storage 的那道守卫，无条件
     * `writeFile(...,'wx')` 生成新密钥；两把 key 文件同路径，crypto 先写成功，
     * 于是「storage 拒绝启动」变成了「日志拒绝、但 secret.key 已被换成新密钥」
     * —— 旧密文从此永久不可解（不可逆）。这里补上与 storage 完全一致的守卫：
     *   有密文 + 没密钥 ⇒ 拒绝生成新密钥并明确报错；
     *   确认没有任何密文才允许初始化。显式覆盖：PRIVHUB_ALLOW_NEW_KEY=1。 */
    if (!existsSync(this.keyFile)) {
      const override = ['1', 'true', 'yes'].includes((process.env.PRIVHUB_ALLOW_NEW_KEY || '').toLowerCase())
      if (!override) {
        const found = (await findCiphertextFile(join(dataRootDir, 'data'), 2000))
          ?? (dataFilesDir !== join(dataRootDir, 'data') ? await findCiphertextFile(dataFilesDir, 500) : null)
        if (found) {
          throw new Error(
            '[crypto] 检测到已有加密数据，但找不到对应密钥，拒绝自动生成新密钥。\n'
            + '  密文样本：' + found + '\n'
            + '  期望密钥：' + this.keyFile + '（系统数据根的 data/secret.key）\n'
            + '新密钥无法解开旧密文，一旦写入会让数据永久不可恢复。请：\n'
            + '  1) 把原部署的 data/secret.key 放回上面的位置；或\n'
            + '  2) 设置环境变量 PRIVHUB_SECRET（内容与原密钥一致）；或\n'
            + '  3) 用 PRIVHUB_DATA_ROOT 指向原系统数据根。\n'
            + '确认这是一个没有任何密文的全新库、仍要初始化时，设置 PRIVHUB_ALLOW_NEW_KEY=1。',
          )
        }
      }
    }
    let created = false
    try {
      await writeFile(this.keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' })
      created = true
    } catch (e) {
      if ((e as { code?: string }).code !== 'EEXIST') throw e
    }
    if (created) console.warn('[crypto] 已初始化全局密钥：' + this.keyFile + ' —— 请随数据一起备份')
    for (let attempt = 0; attempt < 10; attempt++) {
      const buf = await readFile(this.keyFile)
      if (buf.length === 32) { this.key = buf; return buf }
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)))
    }
    throw new Error('I6: 全局密钥文件长度必须为 32 字节：' + this.keyFile)
  }

  /* ================= 项目级密钥管理（P0-3） ================= */

  private async loadRing(): Promise<KeyRing> {
    if (this.ring) return this.ring
    if (!this.ringPromise) {
      this.ringPromise = this.doLoadRing().catch((e) => { this.ringPromise = null; throw e })
    }
    return this.ringPromise
  }

  private async doLoadRing(): Promise<KeyRing> {
    if (!existsSync(this.projectKeyFile)) { this.ring = { version: 1, keys: {} }; return this.ring }
    const raw = await readFile(this.projectKeyFile)
    try {
      const plain = this.decrypt(raw) // 密钥环用全局密钥包裹；密文格式即 PHENC1
      const parsed = JSON.parse(plain.toString('utf8')) as KeyRing
      if (!parsed || typeof parsed !== 'object' || !parsed.keys || typeof parsed.keys !== 'object') throw new Error('格式非法')
      this.ring = { version: 1, keys: { ...parsed.keys } }
      return this.ring
    } catch (e) {
      throw new Error('I6: 项目密钥环读取失败（不覆盖，防止丢密钥）：' + msgOf(e))
    }
  }

  private async saveRing(ring: KeyRing): Promise<void> {
    await this.ensureKey()
    const buf = this.encrypt(Buffer.from(JSON.stringify(ring, null, 2), 'utf8'))
    await mkdir(dirname(this.projectKeyFile), { recursive: true })
    const tmp = `${this.projectKeyFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, buf, { mode: 0o600 })
    const { rename } = await import('node:fs/promises')
    await rename(tmp, this.projectKeyFile)
    this.ring = ring
  }

  /** 解析项目的有效密钥：有项目级密钥用它，否则回退全局（老项目沿用 secret.key）。 */
  async keyFor(project: string): Promise<Buffer> {
    const ring = await this.loadRing()
    const b64 = ring.keys[String(project ?? '')]
    if (b64) return normalizeKey(Buffer.from(b64, 'base64'))
    return this.ensureKey()
  }

  /** 项目是否已有独立密钥。 */
  async hasProjectKey(project: string): Promise<boolean> {
    const ring = await this.loadRing()
    return typeof ring.keys[String(project ?? '')] === 'string'
  }

  /** 项目创建时由系统生成随机密钥（幂等：已有则原样返回）。 */
  async generateProjectKey(project: string): Promise<{ project: string; created: boolean }> {
    const p = String(project ?? '').trim()
    if (p === '') throw new Error('I6: 项目名不能为空')
    const ring = await this.loadRing()
    if (ring.keys[p]) return { project: p, created: false }
    ring.keys[p] = randomBytes(32).toString('base64')
    await this.saveRing(ring)
    return { project: p, created: true }
  }

  /** 导出项目密钥（base64）—— 只供 sys_admin/project_admin，路由层做角色校验。 */
  async exportProjectKey(project: string): Promise<string> {
    const ring = await this.loadRing()
    const b64 = ring.keys[String(project ?? '')]
    if (!b64) throw new Error('I6: 项目 ' + project + ' 没有独立密钥（沿用全局密钥，无需导出）')
    return b64
  }

  /**
   * 重置项目密钥（高风险，sys_admin 专属，二次确认）。
   *
   * 重置必须先解密全部已有密文再用新密钥加密，否则旧密文永久不可读。这里要求调用方
   * 提供 `reencrypt(oldKey, newKey) → 处理条数` 回调（由编排层逐文件执行），并校验
   * `confirm === true` 且 `confirmToken === 项目名`（两道确认）；任一不满足直接拒绝，
   * 不换密钥。成功后过 I4 jobAtom 记账（有 jobId 时）或 ledger.entry 记账。
   */
  async resetProjectKey(
    project: string,
    confirm: boolean,
    confirmToken: string,
    reencrypt: (oldKey: Buffer, newKey: Buffer) => Promise<number>,
    opts: { actor?: string; jobId?: string } = {},
  ): Promise<{ project: string; reencrypted: number; at: number }> {
    const p = String(project ?? '').trim()
    if (p === '') throw new Error('I6: 项目名不能为空')
    if (confirm !== true || confirmToken !== p) {
      throw new Error('I6: 重置项目密钥需要二次确认（confirm=true 且 confirmToken=项目名）')
    }
    if (typeof reencrypt !== 'function') {
      throw new Error('I6: 重置前必须提供 reencrypt 回调，先把全部已有密文解密再用新密钥加密')
    }
    const ring = await this.loadRing()
    const oldKey = ring.keys[p] ? normalizeKey(Buffer.from(ring.keys[p], 'base64')) : await this.ensureKey()
    const newKey = randomBytes(32)
    const reencrypted = await reencrypt(oldKey, newKey)
    ring.keys[p] = newKey.toString('base64')
    await this.saveRing(ring)
    const at = Date.now()
    const detail = JSON.stringify({ project: p, reencrypted, at })
    await this.ledgerWrite(opts, 'crypto:project-key-reset', p, detail)
    console.warn('[crypto] 项目密钥已重置：' + p + '（重加密 ' + reencrypted + ' 项，请确认全部旧密文已覆盖）')
    return { project: p, reencrypted, at }
  }

  /** I4 记账：有 jobId 走 jobAtom，否则走 ledger.entry；拿不到账本服务时记 console（不阻断）。 */
  async ledgerWrite(
    opts: { actor?: string; jobId?: string },
    action: string,
    target: string,
    detail: string,
  ): Promise<void> {
    try {
      const ledger = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('ledger', false) as {
          jobAtom?: (id: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail' }) => Promise<unknown>
          entry?: (e: { actor?: string; action: string; target?: string; detail?: string }) => Promise<unknown>
        } | undefined
      if (opts.jobId && ledger?.jobAtom) {
        await ledger.jobAtom(opts.jobId, { action, target, detail, status: 'ok' })
      } else if (ledger?.entry) {
        await ledger.entry({ actor: opts.actor ?? 'system', action, target, detail })
      } else {
        console.warn('[crypto] I4 账本不可用，记账仅留 console：' + action + ' ' + target)
      }
    } catch (e) {
      console.warn('[crypto] I4 记账失败（不阻断主流程）：' + msgOf(e))
    }
  }

  /** 密钥诊断（不含密钥本身）。 */
  keyInfo(): { globalSource: 'env' | 'file'; globalFile: string; projectKeys: number } {
    return {
      globalSource: (process.env.PRIVHUB_SECRET || '').trim() !== '' ? 'env' : 'file',
      globalFile: this.keyFile,
      projectKeys: Object.keys(this.ring?.keys ?? {}).length,
    }
  }
}

/* ================= 路由（sys_admin / project_admin） ================= */

/** privhub core 最小形状（reflect 非严格取，零相对 import）。 */
interface CoreLike {
  route: (path: string, handler: (req: unknown, res: unknown) => unknown, label?: string) => void
  requireUser: (req: unknown, res: unknown) => { role?: string; username?: string } | null
}
function json(res: unknown, code: number, body: unknown): void {
  const r = res as { statusCode?: number; setHeader?: (k: string, v: string) => void; end?: (s: string) => void }
  if (r.statusCode !== undefined) r.statusCode = code
  r.setHeader?.('Content-Type', 'application/json; charset=utf-8')
  r.end?.(JSON.stringify(body))
}
async function readJsonBody(req: unknown): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const c of req as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)))
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

export function registerRoutes(ctx: Context, svc: CryptoService): void {
  const core = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
    .reflect?.get?.('privhub', false) as CoreLike | null
  if (!core || typeof core.route !== 'function') {
    console.warn('[crypto] 未能拿到 privhub 实例，I6 管理路由延后（不影响加解密原子 API）')
    return
  }
  const route = core.route.bind(core)

  /** 生成项目密钥（项目创建时系统生成；sys_admin/project_admin 可手动补生成）。 */
  route('/privhub/api/crypto/project-key/generate', async (req: any, res: any) => {
    const u = core.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'project_admin')) return json(res, 403, { ok: false, error: '仅项目管理员或系统管理员可生成项目密钥' })
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}))
    const project = String(body.project ?? '').trim()
    if (project === '') return json(res, 400, { ok: false, error: '缺少 project' })
    try {
      const out = await svc.generateProjectKey(project)
      await svc.ledgerWrite({ actor: u.username }, 'crypto:project-key-generated', project, JSON.stringify(out))
      json(res, 200, { ok: true, ...out })
    } catch (e) { json(res, 500, { ok: false, error: msgOf(e) }) }
  }, 'crypto-project-key-generate')

  /** 导出项目密钥（sys_admin / project_admin）。 */
  route('/privhub/api/crypto/project-key/export', async (req: any, res: any) => {
    const u = core.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'project_admin')) return json(res, 403, { ok: false, error: '仅项目管理员或系统管理员可导出项目密钥' })
    const url = new URL(String(req.url ?? ''), 'http://x')
    const project = String(url.searchParams.get('project') ?? '').trim()
    if (project === '') return json(res, 400, { ok: false, error: '缺少 project' })
    try {
      const key = await svc.exportProjectKey(project)
      await svc.ledgerWrite({ actor: u.username }, 'crypto:project-key-exported', project, '密钥已导出')
      json(res, 200, { ok: true, project, key })
    } catch (e) { json(res, 500, { ok: false, error: msgOf(e) }) }
  }, 'crypto-project-key-export')

  /** 重置项目密钥（仅 sys_admin，二次确认 + 全量重加密回调由编排层提供）。 */
  route('/privhub/api/crypto/project-key/reset', async (req: any, res: any) => {
    const u = core.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'sys_admin')) return json(res, 403, { ok: false, error: '仅系统管理员可重置项目密钥' })
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}))
    const project = String(body.project ?? '').trim()
    const confirm = body.confirm === true
    const confirmToken = String(body.confirmToken ?? '')
    if (project === '') return json(res, 400, { ok: false, error: '缺少 project' })
    /* 重置是全量重加密的高风险操作：本路由不提供 reencrypt 回调（服务无法枚举全部密文），
     * 明确拒绝并要求走编排层（G7 就地换形态）传入回调，避免「换了密钥但旧密文没转」的毁库。 */
    return json(res, 501, {
      ok: false,
      error: '项目密钥重置需先解密全部已有密文再用新密钥加密：请通过 CryptoService.resetProjectKey(project, confirm, confirmToken, reencrypt) 由编排层提供 reencrypt 回调执行；HTTP 入口不接受无重加密计划的裸重置。',
      confirmReceived: confirm,
      confirmTokenReceived: confirmToken !== '',
    })
  }, 'crypto-project-key-reset')

  /** 密钥诊断（不含密钥明文）。 */
  route('/privhub/api/crypto/key-info', async (req: any, res: any) => {
    const u = core.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'project_admin')) return json(res, 403, { ok: false, error: '仅管理员可查看密钥诊断' })
    json(res, 200, { ok: true, ...svc.keyInfo() })
  }, 'crypto-key-info')
}

export const name = 'privhub-svc-crypto'
export function apply(ctx: Context, config: Config): void {
  const svc = new CryptoService(ctx, config ?? { keyFile: '', projectKeyFile: '' })
  ;(ctx as unknown as Record<string, unknown>).crypto = svc
  void svc.ensureKey().catch((e) => console.error('[crypto] 全局密钥初始化失败: ' + msgOf(e)))
  /* 管理路由延后到 privhub 就绪（L3 发现晚于 core 挂载，reflect 可能暂时取不到）。
   * 不阻塞：加解密原子 API 不依赖路由。 */
  const registerDeferred = (tries = 600): void => {
    const ph = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
      .reflect?.get?.('privhub', false) as { route?: unknown } | null
    if (ph && typeof ph.route === 'function') { registerRoutes(ctx, svc); return }
    if (tries <= 0) { console.warn('[crypto] 等待 privhub 超时，I6 管理路由未注册'); return }
    setTimeout(() => registerDeferred(tries - 1), 100).unref?.()
  }
  void registerDeferred()
  /* 优雅停机：进程退出时关闭线程池（幂等；池懒建，未用时无副作用）。 */
  try { ctx.effect(() => () => { void closeCryptoWorkerPool() }) } catch { /* 精简装配无 effect：退出钩子仍在池内 */ }
  console.log('[crypto] I6 加解密机就绪（PHENC1 原子 API + 项目级密钥管理）')
}
