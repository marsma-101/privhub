/**
 * privhub-svc-doctor —— 生产自检与修复。
 *
 * ## 为什么需要这个服务
 *
 * 扁平化存储把「文件在哪」从磁盘目录结构搬进了主索引（`fileindex.json`），
 * 这带来一个本质变化：**磁盘和索引可能不一致，而两边单独看都像正常的**。
 * 典型情形：
 *
 *   - 池里有物理文件，索引里没有任何条目引用它（上传中途断电留下的孤儿）；
 *   - 索引有条目、池里字节没了（用户手工删了 `.pool` 里的文件）；
 *   - 索引记 `source='legacy'`，老库那个文件早被移走（点下载才 404）；
 *   - 两条索引指向同一个 `physicalId` 但引用计数是 1（删一个会带走另一个的字节）。
 *
 * 这些状态下服务**照常启动、页面照常打开**，只有用户点到那个具体文件时才出错。
 * 靠人肉发现是不可接受的 —— 所以自检必须能主动扫出来，修复必须能一键执行。
 *
 * ## 设计原则
 *
 * 1. **只读检查与修复严格分离。** `runChecks()` 绝不写盘；只有显式调用
 *    `repair(kind)` 才动手。自检可以在生产环境随时跑。
 * 2. **每一项检查都要给出「能不能自动修」。** 能修的带 `fixable: true` 与
 *    修复后预期结果；不能修的（如密钥丢失）给出人类可执行的处置建议。
 * 3. **不吞异常。** 检查项自己抛错时记为 `status: 'error'` 并保留原文，
 *    而不是当作「没问题」——那是最危险的一种假绿。
 *
 * @module privhub-svc-doctor
 */

import type { Context } from '@deepseek-ai/cordis'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { json, readJsonBody, readJsonStoreLenient, roleAtLeast } from '../../privhub-core/src/index'
import { checkTypesConsistency, loadExtMime, CODE_ROOT, MIME_MAP_PATH } from '../../privhub-svc-fileindex/src/nginx-types'

/** 单项检查的结论。 */
export type CheckStatus = 'ok' | 'warn' | 'error' | 'skipped'

export interface CheckResult {
  /** 稳定标识，前端与修复接口都用它。 */
  id: string
  /** 人类可读标题。 */
  title: string
  status: CheckStatus
  /** 一句话结论，直接给管理员看。 */
  detail: string
  /** 能否由程序自动修复。 */
  fixable: boolean
  /** 有问题时的具体样本（最多 20 条），便于定位而不是只报一个数。 */
  samples?: string[]
  /** 出问题时建议的人工处置（不可自动修复时必填）。 */
  advice?: string
  /** 检查耗时（毫秒）。 */
  ms?: number
}

export interface DoctorReport {
  ok: boolean
  generatedAt: number
  /** 有问题（warn/error）的项数。 */
  problems: number
  /** 可自动修复的问题数。 */
  fixableCount: number
  checks: CheckResult[]
}

/** 修复动作的返回。 */
export interface RepairResult {
  ok: boolean
  /** 做了什么（中文，直接展示）。 */
  action: string
  /** 影响条数 / 删除文件数等。 */
  affected: number
  error?: string
}

const MAX_SAMPLES = 20

/**
 * 高危修复动作：判据口径错误，一键修复会造成不可逆误删。
 * 依据：`PM交流区/报告/悬空索引安全处置分析-20261217.md`。
 *   - index-pool：漏 check 侧的 legacyFallback 排除 → 误摘 642 条（含 380 条能打开）
 *   - pool-orphan：`.pool` 伪项目 physicalId 错位 → 删 229 个池文件（含 190 个活文件）
 *   - legacy-source：生产 issue#8 的 38901 条 legacy 会被一次性摘光
 * 处置：前端不渲染按钮 + 后端 fixable:false + repair/HTTP 路由直接拒绝（三道保险）。
 * 只读 check 保留 —— 管理员仍看到真实数字，可人工离线处置。
 */
export const DISABLED_REPAIR_IDS = new Set<string>([
  'index-pool',
  'pool-orphan',
  'legacy-source',
])

/** 取消息文本，避免 `[object Object]`。 */
function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 读「我们渲染出来的」nginx 配置全文；没有就返回 `undefined`。
 *
 * ## 为什么不能随便读 `<nginxDir>/conf/nginx.conf`
 *
 * 那个路径是 **nginx 出厂自带的示例配置**（`worker_processes 1;` 那种），
 * 里面当然没有我们的 `types{}` 补充块。拿它当判据会把 33 个类型全部报成
 * "会退化成 octet-stream" —— 全是假警报。踩过这个坑。
 *
 * 真正要核对的是 `control.mjs` 渲染出来的那份。它的位置由 `control.mjs` 决定：
 * `<NGINX_DIR>/conf/nginx.conf`，但**前提是**该文件确实是我们的产物。
 * 判据：文件里出现了我们模板独有的标记（`privhub_active` upstream 名，
 * 或 `__privhub_internal` 内部前缀）。不满足就当没有渲染配置。
 *
 * 为什么值得读它：模板里的 `{{NGINX_TYPES_BLOCK}}` 如果被误删，渲染出来的配置
 * 就少了整段 `types{}`，而 `mime.types` 与 `mime-map.json` 两个源文件都还完好
 * —— 只核对源文件永远发现不了这种故障。
 */
function readRenderedNginxConfig(nginxDir: string): string | undefined {
  const p = join(nginxDir, 'conf', 'nginx.conf')
  try {
    if (!existsSync(p)) return undefined
    const text = readFileSync(p, 'utf8')
    /* 只认我们自己的产物。出厂示例配置不含这些标记。 */
    const ours = text.includes('privhub_active') || text.includes('__privhub_internal')
    return ours ? text : undefined
  } catch {
    return undefined
  }
}

export class DoctorService {
  static inject = ['privhub', 'storage']

  private ctx: Context

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  /** 主索引（容错取用：doctor 自己不能因为索引缺失而崩）。 */
  private fi(): any {
    try {
      return this.ctx.reflect?.get?.('fileindex', false) ?? null
    } catch {
      return null
    }
  }

  private get dataFiles(): string {
    return String((this.ctx as any).privhub?.dataRoot ?? '')
  }

