/**
 * 私域枢纽能力 Service：静态加密存储（privhub-svc-storage，S7）
 *
 * 目标：data-files 用户文件与 data/ 系统数据在宿主机上不可直接读取。
 * 以 cordis Service 形式暴露 `ctx.storage`：
 *   - readText / writeText：透明加解密文本（自动识别密文/明文头，平滑兼容迁移期）
 *   - readBuffer / writeBuffer：Buffer 读写
 *   - createReadStream / createWriteStream：流式（上传大文件）
 *   - readJsonEnc / writeJsonEnc：系统 JSON 加密读写（配合调用方内存常驻）
 *   - isEncrypted / encryptBuffer / decryptBuffer / auditAppend / auditReadAll
 *   - migrateTree：明文 → 密文迁移（脚本用，可逆）
 *
 * 加密格式（AES-256-GCM，Node 内置 crypto，零新依赖）：
 *   文件头 36 字节 = magic[8]("PHENC1\0" + ver=1) + iv[12] + 预留[0]
 *   密文 = GCM(明文)，认证 tag 16 字节由 cipher 流自动附加在密文末尾
 *   （Node GCM 流式模式下 tag 作为末块；解密流自动消费末块校验）
 *   无 magic 头的文件视为明文直接透传（兼容未加密旧数据）
 *
 * 密钥管理：
 *   - 优先环境变量 PRIVHUB_SECRET（任意字符串 → sha256 派生 32 字节）
 *   - 缺省 data/secret.key（32 字节随机，首次启动生成）
 *   - 密钥文件必须随数据一起备份（丢失 = 密文不可恢复）
 *
 * @module privhub-svc-storage
 */

import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, rename, readdir, stat, rm, open } from 'node:fs/promises'
import { createReadStream as fsCreateReadStream, createWriteStream as fsCreateWriteStream, existsSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import type { Writable } from 'node:stream'
import { join, dirname, relative, basename, resolve, sep } from 'node:path'
import { Transform, Readable } from 'node:stream'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
/* ── 2026-11-27 批次2 J1/I6：PHENC1 加解密委托 I6（privhub-svc-crypto）──
 * I6 服务由 L3 自动发现、挂载晚于 storage，运行时经 ctx.reflect 可选探测，
 * 探测不到时用本文件等价内置算法（下方 fallback 分支）——格式逐字节一致，
 * 「不装 crypto 插件」的老部署照常工作。接口就地声明，不新增相对 import。 */
interface CryptoServiceLike {
  encrypt: (bytes: Buffer, key?: Buffer | string) => Buffer
  decrypt: (bytes: Buffer, key?: Buffer | string) => Buffer
  md5?: (bytes: Buffer) => string
  /** issue #7：线程池版（批量路径用）。返回 { data, md5? }。 */
  encryptPooled?: (bytes: Buffer, key?: Buffer | string, hash?: boolean) => Promise<{ data: Buffer; md5?: string }>
  decryptPooled?: (bytes: Buffer, key?: Buffer | string, hash?: boolean) => Promise<{ data: Buffer; md5?: string }>
  /** issue #7：线程池 MD5（批量路径用）。 */
  md5Pooled?: (bytes: Buffer) => Promise<string>
}
/* ── 2026-11-24 C 项家族合并：存储运维三兄弟（volumes / storeinfo / storeops）并入本插件 ──
 * 各自仍是独立的 Service 类（不与 StorageService 混体），由本插件的 apply 统一装配；
 * ctx.volumes / ctx.storeinfo / ctx.storeops 三个服务名与原状完全一致，消费方无感知。
 * 详见 apply 内的合并注释。 */
import { VolumeService } from './volumes/index'
import { registerVolumeRoutes } from './volumes/routes'
import { StoreInfoService, registerRoutes as registerStoreinfoRoutes } from './storeinfo/index'
import { StoreOpsService, registerRoutes as registerStoreopsRoutes } from './storeops/index'
/* bp-data §8.3：读源侧与 P-RESOLVE 共用同一套老库跨卷根候选，避免两套实现漂移。 */
import { legacyCrossRootPaths } from './storeops/resolve'

/** 密文文件头：magic 8 字节（"PHENC1\0" + 版本 1）+ IV 12 字节 = 20 字节；tag 在密文末尾（16 字节）。 */
const MAGIC = Buffer.from([0x50, 0x48, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x01]) // "PHENC1\0\x01"
const HEADER_LEN = MAGIC.length + 12 // 20

/** 把一个可读流收成 Buffer（`readRange` 的明文分支用；`readOleStream` 在 office 那边是同一件事）。 */
function collectStream(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (c) => chunks.push(c as Buffer))
    stream.on('error', reject)
    stream.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

export interface Config {
  /** 总开关；false = 明文直通（读自动识别密文仍可解） */
  enabled: boolean
  /**
   * 2026-12-10 全明文总开关：**默认关**（本版不打开，可随时翻回）。
   * 打开时所有写路径（用户文件 / 系统 JSON / 审计块）一律明文落盘；
   * 读路径一行不改遇 PHENC1/PHAUD1 头照常解密，保证存量密文与回滚可读。
   * env `PRIVHUB_PLAIN_ALL=1` 显式打开，跟随 plainFileLib 的 env 覆盖约定。
   */
  plainAll: boolean
  /** 密钥文件路径；空 = data/secret.key */
  keyFile: string
  /** 审计记录加密块 magic（区别于文件头） */
  auditMagic: string
  /**
   * **文件库**（`PRIVHUB_DATA_FILES`）下的用户文件是否以明文落盘。
   *
   * 这是「按路径」的开关，不是全局开关 —— `enabled:false` 会把系统 JSON
   * （users / sessions / ACL）和审计块一起变明文，那是安全事故；这里只让
   * 用户文件库明文（扁平池要能被 nginx 直读，见 v6 §3.4）。
   *
   * **默认 true**（v6 定稿）：本次改造的目标就是「文件库明文 + nginx 直读」。
   * 文件库密文时 nginx 无法按 ID 直读，每个字节都要过 Node 解密转发，
   * 读写分离就失去意义。系统 JSON 与审计块**仍然加密**，那条边界没变。
   *
   * 想退回全加密的部署可显式设 `plainFileLib: false` 或 `PRIVHUB_PLAIN_FILELIB=0`。
   */
  plainFileLib: boolean
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  plainAll: z.boolean().default(false),
  keyFile: z.string().default(''),
  auditMagic: z.string().default('PHAUD1\0'),
  plainFileLib: z.boolean().default(true),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    storage: StorageService
    /* 注意：不在此声明 `store` —— privhub-git-backup 已声明 `store?: StoreLike`
     * （可选、不同类型），重复声明会 TS2717。J1 服务通过 ctx.reflect.get('store', false)
     * 供调用方取用；attachJ1Store 挂的是运行时实例。 */
  }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
/** 文件库根：可与系统数据根分开（GitHub issue #2 / REQ-1）。 */
const dataFilesDir = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')
/** 密钥默认归属「系统数据根」；PRIVHUB_SECRET_KEY_FILE 可显式指定。 */
const defaultKeyFile = process.env.PRIVHUB_SECRET_KEY_FILE?.trim() || join(dataRootDir, 'data', 'secret.key')

/** 是否是 PrivHub 密文头（PHENC1 文件头 / PHAUD1 审计块）。 */
function isCipherHead(head: Buffer): boolean {
  if (head.length >= MAGIC.length && head.subarray(0, MAGIC.length).equals(MAGIC)) return true
  // PHAUD1 后补 NUL/长度字段；只认 6 字节 ASCII 标记即可
  return head.length >= 6 && head.subarray(0, 6).toString('latin1') === 'PHAUD1'
}

/**
 * 在目录树里找第一个密文文件（有界：最多看 maxFiles 个文件，符号链接一律跳过）。
 *
 * 用途只有一个：**在密钥缺失时判断「这里是不是已经有密文」**。找到了就拒绝
 * 自动生成新密钥——否则新密钥解不开旧数据，而且是不可逆的（GitHub issue #2 / REQ-2）。
 * 真正的大库（72GB）不可能全扫；系统数据根（data/）文件少且关键，通常几百个文件内
 * 就能命中 users.json / audit；库根只作补充抽样。
 */
async function findCiphertextFile(root: string, maxFiles = 500): Promise<string | null> {
  let seen = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue // 与 listFiles 一致：防止经由 junction/symlink 跑出数据根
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
        } finally {
          await fh.close()
        }
      } catch {
        /* 单个文件读不了不影响判断：继续看下一个 */
      }
    }
  }
  return null
}

/** 一个仍以明文落盘的系统数据文件（或迁移备份 / 临时残留，缺陷 3.1） */
export interface PlaintextFile {
  /** 绝对路径 */
  file: string
  bytes: number
  /** 文件名归类：json=系统数据；bak=迁移明文备份；tmp=临时残留。旧调用方可不读这个字段。 */
  kind?: 'json' | 'bak' | 'tmp'
}

/** 单文件迁移结果。「拒绝」是一种结果，不是沉默 —— 调用方必须能看出哪些没动、以及为什么。 */
export interface FileMigrateResult {
  file: string
  status: 'migrated' | 'already-encrypted' | 'refused' | 'failed'
  reason?: string
  /** 迁移前明文的备份路径（迁移成功或失败都可能留有备份） */
  backup?: string
}

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 迁移备份用的时间戳（文件名安全：无冒号、无空格）。 */
function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
}

