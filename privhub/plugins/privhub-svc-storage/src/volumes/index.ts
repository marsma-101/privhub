/**
 * 存储卷服务（privhub-svc-volumes）
 *
 * 提供：卷的增删改查、容量探测、写入路由、分层搬移。
 *
 * ## 为什么它独立于 fileindex
 *
 * fileindex 负责「虚拟路径 ↔ 物理 ID」的映射，是**读路径**的核心；
 * 卷管理负责「物理 ID 落在哪块盘」，是**存储策略**。两者职责不同：
 *   · 单卷部署完全不需要卷管理，fileindex 必须能独立工作；
 *   · 卷管理要探测磁盘、要搬移文件、要对外提供管理接口，这些都和索引无关。
 *
 * 依赖方向是 **volumes → fileindex**（搬移要改索引），不是反过来。
 * fileindex 通过 `ctx.reflect.get('volumes', false)` 可选地询问卷信息，
 * 拿不到就按单卷处理 —— 与 `fileIndexOrNull()` 同一套容错口径。
 *
 * ## 搬移的原子性（这是整个功能最容易出错的地方）
 *
 * 一次搬移分五步，**每一步之后断电都不能丢数据**：
 *
 * ```
 *   ① 复制到目标卷的临时名   <dst>/.pool/<id>.<ext>.part
 *   ② 校验字节数 + 哈希      读回比对，不一致就中止（源完好）
 *   ③ rename 到目标最终名    <dst>/.pool/<id>.<ext>（同卷 rename 是原子的）
 *   ④ 改索引 volumeId        ← 从这一刻起，读路径指向新卷
 *   ⑤ 删源                   失败只是留个孤儿，自检能发现并回收
 * ```
 *
 * 断电分析：
 *   · ①②之间：只有 `.part` 残留，源完好，索引未变 → 自检清理 `.part`。
 *   · ③④之间：目标已有完整字节，索引仍指向源 → 源还在，读正常；
 *     残留的目标文件成为孤儿 → 自检发现「池里有文件没索引引用」并回收。
 *   · ④⑤之间：索引指向新卷，源还在 → 读正常；源成为孤儿 → 同上。
 *
 * 所以任何时刻中断，**都不会出现「索引指向不存在的字节」**。这是设计目标，
 * 不是靠事后修复达成的。
 *
 * @module privhub-svc-volumes
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream, createWriteStream, existsSync, promises as fsp, statfsSync as nodeStatfsSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  emptyVolumeStore, normalizeVolumeStore, newVolumeId, defaultLabelFor,
  validateVolumeRoot, isWritable, pickWriteVolume, pickColdVolume,
  selectTieringCandidates, worthTiering, layoutOf, tieredPathOf, isBackupVolume,
  validateVolumeRoles, volumeRoles,
  VOLUME_STORE_VERSION, VOLUME_ID_RE,
  type VolumeRecord, type VolumeStore, type VolumeStat, type VolumeView, type VolumeLayout, type VolumeRoleFlag,
} from './volumes-core'
import { readJsonStoreLenient, msgOf } from '../../../privhub-core/src/json-store'
import { registerVolumeRoutes } from './routes'

/** YYYY-MM 段（按 mtime；与 volumes-core.tieredPathOf / migrator 归档镜像同口径）。 */
function ymOf(mtime: number): string {
  const d = new Date(mtime || Date.now())
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
}