  /**
   * 池目录的**真实路径**。
   *
   * 不能用 `String(fi.ensurePoolDir())` —— 那是 async 方法，同步取用会得到
   * 字符串 `"[object Promise]"`，于是所有池相关检查都对着一个不存在的目录跑、
   * 一律报"池尚未创建"。实测踩过：明明池里有 3 个文件，孤儿检测却报 OK。
   * 这里读 `fi.poolDir` 字段（同步、真实）。
   */
  private get poolDir(): string {
    const fi = this.fi()
    try {
      const p = fi?.poolDir
      if (typeof p === 'string' && p !== '') return p
    } catch { /* 落到默认推算 */ }
    return join(this.dataFiles, '.pool')
  }

  /**
   * 跑全部检查。**纯只读**，任何一项抛错都记为 error 而不是中断整轮。
   */
  async runChecks(): Promise<DoctorReport> {
    const checks: CheckResult[] = []
    const push = async (
      id: string,
      title: string,
      fixable: boolean,
      fn: () => Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>>,
    ): Promise<void> => {
      const t0 = Date.now()
      /* 后端第一道保险：即使某个 check 函数仍返回 fixable:true，高危 id 也必须在
       * runChecks 出口被压成 false。注意 `...r` 会覆盖 fixable，故在 spread 之后再压一次。 */
      const allowedFixable = fixable && !DISABLED_REPAIR_IDS.has(id)
      try {
        const r = await fn()
        const c = { id, title, fixable: allowedFixable, ms: Date.now() - t0, ...r } as CheckResult
        if (DISABLED_REPAIR_IDS.has(id)) c.fixable = false
        checks.push(c)
      } catch (e) {
        const c = {
          id, title, fixable: allowedFixable, ms: Date.now() - t0,
          status: 'error',
          detail: '检查本身失败：' + msgOf(e),
          advice: '这一项没能完成检查，不能当作通过。请查看服务日志。',
        } as CheckResult
        if (DISABLED_REPAIR_IDS.has(id)) c.fixable = false
        checks.push(c)
      }
    }

    await push('fileindex', '主索引可用性', false, async () => this.checkIndex())
    await push('index-pool', '索引 ↔ 池 一致性', true, async () => this.checkIndexPool())
    await push('pool-orphan', '池内孤儿文件', true, async () => this.checkPoolOrphan())
    await push('legacy-source', '老库来源可达性', true, async () => this.checkLegacy())
    await push('encryption', '文件库加密模式', false, async () => this.checkEncryption())
    await push('secret', '密钥可用性', false, async () => this.checkSecret())
    await push('trash', '回收站一致性', true, async () => this.checkTrash())
    await push('nginx', 'nginx 直读链路', false, async () => this.checkNginx())
    await push('mime-types', '直读 MIME 类型表', false, async () => this.checkMimeTypes())

    const problems = checks.filter((c) => c.status === 'warn' || c.status === 'error').length
    const fixableCount = checks.filter((c) => (c.status === 'warn' || c.status === 'error') && c.fixable).length
    return {
      ok: problems === 0,
      generatedAt: Date.now(),
      problems,
      fixableCount,
      checks,
    }
  }

  /* ---------------- 各项检查 ---------------- */

  private async checkIndex(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const fi = this.fi()
    if (!fi) {
      return {
        status: 'error',
        detail: '主索引服务未挂载 —— 扁平存储无法工作，所有文件都读不到',
        advice: 'privhub-svc-fileindex 插件未装配或加载失败。检查插件目录是否存在、启动日志里有没有它的报错。',
      }
    }
    const all = typeof fi.all === 'function' ? fi.all() : []
    const files = all.filter((e: any) => !e.isDir).length
    const dirs = all.length - files
    if (all.length === 0) {
      return {
        status: 'warn',
        detail: '主索引为空（0 条目）。新库尚未登记任何文件；若库里本该有文件，说明索引丢了',
        advice: '老库请用「存储迁移 → 扫描」重建；新布局可用重建功能扫磁盘恢复。',
        fixable: true,
      } as any
    }
    return { status: 'ok', detail: `索引正常：${files} 个文件、${dirs} 个目录`, fixable: false } as any
  }

  /**
   * 索引 → 池：每个 `source='pool'` 的条目，其物理文件必须真实存在且大小吻合。
   * 这是**最致命**的一类不一致：页面上看得见、点开 404。
   */
  private async checkIndexPool(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const fi = this.fi()
    if (!fi || typeof fi.all !== 'function') {
      return { status: 'skipped', detail: '主索引不可用，跳过', fixable: false } as any
    }
    const missing: string[] = []
    const sizeBad: string[] = []
    /** 索引标 pool、字节却在老布局目录里的条目（能正常读，只是没进池）。 */
    const legacyLayout: string[] = []
    /* 2026-12-13：样本数组只保留前 MAX_SAMPLES 条，**真实总数单独累计**。
     * 此前 detail 直接写 `missing.length`，而它被截断在 20 —— 实测 262 条悬空却报「有 20 个」，
     * 管理员会以为只有 20 个问题、修完就干净了。样本仍是前 20 条，总数如实。 */
    let missingTotal = 0
    let sizeBadTotal = 0
    let legacyTotal = 0
    let checked = 0
    for (const e of fi.all() as any[]) {
      if (e.isDir || e.source !== 'pool' || !e.physicalId) continue
      checked++
      const abs = typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
      if (!abs || !existsSync(abs)) {
        /* 老布局回退（2026-11-17 修）：改造前上传的文件直接落在
         * `<dataFiles>/<project>/<文件名>`，索引里却没有对应的池字节。
         * 读路径有 legacy 回退（auth.ts 的降级分支），所以**页面能正常打开**，
         * 把它报成「打开会 404」是误报 —— 实测：这 3 个文件下载返回 200。
         *
         * 这里单独归为「未进池」而不是「缺失」：它不是损坏，只是还没搬进扁平池，
         * 用「库搬迁 / 老库迁移」跑一次就能收敛。混进 missing 会让管理员以为
         * 数据丢了，进而点「修复」把好文件从索引里摘掉 —— 那才是真的丢。 */
        const legacyAbs = this.legacyFallbackPath(e)
        if (legacyAbs && existsSync(legacyAbs)) {
          legacyTotal++
          if (legacyLayout.length < MAX_SAMPLES) legacyLayout.push(`${e.project}/${e.virtualPath}`)
          continue
        }
        missingTotal++
        if (missing.length < MAX_SAMPLES) missing.push(`${e.project}/${e.virtualPath}`)
        continue
      }
      try {
        const st = statSync(abs)
        /* 索引里的 size 是**明文**大小；密文条目磁盘上会多 36 字节，
         * 所以只在「磁盘比索引小」时判定异常（解密后不可能变小以外的偏差）。 */
        if (st.size < e.size) {
          sizeBadTotal++
          if (sizeBad.length < MAX_SAMPLES) sizeBad.push(`${e.project}/${e.virtualPath}（索引 ${e.size}，磁盘 ${st.size}）`)
        }
      } catch (e2) {
        missingTotal++
        if (missing.length < MAX_SAMPLES) missing.push(`${e.project}/${e.virtualPath}（stat 失败：${msgOf(e2)}）`)
      }
    }
    if (missingTotal > 0) {
      return {
        status: 'error',
        detail: `有 ${missingTotal} 个索引条目指向的物理文件已不存在（页面能看见但打开会 404）`,
        samples: missing,
        fixable: false,
        advice: '已禁用自动修复，需人工离线处置：现有 repair 口径漏了本检查里的 legacyFallback 排除，'
          + '一键修复会连能正常打开的条目一起摘除（实测 642 条，含 380 条能打开）。'
          + '请在隔离副本上按《悬空索引安全处置分析》分档核实后再人工处理，不要点一键修复。',
      } as any
    }
    if (sizeBadTotal > 0) {
      return {
        status: 'warn',
        detail: `有 ${sizeBadTotal} 个文件的磁盘大小小于索引登记值（可能被截断）`,
        samples: sizeBad,
        fixable: false,
        advice: '这些文件可能不完整。从备份恢复，或重新上传。',
      } as any
    }
    /* 未进池（老布局）：不是错误，但值得提示 —— 用「库搬迁」跑一次即可收敛。
     * 放在 missing 之后判断，所以真的缺失优先报 error（那才需要人管）。 */
    if (legacyTotal > 0) {
      return {
        status: 'warn',
        detail: `有 ${legacyTotal} 个文件仍在老布局目录里（能正常打开，只是还没进扁平池）`,
        samples: legacyLayout,
        fixable: false,
        advice: '这不是数据损坏：文件读路径有回退，内容完好。到「存储 → 🚚 库搬迁」跑一次，'
          + '它们就会被搬进扁平池并按你选的形态重新落盘。',
      } as any
    }
    return { status: 'ok', detail: `已核对 ${checked} 个池内文件，物理字节全部就位`, fixable: false } as any
  }