export class StorageService extends Service {
  private key: Buffer | null = null
  /** 密钥来源：env / file / generated（诊断与自检用）。 */
  private keyOrigin: 'env' | 'file' | 'generated' | 'unknown' = 'unknown'
  /** 密钥加载单飞 Promise（并发首触发只执行一次，避免并发写同一密钥文件）。 */
  private keyPromise: Promise<Buffer> | null = null
  private readonly enabled: boolean
  /** 全明文总开关（默认关；env PRIVHUB_PLAIN_ALL 覆盖；管理控制台可显式切换）。 */
  private plainAll: boolean
  /** env 是否显式指定；指定时以 env 为准，管理控制台不得覆盖。 */
  private readonly plainAllEnvOverride: boolean
  private readonly keyFile: string
  private readonly auditMagic: Buffer
  /** 文件库根（明文前缀的基准目录；绝对路径，无尾分隔符）。 */
  private readonly plainRoot: string
  /** 是否允许文件库明文落盘（Config.plainFileLib 或 env PRIVHUB_PLAIN_FILELIB）。 */
  private readonly plainFileLib: boolean

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'storage')
    this.enabled = config.enabled
    /* env 覆盖与 plainFileLib 同口径：1/true/yes 打开，0/false/no 关闭，不设听 Config（默认关）。 */
    const plainAllEnv = (process.env.PRIVHUB_PLAIN_ALL || '').toLowerCase()
    this.plainAllEnvOverride = ['1', 'true', 'yes'].includes(plainAllEnv)
      || ['0', 'false', 'no'].includes(plainAllEnv)
    this.plainAll = ['1', 'true', 'yes'].includes(plainAllEnv) ? true
      : ['0', 'false', 'no'].includes(plainAllEnv) ? false
        : config.plainAll === true
    this.keyFile = config.keyFile.trim() === '' ? defaultKeyFile : config.keyFile
    // 审计块 magic 固定 8 字节（不足补 NUL，与文件头对齐）
    this.auditMagic = Buffer.from((config.auditMagic || 'PHAUD1\0').padEnd(8, '\0'), 'utf8')
    this.plainRoot = resolve(dataFilesDir)
    /* env 作为覆盖开关：`PRIVHUB_PLAIN_FILELIB=0` 显式关掉明文库（退回全加密），
     * `=1` 强制打开。不设则听 Config —— 默认已是 true（见 Config 注释）。 */
    const envRaw = (process.env.PRIVHUB_PLAIN_FILELIB || '').toLowerCase()
    const envFlag = ['1', 'true', 'yes'].includes(envRaw)
    const envOff = ['0', 'false', 'no'].includes(envRaw)
    this.plainFileLib = envOff ? false : (config.plainFileLib === true || envFlag)
    if (this.plainFileLib) {
      console.warn('[storage] 文件库明文模式已开启：' + this.plainRoot
        + ' 下的用户文件**不再加密**（系统 JSON 与审计块仍加密）。确认这是预期配置。')
    }
  }

  /** 文件库是否明文落盘（诊断与测试断言用）。 */
  get fileLibPlain(): boolean { return this.plainFileLib }

  /** 全明文总开关是否生效（svc-audit/admin/settings 读取；默认关）。 */
  get plaintextAll(): boolean { return this.plainAll }

  /** env 是否显式锁定了总开关（锁定时管理控制台不可覆盖）。 */
  get plainAllLockedByEnv(): boolean { return this.plainAllEnvOverride }

  /** 管理控制台显式切换总开关：返回是否生效（env 覆盖时拒绝）。 */
  setPlainAll(value: boolean): boolean {
    if (this.plainAllEnvOverride) return false
    this.plainAll = value === true
    return true
  }

  /** 从系统数据根的 settings.json 回读总开关（蓝绿两槽共享同一数据根）。 */
  async syncPlainAllFromSettings(): Promise<void> {
    if (this.plainAllEnvOverride) return
    try {
      const text = await this.readText(join(dataRootDir, 'data', 'settings.json'))
      const parsed = JSON.parse(text) as { plainAll?: unknown }
      if (typeof parsed.plainAll === 'boolean') this.plainAll = parsed.plainAll
    } catch {
      /* 首次启动 settings.json 尚不存在或不可读：保持默认关，不猜测。 */
    }
  }

  /**
   * 该绝对路径是否落在「文件库明文前缀」内 —— 决定「要不要为它加密」。
   *
   * 三条边界（都来自踩过的坑）：
   *   ① **必须带分隔符比较**：`resolve()` 后 `startsWith(root)` 会把
   *      `data-files-old/` 这类同前缀兄弟目录误判为「在 data-files 里」；
   *   ② 文件库根若嵌套在系统数据根之下（默认布局 `data-files/` 就在
   *      `PRIVHUB_DATA_ROOT` 里），也不能顺手把 `data/` 变明文 ——
   *      这里用「正向包含」而不是「反向排除」，故 `data/users.json` 天然不命中；
   *   ③ `resolve()` 会消掉 `..`，避免 `../data-files/../../data/users.json` 绕过。
   */
  isPlainPath(file: string): boolean {
    if (!this.plainFileLib) return false
    const abs = resolve(file)
    const root = this.plainRoot
    if (abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep)) return true
    /* 多卷（2026-11-15）：文件库根之外，**额外的存储卷**也属于「用户文件」。
     * 卷的根目录（如 G:\privhub-files）不在 plainRoot 前缀内，若不认它，
     * 同一个逻辑库里就会出现「默认卷明文、扩展卷密文」的分裂 —— 前端看不出，
     * 但运维排查/备份/迁移时会误判（实测：库根 189 个明文，卷里 26 个密文）。
     * 卷服务通过 reflect 可选获取：单卷部署拿不到就走原判断，不引入硬依赖。 */
    try {
      const c = this as unknown as { ctx?: { reflect?: { get?: (k: string, d?: unknown) => unknown } } }
      const vols = c.ctx?.reflect?.get?.('volumes', false) as
        { roots?: () => string[] } | null | undefined
      if (vols && typeof vols.roots === 'function') {
        for (const r of vols.roots()) {
          if (typeof r !== 'string' || r === '') continue
          const vr = resolve(r)
          if (abs === vr || abs.startsWith(vr.endsWith(sep) ? vr : vr + sep)) return true
        }
      }
    } catch { /* 卷服务异常 → 按默认库根判断（安全方向：加密） */ }
    return false
  }

  /** 是否启用加密（读路径不受影响：自动识别密文头）。 */
  get active(): boolean { return this.enabled }

  /** 密钥诊断信息（自检 / verify-store 用；不含密钥本身）。 */
  get keyInfo(): { source: 'env' | 'file' | 'generated' | 'unknown'; file: string; env: boolean } {
    return { source: this.keyOrigin, file: this.keyFile, env: (process.env.PRIVHUB_SECRET || '').trim() !== '' }
  }

  /** 只读探测：目录树里是否存在既有密文（密钥守卫与体检脚本复用）。 */
  findCiphertextFile(root: string, maxFiles = 500): Promise<string | null> {
    return findCiphertextFile(root, maxFiles)
  }

  /**
   * I6（privhub-svc-crypto）可选探测：L3 自动发现的 crypto 插件挂载晚于 storage，
   * 这里每次按需 reflect.get('crypto', false)——拿不到就返回 null 走本文件等价 fallback。
   * 用 reflect 而非 inject：①避免把 storage 的 apply 推迟；②crypto 可独立装卸。
   */
  private cryptoService(): CryptoServiceLike | null {
    try {
      const c = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('crypto', false) as CryptoServiceLike | undefined
      return c && typeof c.encrypt === 'function' && typeof c.decrypt === 'function' ? c : null
    } catch { return null }
  }

  /**
   * 加载/生成密钥。env PRIVHUB_SECRET 优先；否则 secret.key 文件。
   *
   * 并发安全（首次部署的关键路径）：
   * 启动时多个插件会同时触发 storage 操作（core 载入 users、audit 落盘、
   * agent 载入配额……），它们并发调用本方法。原先的实现是
   * 「existsSync 不存在 → writeFile → readFile」三步，虽然 Node 是单线程，
   * 但每个 await 都是让出点：A 与 B 可能都判定"文件不存在"，随后【并发写同一文件】，
   * 一方的 writeFile 会 truncate 掉另一方正在写入的内容，导致读到不足 32 字节
   * 而抛「密钥文件长度必须为 32 字节」→ **全新部署偶发启动失败**（实测可复现）。
   *
   * 三重防护：
   *  1. 单飞 Promise —— 进程内并发只执行一次生成/读取；
   *  2. `flag: 'wx'`（O_CREAT|O_EXCL）—— 跨进程也只有一方能创建成功，
   *     失败方视为"别人已创建"，转而读取；
   *  3. 长度校验 + 短暂重试 —— 容忍其它进程写入尚未落完的瞬时状态。
   */
  async ensureKey(): Promise<Buffer> {
    if (this.key) return this.key
    if (!this.keyPromise) {
      this.keyPromise = this.doEnsureKey().catch((e) => {
        this.keyPromise = null // 失败后可重试，不留下永久失败的缓存
        throw e
      })
    }
    return this.keyPromise
  }

  private async doEnsureKey(): Promise<Buffer> {
    const env = process.env.PRIVHUB_SECRET
    if (env && env.trim() !== '') {
      this.key = createHash('sha256').update(env.trim(), 'utf8').digest()
      this.keyOrigin = 'env'
      return this.key
    }
    await mkdir(dirname(this.keyFile), { recursive: true })

    /* 【数据生死线】密钥缺失时，先确认这里是不是「已经有密文」（GitHub issue #2 / REQ-2）。
     *
     * 旧行为：secret.key 不存在就直接随机造一把。把系统数据根 / 库根指错（或从备份
     * 恢复时漏了 secret.key）时，这会**悄悄**产出一把新密钥：旧密文从此永久解不开，
     * 而服务看起来一切正常——比「看不见库」更不可逆。
     *
     * 规则：有密文 + 没密钥 ⇒ 拒绝启动并说清该把哪份 secret.key 放回来；
     * 只有确认没有任何密文时才允许初始化新密钥。显式覆盖：PRIVHUB_ALLOW_NEW_KEY=1。
     */
    if (!existsSync(this.keyFile)) {
      const override = ['1', 'true', 'yes'].includes((process.env.PRIVHUB_ALLOW_NEW_KEY || '').toLowerCase())
      if (!override) {
        const found = (await findCiphertextFile(join(dataRootDir, 'data'), 2000))
          ?? (dataFilesDir !== join(dataRootDir, 'data') ? await findCiphertextFile(dataFilesDir, 500) : null)
        if (found) {
          throw new Error(
            '检测到已有加密数据，但找不到对应密钥，拒绝自动生成新密钥。\n'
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
      // 原子创建：仅当文件不存在时成功，避免并发写互相截断
      await writeFile(this.keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' })
      created = true
    } catch (e) {
      if ((e as { code?: string }).code !== 'EEXIST') throw e
      // 已存在（可能是并发方刚创建）：继续走读取
    }
    this.keyOrigin = created ? 'generated' : 'file'
    if (created) {
      /* 新密钥是重大事件：日志必须留痕（备份 secret.key 是使用端的硬要求）。 */
      console.warn('[storage] 已初始化新密钥：' + this.keyFile
        + ' —— 请立即随数据一起备份；丢失该文件 = 现有密文永久不可恢复。')
    }
    let lastLen = -1
    for (let attempt = 0; attempt < 10; attempt++) {
      const buf = await readFile(this.keyFile)
      if (buf.length === 32) { this.key = buf; return buf }
      lastLen = buf.length
      // 极短退避：等待创建方写完（正常情况下一轮即成功）
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)))
    }
    throw new Error(
      `密钥文件长度必须为 32 字节（当前 ${lastLen}）。文件：${this.keyFile}。`
      + '若该文件来自备份或迁移，请确认未被截断；hex 形式的 64 位密钥请先转为二进制。',
    )
  }

  /**
   * 加密 Buffer → 带头的密文 Buffer。
   *
   * `file` 传了就按路径判断是否该明文（文件库明文模式）；不传 = 一律加密。
   * 为什么参数是**可选**的：`encryptBuffer` 原先只拿内容、不拿目标路径，
   * 改成必填会波及所有调用方；而不传时退回「加密」是安全方向的默认。
   */
  async encryptBuffer(plain: Buffer, file?: string): Promise<Buffer> {
    if (!this.enabled || this.plainAll) return plain
    if (file !== undefined && this.isPlainPath(file)) return plain
    const key = await this.ensureKey()
    /* I6 委托：PHENC1 格式/算法归 ctx.crypto，storage 只保留「是否加密」的路径策略。
     * 传入同一把全局密钥 → 输出与下方 fallback 逐字节一致；crypto 未挂载时 fallback 接管。 */
    const crypto = this.cryptoService()
    if (crypto) return crypto.encrypt(plain, key)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([MAGIC, iv, body, tag])
  }

  /** 解密 Buffer（自动识别密文头；明文直接透传）。 */
  async decryptBuffer(data: Buffer): Promise<Buffer> {
    if (data.length >= HEADER_LEN && data.subarray(0, MAGIC.length).equals(MAGIC)) {
      const key = await this.ensureKey()
      const crypto = this.cryptoService()
      if (crypto) {
        try { return crypto.decrypt(data, key) } catch (e) { throw this.explainKeyMismatch(e) }
      }
      const iv = data.subarray(MAGIC.length, HEADER_LEN)
      const body = data.subarray(HEADER_LEN, data.length - 16)
      const tag = data.subarray(data.length - 16)
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      try {
        return Buffer.concat([decipher.update(body), decipher.final()])
      } catch (e) {
        throw this.explainKeyMismatch(e)
      }
    }
    return data // 明文透传（未加密旧数据）
  }

  /** issue #7：线程池版解密（批量路径）。返回明文字节；与 decryptBuffer 逐字节一致。 */
  async decryptBufferPooled(data: Buffer): Promise<Buffer> {
    if (!(data.length >= HEADER_LEN && data.subarray(0, MAGIC.length).equals(MAGIC))) return data
    const crypto = this.cryptoService()
    if (!crypto || typeof crypto.decryptPooled !== 'function') return this.decryptBuffer(data)
    const key = await this.ensureKey()
    try { return (await crypto.decryptPooled(data, key)).data }
    catch (e) { throw this.explainKeyMismatch(e) }
  }

  /** issue #7：线程池版加密（批量路径）。返回密文字节 + 目标字节 MD5（省主线程同步 md5）。 */
  async encryptBufferPooled(plain: Buffer): Promise<{ data: Buffer; md5: string }> {
    const crypto = this.cryptoService()
    if (!crypto || typeof crypto.encryptPooled !== 'function') {
      const data = await this.encryptBuffer(plain)
      return { data, md5: crypto?.md5 ? crypto.md5(data) : createHash('md5').update(data).digest('hex') }
    }
    const key = await this.ensureKey()
    try {
      const r = await crypto.encryptPooled(plain, key, true)
      return { data: r.data, md5: r.md5 ?? (crypto.md5 ? crypto.md5(r.data) : createHash('md5').update(r.data).digest('hex')) }
    } catch {
      const data = await this.encryptBuffer(plain)
      return { data, md5: crypto.md5 ? crypto.md5(data) : createHash('md5').update(data).digest('hex') }
    }
  }

  /**
   * 把 Node/GCM 的原始错误翻译成运维能行动的话（GitHub issue #2 / REQ-2、REQ-4）。
   * 原始信息是 "Unsupported state or unable to authenticate data" —— 它既不说是
   * 密钥问题，也不说该去哪找密钥，结果只能靠猜。
   */
  private explainKeyMismatch(e: unknown): Error {
    const msg = e instanceof Error ? e.message : String(e)
    if (!/authenticate|bad decrypt|Unsupported state|invalid|unable to/i.test(msg)) {
      return e instanceof Error ? e : new Error(msg)
    }
    const info = this.keyInfo
    const source = info.env ? '环境变量 PRIVHUB_SECRET' : '密钥文件 ' + info.file
      + (info.source === 'generated' ? '（本次启动新生成）' : '')
    const err = new Error(
      '密文解密失败：当前密钥与数据不匹配。\n'
      + '  当前密钥来源：' + source + '\n'
      + '  这通常意味着系统数据根 / 文件库根指向了旧数据，但密钥不是同一把。\n'
      + '  请把原部署 data/secret.key 放到当前系统数据根的 data/ 下，'
      + '或设置 PRIVHUB_SECRET 与原密钥一致；不要把本目录当前密钥删掉重建。',
    )
    /* 明确类型名：readJsonEnc 等「读失败回退默认值」的调用方必须识别并重新抛出，
     * 否则会把「密钥错配」当成「配置文件不存在」，随后用空配置覆盖真实数据。 */
    err.name = 'PrivHubKeyMismatchError'
    return err
  }

  /** 判断文件是否为密文（只读头部 20 字节，大文件不整读）。 */
  async isEncrypted(file: string): Promise<boolean> {
    try {
      const fh = await import('node:fs/promises').then((m) => m.open(file, 'r'))
      try {
        const head = Buffer.alloc(HEADER_LEN)
        const { bytesRead } = await fh.read(head, 0, HEADER_LEN, 0)
        return bytesRead >= HEADER_LEN && head.subarray(0, MAGIC.length).equals(MAGIC)
      } finally { await fh.close() }
    } catch { return false }
  }

  /**
   * **明文**长度（字节）—— 盘上文件的长度对密文来说**不等于**内容长度。
   *
   * 为什么必须单独有这个方法：`Content-Range` 里的 `total` 必须是**浏览器看到的那串字节**的长度，
   * 而 `<video>` 的偏移量是相对**播放内容**算的。密文在盘上多出 20 字节头 + 16 字节 tag，
   * 若拿 `stat().size` 当 `total`，浏览器算出的区间会整体错位（表现为"拖到某处就卡死/报错"）。
   * 明文件原样返回 `stat().size`。
   */
  async plainSize(file: string): Promise<number> {
    const st = await stat(file)
    if (!(await this.isEncrypted(file))) return st.size
    return st.size - HEADER_LEN - 16
  }

  /* ---------- 文本/Buffer 读写（透明） ---------- */

  async readText(file: string): Promise<string> {
    const data = await readFile(file)
    const plain = await this.decryptBuffer(data)
    return plain.toString('utf8')
  }

  async readBuffer(file: string): Promise<Buffer> {
    return this.decryptBuffer(await readFile(file))
  }

  /**
   * 读取**明文字节区间** `[start, end]`（含端点）—— 音视频预览的 HTTP Range 要用（2026-10-09）。
   *
   * ## 为什么这件事必须在 storage 里做，而不是在路由里
   *
   * 盘上的用户文件是 **PHENC1 密文**（AES-256-GCM）。密文**没有可随机访问的索引**：
   * 认证 tag 在**文件末尾**、keystream 必须从头逐块推进 ⇒ 「seek 到第 N 字节」在密文上**做不到**。
   * 这个约束只有 storage 知道（密钥、头长、tag 位置都在这里），所以能力放在这里，
   * 路由只表达"我要 [start,end] 这一段"。
   *
   * 两条路：
   *   · **明文**文件（未迁移的旧数据，或 `enabled:false`）→ 真区间读：`createReadStream(file,{start,end})`，零多余开销；
   *   · **密文**文件 → 从头解密、**丢弃**前 `start` 字节，凑够 `end-start+1` 字节即停。
   *
   * ## 代价（明说，不藏）
   *
   * 密文上一次区间读的 CPU 是 **O(end)** —— 与"区间从哪开始"有关，与区间长度无关。
   * 与"区间长度"无关。若区间很短但从很靠后开始，仍需解密前面全部字节。
   * 这是"能拖进度条"换来的，写在 `docs/reviews/17-音视频预览.md` §5。
   *
   * ## 认证（如实记，这是本方法的**真实弱点**）
   * GCM 的 tag 只有读到文件末尾才校验得了。整段读（`readBuffer` / `decryptBuffer`）会校验；
   * **部分区间读不会**（读到 `end` 就停）⇒ 区间里出来的是**未经认证**的明文。
   * 换句话说：若密文在中途被篡改，整段读会抛错，区间读**看不出来**。
   * 这是"能拖进度条"换来的，写在 `docs/reviews/17-音视频预览.md` §5。
   * （不作为安全问题处理的原因：攻击者要改盘上文件得先有盘上写权限，那时他直接读明文更省事。）
   *
   * 越界参数（`start < 0` / `end < start` / `end ≥ 明文长度`）一律**抛错**，由调用方转 416 —
   * 不静默截断，因为"静默给一段错位的数据"是比 416 坏得多的行为。
   */
  async readRange(file: string, start: number, end: number): Promise<Buffer> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new Error(`readRange: 区间非法 [${start}, ${end}]`)
    }
    const want = end - start + 1
    const encrypted = await this.isEncrypted(file)

    if (!encrypted) {
      /* 明文：真区间读。文件不足 end+1 字节时 readStream 会自然少给 —— 由下面的长度校验兜住。 */
      const st = await stat(file)
      if (end >= st.size) throw new Error(`readRange: 区间越界（文件 ${st.size} 字节，请求到 ${end}）`)
      return await collectStream(fsCreateReadStream(file, { start, end }))
    }

    /* 密文：解头 → 解尾 tag → 逐块解密并跳过前 start 字节。 */
    const key = await this.ensureKey()
    const fh = await import('node:fs/promises').then((m) => m.open(file, 'r'))
    let head: Buffer
    let tail: Buffer
    let size = 0
    try {
      const st = await fh.stat()
      size = st.size
      if (size < HEADER_LEN + 16) throw new Error('readRange: 密文文件不完整')
      head = Buffer.alloc(HEADER_LEN)
      await fh.read(head, 0, HEADER_LEN, 0)
      tail = Buffer.alloc(16)
      await fh.read(tail, 0, 16, size - 16)
    } finally { await fh.close() }

    const plainLen = size - HEADER_LEN - 16
    if (end >= plainLen) throw new Error(`readRange: 区间越界（明文 ${plainLen} 字节，请求到 ${end}）`)

    const decipher = createDecipheriv('aes-256-gcm', key, head.subarray(MAGIC.length, HEADER_LEN))
    decipher.setAuthTag(tail)
    const bodyStream = fsCreateReadStream(file, { start: HEADER_LEN, end: size - 17 })
    bodyStream.on('error', (e) => decipher.destroy(e))
    bodyStream.pipe(decipher)

    /* 手动迭代而不是 for-await：凑够就停，且**显式销毁两端**。
     * 为什么不能靠 for-await 的 break：`pipe` 在目的端被销毁时**不会**销毁源端
     * （Node 的 pipe 只做 unpipe），源端若不流动就漏一个 fd —— 每个 Range 请求漏一个。 */
    const chunks: Buffer[] = []
    let need = want
    let skip = start
    try {
      for await (const chunk of decipher) {
        const buf = chunk as Buffer
        if (skip >= buf.length) { skip -= buf.length; continue }
        const piece = skip > 0 ? buf.subarray(skip) : buf
        skip = 0
        if (piece.length >= need) { chunks.push(piece.subarray(0, need)); need = 0; break }
        chunks.push(piece)
        need -= piece.length
      }
    } finally {
      decipher.destroy()
      bodyStream.destroy()
    }
    const out = Buffer.concat(chunks)
    if (out.length !== want) {
      /* 到这里只可能是文件在读取途中被改短（或 tag 校验失败被 destroy）。
       * 如实抛，让路由回 416/500 —— 不给半截数据。 */
      throw new Error(`readRange: 只取到 ${out.length} 字节，请求 ${want} 字节`)
    }
    return out
  }

  async writeText(file: string, text: string): Promise<void> {
    await this.writeBuffer(file, Buffer.from(text, 'utf8'))
  }

  async writeBuffer(file: string, data: Buffer): Promise<void> {
    /* 明文库分支：用户文件（文件库根下）直接落明文 —— 扁平池要能被 nginx 直读，
     * 而 nginx 不会解密。系统 JSON / 审计块不在这个前缀下，继续走加密。 */
    const out = this.enabled ? await this.encryptBuffer(data, file) : data
    await mkdir(dirname(file), { recursive: true })
    // D7：临时名必须唯一（pid + 随机后缀）。此前固定为 file+'.tmp'，
    // 两个并发写同一目标会共用临时文件 → 内容错乱或 rename 竞争失败。
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, out)
    let lastErr: unknown = null
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmp, file)
        return
      } catch (e) {
        lastErr = e
        await new Promise((r) => setTimeout(r, 20 * (attempt + 1)))
      }
    }
    await rm(tmp, { force: true }).catch(() => { /* 清理失败不掩盖原错误 */ })
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }

  /* ---------- 流式（上传大文件 / 下载 / 预览原流） ---------- */

  /** 加密写流（async：先写头；cipher 数据流末尾手动追加 GCM tag）。
   *  返回 { stream, done }：done 在文件全部落盘（close）后 resolve，
   *  调用方须 await done 后再 rename/返回（避免 tag 未写完）。 */
  async createWriteStream(file: string): Promise<{ stream: Writable; done: Promise<void> }> {
    /* `enabled:false` 与「文件库明文模式」是两件事，但写出来的形态一样（裸 fs 流）。
     * 合并成一个裸流分支，避免两条几乎相同的代码各自漂移。 */
    if (!this.enabled || this.plainAll || this.isPlainPath(file)) {
      const s = fsCreateWriteStream(file)
      const done = new Promise<void>((ok, fail) => { s.on('close', ok); s.on('error', fail) })
      return { stream: s, done }
    }
    return this.encryptWriteStream(file)
  }

  /**
   * **强制形态**写流（2026-11-17 库搬迁用）。
   *
   * 与 createWriteStream 的区别：后者按路径自动判明文（明文模式下所有卷根都判明文），
   * 而库搬迁要由用户**显式指定**目标形态 —— 解密 / 加密 / 保持不变。
   * 「保持不变」= 源是密文就仍写密文，哪怕目标在明文前缀内。所以这里必须能
   * **绕过 isPlainPath 强制加密**，否则「加密/保持密文」在明文模式下根本写不出来。
   *
   * @param encrypt true=强制 PHENC1 密文；false=强制裸明文。调用方负责先建目录。
   */
  async createForcedWriteStream(file: string, encrypt: boolean): Promise<{ stream: Writable; done: Promise<void> }> {
    /* plainAll 开：总开关优先于调用方的强制加密意图（写路径一律明文）。 */
    if (!encrypt || this.plainAll) {
      const s = fsCreateWriteStream(file)
      const done = new Promise<void>((ok, fail) => { s.on('close', ok); s.on('error', fail) })
      return { stream: s, done }
    }
    return this.encryptWriteStream(file)
  }

  /** 加密写流的实际实现（头 + cipher 流 + 末尾 GCM tag）。createWriteStream 与强制写流共用。 */
  private async encryptWriteStream(file: string): Promise<{ stream: Writable; done: Promise<void> }> {
    const key = await this.ensureKey()
    const iv = randomBytes(12)
    const fileStream = fsCreateWriteStream(file)
    fileStream.write(Buffer.concat([MAGIC, iv]))
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.pipe(fileStream, { end: false })
    cipher.on('end', () => {
      // GCM tag 不随 cipher 流输出（Node stream 模式），手动追加后收尾
      fileStream.write(cipher.getAuthTag())
      fileStream.end()
    })
    cipher.on('error', (e) => fileStream.destroy(e))
    const done = new Promise<void>((ok, fail) => { fileStream.on('close', ok); fileStream.on('error', fail) })
    return { stream: cipher, done }
  }

  /** 解密读流（async：读头判定；密文则手动取末尾 tag，流式解 body）。 */
  async createReadStream(file: string): Promise<Readable> {
    const fh = await import('node:fs/promises').then((m) => m.open(file, 'r'))
    const head = Buffer.alloc(HEADER_LEN)
    const { bytesRead } = await fh.read(head, 0, HEADER_LEN, 0)
    await fh.close()
    if (bytesRead < HEADER_LEN || !head.subarray(0, MAGIC.length).equals(MAGIC)) {
      // 明文直通
      return fsCreateReadStream(file)
    }
    const key = await this.ensureKey()
    const iv = head.subarray(MAGIC.length, HEADER_LEN)
    // GCM tag 在文件末尾 16 字节，需手动提取（Node decipher 流模式不自动消费）
    const s = await stat(file)
    if (s.size < HEADER_LEN + 16) throw new Error('密文文件不完整')
    const tagFile = await import('node:fs/promises').then((m) => m.open(file, 'r'))
    const tag = Buffer.alloc(16)
    await tagFile.read(tag, 0, 16, s.size - 16)
    await tagFile.close()
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    /* 空明文（0 字节文件）：密文只有 头 + tag，没有 body 区间。
     * fs.createReadStream({start: HEADER_LEN, end: size-17}) 此时 end < start，
     * 会异步抛 ERR_OUT_OF_RANGE —— 表现为「0 字节文件下载/合并必失败」。
     * 这里显式验证 tag（空密文的认证）后返回空流，不绕过完整性校验。 */
    if (s.size === HEADER_LEN + 16) {
      decipher.final() // tag 不符会抛，交给调用方按损坏处理
      return Readable.from([])
    }
    const bodyStream = fsCreateReadStream(file, { start: HEADER_LEN, end: s.size - 17 })
    bodyStream.pipe(decipher)
    bodyStream.on('error', (e) => decipher.destroy(e))
    return decipher
  }

  /* ---------- 系统 JSON（整文件加密，配合调用方内存常驻） ---------- */

  async readJsonEnc<T>(file: string, fallback: T): Promise<T> {
    if (!existsSync(file)) return fallback
    try {
      const plain = await this.readText(file)
      return JSON.parse(plain) as T
    } catch (e) {
      /* 密钥错配绝不能按「文件不存在」处理：调用方随后往往会把 fallback 写回，
       * 那等于用空配置覆盖真实数据。其余损坏交给调用方按既有策略处理。 */
      if (e instanceof Error && e.name === 'PrivHubKeyMismatchError') throw e
      return fallback
    }
  }

  async writeJsonEnc(file: string, value: unknown): Promise<void> {
    await this.writeText(file, JSON.stringify(value, null, 2))
  }

  /* ---------- 审计记录级加密块（append 可行） ----------
   * 格式：magic(8) | len(4, BE, 密文块长) | iv(12) | 密文+tag(16) 循环追加。
   * 读取：逐块解析解密。单条损坏跳过（与明文 JSONL 容错一致）。
   */

  /** 加密追加一条审计记录（返回加密块 Buffer，调用方 append 到文件末尾）。
   *  plainAll 开：返回明文行 + 换行（JSONL），账本 append/prune 三条路同时明文。
   *  读侧 auditScan 本来就兼容旧明文 JSONL，存量 PHAUD1 块照常解（回滚可读）。 */
  async auditEncryptBlock(plain: string): Promise<Buffer> {
    if (this.plainAll) return Buffer.from(plain + '\n', 'utf8')
    const key = await this.ensureKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()])
    const tag = cipher.getAuthTag()
    const len = body.length + 16
    const head = Buffer.alloc(12)
    this.auditMagic.copy(head, 0)
    head.writeUInt32BE(len, 8)
    return Buffer.concat([head, iv, body, tag])
  }

  /**
   * 解析审计加密块文件，返回明文行 + 【完整性统计】。
   *
   * 块格式：magic(8) + len(4, = iv+body+tag 长) + iv(12) + body + tag(16)。
   * 读取：逐块解析解密。单条损坏跳过（与明文 JSONL 容错一致）。
   *
   * 为什么返回统计而非仅行数组：2026-09-05 的 446MB 事故期间，损坏是
   * 「不可见」的——坏块被静默跳过，查询只是少返回几条，管理员毫无察觉，
   * 直到文件膨胀到几百 MB 才被发现。因此这里必须把「有多少块坏了」
   * 一路传递到调用方，让损坏可以被看见、被告警。
   */
  async auditScan(file: string): Promise<{
    lines: string[]
    totalBlocks: number
    okBlocks: number
    badBlocks: number
    /** 解析提前终止时的剩余字节数（>0 说明结构断裂，后面还有数据但读不了） */
    trailingBytes: number
    /** 文件是否为加密块格式（false = 旧明文 JSONL） */
    encrypted: boolean
  }> {
    const data = await readFile(file).catch(() => null)
    if (!data) {
      return { lines: [], totalBlocks: 0, okBlocks: 0, badBlocks: 0, trailingBytes: 0, encrypted: false }
    }
    // 兼容旧明文 JSONL
    if (!(data.length >= 8 && data.subarray(0, 8).equals(this.auditMagic))) {
      const lines = data.toString('utf8').split('\n').filter((l) => l.trim() !== '')
      return { lines, totalBlocks: lines.length, okBlocks: lines.length, badBlocks: 0, trailingBytes: 0, encrypted: false }
    }
    const key = await this.ensureKey()
    const lines: string[] = []
    let off = 0
    let bad = 0
    let trailingBytes = 0
    while (off < data.length) {
      if (off + 12 <= data.length && data.subarray(off, off + 8).equals(this.auditMagic)) {
        const len = data.readUInt32BE(off + 8) // iv(12) + body + tag(16)
        const ivStart = off + 12
        const payloadEnd = ivStart + 12 + len
        if (payloadEnd > data.length) { trailingBytes = data.length - off; break }
        const iv = data.subarray(ivStart, ivStart + 12)
        const body = data.subarray(ivStart + 12, payloadEnd - 16)
        const tag = data.subarray(payloadEnd - 16, payloadEnd)
        try {
          const decipher = createDecipheriv('aes-256-gcm', key, iv)
          decipher.setAuthTag(tag)
          lines.push(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'))
        } catch { bad++ } // 解密失败：计为坏块，不再静默
        off = payloadEnd
        continue
      }
      /* 全库明文总开关来回切换后，明文 JSONL 行与 PHAUD1 加密块按切换顺序双向混排
       * （密→明→密…）。这里只消费到本行的 \n，然后回到循环继续识别后续加密块，
       * 不把整段尾部一次性当明文吞掉——否则切回混合态后追加的 PHAUD1 块读不出，
       * 切换审计本身与 taskboard:notify-failed 等明文行同样会整体丢失。 */
      const rem = data.subarray(off)
      /* 尾部不足 12 字节的半截 PHAUD1 块头仍按结构断裂统计，不冒充明文行 */
      if (rem.length < 12 && this.auditMagic.subarray(0, rem.length).equals(rem)) {
        trailingBytes = rem.length
        break
      }
      const nl = data.indexOf(10, off) // '\n'
      const end = nl < 0 ? data.length : nl
      const line = data.subarray(off, end).toString('utf8')
      if (line.trim() !== '') lines.push(line)
      off = end + 1
    }
    const total = lines.length + bad
    return {
      lines,
      totalBlocks: total,
      okBlocks: lines.length,
      badBlocks: bad,
      trailingBytes,
      encrypted: true,
    }
  }

  /** 解析审计加密块文件 → 明文行数组（兼容旧签名；需要统计信息请用 auditScan）。 */
  async auditDecryptAll(file: string): Promise<string[]> {
    return (await this.auditScan(file)).lines
  }

  /**
   * 只读块头统计（**不解密**）：块数 / 结构完整性 / 尾部残留字节。
   *
   * 2026-12-09 提速：`auditScan` 的时间 99.6% 花在 AES-GCM 解密上（实测 68 MB /
   * 265,452 块要 7,467 ms，而只读 12 字节块头只要 30 ms）。健康检查、完整性诊断
   * 只需要「有几块、有没有结构断裂」，不需要明文，因此单开这条路径。
   *
   * 判据与 `auditScan` 保持一致：
   *   - 无魔数头 = 旧明文 JSONL：行数即块数（按 `\n` 切，与 auditScan 同口径）；
   *   - 有魔数：按 `magic(8) + len(4)` 逐块跳，**不**校验 tag（那需要解密）。
   * 因此 `badBlocks` 恒为 0：坏 tag 只有解密才知道，这里报不出——调用方必须知道
   * 这一点（见 privhub-svc-audit 的 stats()，它把「需要解密才能确认的坏块」单列缓存）。
   */
  async auditBlockStats(file: string): Promise<{
    totalBlocks: number
    okBlocks: number
    badBlocks: number
    trailingBytes: number
    encrypted: boolean
    /** 文件字节数（调用方按 size+mtime 缓存解密统计时用） */
    size: number
  }> {
    const data = await readFile(file).catch(() => null)
    if (!data) {
      return { totalBlocks: 0, okBlocks: 0, badBlocks: 0, trailingBytes: 0, encrypted: false, size: 0 }
    }
    if (!(data.length >= 8 && data.subarray(0, 8).equals(this.auditMagic))) {
      const lines = data.toString('utf8').split('\n').filter((l) => l.trim() !== '')
      return { totalBlocks: lines.length, okBlocks: lines.length, badBlocks: 0, trailingBytes: 0, encrypted: false, size: data.length }
    }
    let off = 0
    let total = 0
    let trailingBytes = 0
    while (off < data.length) {
      if (off + 12 <= data.length && data.subarray(off, off + 8).equals(this.auditMagic)) {
        const len = data.readUInt32BE(off + 8) // iv(12) + body + tag(16)
        const payloadEnd = off + 12 + 12 + len
        if (payloadEnd > data.length) { trailingBytes = data.length - off; break }
        total++
        off = payloadEnd
        continue
      }
      /* 与 auditScan 同口径：双向混排时逐行计数，并在行尾回到循环继续识别后续加密块；
       * 尾部不足 12 字节的半截 PHAUD1 块头仍按结构断裂统计。 */
      const rem = data.subarray(off)
      if (rem.length < 12 && this.auditMagic.subarray(0, rem.length).equals(rem)) {
        trailingBytes = rem.length
        break
      }
      const nl = data.indexOf(10, off) // '\n'
      const end = nl < 0 ? data.length : nl
      if (data.subarray(off, end).toString('utf8').trim() !== '') total++
      off = end + 1
    }
    return {
      totalBlocks: total,
      okBlocks: total,
      badBlocks: 0,
      trailingBytes,
      encrypted: true,
      size: data.length,
    }
  }

  /* ---------- 迁移（明文 → 密文） ---------- */

  /**
   * 该路径是否**绝不允许**被包成 PHENC1。
   *
   * 背景：这里原先是个递归遍历整目录的 `migrateTree`。它对最自然的调用
   * `migrateTree(dataDir)` 会顺手做掉四件不可挽回的事：
   *   ① 加密 `secret.key` —— 密钥没了，**全部密文永久不可恢复**；
   *   ② 加密 `audit.jsonl` 与它的 `.damaged-*` 备份 —— 审计用的是自有块格式
   *      （PHAUD1 头），外面再包一层 PHENC1 后 `auditScan` 一个块都读不出来；
   *   ③ 加密 `data/logs/*.log` —— 文件日志是**明文追加**的，加密后新追加的行
   *      会和密文混在一个文件里，两边都读不了；
   *   ④ 加密 `data/git-backup/**` —— 那是个真 git 仓库（HEAD/config/objects），
   *      内部文件被加密 = 备份全废。
   * 一个无备份、原地写、能一键毁库的函数，而且全仓零调用 —— 所以直接换掉，
   * 改成「显式清单 + 逐条守卫」，把「不能碰什么」写在代码里而不是留给调用方记住。
   *
   * @returns 拒绝原因；允许迁移则返回 null
   */
  private refuseReason(file: string): string | null {
    if (!this.enabled) return '加密未启用（storage.enabled=false），迁移无意义'
    /* 路径包含必须带分隔符比较：`data-files-x` 这类同前缀兄弟目录不能算「在 data-files 里」 */
    const norm = resolve(file)
    const under = (dir: string): boolean => {
      const d = resolve(dir)
      return norm === d || norm.startsWith(d.endsWith(sep) ? d : d + sep)
    }
    if (norm === resolve(this.keyFile)) return '这是密钥文件，加密它等于让所有密文永久不可恢复'
    if (basename(norm).toLowerCase().startsWith('audit')) {
      return '这是审计文件（自有 PHAUD1 加密块格式），再包一层 PHENC1 后 auditScan 读不出任何块'
    }
    /* REQ-5：迁移只能发生在「当前配置的权威系统数据根」里。
     * 根指错时（最常见：忘了设 PRIVHUB_DATA_ROOT，进程按 cwd 解析），这里会去改
     * 另一个目录里的同名文件，而备份、回读校验也都在那个错目录里完成 —— 每一步都
     * 「成功」，用户真正的数据却根本没被迁到（或更糟：动了不该动的另一份）。
     * 所以先确认目标在 <dataRoot>/data 下，不一致就拒绝并指出当前根。 */
    if (!under(join(dataRootDir, 'data'))) {
      return '目标不在当前配置的系统数据根下（' + join(dataRootDir, 'data')
        + '），拒绝迁移；请先确认 PRIVHUB_DATA_ROOT / config/store.json 的 dataRoot 是否指对了库'
    }
    if (under(join(dataRootDir, 'data', 'logs'))) return '应用日志是明文追加的，加密后会与后续追加内容混成乱码'
    if (under(join(dataRootDir, 'data', 'git-backup'))) return '这是 git 仓库内部文件，加密会毁掉自动备份'
    return null
  }

  /**
   * 扫描「由 ctx.storage 管理、但仍以明文落盘」的系统数据文件（缺陷 3.1 扩口径）。
   *
   * 从「只扫 data/ 顶层 *.json」扩为「白名单目录递归 + 按文件名判形态」：
   *   · 递归子目录（深度 ≤4），因为系统数据确实有住子目录里的
   *     （doc-versions / rag-corpus / taskboards / agent-idem …）；
   *   · 形态白名单：`*.json`（系统数据）、`*.plain-*.bak`（迁移明文备份）、`*.tmp`（残留）；
   *     其余扩展名一律跳过 —— data/ 里的 .log、审计块等不该出现在这份清单里；
   *   · 禁区：`logs/`、`git-backup/` 绝不进入也绝不报告（与 refuseReason 同一两类）；
   *     `secret.key` 永不报告；
   *   · 已加密的按文件头跳过（isEncrypted），明文才算「待处理」。
   */
  async scanPlaintextSystemFiles(): Promise<PlaintextFile[]> {
    const dir = join(dataRootDir, 'data')
    const files = await this.walkPlainCandidates(dir)
    const out: PlaintextFile[] = []
    for (const full of files) {
      const name = basename(full).toLowerCase()
      let kind: PlaintextFile['kind'] = 'json'
      if (name.endsWith('.bak')) kind = 'bak'
      else if (name.endsWith('.tmp')) kind = 'tmp'
      if (await this.isEncrypted(full)) continue
      const s = await stat(full).catch(() => null)
      out.push({ file: full, bytes: s ? s.size : 0, kind })
    }
    return out.sort((a, b) => a.file.localeCompare(b.file))
  }

  /**
   * 递归收集 data/ 下「形态白名单」候选文件（不判加密，只判文件名与禁区）。
   * 深度限制 4 层防失控；符号链接跳过（与 findCiphertextFile 同口径，防跑出数据根）。
   */
  private async walkPlainCandidates(root: string): Promise<string[]> {
    const out: string[] = []
    const isJson = (n: string): boolean => n.toLowerCase().endsWith('.json')
    const isBak = (n: string): boolean => /\.plain-[^.]+\.bak$/i.test(n)
    const isTmp = (n: string): boolean => n.toLowerCase().endsWith('.tmp')
    const walk = async (dir: string, depth: number): Promise<void> => {
      let entries: Dirent[]
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue
        const full = join(dir, e.name)
        if (e.isDirectory()) {
          if (depth >= 4) continue
          if (e.name === 'logs' || e.name === 'git-backup') continue
          await walk(full, depth + 1)
          continue
        }
        if (!e.isFile() || e.name.startsWith('.')) continue
        if (!isJson(e.name) && !isBak(e.name) && !isTmp(e.name)) continue
        if (full === resolve(this.keyFile)) continue // secret.key 永不报告
        out.push(full)
      }
    }
    await walk(root, 0)
    return out
  }

  /** data/ 下所有 `*.plain-*.bak` 迁移备份（缺陷 3.2：可列举才能显式清理）。 */
  async listPlainBackups(): Promise<Array<{ file: string; bytes: number; at: number }>> {
    const dir = join(dataRootDir, 'data')
    const files = (await this.walkPlainCandidates(dir)).filter((f) => /\.plain-[^.]+\.bak$/i.test(basename(f)))
    const out: Array<{ file: string; bytes: number; at: number }> = []
    for (const full of files) {
      const s = await stat(full).catch(() => null)
      if (!s) continue
      out.push({ file: full, bytes: s.size, at: s.mtimeMs })
    }
    return out.sort((a, b) => a.file.localeCompare(b.file))
  }

  /**
   * 删除明文迁移备份（缺陷 3.2）。无参 = 删全部扫描到的；传 files = 只删列出的。
   * 传名单时路径必须仍在 data/ 下且匹配 `*.plain-*.bak` —— 这是防误删的硬闸，
   * 不符合的按 refused 进 failed，不静默跳过。
   */
  async deletePlainBackups(files?: string[]): Promise<{ deleted: number; failed: Array<{ file: string; reason: string }> }> {
    const dataDir = join(dataRootDir, 'data')
    const underData = (f: string): boolean => {
      const d = resolve(dataDir)
      const n = resolve(f)
      return n === d || n.startsWith(d.endsWith(sep) ? d : d + sep)
    }
    let targets: string[]
    const failed: Array<{ file: string; reason: string }> = []
    if (files === undefined) {
      targets = (await this.listPlainBackups()).map((b) => b.file)
    } else {
      targets = []
      for (const f of files) {
        if (!underData(f)) { failed.push({ file: f, reason: '不在系统数据根（data/）下，拒绝删除' }); continue }
        if (!/\.plain-[^.]+\.bak$/i.test(basename(f))) { failed.push({ file: f, reason: '文件名不符合 *.plain-*.bak 备份模式，拒绝删除' }); continue }
        targets.push(f)
      }
    }
    let deleted = 0
    for (const f of targets) {
      try {
        await rm(f, { force: true })
        deleted++
        console.warn('[storage] 已删除明文迁移备份：' + f)
      } catch (e) {
        failed.push({ file: f, reason: msgOf(e) })
      }
    }
    return { deleted, failed }
  }

  /* 启动清理（缺陷 3.3）：删 data/ 下的孤儿 `*.tmp`。
   * 孤儿判定：文件名含 `.<pid>.`（D7 唯一临时名口径）但 pid ≠ 当前进程 → 上次崩溃残留；
   * 不含 pid 的固定名 tmp（如 volumes.json.tmp 类，虽然它们在 config/ 不在 data/，
   * 但万一有别的固定名 tmp 落进 data/ 也一并收掉）→ 同样是残留。
   * `*.plain-*.bak` **不动** —— 那是迁移的明文存证，走 listPlainBackups/deletePlainBackups
   * 的显式管理（缺陷 3.2），启动清理无权擅删备份。 */
  async cleanupOrphanTmp(): Promise<number> {
    const dir = join(dataRootDir, 'data')
    const files = (await this.walkPlainCandidates(dir)).filter((f) => basename(f).toLowerCase().endsWith('.tmp'))
    let n = 0
    for (const f of files) {
      const m = basename(f).match(/\.(\d+)\.[0-9a-f]+\.tmp$/i)
      if (m && Number(m[1]) === process.pid) continue // 本进程正在写的 tmp，不碰
      await rm(f, { force: true }).catch(() => { /* 删不掉下次启动再试 */ })
      n++
    }
    if (n > 0) console.warn('[storage] 启动清理：已删除 ' + n + ' 个残留临时文件：'
      + files.filter((f) => basename(f).toLowerCase().endsWith('.tmp') && !existsSync(f)).map((f) => basename(f)).join('、'))
    return n
  }


  /**
   * 把指定文件迁移为密文（安全版）。四道保险，缺一不可：
   *   ① 逐条守卫 —— 密钥/审计/日志/git 备份一律拒绝，**并说明原因**（拒绝是一种结果，不是沉默）；
   *   ② 先备份明文到 `<file>.plain-<时间戳>.bak`，备份写不成就**不动原文件**；
   *   ③ 经 `writeBuffer` 原子替换（临时名 + rename），绝不原地截断 —— 中途断电不会留下空文件；
   *   ④ 写完**回读逐字节比对**，不一致就还原明文并报失败。
   *
   * 为什么值得这么重：这一步要改的是**已经在盘上、且可能是最后一份**的旧数据。
   * 迁移能重跑，覆写不能撤销。
   */
  async migrateFilesToEncrypted(files: string[]): Promise<FileMigrateResult[]> {
    const out: FileMigrateResult[] = []
    for (const file of files) {
      const refused = this.refuseReason(file)
      if (refused) { out.push({ file, status: 'refused', reason: refused }); continue }
      if (!existsSync(file)) { out.push({ file, status: 'failed', reason: '文件不存在' }); continue }
      if (await this.isEncrypted(file)) { out.push({ file, status: 'already-encrypted' }); continue }

      let plain: Buffer
      try { plain = await readFile(file) } catch (e) {
        out.push({ file, status: 'failed', reason: '读取失败：' + msgOf(e) })
        continue
      }
      const backup = file + '.plain-' + stamp() + '.bak'
      try { await writeFile(backup, plain) } catch (e) {
        out.push({ file, status: 'failed', reason: '明文备份写失败，原文件未动：' + msgOf(e) })
        continue
      }
      try {
        await this.writeBuffer(file, plain)
        const back = await readFile(file)
        if (!(await this.isEncrypted(file)) || back.length <= plain.length) throw new Error('回读确认加密形态失败')
        out.push({ file, status: 'migrated', backup })
      } catch (e) {
        try {
          await writeFile(file, plain)
          await rm(backup, { force: true })
        } catch { /* 回滚失败留备份，交人工处理 */ }
        out.push({ file, status: 'failed', reason: '迁移失败已回滚：' + msgOf(e), backup })
      }
    }
    return out
  }

  /* ── J1 字节通道（store.write/read/delete）——J1 只认「物理名 + 字节」，不懂文件业务含义。
   * 写原子链六步见 3B§一；失败一律删半成品 + 归还名号 + I4 记 fail，不自行重试
   * （重试归 G 级，按 I4 账本）。I3/I4 通过 reflect 可选探测（可独立装卸）。
   * 注：**不提供 rename**——物理名终身不变，改名统一走 J2.files.rename 内调 I3（P2-22）。 */

  /** I3 索引服务可选探测（ctx.fileindex；L2，storage 挂载早于它，运行时 reflect 取）。 */
  private fileindexService(): {
    ensurePoolDir: () => Promise<string>
    createFile: (o: { project: string; virtualPath: string; physicalId?: string | null; size?: number; mtime?: number; source?: 'pool' | 'legacy' }) => { id: string; physicalId?: string | null; ext?: string }
    get: (id: string) => { id: string; physicalId?: string | null; trashed?: boolean; volumeId?: string | null; ext?: string } | null
    resolvePhysical: (e: { id: string; physicalId?: string | null; trashed?: boolean; volumeId?: string | null; ext?: string }) => string | null
  } | null {
    try {
      const fi = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('fileindex', false) as ReturnType<StorageService['fileindexService']> | undefined
      return fi && typeof fi.createFile === 'function' && typeof fi.get === 'function' ? fi : null
    } catch { return null }
  }

  /** I4 账本可选探测：有 jobId 用 jobAtom（六步每步一条原子），无 jobId 用 entry。 */
  private async storeLedger(
    jobId: string | null,
    action: string,
    target: string,
    detail: string,
    status: 'ok' | 'fail' = 'ok',
    error?: string,
  ): Promise<void> {
    try {
      const ledger = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('ledger', false) as {
          jobAtom?: (id: string, a: { action: string; target?: string; detail?: string; status?: 'ok' | 'fail'; error?: string }) => Promise<unknown>
          entry?: (e: { actor: string; action: string; target: string; detail: string }) => Promise<unknown>
        } | undefined
      if (jobId && ledger?.jobAtom) {
        await ledger.jobAtom(jobId, { action, target, detail, status, ...(error ? { error } : {}) })
      } else if (ledger?.entry) {
        await ledger.entry({ actor: 'system', action, target, detail })
      }
    } catch (e) {
      /* 记账失败不吞主流程错误，但必须留痕（I4 是本仓重要审计面）。 */
      console.warn('[storage/J1] I4 记账失败：' + action + ' ' + target + ' — ' + msgOf(e))
    }
  }

  /**
   * J1.store.write：写原子链六步（3B§一）。
   * ①领名+登记（I3.createFile 一次完成：物理 M 名 + 雪花 ID）
   * ②定位（卷 layout：flat=<卷根>/M名；tiered=<卷根>/<项目>/<YYYY-MM>/M名）
   * ③落盘读回逐字节比对 ④MD5 双保险 ⑤I3 登记（createFile 已在①内 adopt）
   * ⑥I4 记账（file:written 含物理名/卷/MD5/雪花ID）
   * 任一步失败：删半成品 + I4 fail + 结构化错误（不自行重试）。
   * @param md5Expected 调用方传入的 md5（可选；传了就做④双保险比对）
   */
  async storeWrite(
    bytes: Buffer,
    project: string,
    isEncrypted: boolean,
    opts: { ext?: string; volumeId?: string | null; md5Expected?: string; jobId?: string | null } = {},
  ): Promise<{ id: string; physicalName: string; physicalPath: string; md5: string }> {
    const fi = this.fileindexService()
    if (!fi) throw new Error('J1.store.write 失败：I3 主索引服务未就绪（ctx.fileindex 不可用）')
    const jobId = opts.jobId ?? null
    const p = String(project || 'unknown')
    let entry: { id: string; physicalId?: string | null } | null = null
    let physicalPath = ''
    try {
      /* ① 领名 + ⑤登记（I3.createFile 是唯一裁决点，物理名终身不变）。 */
      entry = fi.createFile({ project: p, virtualPath: (opts.ext ? 'M.' + opts.ext : 'M'), source: 'pool', size: bytes.length })
      const physicalId = entry.physicalId
      if (!physicalId) throw new Error('I3 未分配物理名')
      const ext = opts.ext ?? ''
      const physicalName = physicalId + (ext ? '.' + ext : '')

      /* ② 定位：优先卷 layout；拿不到卷服务就用 fileindex 的池目录（单卷兼容）。 */
      const vol = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('volumes', false) as {
          writeDirOf?: (v: string | null | undefined, project: string, mtime: number) => string
          layoutOf?: (v: string | null | undefined) => string
        } | undefined
      const dir = vol && typeof vol.writeDirOf === 'function'
        ? vol.writeDirOf(opts.volumeId ?? null, p, Date.now())
        : await fi.ensurePoolDir()
      physicalPath = join(dir, physicalName)
      await mkdir(dirname(physicalPath), { recursive: true })

      /* ③ 落盘：is_encrypted 决定是否经 I6/内置加密；读回逐字节比对。 */
      const out = isEncrypted ? await this.encryptBuffer(bytes) : bytes
      const { writeFile: wf, readFile: rf, rm: rmf } = await import('node:fs/promises')
      const tmp = `${physicalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      await wf(tmp, out)
      await rmf(physicalPath, { force: true }).catch(() => { /* 路径可能不存在 */ })
      await import('node:fs/promises').then((m) => m.rename(tmp, physicalPath))
      const back = await rf(physicalPath)
      if (!back.equals(out)) throw new Error('落盘读回比对不一致')

      /* ④ MD5 双保险：I6.md5 优先，否则内置 createHash。 */
      const crypto = this.cryptoService()
      const md5 = crypto?.md5 ? crypto.md5(bytes) : createHash('md5').update(bytes).digest('hex')
      if (opts.md5Expected && md5 !== opts.md5Expected) throw new Error('内容校验失败：MD5 不符')

      /* ⑥ I4 记账（file:written）。 */
      await this.storeLedger(jobId, 'file:written', physicalName,
        JSON.stringify({ id: entry.id, physicalName, volumeId: opts.volumeId ?? null, md5, encrypted: isEncrypted }), 'ok')
      return { id: entry.id, physicalName, physicalPath, md5 }
    } catch (e) {
      /* 失败：删半成品 + 归还名号（I3.createFile 已 adopt，这里尽力 releasePhysical）。
       * 归还失败留空洞——3B 说「号不浪费」，但绝不能为了归还而掩盖原错误。
       * P0-2：领名时 adopt 的**占位索引行**也必须摘掉，否则写失败后项目根会留一条
       * 裸 `M.<ext>` 幽灵行（normalize 后 listDir 会把它当真实文件列出）。 */
      if (physicalPath) await import('node:fs/promises').then((m) => m.rm(physicalPath, { force: true })).catch(() => {})
      try {
        if (entry?.id) {
          const drop = (fi as unknown as { removeEntry?: (id: string) => boolean }).removeEntry
          if (typeof drop === 'function') drop.call(fi, entry.id)
        }
      } catch { /* 摘行失败不掩盖原错误（对账可发现） */ }
      try {
        const rel = (fi as unknown as { releasePhysical?: (id: string, ext: string) => Promise<boolean> }).releasePhysical
        if (rel && entry?.physicalId) await rel.call(fi, entry.physicalId, opts.ext ?? '')
      } catch { /* 归还失败不掩盖原错误 */ }
      await this.storeLedger(jobId, 'file:written', physicalPath, JSON.stringify({ project: p }), 'fail', msgOf(e))
      throw e
    }
  }

  /**
   * J1.store.writeAt（G7-FIX-01 新增原子）：**按指定物理名写字节，不碰索引**。
   *
   * 与 store.write 的区别（务必分清）：
   *   · store.write = 领名+登记（I3.createFile 另起索引行）+写盘，供 G1 上传等常规写入调用；
   *   · writeAt    = 只写字节，**不 createFile / 不 repoint / 不另起索引行**。
   * G7 六原子链由 I3.allocName 领名（③）、J2.repoint 改指向（⑥），中间 ④ 必须写同一个
   * 物理名——若调 store.write 会另起一行留孤儿索引。writeAt 就是给这条链用的字节原子。
   *
   * @param bytes 已经完成形态转换（I6）的目标字节；写入即落盘形态，不再二次加密
   * @param physicalName I3.allocName 裁决的物理名（含 ext/.enc），不含路径
   * @param volumeId 目标卷 id；null = 默认卷
   * @param opts.targetDir 目标目录（卷 layout 由 G7 解析后传入；不传则用 volumes.writeDirOf）
   * @param opts.md5Expected 可选校验（G7 传 I6.md5(目标字节)）
   */
  async storeWriteAt(
    bytes: Buffer,
    physicalName: string,
    volumeId: string | null,
    opts: { targetDir?: string; md5Expected?: string; project?: string; jobId?: string | null } = {},
  ): Promise<{ physicalName: string; physicalPath: string; bytes: number; md5: string }> {
    const name = String(physicalName || '').trim()
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      throw new Error('J1.store.writeAt 拒绝：物理名非法 ' + JSON.stringify(physicalName))
    }
    /* 定位：优先调用方给的目录（G7 已按卷 layout 算好），否则 reflect 卷服务兜底。 */
    let dir = opts.targetDir
    if (!dir) {
      const vol = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('volumes', false) as { writeDirOf?: (v: string | null | undefined, project: string, mtime: number) => string } | undefined
      dir = vol && typeof vol.writeDirOf === 'function'
        ? vol.writeDirOf(volumeId, String(opts.project || 'unknown'), Date.now())
        : join(dataFilesDir, '.pool')
    }
    const physicalPath = join(dir, name)
    await mkdir(dirname(physicalPath), { recursive: true })
    const tmp = `${physicalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(tmp, bytes)
      const crypto = this.cryptoService()
      /* issue #7：批量搬移的 writeAt 也走线程池算 MD5（主线程不再同步 createHash）。
       * 双保险语义不变：仍与 md5Expected 比对；下面的磁盘读回逐字节比对照旧。 */
      let md5: string
      if (crypto && typeof crypto.md5Pooled === 'function') {
        try { md5 = await crypto.md5Pooled(bytes) }
        catch { md5 = crypto.md5 ? crypto.md5(bytes) : createHash('md5').update(bytes).digest('hex') }
      } else {
        md5 = crypto?.md5 ? crypto.md5(bytes) : createHash('md5').update(bytes).digest('hex')
      }
      if (opts.md5Expected && md5 !== opts.md5Expected) throw new Error('J1.store.writeAt 内容校验失败：MD5 不符')
      const back = await readFile(tmp)
      if (!back.equals(bytes)) throw new Error('J1.store.writeAt 读回比对不一致')
      await rename(tmp, physicalPath)
      const disk = await readFile(physicalPath)
      if (!disk.equals(bytes)) throw new Error('J1.store.writeAt 落盘后比对不一致')
      if (opts.jobId) {
        await this.storeLedger(opts.jobId, 'file:written', name,
          JSON.stringify({ physicalName: name, physicalPath, volumeId, bytes: bytes.length, md5, via: 'writeAt' }), 'ok')
      }
      return { physicalName: name, physicalPath, bytes: bytes.length, md5 }
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => { /* 清理失败不掩盖原错误 */ })
      if (opts.jobId) await this.storeLedger(opts.jobId, 'file:written', name, JSON.stringify({ volumeId }), 'fail', msgOf(e))
      throw e
    }
  }

  /** J1.store.read：I3.resolve(id) → 物理路径 → 透明读字节（不存在/dangling → 结构化错误）。 */
  async storeRead(id: string): Promise<Buffer> {
    return this.storeReadImpl(id, false)
  }

  /**
   * issue #7：批量搬移专用的线程池版读字节。解密交给工作线程，主线程不被 GCM 阻塞。
   * 与 storeRead 输出逐字节一致；普通用户 API 仍走 storeRead（同步解密，量小不阻塞）。
   */
  async storeReadPooled(id: string): Promise<Buffer> {
    return this.storeReadImpl(id, true)
  }

  private async storeReadImpl(id: string, pooled: boolean): Promise<Buffer> {
    const fi = this.fileindexService()
    if (!fi) throw new Error('J1.store.read 失败：I3 主索引服务未就绪')
    /* ID 口径（根因 6）：I3.resolve 返回 snowflake_id（无 F 前缀），而 byId 的键是
     * `F`+snowflake。两种格式都可能出现在本入口（前端 g1/read 传 F<id>，J2.files.read
     * 传无 F 的 snowflake_id），所以先原样查，未命中再补/去 F 前缀重试——只影响查找键，
     * 不改索引内容，扁平池新格式路径完全不变。 */
    let e = fi.get(id)
    if (!e) e = fi.get(id.startsWith('F') ? id.slice(1) : 'F' + id)
    if (!e) throw new Error('J1.store.read 失败：索引不存在 ' + id)
    let physical = fi.resolvePhysical(e)
    /* 老文件（00-总览.md）实测：条目 source='pool'、物理名 32hex，但字节落在
     * 外挂卷 `<卷根>/.pool/<id>.<ext>`，条目没带 volumeId ⇒ I3.resolvePhysical
     * 只探默认池，返回盘上不存在的路径。这里在默认路径不存在时按物理名补探
     * 各挂载卷的池目录（只读 existsSync）。新格式/默认池路径不受影响。 */
    if (!physical || !existsSync(physical)) {
      const pid = (e as { physicalId?: string }).physicalId
      if (pid) {
        try {
          const vols = (this as unknown as { ctx?: { reflect?: { get?: (k: string, d?: unknown) => unknown } } })
            .ctx?.reflect?.get?.('volumes', false) as { roots?: () => string[] } | undefined
          const ext = (e as { ext?: string }).ext ? '.' + (e as { ext?: string }).ext : ''
          for (const root of vols?.roots?.() ?? []) {
            for (const dir of [join(root, '.pool'), root]) {
              const candidate = join(dir, pid + ext)
              if (existsSync(candidate)) { physical = candidate; break }
            }
            if (physical && existsSync(physical)) break
          }
        } catch { /* 卷服务异常 → 维持原解析结果 */ }
      }
    }
    /* 与 storeops/resolve.ts:81-85 同口径：扫描登记写入的物理路径快照兜底。
     * 老库条目 physicalId 指向不存在的池名、只有 physicalPath 指对真实字节时，
     * 上面两路都会落空；读取链必须认这路，否则预检判「可搬移」而读源整批失败。 */
    if (!physical || !existsSync(physical)) {
      const snap = (e as { physicalPath?: string }).physicalPath
      if (snap) {
        const alt = resolve(snap)
        if (existsSync(alt)) physical = alt
      }
    }
    /* bp-data §8.3 第 4 路：老库遗留 + 无 physicalId 条目的跨卷根兜底。
     * 与 storeops/resolve.ts 的第 4 路共用候选生成器，重演「预览认、读源不认」
     * 的静默不一致会被显式挡住。拼名只作候选，真值仍由下面的字节头判定。 */
    if (!physical || !existsSync(physical)) {
      try {
        const vols = (this as unknown as { ctx?: { reflect?: { get?: (k: string, d?: unknown) => unknown } } })
          .ctx?.reflect?.get?.('volumes', false) as { roots?: () => string[] } | undefined
        for (const c of legacyCrossRootPaths(e, vols?.roots?.() ?? [])) {
          if (existsSync(c)) { physical = c; break }
        }
      } catch { /* 卷服务异常 → 维持原解析结果 */ }
    }
    if (!physical || !existsSync(physical)) {
      throw new Error('J1.store.read 失败：物理路径解析为空或不存在 ' + id)
    }
    if (pooled) return this.decryptBufferPooled(await readFile(physical))
    return this.readBuffer(physical) // 自动识别密文/明文，老数据兼容
  }

  /** J1.store.delete：先查软删状态 → 删字节 → 成功（索引删除由 G9 编排调 I3.hardDelete）。 */
  async storeDelete(id: string, opts: { jobId?: string | null } = {}): Promise<{ ok: true; id: string }> {
    const fi = this.fileindexService()
    if (!fi) throw new Error('J1.store.delete 失败：I3 主索引服务未就绪')
    const e = fi.get(id)
    if (!e) throw new Error('J1.store.delete 失败：索引不存在 ' + id)
    if (e.trashed) throw new Error('J1.store.delete 拒绝：条目在回收站（软删状态），请先走 J2.files.restore/hardDelete 编排')
    const physical = fi.resolvePhysical(e)
    if (!physical) throw new Error('J1.store.delete 失败：物理路径解析为空 ' + id)
    const { rm } = await import('node:fs/promises')
    await rm(physical, { force: true })
    await this.storeLedger(opts.jobId ?? null, 'file:deleted', id, JSON.stringify({ physicalPath: physical }), 'ok')
    return { ok: true, id }
  }
}