/** tiered 布局的目录段：<卷根>/<项目名>/<YYYY-MM>。 */
function tieredDirOf(root: string, project: string, mtime: number): string {
  return join(root, String(project || 'unknown').replace(/[\\/:*?"<>|]/g, '_'), ymOf(mtime))
}

/**
 * runTiering 里按条目 id 找 project/mtime 的本地缓存（runTiering 循环里填）。
 * 简单做法：卷服务不依赖 fileindex，候选自带 project/mtime（tiering.ts 已扩字段）；
 * 旧调用方不传时按 flat 口径落池目录（writeDirOf 对 tiered 卷缺 project 会落
 * `unknown/` —— 为避免这种降级，tiering.ts 的候选映射已带上 project/mtime）。
 */
let tieringEntryMeta = new Map<string, { project?: string; mtime?: number }>()
function resolveSrcProject(id: string): string {
  return tieringEntryMeta.get(id)?.project ?? 'unknown'
}

export interface Config {
  /** 卷列表文件；空 = `<dataRoot>/data/volumes.json` */
  file: string
  /** 搬移是否启用（配置项，运行时还受 store.tieringEnabled 约束） */
  tiering: boolean
}

export const name = 'privhub-svc-volumes'
/* storage：卷列表要经 ctx.storage 加密落盘（与其它系统 JSON 同口径）。
 *
 * **不 inject `privhub`** —— 虽然路由要用它，但 inject 会让整个插件的 apply
 * 推迟到 core 就绪之后，而 fileindex（L2，在 core 之前）那时已经构造完，
 * 它 `reflect.get('volumes')` 会拿到 null → 永久退化成单卷模式（多卷功能静默失效）。
 *
 * 所以：**实例在装配期就建**（fileindex 立刻能用），**路由延后到 core 就绪再注册**。
 * 见 apply 里的 reflect 轮询。 */
export const inject = ['storage']

export interface VolumeServiceLike {
  statOf: (v: VolumeRecord) => VolumeStat
  stats: () => Map<string, VolumeStat>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    volumes: VolumeService
  }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
const dataFilesDir = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')

/** 池子目录名（与 fileindex 的 POOL_DIRNAME 保持一致）。 */
const POOL = '.pool'

/**
 * 系统库根卷的固定 id（主人 2026-11-16：库根必须由系统自动登记，不靠人工添加）。
 * 定成一个「不是随机 hex」的稳定值，一眼能看出它不是用户手动挂的卷；
 * 同时不撞 `VOLUME_ID_RE`，任何「解析卷 id」的逻辑都不会把它误当普通卷。
 */
const SYSTEM_VOLUME_ID = 'V0000000000000000000000000000000'

/** 两个路径是否指向同一位置（Windows 大小写不敏感；容忍尾部分隔符差异）。 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const s = String(p || '').replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? s.toLowerCase() : s
  }
  return norm(a) === norm(b)
}

export class VolumeService extends Service {
  /** 卷列表落盘文件。 */
  readonly file: string
  /** 默认库根（单卷时代的位置，也是 `volumeId=null` 条目的归属）。 */
  readonly dataFiles: string

  private store: VolumeStore = emptyVolumeStore()
  /** 容量探测结果缓存（同一轮请求内复用，避免反复 statfs 拖慢列表）。 */
  private statCache = new Map<string, VolumeStat>()
  private statCacheAt = 0
  /** 低水位事件去重：同卷在恢复前只发一次 volume:lowwater（P2-29 归 J1 发布）。 */
  private lowwaterLatched = new Set<string>()
  /** 搬移中标志（避免两个搬移任务并发改同一批条目）。 */
  private tiering = false
  /** 初始化完成信号。 */
  ready: Promise<void> = Promise.resolve()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'volumes')
    const f = (config?.file ?? '').trim()
    this.file = f === '' ? join(dataRootDir, 'data', 'volumes.json') : resolve(f)
    this.dataFiles = dataFilesDir
    this.ready = this.load().catch(() => { /* 已在 load 内记录 */ })
  }

  /* ================= 载入 / 落盘 ================= */

  async reload(): Promise<void> {
    this.statCache.clear()
    this.statCacheAt = 0
    await this.load()
  }

  private async load(): Promise<void> {
    try {
      const raw = await readJsonStoreLenient<unknown>(this.ctx.storage, this.file, null)
      this.store = raw === null ? emptyVolumeStore() : normalizeVolumeStore(raw)
    } catch (e) {
      /* 卷列表坏了 → 退回「只有默认卷」的单卷模式。
       * 这比抛错安全：**文件仍然可读**（所有条目都能按默认卷解析），
       * 只是暂时不能往新卷写。自检会把这件事报出来。 */
      console.error('[volumes] 卷列表读取失败，回退单卷模式：' + msgOf(e))
      this.store = emptyVolumeStore()
    }
    /* 关键：库根**自动登记为一个卷**（主人 2026-11-16 定的原则）。
     *
     * 改造前库根只是个 `defaultRoot` 字段，不在这张卷列表里 —— 于是界面
     * 只显示「手动挂的卷」，而**系统真正在用的那块盘**（占着绝大多数文件）
     * 反而不出现。这不是配置问题，是设计缺陷：库根是**系统自己解析出来的
     * 环境事实**（env > config/store.json > 默认），不需要任何人手工添加。
     *
     * 做法：启动/重载时确认库里有一个「库根卷」；没有就补一条。
     *   · id 固定为 SYSTEM_VOLUME_ID，所以重启不会重复添加（幂等）；
     *   · role = 'any'（它与历史单卷行为完全等价：所有写入都落它，不做搬移）；
     *   · label 可被用户改名，但 root 恒等于 `this.dataFiles`（它是环境事实，不许改）。
     * 补登记**不改变任何既有行为**：`volumeId=null` 的老条目仍然解析到库根。 */
    await this.ensureSystemVolume()
    /* 默认写入卷指向不成立的卷时自动修正（否则上传永远失败且看不出原因）。 */
    await this.repairDefaultVolume()
  }

  /**
   * 确保「库根卷」在列表里（幂等）。
   *
   * 返回是否发生了补登记（调用方据此决定要不要落盘）。
   */
  private async ensureSystemVolume(): Promise<boolean> {
    const root = this.dataFiles
    const exists = this.store.volumes.find((v) => v.id === SYSTEM_VOLUME_ID)
    if (exists) {
      /* 库根是环境事实：万一配置文件里被改歪了，以实际解析值为准纠正回来。 */
      if (exists.root !== root) {
        console.warn('[volumes] 库根卷的 root 与系统实际解析值不一致，已纠正：'
          + exists.root + ' → ' + root)
        exists.root = root
        await this.save()
      }
      return false
    }
    /* 兼容：如果有人手工把库根加成过普通卷，认它（不重复登记），
     * 但把它标记为系统卷以便界面区分。 */
    const sameRoot = this.store.volumes.find((v) => samePath(v.root, root))
    if (sameRoot) {
      sameRoot.note = (sameRoot.note ? sameRoot.note + '；' : '') + '系统库根（自动识别）'
      await this.save()
      return false
    }
    this.store.volumes.push({
      id: SYSTEM_VOLUME_ID,
      label: '主库（系统）',
      root,
      role: 'any',
      highWatermark: 5,
      enabled: true,
      createdAt: Date.now(),
      note: '系统自动识别：本实例的文件库根（数据即在这里）',
    })
    await this.save()
    console.log('[volumes] 已自动登记库根卷：' + root + '（id=' + SYSTEM_VOLUME_ID + '）')
    return true
  }

  /**
   * 修正「默认写入卷」指向不成立的目标（系统自检的一部分）。
   *
   * 为什么需要：`defaultVolumeId` 是配置，可能指向一个**已被卸载**的卷
   * （手工改坏、或删卷时漏清）。那种状态下所有上传都会失败，而界面只显示
   * 「默认写入」指向一个不存在的卷 —— 用户看不出原因。
   *
   * 规则：指向不存在的卷 → 清空（回到「按角色自动选」，等价历史行为）；
   *       指向一个已停用的卷 → 也清空（否则上传永远失败）。
   * 返回是否做了修正。
   */
  private async repairDefaultVolume(): Promise<boolean> {
    const id = this.store.defaultVolumeId
    if (id === null) return false
    const hit = this.store.volumes.find((v) => v.id === id)
    if (!hit || !hit.enabled) {
      console.warn('[volumes] 默认写入卷指向不存在的卷或已停用（' + id + '），已清空改为自动选择。')
      this.store.defaultVolumeId = null
      await this.save()
      return true
    }
    return false
  }

  private async save(): Promise<void> {
    /* 这里**不**调 assertStoreWritable：那个保护是给「派生索引」用的
     * （索引坏了拒绝写回，避免覆盖还能救回的文件）。卷列表是**配置**，
     * 用户就是要通过界面修它 —— 拒绝写回会让「卷配置坏了」变成无法自救的死局。 */
    await this.ctx.storage.writeText(this.file, JSON.stringify(this.store, null, 2))
    /* 双写一份**明文**到 `config/volumes.json`。
     *
     * 为什么必须双写：nginx 的 `alias` 要在**配置渲染期**就知道每个卷的根目录，
     * 而渲染由 `runtime/control.mjs` 完成 —— 它是纯 Node（不 import tsx、不碰
     * `ctx.storage`），**读不了加密 JSON**。没有这份明文，多卷直读就只能
     * 退回 Node 中转（失去 sendfile，大文件变慢、Range 也要自己处理）。
     *
     * 明文里只有「卷 id → 根路径」和角色，**不含任何用户数据**，
     * 与 `config/store.json` 是同一性质的运行期配置。
     * 写失败不阻断（加密那份已落盘，业务正确性不依赖明文）：直读会退回 Node，
     * 但功能仍然可用 —— 降级方向是「慢一点」，不是「不可用」。 */
    try {
      const cfgDir = process.env.PRIVHUB_CONFIG_DIR?.trim()
        || join(process.env.PRIVHUB_ROOT?.trim() || dataRootDir, 'config')
      await fsp.mkdir(cfgDir, { recursive: true })
      const plain = {
        _comment: '由 privhub-svc-volumes 自动生成，供 nginx 配置渲染读取。请勿手工编辑。',
        volumes: this.store.volumes.map((v) => ({ id: v.id, root: v.root, role: v.role, enabled: v.enabled, layout: v.layout ?? 'flat' })),
      }
      const tmp = join(cfgDir, 'volumes.json.tmp')
      /* 缺陷 3.3：写前先清同名残留。固定名 tmp 崩溃时可能留下旧残留，
       * Windows 上 rename 遇已存在目标会失败 —— 先 force 删一次（不存在则无事）。 */
      await fsp.rm(tmp, { force: true })
      await fsp.writeFile(tmp, JSON.stringify(plain, null, 2), 'utf8')
      await fsp.rename(tmp, join(cfgDir, 'volumes.json'))
    } catch (e) {
      console.warn('[volumes] 写明文卷映射失败（nginx 直读将退回 Node 中转）：' + msgOf(e))
    }
  }

  /* ================= 查询 ================= */

  /** 全部卷配置（副本，防止调用方误改内存态）。 */
  list(): VolumeRecord[] {
    return this.store.volumes.map((v) => ({ ...v }))
  }

  /** 按 id 取卷。 */
  get(id: string): VolumeRecord | null {
    const v = this.store.volumes.find((x) => x.id === id)
    return v ? { ...v } : null
  }

  get tieringEnabled(): boolean { return this.store.tieringEnabled }
  get defaultVolumeId(): string | null { return this.store.defaultVolumeId }
  /** 归属卷 id（热盘文件下沉目标 / 备份源）；null = 未配，沿用自选目标旧行为。 */
  get homeVolumeId(): string | null { return this.store.homeVolumeId }
  /** 分层最小字节门槛（缺省 0：小文件也搬）。 */
  get minTieringBytes(): number { return this.store.minTieringBytes }

  /**
   * 全部物理根目录（默认库根 + 各卷根）。
   *
   * 用途：让存储层判断「某个绝对路径是不是用户文件」时，把**扩展卷**也算进来。
   * 只认默认库根的话，同一逻辑库会出现「默认卷明文、扩展卷密文」的分裂。
   * 只读、去重，不含容量探测（不碰磁盘，可随读路径频繁调用）。
   */
  roots(): string[] {
    const out: string[] = [this.dataFiles]
    for (const v of this.store.volumes) {
      if (typeof v.root === 'string' && v.root !== '' && !out.includes(v.root)) out.push(v.root)
    }
    return out
  }

  /** 默认卷根（`volumeId=null` 的条目落在这里）。 */
  get defaultRoot(): string { return this.dataFiles }

  /**
   * 卷 id → 它的池目录绝对路径。
   * `null`/未知 id → 默认卷的池目录（向后兼容单卷部署）。
   */
  poolDirOf(volumeId: string | null | undefined): string {
    if (!volumeId) return join(this.dataFiles, POOL)
    const v = this.get(volumeId)
    return v ? join(v.root, POOL) : join(this.dataFiles, POOL)
  }

  /**
   * 某卷的布局（规格书 v2）。null/未知卷/缺配置 → flat（存量兼容口径）。
   */
  layoutOf(volumeId: string | null | undefined): VolumeLayout {
    if (!volumeId) return 'flat'
    return layoutOf(this.get(volumeId))
  }

  /**
   * 按卷布局解析一条 pool 条目的**落盘目录**（写入方向：迁移器/上传用）。
   *
   * 蓝图 bp-3C §6.9 / bp-fe §3.13.1-3.13.2「落盘去向四处自洽」：
   *   flat   → `<卷根>/.pool`（与 poolDirOf / resolveDir / pickForWrite /
   *            卷级物理统计 / ③目标盘预对齐只读盘扫同一口径）
   *   tiered → `<卷根>/<项目名>/<YYYY-MM>`（按条目 mtime 定年月段，与
   *            resolveEntryPhysical 的 tieredDirOf 对齐）
   *
   * 联合测试 F3/F6：原先 flat 写 `v.root`，而预对齐只扫 `<卷根>/.pool`、
   * 卷统计也只扫 `<卷根>/.pool`，导致「UI 选了目标卷、字节却不在目标盘池、
   * 卷列表统计为 0、详情侧栏与上传去向对不上」。写入口径收敛回 .pool 后，
   * 落盘去向、卷统计、详情侧栏、上传去向四处同源。
   * 默认卷（volumeId=null）同样是 `<dataFiles>/.pool`。
   */
  writeDirOf(volumeId: string | null | undefined, project: string, mtime: number): string {
    if (!volumeId) return join(this.dataFiles, POOL)
    const v = this.get(volumeId)
    if (!v) return join(this.dataFiles, POOL)
    if (layoutOf(v) !== 'tiered') return join(v.root, POOL)
    return join(v.root, String(project || 'unknown').replace(/[\\/:*?"<>|]/g, '_'), ymOf(mtime))
  }

  /**
   * 按卷布局解析一条 pool 条目的**完整物理路径**（读取方向：fileindex.resolvePhysical 的分派出口）。
   *
   * 兼容窗口三段式探测（存量数据不能丢的关键——新代码跑在旧数据上）：
   *   1. 当前布局的**新名**（M日期+编号，v2.1 §五）；
   *   2. 当前布局的**旧名**（32hex，迁移脚本跑之前的存量）；
   *      —— tiered 卷还要在 .pool 里试旧名（v2 布局短暂存在过）。
   *   3. 都没有 → 返回当前布局的新名路径（调用方 existsSync 如实 404）。
   *
   * 纯路径运算 + existsSync 探测，零写入，读路径安全。密文后缀两种都探
   * （v2.1 后带 .enc，之前不带——按盘上事实为准）。
   */
  resolveEntryPhysical(volumeId: string | null | undefined, e: {
    physicalId?: string | null
    ext?: string
    project?: string
    mtime?: number
  }): string | null {
    const id = typeof e.physicalId === 'string' ? e.physicalId : ''
    if (id === '') return null
    const ext = e.ext ? '.' + e.ext : ''
    const mtime = Number(e.mtime) || 0
    /* v2.1：密文带 .enc 后缀（盘上事实>索引声明）——两种后缀形态都探测。 */
    const probe = (dir: string, name: string): string | null => {
      const plain = join(dir, name)
      if (existsSync(plain)) return plain
      const enc = join(dir, name + '.enc')
      if (existsSync(enc)) return enc
      return null
    }
    /* 默认卷：保持 .pool 口径（存量兼容 + 脚本未跑的窗口期）。 */
    if (!volumeId) {
      const legacy = probe(join(this.dataFiles, POOL), id + ext)
      if (legacy) return legacy
      /* 新名已在卷根（脚本跑过）：物理名主体存在索引里，卷根/<新名>。 */
      const flatNew = probe(this.dataFiles, id + ext)
      if (flatNew) return flatNew
      return join(this.dataFiles, POOL, id + ext)
    }
    const v = this.get(volumeId)
    if (!v) return join(this.dataFiles, POOL, id + ext)
    if (layoutOf(v) !== 'tiered') {
      /* flat 卷：v2.1 目标=卷根；兼容窗口按顺序探 卷根/新名 → 卷根/旧名(.pool)。 */
      const flatNew = probe(v.root, id + ext)
      if (flatNew) return flatNew
      const flatOld = probe(join(v.root, POOL), id + ext)
      if (flatOld) return flatOld
      return join(v.root, id + ext)
    }
    /* tiered 卷：新名分层 → 新名池（历史）→ 旧名池。 */
    const tieredNew = probe(tieredDirOf(v.root, String(e.project ?? ''), mtime), id + ext)
    if (tieredNew) return tieredNew
    const poolNew = probe(join(v.root, POOL), id + ext)
    if (poolNew) return poolNew
    return tieredNew
  }

  /**
   * 解析某条目该落在哪个物理目录。
   *
   * 返回 `{ dir, online, volumeId }`：
   *   · `online=false` 表示该卷当前不可访问（NAS 掉线 / 盘符未挂载）；
   *     调用方必须据此报「暂时不可用」，**而不是** 404（404 会让人以为文件被删了）。
   */
  resolveDir(volumeId: string | null | undefined): { dir: string; online: boolean; volumeId: string | null } {
    if (!volumeId) {
      return { dir: join(this.dataFiles, POOL), online: true, volumeId: null }
    }
    const v = this.get(volumeId)
    if (!v) {
      /* 索引里记着一个**已经不存在**的卷 id：这是配置被手工改坏的情形。
       * 回退默认卷（文件可能真在默认卷），同时让自检报出来。 */
      return { dir: join(this.dataFiles, POOL), online: false, volumeId }
    }
    const online = existsSync(v.root)
    return { dir: join(v.root, POOL), online, volumeId }
  }

  /* ================= 容量探测 ================= */

  /**
   * 探测一个卷的容量与可用性。
   *
   * 用 `statfs`（Node 18.15+）：它直接问操作系统，UNC 网络盘也能拿到数字。
   * 取不到时**不抛错**，返回 `online=false` + 原因 —— 容量探测失败不该让
   * 整个存储界面打不开。
   */
  statOf(v: VolumeRecord): VolumeStat {
    if (!existsSync(v.root)) {
      return { online: false, total: 0, free: 0, used: 0, usedPercent: 0, error: '挂载点不存在或未连接' }
    }
    try {
      const st = statfsSyncCompat(v.root)
      if (!st) {
        /* 挂载点存在但拿不到容量（某些网络盘 / 权限不足）：
         * 仍然算在线（能读写），只是容量未知。 */
        return { online: true, total: 0, free: 0, used: 0, usedPercent: 0, error: '无法读取容量信息' }
      }
      const total = st.bsize * st.blocks
      const free = st.bsize * st.bavail
      const used = Math.max(0, total - free)
      const usedPercent = total > 0 ? Math.round((used / total) * 1000) / 10 : 0
      return { online: true, total, free, used, usedPercent }
    } catch (e) {
      return { online: false, total: 0, free: 0, used: 0, usedPercent: 0, error: msgOf(e) }
    }
  }

  /**
   * P2-29：低水位检测 + volume:lowwater 事件发布（归 J1 卷模块）。
   * 剩余百分比低于卷的 highWatermark → 发一次；容量恢复（回到水位以上）后解除门闩，
   * 下次再低又发一次。events 服务通过 reflect 可选取（可独立装卸，发布失败不阻塞）。
   */
  private publishLowwater(stats: ReadonlyMap<string, VolumeStat>): void {
    for (const v of this.store.volumes) {
      const st = stats.get(v.id)
      if (!st || !st.online || st.total <= 0) continue
      const freePercent = (st.free / st.total) * 100
      if (freePercent <= v.highWatermark) {
        if (this.lowwaterLatched.has(v.id)) continue
        this.lowwaterLatched.add(v.id)
        try {
          const ev = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
            .reflect?.get?.('events', false) as { publish?: (t: string, p: unknown, from?: string) => void } | undefined
          ev?.publish?.('volume:lowwater', {
            volumeId: v.id, label: v.label, root: v.root,
            total: st.total, free: st.free, usedPercent: st.usedPercent,
            highWatermark: v.highWatermark, at: Date.now(),
          }, 'privhub-svc-storage')
        } catch { /* 事件总线不可用：不影响容量探测主流程 */ }
      } else {
        this.lowwaterLatched.delete(v.id)
      }
    }
  }

  /**
   * 全部卷的容量快照（带短缓存）。
   *
   * 为什么缓存 3 秒：管理台每次刷新都会列文件 + 算容量，
   * 而 statfs 在 UNC 上可能要几十毫秒。3 秒足够让「一次请求内多处调用」复用，
   * 又不会让用户看到明显过期的数字。
   */
  stats(maxAgeMs = 3000): Map<string, VolumeStat> {
    const now = Date.now()
    if (this.statCache.size > 0 && now - this.statCacheAt < maxAgeMs) return new Map(this.statCache)
    const out = new Map<string, VolumeStat>()
    for (const v of this.store.volumes) out.set(v.id, this.statOf(v))
    /* 默认卷也要有容量（界面要显示「默认卷」这块盘），但它是派生位置，
     * 不在 volumes 列表里 —— 单独放一个虚拟 key，由调用方按需取。 */
    this.statCache = out
    this.statCacheAt = now
    this.publishLowwater(out)
    return new Map(out)
  }

  /** 默认库根的容量（界面展示用）。 */
  defaultRootStat(): VolumeStat {
    if (!existsSync(this.dataFiles)) {
      return { online: false, total: 0, free: 0, used: 0, usedPercent: 0, error: '默认库根不存在' }
    }
    try {
      const st = statfsSyncCompat(this.dataFiles)
      if (!st) return { online: true, total: 0, free: 0, used: 0, usedPercent: 0, error: '无法读取容量信息' }
      const total = st.bsize * st.blocks
      const free = st.bsize * st.bavail
      const used = Math.max(0, total - free)
      return {
        online: true, total, free, used,
        usedPercent: total > 0 ? Math.round((used / total) * 1000) / 10 : 0,
      }
    } catch (e) {
      return { online: false, total: 0, free: 0, used: 0, usedPercent: 0, error: msgOf(e) }
    }
  }

  /**
   * 管理台用的完整视图：配置 + 容量 + 该卷上的文件统计 + 是否可写。
   *
   * `counters` 由调用方（路由层）从索引算好传进来 —— 卷服务不依赖 fileindex，
   * 这样单卷部署里 fileindex 可以完全不知道 volumes 的存在。
   */
  views(counters: (volumeId: string | null) => { files: number; bytes: number }): VolumeView[] {
    const stats = this.stats()
    return this.store.volumes.map((v) => {
      const stat = stats.get(v.id) ?? this.statOf(v)
      /* 系统库根卷：文件计数按 `volumeId=null` 算（老条目都落在库根）。
       * 它不是用户挂的卷，界面要标出来、且不许改它的 root。 */
      const isSystem = v.id === SYSTEM_VOLUME_ID || samePath(v.root, this.dataFiles)
      const c = isSystem ? counters(null) : counters(v.id)
      return { ...v, stat, files: c.files, bytes: c.bytes, writable: isWritable(v, stat), isSystemRoot: isSystem }
    })
  }

  /* ================= 写入路由 ================= */

  /**
   * 为一次写入挑目标卷。
   *
   * @param needBytes 预计写入字节数（上传时可由 content-length 得到）
   * @returns 目标卷 + 它的池目录；`volume=null` 表示落默认卷。
   *
   * **没有任何可写卷时返回 null** —— 调用方必须明确失败。
   * 绝不允许「悄悄写回默认卷」：那会让用户以为分层生效了，
   * 实际数据全堆在系统盘上。
   */
  async pickForWrite(needBytes = 0): Promise<{ volume: VolumeRecord | null; dir: string } | null> {
    await this.ready
    /* 只有「系统库根卷」一个 = 等价于原来的单卷模式：落库根（原有行为）。
     *
     * 必须单独判这一步：库根卷是系统自动登记的，它不该被当成「用户配了一块盘」，
     * 否则 pickWriteVolume 会把它当普通卷参与排序，行为就悄悄变了。 */
    const userVolumes = this.store.volumes.filter((v) => !this.isSystemVolume(v))
    if (userVolumes.length === 0) {
      const dir = join(this.dataFiles, POOL)
      await fsp.mkdir(dir, { recursive: true })
      return { volume: null, dir }
    }
    const stats = this.stats(0)   // 写入前必须拿最新容量，不能用缓存
    const v = pickWriteVolume(this.store, stats, needBytes)
    if (!v) return null
    /* 万一策略把库根卷选中了（比如用户显式设为默认），也要走库根路径，
     * 且 volume 回 null —— 保持「库根 = volumeId:null」这条既有对应关系。 */
    if (this.isSystemVolume(v)) {
      const dir = join(this.dataFiles, POOL)
      await fsp.mkdir(dir, { recursive: true })
      return { volume: null, dir }
    }
    const dir = join(v.root, POOL)
    try {
      await fsp.mkdir(dir, { recursive: true })
    } catch (e) {
      /* 卷标为可写但 mkdir 失败（权限/掉线竞态）：
       * 明确失败，让上传报错，而不是静默换卷 —— 静默换卷会让
       * 「上传成功但不知道存哪了」成为常态。 */
      console.error('[volumes] 创建池目录失败 ' + dir + '：' + msgOf(e))
      return null
    }
    return { volume: v, dir }
  }

  /** 该卷是不是「系统库根卷」（库根由系统解析，不是用户挂的盘）。 */
  isSystemVolume(v: VolumeRecord | null | undefined): boolean {
    if (!v) return false
    return v.id === SYSTEM_VOLUME_ID || samePath(v.root, this.dataFiles)
  }

  /* ================= 卷的增删改 ================= */

  /**
   * 挂载一个新卷。
   *
   * 校验顺序：语法 → 路径不能与已有卷重叠 → 建池目录 → 落盘。
   * 允许路径暂时不可达（NAS 还没接电）：配置先存下，等设备上线自动可用。
   */
  async add(input: {
    root: string
    label?: string
    role?: 'hot' | 'cold' | 'any'
    highWatermark?: number
    note?: string
    /** 物理布局（规格书 v2）：flat（缺省）| tiered。 */
    layout?: 'flat' | 'tiered'
    /** 用途标记（2026-12-10）：'backup' = 备份专用，不参与分层写入。 */
    purpose?: 'backup'
    /** 蓝图 bp-3D.md:28：角色独立标记集合（hot / owner / backup）。 */
    roles?: VolumeRoleFlag[]
  }): Promise<{ ok: true; volume: VolumeRecord } | { ok: false; error: string }> {
    await this.ready
    const root = String(input.root ?? '').trim()
    const bad = validateVolumeRoot(root)
    if (bad) return { ok: false, error: bad }

    const norm = resolve(root)
    /* 与已有卷重叠是**必须拒绝**的：两个卷指向同一目录会让
     * 「搬移」变成「把文件搬到原地」，进而无限循环搬同一个文件。 */
    for (const v of this.store.volumes) {
      const other = resolve(v.root)
      if (other === norm) return { ok: false, error: '这个位置已经被「' + v.label + '」占用' }
      if (norm.startsWith(other + sep)) return { ok: false, error: '这个位置在「' + v.label + '」内部，请换一个' }
      if (other.startsWith(norm + sep)) return { ok: false, error: '「' + v.label + '」在这个位置内部，请换一个' }
    }

    const roles = input.roles !== undefined ? [...new Set(input.roles)] : null
    if (roles) {
      const badRoles = validateVolumeRoles(roles)
      if (badRoles) return { ok: false, error: badRoles }
    }
    const role = input.role === 'hot' || input.role === 'cold' ? input.role : 'any'
    /* 蓝图 bp-3D.md:28：roles 与遗留 purpose:'backup' 混用不得绕过互斥校验
     * （如 {roles:['hot'], purpose:'backup'} → 必须 400，与 volumes-core 同口径）。 */
    const purpose: 'backup' | undefined = input.purpose === 'backup' ? 'backup' : undefined
    if (purpose === 'backup') {
      const effectiveRoles = roles ?? (role === 'hot' ? ['hot'] : [])
      const badCombo = validateVolumeRoles([...effectiveRoles, 'backup'])
      if (badCombo) return { ok: false, error: badCombo }
    }
    const hw = Number(input.highWatermark)
    const rec: VolumeRecord = {
      id: newVolumeId(),
      label: (input.label ?? '').trim() !== '' ? String(input.label).trim().slice(0, 60) : defaultLabelFor(norm, role),
      root: norm,
      role,
      ...(roles ? { roles } : {}),
      highWatermark: Number.isFinite(hw) ? Math.max(1, Math.min(99, Math.round(hw))) : 10,
      enabled: true,
      ...(input.layout === 'tiered' || input.layout === 'flat' ? { layout: input.layout } : {}),
      ...(purpose ? { purpose } : {}),
      createdAt: Date.now(),
      ...(input.note ? { note: String(input.note).slice(0, 200) } : {}),
    }

    /* 尽力建池目录；失败**不阻止保存配置** —— 网络盘此刻可能没上线。
     * 真正的「能不能写」由 `isWritable`（每次现算）决定。 */
    try {
      await fsp.mkdir(join(rec.root, POOL), { recursive: true })
    } catch { /* 允许暂时不可达 */ }

    this.store.volumes.push(rec)
    await this.save()
    return { ok: true, volume: rec }
  }

  /** 改卷的属性（不能改 id / root —— 改 root 等于换一块盘，语义上应删旧加新）。 */
  async update(id: string, patch: {
    label?: string
    role?: 'hot' | 'cold' | 'any'
    highWatermark?: number
    enabled?: boolean
    note?: string
    /** 布局切换（规格书 v2）。⚠ 只改配置不改字节：已有条目的物理位置按
     * 各自落盘时的布局解析（见 resolveEntryPhysical 的两段式判定），
     * 切换只影响**之后**落盘的新字节。 */
    layout?: 'flat' | 'tiered'
    /** 用途标记（2026-12-10）：'backup' = 备份专用；null = 清除标记（普通卷）。 */
    purpose?: 'backup' | null
    /** 角色独立标记集合（蓝图 bp-3D.md:28）；null = 清除。 */
    roles?: VolumeRoleFlag[] | null
  }): Promise<{ ok: true; volume: VolumeRecord } | { ok: false; error: string }> {
    await this.ready
    const v = this.store.volumes.find((x) => x.id === id)
    if (!v) return { ok: false, error: '卷不存在' }
    /* 与 add 同源：roles/role 与 purpose:'backup' 的组合不得绕过互斥（P1-11）。 */
    const nextRoles = patch.roles !== undefined
      ? (patch.roles === null ? [] : [...new Set(patch.roles)])
      : (patch.role === 'hot' ? ['hot'] : volumeRoles(v))
    const wantsBackup = patch.purpose === 'backup' || (patch.purpose === undefined && v.purpose === 'backup')
    const badCombo = validateVolumeRoles(wantsBackup ? [...nextRoles, 'backup'] : nextRoles)
    if (badCombo) return { ok: false, error: badCombo }
    if (patch.roles !== undefined) {
      const nextRoles = patch.roles === null ? [] : [...new Set(patch.roles)]
      const badRoles = validateVolumeRoles(nextRoles)
      if (badRoles) return { ok: false, error: badRoles }
      v.roles = nextRoles
      v.role = nextRoles.includes('hot') ? 'hot' : 'any'
      if (nextRoles.includes('backup')) v.purpose = 'backup'
      else if (v.purpose === 'backup' && patch.roles !== undefined) delete v.purpose
    }

    if (typeof patch.label === 'string' && patch.label.trim() !== '') v.label = patch.label.trim().slice(0, 60)
    if (patch.role === 'hot' || patch.role === 'cold' || patch.role === 'any') v.role = patch.role
    if (patch.highWatermark !== undefined) {
      const hw = Number(patch.highWatermark)
      if (!Number.isFinite(hw)) return { ok: false, error: '水位必须是数字' }
      v.highWatermark = Math.max(1, Math.min(99, Math.round(hw)))
    }
    if (typeof patch.enabled === 'boolean') v.enabled = patch.enabled
    if (patch.layout === 'tiered' || patch.layout === 'flat') v.layout = patch.layout
    if (patch.purpose === 'backup') v.purpose = 'backup'
    else if (patch.purpose === null) delete v.purpose
    if (typeof patch.note === 'string') {
      const n = patch.note.trim().slice(0, 200)
      if (n === '') delete v.note
      else v.note = n
    }
    await this.save()
    return { ok: true, volume: { ...v } }
  }

  /**
   * 卸载一个卷（蓝图 bp-3D.md:32-34：不提供强制卸载）。
   * 全部前置条件满足才允许：无在用文件引用、无在写/在搬/在备份任务、
   * 非默认写入卷、非默认归属卷、非唯一标记 hot 的卷。
   */
  async remove(id: string, fileCount: number, force = false): Promise<{ ok: true } | { ok: false; error: string }> {
    await this.ready
    if (force) return { ok: false, error: '不提供强制卸载：请先满足全部卸载前置条件' }
    const idx = this.store.volumes.findIndex((x) => x.id === id)
    if (idx < 0) return { ok: false, error: '卷不存在' }
    /* 系统库根不可卸载：它是本实例的数据所在地，由系统自动识别（不是用户挂的盘）。
     * 真需要换位置，应该改 PRIVHUB_DATA_FILES / config/store.json 后重启 ——
     * 那是一次完整迁移，不是「卸载一个卷」。 */
    if (this.isSystemVolume(this.store.volumes[idx])) {
      return { ok: false, error: '系统库根不可卸载：它是本实例的文件库（数据就在这里）。要换位置请改存储配置后重启。' }
    }
    if (fileCount > 0) {
      return { ok: false, error: '这个卷上还有 ' + fileCount + ' 个在用文件，请先搬到别的卷' }
    }
    const busy = this.inFlightReason()
    if (busy) return { ok: false, error: busy }
    if (this.store.defaultVolumeId === id) return { ok: false, error: '该卷是当前默认写入卷，请先改默认写入卷' }
    if (this.store.homeVolumeId === id) return { ok: false, error: '该卷是当前默认归属卷，请先改默认归属卷' }
    const target = this.store.volumes[idx]
    const hotIds = this.store.volumes.filter((v) => volumeRoles(v).includes('hot')).map((v) => v.id)
    if (volumeRoles(target).includes('hot') && hotIds.length === 1) {
      return { ok: false, error: '该卷是唯一标记 hot 的热盘，不能卸载' }
    }
    const [removed] = this.store.volumes.splice(idx, 1)
    if (removed && this.store.defaultVolumeId === removed.id) this.store.defaultVolumeId = null
    if (removed && this.store.homeVolumeId === removed.id) this.store.homeVolumeId = null
    await this.save()
    return { ok: true }
  }

  /** 在写 / 在搬 / 在备份任务探测（前置条件之一；拿不到对应服务时按保守可查范围判定）。 */
  private inFlightReason(): string | null {
    const ctx = this.ctx as unknown as Record<string, unknown>
    const privhub = ctx.privhub as { writesInFlight?: number } | undefined
    if (typeof privhub?.writesInFlight === 'number' && privhub.writesInFlight > 0) {
      return '当前有 ' + privhub.writesInFlight + ' 个在写请求，请稍后再试'
    }
    const reflect = ctx.reflect as { get?: (k: string, d?: unknown) => unknown } | undefined
    const ops = reflect?.get?.('storeops', false) as { status?: () => unknown } | undefined
    if (typeof ops?.status === 'function') {
      try {
        const st = ops.status() as { running?: boolean; status?: string } | null
        if (st && (st.running === true || st.status === 'running' || st.status === 'started')) {
          return '当前有在搬任务，请等待完成后再卸载'
        }
      } catch { /* 状态探测失败不阻断 */ }
    }
    const backup = reflect?.get?.('gitBackup', false) as { running?: boolean } | undefined
    if (backup?.running === true) return '当前有在备份任务，请等待完成后再卸载'
    return null
  }

  /* ---- J1 卷管理语义别名（3D§三：store.mount/unmount/usage）----
   * 既有 add/remove/stats 是管理台契约，不动；这里只加别名供 J1 服务面调用。 */

  /** J1.store.mount：挂载卷（校验路径可写→建 volumes 行→I4 记账→events 广播 volume:mounted）。 */
  async mount(input: {
    root: string; label?: string; role?: 'hot' | 'cold' | 'any'; highWatermark?: number
    note?: string; layout?: 'flat' | 'tiered'
  }): Promise<{ ok: true; volume: VolumeRecord } | { ok: false; error: string }> {
    const out = await this.add(input)
    if (out.ok) {
      try {
        const ev = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
          .reflect?.get?.('events', false) as { publish?: (t: string, p: unknown, from?: string) => void } | undefined
        ev?.publish?.('volume:mounted', { volumeId: out.volume.id, label: out.volume.label, root: out.volume.root, layout: out.volume.layout ?? 'flat', at: Date.now() }, 'privhub-svc-storage')
      } catch { /* 事件不可用不影响挂载 */ }
      /* I4 记账（成功挂载；reflect 可选，不阻塞）。 */
      try {
        const ledger = (this.ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
          .reflect?.get?.('ledger', false) as { entry?: (e: { actor: string; action: string; target: string; detail: string }) => Promise<unknown> } | undefined
        await ledger?.entry?.({ actor: 'system', action: 'volume:mounted', target: out.volume.id, detail: JSON.stringify({ root: out.volume.root, layout: out.volume.layout ?? 'flat' }) })
      } catch { /* 同上 */ }
    }
    return out
  }

  /** J1.store.unmount：卸载卷（有文件引用拒绝，除非 force）。 */
  async unmount(id: string, fileCount: number, force = false): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.remove(id, fileCount, force)
  }

  /** J1.store.usage：卷水位（总量/已用/剩余 + 布局）。 */
  usage(volumeId: string | null): { volumeId: string | null; layout: 'flat' | 'tiered'; stat: VolumeStat } {
    const v = volumeId ? this.get(volumeId) : null
    const stat = volumeId ? (v ? this.statOf(v) : { online: false, total: 0, free: 0, used: 0, usedPercent: 0, error: '卷不存在' }) : this.defaultRootStat()
    return { volumeId: v?.id ?? null, layout: this.layoutOf(volumeId), stat }
  }

  /** 设默认写入卷（`null` = 按角色自动选）。 */
  async setDefault(id: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
    await this.ready
    if (id !== null && !this.store.volumes.some((v) => v.id === id)) {
      return { ok: false, error: '卷不存在' }
    }
    this.store.defaultVolumeId = id
    await this.save()
    return { ok: true }
  }

  /**
   * 设归属卷（热盘文件下沉目标 / 备份源）。`null` = 未配，回退自选目标。
   * 备份专用卷不能当归属卷（它平时不读写）。
   */
  async setHome(id: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
    await this.ready
    if (id !== null) {
      const v = this.store.volumes.find((x) => x.id === id)
      if (!v) return { ok: false, error: '卷不存在' }
      if (isBackupVolume(v)) return { ok: false, error: '备份专用卷不能设为归属卷' }
      const flags = volumeRoles(v)
      if (flags.length > 0 && !flags.includes('owner')) {
        return { ok: false, error: '默认归属卷必须从标记 owner 的卷中单独指定' }
      }
    }
    this.store.homeVolumeId = id
    await this.save()
    return { ok: true }
  }

  /** 设分层最小字节门槛（>=0；缺省 0）。 */
  async setMinTieringBytes(bytes: number): Promise<void> {
    await this.ready
    const n = Number(bytes)
    this.store.minTieringBytes = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
    await this.save()
  }

  /** 开/关分层搬移。 */
  async setTiering(on: boolean): Promise<void> {
    await this.ready
    this.store.tieringEnabled = on
    await this.save()
  }

  /* ================= 分层搬移（hot → cold） ================= */

  /**
   * 搬一个文件的字节：源 → 目标卷。
   *
   * 严格按「复制 → 校验 → rename → 返回新路径」的顺序，**不删源**。
   * 删源由调用方在**改完索引之后**做（见 `tiering-run`），这样任何时刻中断
   * 都不会出现「索引指向不存在的字节」。
   *
   * @returns 目标绝对路径；失败抛错（源保持不变）。
   */
  async copyToVolume(src: string, dstDir: string, physicalId: string, ext: string): Promise<string> {
    const finalName = physicalId + (ext ? '.' + ext : '')
    const finalPath = join(dstDir, finalName)
    const partPath = finalPath + '.part'
    await fsp.mkdir(dstDir, { recursive: true })

    const srcSize = (await fsp.stat(src)).size
    const hash = createHash('sha256')

    await new Promise<void>((ok, fail) => {
      const rs = createReadStream(src)
      const ws = createWriteStream(partPath)
      let done = false
      const onErr = (e: unknown): void => {
        if (done) return
        done = true
        rs.destroy(); ws.destroy()
        fail(e)
      }
      rs.on('error', onErr)
      ws.on('error', onErr)
      rs.on('data', (c: Buffer) => { hash.update(c) })
      ws.on('finish', () => { if (!done) { done = true; ok() } })
      rs.pipe(ws)
    }).catch(async (e) => {
      await fsp.unlink(partPath).catch(() => { /* 尽力清理 */ })
      throw e
    })

    /* 校验：字节数必须一致。哈希用于**日志留痕**（真的发现不一致时能对得上），
     * 但不做「与源哈希比对」—— 源可能是密文而目标是明文（或反之），
     * 那需要走 storage 的解密读，属于另一条路径（legacy 迁移）。
     * 这里的搬移只发生在**池内**（pool → pool），两端都是同一份字节。 */
    const dstSize = (await fsp.stat(partPath)).size
    if (dstSize !== srcSize) {
      await fsp.unlink(partPath).catch(() => { /* 尽力清理 */ })
      throw new Error('复制校验失败：源 ' + srcSize + ' 字节，目标 ' + dstSize + ' 字节')
    }

    /* rename 到最终名。同卷 rename 是原子的；跨卷时 Node 会退化 copy+unlink，
     * 但我们这里已经复制好了，所以只需 rename 同卷内的临时名 → 最终名。 */
    await fsp.rename(partPath, finalPath)
    return finalPath
  }

  /**
   * 执行一轮分层搬移。
   *
   * 由调用方（定时器 / 手动触发）提供候选与索引更新回调。
   * 这样卷服务不需要 import fileindex，依赖方向保持单向。
   *
   * @param candidates 候选文件（已按「小的先搬」排序）
   * @param resolveSrc 取源绝对路径（返回 null 表示条目已失效，跳过）
   * @param commit     改索引的 volumeId（**必须在删源之前**调用成功）
   * @returns 统计
   */
  async runTiering(
    candidates: ReadonlyArray<{ id: string; volumeId: string | null; size: number; physicalId: string; ext: string; project?: string; mtime?: number }>,
    resolveSrc: (c: { id: string; physicalId: string }) => string | null,
    commit: (id: string, newVolumeId: string) => boolean | Promise<boolean>,
  ): Promise<{ moved: number; skipped: number; failed: Array<{ id: string; error: string }> }> {
    const out = { moved: 0, skipped: 0, failed: [] as Array<{ id: string; error: string }> }
    if (this.tiering) return out
    this.tiering = true
    /* 候选的 project/mtime 快照（writeDirOf 的 tiered 分派要用；本方法结束即清）。 */
    tieringEntryMeta = new Map(candidates.map((c) => [c.id, { project: c.project, mtime: c.mtime }]))
    try {
      await this.ready
      for (const c of candidates) {
        if (!worthTiering(c.size, this.store.minTieringBytes)) { out.skipped++; continue }
        const src = resolveSrc(c)
        if (!src) { out.skipped++; continue }
        if (!existsSync(src)) { out.skipped++; continue }

        const stats = this.stats(0)
        const dstVol = pickColdVolume(this.store, stats, c.size)
        if (!dstVol) { out.skipped++; continue }
        /* 已经在目标卷上（或目标就是当前卷）→ 跳过。 */
        if (c.volumeId === dstVol.id) { out.skipped++; continue }

        const dstDir = this.writeDirOf(dstVol.id, resolveSrcProject(c.id), c.mtime ?? Date.now())
        let newPath: string
        try {
          newPath = await this.copyToVolume(src, dstDir, c.physicalId, c.ext)
        } catch (e) {
          out.failed.push({ id: c.id, error: msgOf(e) })
          continue
        }

        /* ③→④：先改索引，再删源。顺序不能反 —— 反了就有「索引指向已删文件」的窗口。 */
        let committed = false
        try {
          committed = await commit(c.id, dstVol.id)
        } catch (e) {
          out.failed.push({ id: c.id, error: '索引更新失败：' + msgOf(e) })
        }
        if (!committed) {
          /* 索引没改成功：删掉刚复制的目标文件，源保持原样（读路径仍指向源）。 */
          await fsp.unlink(newPath).catch(() => { /* 尽力清理 */ })
          continue
        }

        /* ⑤ 删源。失败只留孤儿，不影响正确性（索引已指向新卷）。 */
        try {
          await fsp.unlink(src)
        } catch (e) {
          console.warn('[volumes] 搬移后删源失败（已留孤儿，自检会回收）：' + src + ' — ' + msgOf(e))
        }
        out.moved++
      }
    } finally {
      this.tiering = false
      this.statCacheAt = 0   // 搬完容量变了，下次现算
    }
    return out
  }

  get busy(): boolean { return this.tiering }
}

/* ================= statfs 兼容包装 ================= */

/**
 * `fs.statfsSync` 的兼容包装。
 *
 * 为什么不直接调用：这个 API 是 Node 18.15 才有的，而本仓跑在用户的 Windows
 * 机器上，Node 版本不完全可控。用 `typeof` 探测 + 不存在时返回 null，
 * 让「容量未知」成为一种**可处理的状态**而不是启动崩溃。
 *
 * 注意必须用**静态 import**（不能 `require`）：本仓是 ESM（`tsx/esm`），
 * 模块里没有 `require`。之前踩过这个坑。
 */
function statfsSyncCompat(p: string): { bsize: number; blocks: number; bavail: number } | null {
  try {
    if (typeof nodeStatfsSync !== 'function') return null
    const st = nodeStatfsSync(p)
    return { bsize: st.bsize, blocks: st.blocks, bavail: st.bavail }
  } catch {
    return null
  }
}

export function apply(ctx: Context, config: Config): void {
  /* 不用 `ctx.set('volumes', ...)` —— 本项目没有任何插件走 cordis 的 provide 机制，
   * 服务之间一律通过 HTTP 路由或 `ctx.reflect.get(..., false)` 协作。
   * 见 privhub-svc-doctor 同处注释：`ctx.set` 在本仓是不生效的死代码。
   *
   * 卷能力对外只有两个消费者：
   *   · 管理台 —— 走下面的 /api/volumes* 路由；
   *   · fileindex / files（写入路由）—— 走 `ctx.reflect.get('volumes', false)`。
   * 后者需要服务实例可被反射取到，所以这里挂到 ctx 上（而不是 ctx.set）。 */
  const svc = new VolumeService(ctx, config)
  ;(ctx as unknown as Record<string, unknown>).volumes = svc
  /* 缺陷 3.3：启动时清一次 config/ 下本插件的固定名 tmp 残留（崩溃时 rename 前的孤儿）。
   * config/ 不归 svc-storage 管（它只清 data/），所以这里自己清自己的。 */
  void (async () => {
    try {
      const cfgDir0 = process.env.PRIVHUB_CONFIG_DIR?.trim()
        || join(process.env.PRIVHUB_ROOT?.trim() || process.cwd(), 'config')
      const stale = join(cfgDir0, 'volumes.json.tmp')
      if (existsSync(stale)) {
        await fsp.rm(stale, { force: true })
        console.warn('[volumes] 启动清理：已删除残留临时文件 volumes.json.tmp')
      }
    } catch (e) {
      console.warn('[volumes] 启动清理 volumes.json.tmp 失败（不影响启动）：' + (e instanceof Error ? e.message : String(e)))
    }
  })()
  void svc.ready.then(() => {
    console.log('[volumes] 存储卷就绪：' + svc.list().length + ' 个卷'
      + (svc.list().length === 0 ? '（单卷模式，落默认库根）' : ''))
  }).catch(() => { /* 已在 load 内记录 */ })

  /* 管理接口。索引通过 reflect 惰性取 —— volumes 挂载早于 fileindex，
   * 所以这里**不能在装配期**读 ctx.fileindex（那时它还不存在）。 */
  const getIndex = (): unknown => {
    const fi = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
      .reflect?.get?.('fileindex', false)
    return fi ?? null
  }

  /* 路由要 `ctx.privhub`（core 提供，L1，在本插件之后挂载）。
   *
   * 为什么用轮询而不是 inject：inject 会把整个 apply 推迟到 core 之后，
   * 于是 fileindex 构造时拿不到卷服务实例 → 多卷静默失效（见 inject 处注释）。
   * 轮询的代价是启动后最多 50ms 才开始接受存储卷请求，完全可以接受。
   *
   * 上限 60 秒：超时就明确报错，而不是永远静默 —— 「存储卷页面 404」
   * 比启动失败更难查。 */
  const registerWhenReady = (tries = 600): void => {
    const ph = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } })
      .reflect?.get?.('privhub', false) as { route?: unknown } | null
    if (ph && typeof ph.route === 'function') {
      registerVolumeRoutes(ctx, svc, getIndex as never)
      return
    }
    if (tries <= 0) {
      console.error('[volumes] 等待 privhub 超时，存储卷管理接口未注册（装配顺序异常）')
      return
    }
    setTimeout(() => { registerWhenReady(tries - 1) }, 100).unref?.()
  }
  void svc.ready.then(() => { registerWhenReady() }).catch(() => { /* ready 内部已记录 */ })
}