  /**
   * 老布局回退路径：`<dataFiles>/<project>/<virtualPath>`。
   *
   * 改造前的上传直接落在项目目录里（没有扁平池）。读路径对这种条目有降级分支，
   * 所以文件其实是好的。doctor 用它区分「没进池」和「真的丢了」。
   * 拿不到 dataFiles 或字段缺失时返回 null（按缺失处理，保守方向）。
   */
  private legacyFallbackPath(e: { project?: unknown; virtualPath?: unknown }): string | null {
    const proj = String(e.project ?? '')
    const vp = String(e.virtualPath ?? '')
    if (proj === '' || vp === '') return null
    /* 必须用**文件库根**（fileindex.dataFiles），不是本类的 dataFiles ——
     * 后者是系统数据根（privhub.dataRoot），两者在分离部署下不同盘，
     * 拼出来的路径必然不存在，表现为「修了但没效果」。 */
    const fi = this.fi() as { dataFiles?: unknown } | null
    let root = ''
    try {
      const v = fi?.dataFiles
      if (typeof v === 'string' && v !== '') root = v
    } catch { root = '' }
    if (root === '') return null
    return join(root, proj, ...vp.split('/'))
  }

  /** 池 → 索引：池里存在但没有任何索引条目引用的文件（孤儿，纯占盘）。 */
  private async checkPoolOrphan(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const fi = this.fi()
    if (!fi) return { status: 'skipped', detail: '主索引不可用，跳过', fixable: false } as any
    const pool = this.poolDir
    if (!existsSync(pool)) return { status: 'ok', detail: '池目录尚未创建（还没有任何文件）', fixable: false } as any
    let names: string[] = []
    try { names = readdirSync(pool) } catch (e) { return { status: 'error', detail: '读不了池目录：' + msgOf(e), fixable: false } as any }

    const referenced = new Set<string>()
    for (const e of (typeof fi.all === 'function' ? fi.all() : []) as any[]) {
      if (e.physicalId) referenced.add(String(e.physicalId))
    }
    const orphans: string[] = []
    /* 真实孤儿总数单独累计（samples 截断在 MAX_SAMPLES，不能拿它当总数）。 */
    let orphanTotal = 0
    let bytes = 0
    for (const nm of names) {
      /* `.part` 是迁移/上传的临时文件，启动时会清；这里单独提示。 */
      const id = nm.replace(/\.[^.]*$/, '')
      if (nm.endsWith('.part')) continue
      if (!referenced.has(id)) {
        orphanTotal++
        if (orphans.length < MAX_SAMPLES) orphans.push(nm)
        try { bytes += statSync(join(pool, nm)).size } catch { /* 竞态下文件可能刚被删 */ }
      }
    }
    if (orphanTotal > 0) {
      return {
        status: 'warn',
        detail: `池里有 ${orphanTotal} 个文件没有任何索引条目引用（约 ${Math.round(bytes / 1024)} KB 纯占盘）`,
        samples: orphans,
        fixable: false,
        advice: '已禁用自动修复，需人工离线处置：引用集因 .pool 伪项目 physicalId 错位而天然错判，'
          + '一键删除会误删活文件（实测 229 个池文件含 190 个活文件）。请人工核对 physicalId 映射后再处理。',
      } as any
    }
    return { status: 'ok', detail: `池内 ${names.length} 个文件全部有索引引用`, fixable: false } as any
  }