/** 把 J1 三 API 挂到 ctx.store（字节唯一通道，对外服务名 store）。 */
function attachJ1Store(ctx: Context, svc: StorageService): void {
  const store = {
    write: (bytes: Buffer, project: string, isEncrypted = false, opts?: { ext?: string; volumeId?: string | null; md5Expected?: string; jobId?: string | null }) =>
      svc.storeWrite(bytes, project, isEncrypted, opts),
    /** G7-FIX-01：按指定物理名写字节，不另起索引行（供六原子链 ④ 使用）。 */
    writeAt: (bytes: Buffer, physicalName: string, volumeId: string | null, opts?: { targetDir?: string; md5Expected?: string; project?: string; jobId?: string | null }) =>
      svc.storeWriteAt(bytes, physicalName, volumeId, opts),
    read: (id: string) => svc.storeRead(id),
    /** issue #7：批量搬移专用（解密走线程池，主线程不阻塞）。 */
    readPooled: (id: string) => svc.storeReadPooled(id),
    delete: (id: string, opts?: { jobId?: string | null }) => svc.storeDelete(id, opts),
    /* mount/unmount/usage 委托 ctx.volumes（J1 卷模块，3D§三）。reflect 可选探测。 */
    mount: (input: { root: string; label?: string; role?: 'hot' | 'cold' | 'any'; highWatermark?: number; note?: string; layout?: 'flat' | 'tiered' }) => {
      const v = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('volumes', false) as { mount?: (i: typeof input) => Promise<unknown> } | undefined
      if (!v?.mount) return Promise.resolve({ ok: false as const, error: '卷服务未就绪' })
      return v.mount(input)
    },
    unmount: (id: string, fileCount: number, force?: boolean) => {
      const v = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('volumes', false) as { unmount?: (id: string, n: number, f?: boolean) => Promise<unknown> } | undefined
      if (!v?.unmount) return Promise.resolve({ ok: false as const, error: '卷服务未就绪' })
      return v.unmount(id, fileCount, force)
    },
    usage: (volumeId: string | null) => {
      const v = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
        .reflect?.get?.('volumes', false) as { usage?: (id: string | null) => unknown } | undefined
      if (!v?.usage) return { volumeId, layout: 'flat' as const, stat: { online: false, total: 0, free: 0, used: 0, usedPercent: 0 } }
      return v.usage(volumeId)
    },
  }
  /* 用 cordis 正规 provide 注册（store 不是 Service 子类，不会自动 provide；
   * 直接 ctx.store = ... 会被 cordis 的 reflect.set 拒绝：cannot set without provide）。 */
  ctx.provide('store', store)
}