  /** 老库条目：`legacyPath` 指向的文件必须还能读到。 */
  private async checkLegacy(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const fi = this.fi()
    if (!fi) return { status: 'skipped', detail: '主索引不可用，跳过', fixable: false } as any
    const legacy = ((typeof fi.all === 'function' ? fi.all() : []) as any[])
      .filter((e) => !e.isDir && e.source === 'legacy')
    if (legacy.length === 0) {
      return { status: 'ok', detail: '没有待迁移的老库条目', fixable: false } as any
    }
    const lost: string[] = []
    /* 真实失效总数单独累计：samples 被 MAX_SAMPLES=20 截断，拿 lost.length 当总数
     * 会把生产 issue#8 的 38901 条少报成 20，进一步诱导管理员点「一键修复」。 */
    let lostTotal = 0
    for (const e of legacy) {
      const abs = typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
      if (!abs || !existsSync(abs)) {
        lostTotal++
        if (lost.length < MAX_SAMPLES) lost.push(`${e.project}/${e.virtualPath}`)
      }
    }
    if (lostTotal > 0) {
      return {
        status: 'error',
        detail: `${lostTotal} 个老库条目指向的源文件已不在原位置（迁移会失败、下载会 404）`,
        samples: lost,
        fixable: false,
        advice: '已禁用自动修复，需人工离线处置：一键摘除在生产 issue#8 场景会摘掉 38901 行索引。'
          + '若老库整体搬移过，请先用「存储迁移」重新指定老库位置并扫描，而不是摘除条目。',
      } as any
    }
    return {
      status: 'warn',
      detail: `还有 ${legacy.length} 个文件停留在老库、尚未搬进新池`,
      fixable: false,
      advice: '到「存储迁移」页点「开始搬运」把它们转入新库（加密的会自动解密成明文）。',
    } as any
  }

  /** 加密模式：文件库应当是明文（nginx 直读的前提）。 */
  private async checkEncryption(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const st: any = this.ctx.storage
    const plain = st?.fileLibPlain === true
    if (!plain) {
      return {
        status: 'warn',
        detail: '文件库仍处于加密模式 —— 文件在磁盘上是 PHENC1 密文，nginx 无法直读（只能由 Node 转发）',
        advice: '设置 PRIVHUB_PLAIN_FILELIB=1 或在管理端开启「明文存储」，重启后新写入的文件即为明文；已有文件用「存储迁移」转明文。',
      } as any
    }
    return { status: 'ok', detail: '文件库明文模式已开启（系统 JSON 与审计记录仍加密）', fixable: false } as any
  }

  /**
   * 密钥：丢了 = 系统数据不可恢复，必须在自检里显著提示。
   *
   * `keyOrigin` 有**四种**取值（见 privhub-svc-storage 的同名字段）：
   *
   * | 取值 | 含义 | 判定 |
   * |---|---|---|
   * | `env` | 来自 `PRIVHUB_SECRET` 环境变量 | warn：能跑，但换机器/漏传变量就解不开 |
   * | `file` | 读到已存在的 `data/secret.key` | ok |
   * | `generated` | 首次运行**自动生成并写入** `data/secret.key` | ok |
   * | `unknown` | 上面都不是 | error：真的说不清密钥在哪 |
   *
   * ⚠ `generated` 曾经被判成 error —— 那是错的，而且危害不小：它是最常见的
   * 生产状态（新装系统第一次启动就会走到），把它报成故障会让运维去"修"一个
   * 本来正常的东西。自检报假警报比不检查更糟。
   */
  private async checkSecret(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const st: any = this.ctx.storage
    const origin = String(st?.keyOrigin ?? 'unknown')
    if (origin === 'env') {
      return {
        status: 'warn',
        detail: '密钥来自环境变量 PRIVHUB_SECRET（而不是 data/secret.key 文件）',
        advice: '环境变量一旦改动或遗漏，已有系统数据将无法解密。生产环境建议固定使用 data/secret.key 并纳入备份。',
      } as any
    }
    if (origin === 'file') {
      return { status: 'ok', detail: '密钥来自 data/secret.key，请确保它与数据一起备份', fixable: false } as any
    }
    if (origin === 'generated') {
      /* 首次运行时自动生成并落盘 —— 密钥确实在 data/secret.key 里，
       * 与 'file' 同样安全，唯一要做的是提醒把它纳入备份。 */
      return {
        status: 'ok',
        detail: '密钥由系统首次运行时自动生成，已写入 data/secret.key（请确保它与数据一起备份）',
        fixable: false,
      } as any
    }
    return {
      status: 'error',
      detail: '无法确认密钥来源（keyOrigin=' + origin + '）',
      advice: '检查 data/secret.key 是否存在且为 32 字节；该文件丢失意味着已有系统数据不可恢复。',
    } as any
  }

  /** 回收站：虚拟条目必须仍指向可用的物理字节。 */
  private async checkTrash(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const fi = this.fi()
    if (!fi || typeof fi.listTrash !== 'function') {
      return { status: 'skipped', detail: '主索引不可用，跳过', fixable: false } as any
    }
    const list = fi.listTrash() as any[]
    if (list.length === 0) return { status: 'ok', detail: '回收站为空', fixable: false } as any
    const broken: string[] = []
    /* 真实断链总数单独累计（samples 截断在 MAX_SAMPLES）。 */
    let brokenTotal = 0
    for (const e of list) {
      if (e.isDir) continue
      const abs = typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
      if (!abs || !existsSync(abs)) {
        brokenTotal++
        if (broken.length < MAX_SAMPLES) broken.push(`${e.project}/${e.virtualPath}`)
      }
    }
    if (brokenTotal > 0) {
      return {
        status: 'warn',
        detail: `回收站里有 ${brokenTotal} 个文件已无物理字节（无法恢复，到期会被清掉）`,
        samples: broken,
        fixable: true,
        advice: '可自动修复：把这些无法恢复的条目从回收站移除。',
      } as any
    }
    return { status: 'ok', detail: `回收站 ${list.length} 个条目，物理字节全部完好`, fixable: false } as any
  }

  /** nginx 直读链路：二进制是否就位、当前是否真的在 nginx 后面。 */
  private async checkNginx(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    const behind = process.env.PRIVHUB_BEHIND_NGINX === '1'
    const nginxName = process.platform === 'win32' ? 'nginx.exe' : 'nginx'
    /* 稳定层优先：蓝绿下 codeRoot 指向 release 槽，runtime/ 从不随 release 发布，
     * 真正的 nginx 在 <PRIVHUB_HOME>/runtime/nginx/（control.mjs:53 用的就是它）。
     * 优先级：PRIVHUB_NGINX_DIR（让 advice 真正生效）> 稳定层 > codeRoot 回退。 */
    const home = process.env.PRIVHUB_HOME?.trim()
    const codeRoot = String((this.ctx as any).privhub?.codeRoot ?? process.cwd())
    const nginxDir = process.env.PRIVHUB_NGINX_DIR?.trim()
      || (home ? join(home, 'runtime', 'nginx') : '')
      || join(codeRoot, 'runtime', 'nginx')
    const exe = join(nginxDir, nginxName)
    const hasBin = existsSync(exe)
    if (behind && hasBin) {
      return { status: 'ok', detail: 'nginx 已就位且当前运行在它后面（文件由 nginx 直读发送）', fixable: false } as any
    }
    if (!behind && hasBin) {
      return {
        status: 'warn',
        detail: '当前是直连 Node 模式，文件由 Node 转发（功能正常，但没走 nginx 直读）',
        advice: '生产部署请用 runtime/control.mjs 启动（npm run runtime），文件才会经 nginx 直读。',
      } as any
    }
    if (behind && !hasBin) {
      return {
        status: 'error',
        detail: '进程标记为运行在 nginx 后面，但找不到 nginx 二进制：' + exe,
        advice: '把 nginx 解压到 runtime/nginx/，或用 PRIVHUB_NGINX_DIR 指向已有安装。',
      } as any
    }
    return {
      status: 'warn',
      detail: '未安装 nginx，且当前是直连模式（文件由 Node 转发）',
      advice: '需要 nginx 直读时，把 nginx 解压到 runtime/nginx/。',
    } as any
  }

  /**
   * 直读 MIME 类型表是否覆盖了所有该覆盖的扩展名。
   *
   * 为什么单独查这一项：直读分支的 `Content-Type` **完全由 nginx** 按 accel URI
   * 的扩展名查 `types{}` 决定，上游 Node 给的响应头被忽略。而 nginx 自带
   * `conf/mime.types` 缺项（实测缺 `md`），缺了会退化成 `application/octet-stream`
   * —— 浏览器不内联预览、直接弹下载，但文件本身完全正常、下载下来也对。
   *
   * 也就是说：**这是一类"用户看得见、日志看不见"的缺陷**，只有主动核对类型表
   * 才能发现。MIME 表与 nginx `types{}` 现在同源于 `runtime/mime-map.json`，
   * 所以正常情况下这里恒为 ok；报错说明有人绕过了生成器或删了表。
   */
  private async checkMimeTypes(): Promise<Omit<CheckResult, 'id' | 'title' | 'fixable' | 'ms'>> {
    /* ⚠ 稳定层优先：蓝绿下 PRIVHUB_HOME 是可靠锚点（control.mjs:687 注入每个槽），
     * runtime/ 从不随 release 发布，所以 release 槽里 join(CODE_ROOT,'runtime') 落空。
     * 先认 PRIVHUB_NGINX_DIR，再认 <PRIVHUB_HOME>/runtime/nginx，最后才回退到
     * 本模块相对路径（直连开发模式 / --spawn 测试根下用）。 */
    const home = process.env.PRIVHUB_HOME?.trim()
    const nginxDir = process.env.PRIVHUB_NGINX_DIR?.trim()
      || (home ? join(home, 'runtime', 'nginx') : '')
      || join(CODE_ROOT, 'runtime', 'nginx')
    const mapFile = MIME_MAP_PATH
    if (!existsSync(mapFile)) {
      return {
        status: 'error',
        detail: 'MIME 映射表缺失：' + mapFile,
        advice: '读路径的 MIME 依赖它，缺了会让所有文件退化成 application/octet-stream。'
          + '从发布包里恢复 runtime/mime-map.json。',
      } as any
    }
    /* 没有 nginx 二进制时无法核对它的 mime.types —— 但这不是故障：
     * 直连模式下 Node 自己发头，用的是同一份 JSON，不受影响。 */
    const exe = join(nginxDir, process.platform === 'win32' ? 'nginx.exe' : 'nginx')
    if (!existsSync(exe)) {
      return {
        status: 'skipped',
        detail: '未安装 nginx，无法核对 types{}（直连模式下 MIME 由 Node 按同一份 JSON 决定，不受影响）',
        fixable: false,
      } as any
    }
    try {
      /* 有渲染后的配置就按它核对 —— 这是唯一能抓到「模板里的
       * {{NGINX_TYPES_BLOCK}} 被删掉」的判据（那种情况下 mime.types 与
       * mime-map.json 都还完好，只有实际配置里少了那段）。 */
      const rendered = readRenderedNginxConfig(nginxDir)
      const r = checkTypesConsistency(nginxDir, rendered)
      if (r.error) {
        return { status: 'error', detail: 'MIME 表读取失败：' + r.error, advice: '检查 runtime/mime-map.json 是否是合法 JSON。' } as any
      }
      if (!r.ok) {
        return {
          status: 'error',
          detail: '这些扩展名直读会退化成 octet-stream：' + r.degraded.join(', '),
          samples: r.degraded.slice(0, MAX_SAMPLES),
          advice: rendered
            ? '已渲染的 nginx 配置里缺少这些类型声明 —— 检查 nginx.conf.template 的 {{NGINX_TYPES_BLOCK}} 占位符是否还在，然后重新生成配置并重载 nginx。'
            : '把缺失项补进 runtime/mime-map.json（nginx types{} 由它生成），然后重载 nginx。',
        } as any
      }
      const n = Object.keys(loadExtMime()).length
      return {
        status: 'ok',
        detail: `MIME 表 ${n} 项，${rendered ? '已渲染的 nginx 配置' : 'nginx types{}'}覆盖全部声明，直读类型正确`,
        fixable: false,
      } as any
    } catch (e) {
      return { status: 'error', detail: 'MIME 一致性核对失败：' + msgOf(e), advice: '查看服务日志。' } as any
    }
  }

  /* ---------------- 修复 ---------------- */