/** 插件挂载：注册 StorageService 到 ctx.storage。 */
export const name = 'privhub-svc-storage'
export function apply(ctx: Context, config: Config): void {
  const svc = new StorageService(ctx, config)
  /* J1 存储引擎三 API 挂 ctx.store（字节唯一通道）。 */
  attachJ1Store(ctx, svc)
  /* 注意这里用 console 而不是 ctx.logger：本仓**没有任何 logger exporter**，
   * `ctx.logger.warn(...)` 实测输出到虚空（不打印、不进 data/logs）。而 main.ts 的
   * installFileLogger 是挂在 `console` 上的 —— 想让告警真的出现在
   * `data/logs/privhub-YYYY-MM-DD.log` 里，就必须走 console。 */
  // 启动即确保密钥就绪（密钥缺失尽早暴露，而非首个请求时）
  void svc.ensureKey().catch((e) => console.error('[storage] 密钥初始化失败: ' + msgOf(e)))
  /* 蓝图 bp-gen.md:36：总开关两槽共享（随系统数据根），新槽/重启从 settings.json 回读生效值。 */
  void svc.syncPlainAllFromSettings().catch((e) => console.warn('[storage] 回读全明文总开关失败：' + msgOf(e)))

  /* ── 2026-11-24 C 项家族合并：存储运维三兄弟随本插件装配 ──
   * ① ctx.volumes（原 privhub-svc-volumes）：**必须在本 apply 内立刻建** ——
   *    fileindex（L2，core 之前）构造后 reflect.get('volumes') 要能拿到实例；
   *    这正是原插件 inject 只含 storage、实例装配期建的原因。挂到 ctx 上（不用
   *    ctx.set —— 本仓没有 provide 机制的消费者，见 volumes/index.ts 注释）。
   *    路由（/api/volumes/*）延后到 privhub 就绪（registerWhenReady 轮询，原语义）。
   * ② ctx.storeinfo（原 privhub-svc-storeinfo）：
   * ③ ctx.storeops（原 privhub-storeops）：
   *    两者原 inject 含 privhub —— 原来靠 cordis 的「待激活」等 core 就绪后才 apply。
   *    合并后 storage.apply 跑得早（core 之前），所以这里**不能**直接注册它们的路由；
   *    做法与 volumes 相同：实例先建，路由注册延后到 privhub 就绪（轮询）。
   *    路由名 / 守卫 / 审计语义全部原样（system_admin 专属）。 */
  const volumeSvc = new VolumeService(ctx, {
    file: (config as unknown as { volumes?: { file?: string; tiering?: boolean } }).volumes?.file ?? '',
    tiering: (config as unknown as { volumes?: { file?: string; tiering?: boolean } }).volumes?.tiering ?? true,
  })
  ;(ctx as unknown as Record<string, unknown>).volumes = volumeSvc

  const storeinfoSvc = new StoreInfoService(ctx)
  ;(ctx as unknown as Record<string, unknown>).storeinfo = storeinfoSvc

  const storeopsSvc = new StoreOpsService(ctx)
  ;(ctx as unknown as Record<string, unknown>).storeops = storeopsSvc

  /* 延后注册：privhub（core·L1）就绪后，把三个并入服务的路由一次性注册。
   * 轮询上限 60 秒（与 volumes 原口径一致）——超时明确报错，不静默。 */
  const registerDeferredRoutes = (tries = 600): void => {
    const ph = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
      .reflect?.get?.('privhub', false) as { route?: unknown } | null
    if (ph && typeof ph.route === 'function') {
      registerVolumeRoutes(ctx, volumeSvc, (() => {
        const fi = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
          .reflect?.get?.('fileindex', false)
        return fi ?? null
      }) as never)
      const auditHook = {
        audit: async (u: { username: string }, action: string, target: string, detail: string) => {
          /* svc-storage 不 inject audit（原 storeinfo/storeops 插件才 inject）—— reflect 非严格取。 */
          const audit = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
            .reflect?.get?.('audit', false) as { log: (e: { user: string; action: string; target: string; detail?: string }) => Promise<unknown> } | undefined
          if (!audit?.log) return
          const rec = await audit.log({ user: u.username, action, target, detail }).catch(() => null)
          if (rec) ctx.emit('audit:logged', rec as never)
        },
      }
      registerStoreinfoRoutes(ctx, storeinfoSvc, auditHook)
      registerStoreopsRoutes(ctx, storeopsSvc, auditHook)
      console.log('[storage] 存储运维家族路由就绪（volumes / storeinfo / storeops，system_admin 专属）')
      return
    }
    if (tries <= 0) {
      console.error('[storage] 等待 privhub 超时，存储运维家族路由未注册（装配顺序异常）')
      return
    }
    setTimeout(() => { registerDeferredRoutes(tries - 1) }, 100).unref?.()
  }
  void registerDeferredRoutes()

  /* 启动自检：还有哪些系统数据文件是明文。
   * 只报告、**不擅自迁移** —— 启动时静默改写用户数据是比「明文」更糟的问题
   * （没法复核、没处回退）。真正的迁移由管理员在管理端显式触发，走备份+校验那条路。 */
  void (async () => {
    /* 缺陷 3.3：启动清理孤儿 tmp（在明文自检之前跑 —— 清完再报，别把 tmp 误报成待迁移）。 */
    try { await svc.cleanupOrphanTmp() } catch (e) {
      console.warn('[storage] 临时文件清理失败（不影响启动）：' + msgOf(e))
    }
    try {
      /* 2026-12-10：全明文模式下明文是**目标形态**，不是待修缺陷 —— 不打印催促迁移日志。 */
      if (svc.plaintextAll) return
      const files = await svc.scanPlaintextSystemFiles()
      if (files.length === 0) return
      console.warn('[storage] 有 ' + files.length + ' 个系统数据文件仍以明文落盘：'
        + files.map((f) => basename(f.file)).join('、')
        + '（管理员可执行 POST /privhub/api/storage/migrate 迁移为密文；迁移前会自动备份明文）')
      for (const f of files) {
        console.warn('[storage]   明文：' + f.file + '（' + f.bytes + ' 字节）')
      }
    } catch (e) {
      console.warn('[storage] 明文扫描失败（不影响启动）：' + msgOf(e))
    }
  })()
}