  /**
   * 执行一项修复。**只修 `runChecks` 明确标了 `fixable: true` 的项。**
   * 每一项都返回做了什么、影响多少条，便于管理员确认。
   */
  async repair(id: string): Promise<RepairResult> {
    /* 服务端第二道保险：不经 HTTP 路由的直接调用也必须被拒。 */
    if (DISABLED_REPAIR_IDS.has(id)) {
      return {
        ok: false, action: '', affected: 0,
        error: 'PRIVHUB_REPAIR_DISABLED：' + id + ' 的修复动作已禁用（判据口径错误，一键修复会不可逆误删），请人工离线处置。',
      }
    }
    const fi = this.fi()
    switch (id) {
      case 'index-pool': {
        if (!fi) return { ok: false, action: '', affected: 0, error: '主索引不可用' }
        const dead: string[] = []
        for (const e of fi.all() as any[]) {
          if (e.isDir || e.source !== 'pool' || !e.physicalId) continue
          const abs = typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
          if (!abs || !existsSync(abs)) dead.push(e.id)
        }
        let n = 0
        for (const eid of dead) {
          try { if (fi.removeEntry(eid)) n++ } catch { /* 单条失败不中断整批 */ }
        }
        try { await fi.flushNow() } catch { /* 落盘失败下面会体现为 affected 与预期不符 */ }
        return { ok: true, action: `摘除 ${n} 个指向已消失字节的索引条目`, affected: n }
      }
      case 'pool-orphan': {
        if (!fi) return { ok: false, action: '', affected: 0, error: '主索引不可用' }
        const pool = this.poolDir
        if (!existsSync(pool)) return { ok: true, action: '池目录不存在，无需清理', affected: 0 }
        const referenced = new Set<string>()
        for (const e of fi.all() as any[]) if (e.physicalId) referenced.add(String(e.physicalId))
        let n = 0
        for (const nm of readdirSync(pool)) {
          if (nm.endsWith('.part')) continue
          const pid = nm.replace(/\.[^.]*$/, '')
          if (referenced.has(pid)) continue
          try { (await import('node:fs/promises')).unlink(join(pool, nm)); n++ } catch { /* 竞态：可能刚被删 */ }
        }
        return { ok: true, action: `删除 ${n} 个无人引用的池文件`, affected: n }
      }
      case 'legacy-source': {
        if (!fi) return { ok: false, action: '', affected: 0, error: '主索引不可用' }
        const dead: string[] = []
        for (const e of fi.all() as any[]) {
          if (e.isDir || e.source !== 'legacy') continue
          const abs = typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
          if (!abs || !existsSync(abs)) dead.push(e.id)
        }
        let n = 0
        for (const eid of dead) {
          try { if (fi.removeEntry(eid)) n++ } catch { /* 同上 */ }
        }
        try { await fi.flushNow() } catch { /* 同上 */ }
        return { ok: true, action: `摘除 ${n} 个源文件已不存在的老库条目`, affected: n }
      }
      case 'trash': {
        if (!fi) return { ok: false, action: '', affected: 0, error: '主索引不可用' }
        const dead: string[] = []
        for (const e of fi.listTrash() as any[]) {
          if (e.isDir) continue
          const abs = typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
          if (!abs || !existsSync(abs)) dead.push(e.id)
        }
        let n = 0
        for (const eid of dead) {
          try { if (fi.removeEntry(eid)) n++ } catch { /* 同上 */ }
        }
        try { await fi.flushNow() } catch { /* 同上 */ }
        return { ok: true, action: `从回收站移除 ${n} 个已无字节的条目`, affected: n }
      }
      default:
        return { ok: false, action: '', affected: 0, error: '这一项不支持自动修复：' + id }
    }
  }

  /**
   * 三类对账差异报告（bp-3C §1.2 / §二 / §7.2）。
   * 只读：孤儿（盘有索引无）、悬空（索引有盘无）、损坏（两边都有但内容指纹不符）。
   * 「回收站中」条目留在索引内、字节仍在，不因对账判悬空。
   */
  async diffReport(): Promise<{
    ok: boolean; at: number; orphans: any[]; dangling: any[]; corrupt: any[]
    totals: { orphans: number; dangling: number; corrupt: number }
  }> {
    const fi = this.fi()
    const entries: any[] = fi && typeof (fi as any).all === 'function' ? (fi as any).all() : []
    const active = entries.filter((e) => !e.isDir && !e.trashed)
    const referenced = new Set<string>()
    const dangling: any[] = []
    const corrupt: any[] = []
    for (const e of active) {
      if (e.physicalId) referenced.add(String(e.physicalId))
      const abs = typeof fi?.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
      if (!abs || !existsSync(abs)) {
        const legacy = this.legacyFallbackPath(e)
        if (legacy && existsSync(legacy)) continue
        dangling.push({
          id: 'dangling:' + e.id, kind: 'dangling', entryId: e.id,
          project: String(e.project ?? ''), virtualPath: String(e.virtualPath ?? ''),
          suggestedAction: 'recover',
          detail: '索引有条目但盘上无字节（可从备份或源恢复后重扫，或删索引）',
        })
        continue
      }
      try {
        const st = statSync(abs)
        if (st.size < Number(e.size ?? 0)) {
          corrupt.push({
            id: 'corrupt:' + e.id, kind: 'corrupt', entryId: e.id,
            project: String(e.project ?? ''), virtualPath: String(e.virtualPath ?? ''),
            physicalPath: abs, suggestedAction: 'restore-backup',
            detail: '磁盘字节小于索引登记值（可能被截断；告警并从备份恢复，不自动覆盖）',
          })
        }
      } catch (err) {
        dangling.push({
          id: 'dangling:' + e.id, kind: 'dangling', entryId: e.id,
          project: String(e.project ?? ''), virtualPath: String(e.virtualPath ?? ''),
          suggestedAction: 'recover', detail: '物理文件 stat 失败：' + msgOf(err),
        })
      }
    }
    const orphans: any[] = []
    const pool = this.poolDir
    if (existsSync(pool)) {
      for (const nm of readdirSync(pool)) {
        if (nm.endsWith('.part')) continue
        const pid = nm.replace(/\.[^.]*$/, '')
        if (referenced.has(pid) || referenced.has(nm)) continue
        const abs = join(pool, nm)
        if (!existsSync(abs)) continue
        orphans.push({
          id: 'orphan:' + nm, kind: 'orphan', physicalName: nm, physicalPath: abs,
          size: statSync(abs).size, suggestedAction: 'adopt',
          detail: '盘上物理文件无索引引用（收编补登记或确认删除字节）',
        })
      }
    }
    return {
      ok: true, at: Date.now(), orphans, dangling, corrupt,
      totals: { orphans: orphans.length, dangling: dangling.length, corrupt: corrupt.length },
    }
  }

  /**
   * 逐条原子处置（bp-3C §二）：仅系统管理员、二次确认；确认删除字节另写明确说明；
   * 共享字节保护；字节动作、索引变更流水与审计一起成功或保持原状；部分成功不中断整批。
   */
  async resolveDiff(
    itemId: string,
    action: 'adopt' | 'purge' | 'recover' | 'delete-index' | 'restore-backup',
    confirm: boolean,
    reason: string,
    actor: string,
  ): Promise<{ ok: boolean; status: 'done' | 'skipped'; action: string; detail: string; error?: string }> {
    if (!confirm) return { ok: false, status: 'skipped', action: '', detail: '', error: '需要二次确认（confirm=true）' }
    if (action === 'purge' && !reason.trim()) {
      return { ok: false, status: 'skipped', action: '', detail: '', error: '确认删除字节须额外写明确认说明' }
    }
    const diff = await this.diffReport()
    const all = [...diff.orphans, ...diff.dangling, ...diff.corrupt]
    const item = all.find((x) => x.id === itemId)
    if (!item) return { ok: false, status: 'skipped', action: '', detail: '', error: '差异条目不存在或已处置' }
    const fi = this.fi()
    if (!fi) return { ok: false, status: 'skipped', action: '', detail: '', error: '主索引不可用' }
    const ctxAny = this.ctx as any
    const auditLog = async (act: string, target: string, detail: string): Promise<void> => {
      try { await ctxAny.audit?.log?.({ user: actor, action: act, target, detail }) } catch { /* 审计不阻断 */ }
      try { await ctxAny.ledger?.entry?.({ actor, action: act, target, detail, source: 'plugin' }) } catch { /* 账本不阻断 */ }
    }
    try {
      if (item.kind === 'orphan') {
        if (action === 'adopt') {
          const api = (fi as any).api
          if (!api?.register) return { ok: false, status: 'skipped', action: '', detail: '', error: 'I3.register 不可用，登记成功前不动源字节' }
          const nm = String(item.physicalName)
          const bytes = readFileSync(String(item.physicalPath))
          const md5 = createHash('md5').update(bytes).digest('hex')
          /* 归属不明按可配置默认项目处理并告警（3-C §二 1）；登记成功前不动源字节。 */
          const project = String(process.env.PRIVHUB_G20_PROJECT?.trim() || 'privhub')
          const reg = api.register({
            physical_name: nm, volume_id: '', physical_path: item.physicalPath,
            original_name: nm, size_bytes: bytes.length, md5,
            project_id: project, logical_path: nm, actor,
          })
          if (!reg?.ok) return { ok: false, status: 'skipped', action: '', detail: '', error: reg?.error ?? '孤儿收编登记失败（源字节未动）' }
          await auditLog('doctor:diff-adopt', nm, `孤儿收编补登记 snowflake=${reg.value?.snowflake_id ?? ''}`)
          return { ok: true, status: 'done', action: '孤儿收编', detail: '登记成功才生效，源字节未动' }
        }
        if (action === 'purge') {
          /* 共享字节保护：若此刻已被任何在用条目引用，只清索引、不删字节。 */
          const refs = ((fi as any).all?.() ?? []).filter((e: any) => !e.isDir && !e.trashed
            && (e.physicalId === item.physicalName || e.physical_name === item.physicalName))
          if (refs.length > 0) {
            await auditLog('doctor:diff-purge-shared', item.physicalName, '共享字节保护：跳过删字节，仅清多余索引')
            return { ok: true, status: 'skipped', action: '共享字节保护', detail: '字节被 ' + refs.length + ' 个在用条目引用，未删字节' }
          }
          const { unlinkSync } = await import('node:fs')
          unlinkSync(String(item.physicalPath))
          await auditLog('doctor:diff-purge', item.physicalName, '孤儿确认删除字节：' + reason.trim())
          return { ok: true, status: 'done', action: '孤儿确认删除', detail: '字节已真删并写审计' }
        }
      }
      if (item.kind === 'dangling') {
        if (action === 'delete-index') {
          const removed = (fi as any).removeEntry?.(item.entryId)
          if (!removed) return { ok: false, status: 'skipped', action: '', detail: '', error: '删索引失败（未触碰字节）' }
          try { await (fi as any).flushNow?.() } catch { /* 落盘失败由后续对账暴露 */ }
          await auditLog('doctor:diff-delete-index', item.entryId, '悬空删索引（不触碰字节）')
          return { ok: true, status: 'done', action: '悬空删索引', detail: '仅删索引条目并记流水与审计' }
        }
        if (action === 'recover') {
          const e = (fi as any).get?.(item.entryId)
          const abs = e && typeof fi.resolvePhysical === 'function' ? fi.resolvePhysical(e) : null
          if (!abs || !existsSync(abs)) {
            return { ok: false, status: 'skipped', action: '', detail: '', error: '备份或源文件尚未恢复，字节仍不存在；未改动索引' }
          }
          await auditLog('doctor:diff-recover', item.entryId, '悬空找回字节后重扫核对通过')
          return { ok: true, status: 'done', action: '悬空找回', detail: '字节已恢复，重扫核对通过' }
        }
      }
      if (item.kind === 'corrupt' && action === 'restore-backup') {
        await auditLog('doctor:diff-corrupt-alert', item.entryId, '损坏告警：需人工从备份恢复，禁止自动覆盖现有字节')
        return { ok: true, status: 'skipped', action: '损坏告警', detail: '已写告警与审计；按备份管理口径恢复后强制重跑对账' }
      }
      return { ok: false, status: 'skipped', action: '', detail: '', error: '该类差异不支持此处置动作：' + item.kind + '/' + action }
    } catch (e) {
      return { ok: false, status: 'skipped', action: '', detail: '', error: '处置失败（保持原状）：' + msgOf(e) }
    }
  }
}

export const name = 'privhub-svc-doctor'
export const inject = ['privhub', 'storage']

export function apply(ctx: Context): void {
  const svc = new DoctorService(ctx)
  /* 不用 `ctx.set('doctor', ...)` —— 本项目没有任何插件走 cordis 的 provide 机制，
   * 那需要在插件上声明 `provide`，漏了就是启动期挂载失败（实测报
   * `cannot set property "doctor" without provide`）。服务的唯一暴露面是
   * 下面的 HTTP 路由，够用了。 */

  const route = (ctx as any).privhub?.route?.bind((ctx as any).privhub)
  if (typeof route !== 'function') {
    /* 装配失败必须吼出来：静默少一个插件，表现就是"自检接口 404"，
     * 而管理员会以为系统没问题。 */
    console.error('[doctor] 未能拿到 privhub.route，自检接口不可用（装配顺序异常）')
    return
  }

  /** 自检：只读，管理员随时可跑；优先于自动调度，进行中重复点击返回 409。 */
  let manualRunning = false
  route('/privhub/api/doctor/check', async (req: any, res: any) => {
    const u = (ctx as any).privhub.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'system_admin')) return json(res, 403, { ok: false, error: '仅系统管理员可执行自检' })
    if (manualRunning) return json(res, 409, { ok: false, error: '对账进行中' })
    manualRunning = true
    try {
      const report = await svc.runChecks()
      json(res, 200, report)
    } catch (e) {
      json(res, 500, { ok: false, error: '自检失败：' + msgOf(e) })
    } finally { manualRunning = false }
  }, 'doctor-check')

  /** 修复：只接受 runChecks 标了 fixable 的 id。 */
  route('/privhub/api/doctor/repair', async (req: any, res: any) => {
    const u = (ctx as any).privhub.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'system_admin')) return json(res, 403, { ok: false, error: '仅系统管理员可执行修复' })
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ id?: string }>(req, res)
    if (body === null) return
    const id = String(body.id ?? '').trim()
    if (id === '') return json(res, 400, { ok: false, error: '缺少 id' })
    /* 第三道保险：路由层直接拒绝，连 repair() 都不进；错误码明确便于审计与排障。 */
    if (DISABLED_REPAIR_IDS.has(id)) {
      return json(res, 400, {
        ok: false,
        error: 'PRIVHUB_REPAIR_DISABLED：' + id + ' 的修复动作已禁用，需人工离线处置',
      })
    }
    try {
      const r = await svc.repair(id)
      json(res, r.ok ? 200 : 400, r)
    } catch (e) {
      json(res, 500, { ok: false, error: '修复失败：' + msgOf(e) })
    }
  }, 'doctor-repair')

  /* ---- P1-09 / P0-04：对账差异报告 + 逐条处置 + 重跑归零（仅系统管理员） ---- */
  const SCHED_FILE = join(
    process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd(),
    'data', 'doctor-schedule.json',
  )
  let schedule = { delayMinutes: 60, lastRunAt: 0, lastBackfill: false, lastFailure: '' }
  const loadSchedule = async (): Promise<void> => {
    try {
      const r = await readJsonStoreLenient<typeof schedule>(ctx.storage, SCHED_FILE, schedule)
      schedule = { ...schedule, ...r, delayMinutes: Math.max(1, Math.min(1440, Number(r.delayMinutes) || 60)) }
    } catch { /* 调度配置损坏 → 回落默认 60 分钟 */ }
  }
  const saveSchedule = async (): Promise<void> => {
    try { await ctx.storage.writeText(SCHED_FILE, JSON.stringify(schedule, null, 2)) } catch { /* 不阻断 */ }
  }
  void loadSchedule()

  const runReconcile = async (opts: { backfill?: boolean; actor?: string } = {}): Promise<{ ok: boolean; report: any; message: string }> => {
    if (manualRunning) return { ok: false, report: null, message: '对账进行中' }
    manualRunning = true
    try {
      const report = await svc.diffReport()
      schedule.lastRunAt = report.at
      schedule.lastBackfill = opts.backfill === true
      schedule.lastFailure = ''
      await saveSchedule()
      try {
        await (ctx as any).ledger?.entry?.({
          actor: opts.actor ?? 'system', action: 'doctor:reconcile', target: 'all',
          detail: JSON.stringify({ ...report.totals, backfill: opts.backfill === true }),
        })
      } catch { /* 账本不阻断对账 */ }
      return { ok: true, report, message: opts.backfill ? '补跑对账完成' : '对账完成' }
    } catch (e) {
      schedule.lastFailure = msgOf(e)
      schedule.lastRunAt = Date.now()
      await saveSchedule()
      return { ok: false, report: null, message: '对账失败：' + msgOf(e) }
    } finally { manualRunning = false }
  }

  route('/privhub/api/index/reconcile', async (req: any, res: any) => {
    const u = (ctx as any).privhub.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'system_admin')) return json(res, 403, { ok: false, error: '仅系统管理员可查看对账差异' })
    const r = await runReconcile({ actor: u.username })
    json(res, r.ok ? 200 : 500, { ok: r.ok, ...(r.report ?? {}), message: r.message, schedule })
  }, 'doctor-reconcile')

  route('/privhub/api/doctor/resolve', async (req: any, res: any) => {
    const u = (ctx as any).privhub.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'system_admin')) return json(res, 403, { ok: false, error: '仅系统管理员可处置对账差异' })
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ id?: string; action?: any; confirm?: boolean; reason?: string }>(req, res)
    if (body === null) return
    const id = String(body.id ?? '').trim()
    if (!id) return json(res, 400, { ok: false, error: '缺少差异条目 id' })
    const r = await svc.resolveDiff(id, body.action as any, body.confirm === true, String(body.reason ?? ''), u.username)
    json(res, r.ok ? 200 : 400, r)
  }, 'doctor-resolve')

  route('/privhub/api/doctor/schedule', async (req: any, res: any) => {
    const u = (ctx as any).privhub.requireUser(req, res)
    if (!u) return
    if (!roleAtLeast(u.role, 'system_admin')) return json(res, 403, { ok: false, error: '仅系统管理员可配置对账时间' })
    if (req.method === 'GET') return json(res, 200, { ok: true, schedule })
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    const body = await readJsonBody<{ delayMinutes?: number }>(req, res)
    if (body === null) return
    const n = Number(body.delayMinutes)
    if (!Number.isInteger(n) || n < 1 || n > 1440) return json(res, 400, { ok: false, error: 'delayMinutes 须为 1~1440 的整数' })
    schedule.delayMinutes = n
    await saveSchedule()
    json(res, 200, { ok: true, schedule })
  }, 'doctor-schedule')

  /* 开机后一小时自动体检：唯一自动触发=按开机事件（onActivate），非待命槽才跑；
   * 关机错过则下次开机补跑并标「补跑」；手动 /doctor/check 优先，进行中重复点击返回 409。 */
  ctx.effect(() => {
    const bootAt = Date.now()
    let timer: ReturnType<typeof setTimeout> | null = null
    const offActivate = (ctx as any).privhub?.onActivate?.(() => {
      const delayMs = Math.max(1, schedule.delayMinutes) * 60000
      const dueAt = bootAt + delayMs
      const backfill = Date.now() > dueAt + 1000
      const wait = backfill ? 1000 : Math.max(0, dueAt - Date.now())
      timer = setTimeout(() => {
        timer = null
        void runReconcile({ backfill, actor: 'system' }).catch(() => {})
      }, wait)
      if (typeof timer.unref === 'function') timer.unref()
    })
    return () => {
      if (timer) clearTimeout(timer)
      if (typeof offActivate === 'function') offActivate()
    }
  })
}
