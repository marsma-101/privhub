/**
 * privhub-shell — 页面骨架插件（前后端一体）
 * server 侧：聚合各业务插件 client manifest，供骨架页按 slot 加载。
 * @module privhub-shell
 */

import { Context } from '@deepseek-ai/cordis'
import { readdir, readFile, realpath } from 'node:fs/promises'
import { join, sep, dirname } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tokenOf } from '../../privhub-core/src/index'
/* ── 2026-11-24 C 项家族合并：shell 子插件（favorites / recent / settings）并入骨架 ──
 * 三个模块原来是独立 L3 插件（各自 export name/inject/apply），合并后由本插件的 apply
 * 在同一处注册路由。inject 依赖取并集：privhub / storage / eventBus（recent 监听
 * personal:renamed）/ cap（settings 写权限）—— core 在本插件挂载前早已就绪（L1），
 * 装配语义与原状一致；路由路径（/favorites /recent /settings）原样保留。 */
import { registerFavoritesRoutes } from './favorites'
import { registerRecentRoutes } from './recent'
import { registerSettingsRoutes } from './settings'
/* G16 · 项目成员管理：账号管理页「项目成员管理」区的服务端（I1 核身 / I2 规则 / I4 记账）。 */
import { registerMemberRoutes } from './members'

export const name = 'privhub-shell'
export const inject = ['webServer', 'privhub', 'storage', 'eventBus', 'cap', 'acl', 'ledger']

export interface ShellManifest {
  id: string
  title: string
  icon: string
  description?: string
  slots: string[]
  entry: string
  /* barItems 是图标栏条目的来源。除既有字段外，另带两个**展示用**可选字段：
   *   desc —— 悬停气泡里的一句话功能简介（骨架 AppIconbar 读它，非空才弹自定义气泡）；
   *   doc  —— 「查看完整说明」指向《使用说明》里的文件名（相对 `使用说明/` 目录）。
   * 两个字段由 manifest 声明、原样透传给前端；缺省时退回原生 title 提示。 */
  barItems?: {
    icon: string; title: string; slot: string; adminOnly?: boolean
    view?: string; group?: string; capFeature?: string
    desc?: string; doc?: string
  }[]
}

const rootDir = process.env.PRIVHUB_ROOT?.trim() || process.cwd()
/** 系统数据根：其下 data/ 存系统 JSON；未设置时回落应用根。 */
const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || rootDir
/** 文件库根可独立配置（GitHub issue #2 / REQ-1）。 */
const dataFilesDir = process.env.PRIVHUB_DATA_FILES?.trim() || join(dataRootDir, 'data-files')

/**
 * 2026-12-09 提速（A4）：插件静态 URL 带**发布版本段**。
 *
 * 为什么：旧 URL `/privhub-plugins/<dir>/index.js` 与版本无关，nginx 只能写
 * `Cache-Control: no-cache`（每次打开都重新问 71 个文件，实测 71.7% 是 304）。
 * 把版本编进路径后，同一版本的 URL 是稳定的，nginx 可以对它设
 * `immutable` 长期缓存 → 重复打开 71 个请求 → 0；换版本 URL 自动变 → 一定取新。
 *
 * 相对 import（`./panel.js`）会**自动继承**版本段，所以插件模块内部无需改动。
 * 取不到版本号时退回不带段的老形态（行为与改造前一致，不会断链）。
 */
function readReleaseVersion(): string {
  /* 两个来源，与 core 的 JT-09 同口径：先看代码根（蓝绿部署下每个 release 自带
   * package.json），取不到再回退到本模块所在的应用目录 —— 测试根 / 自定义
   * PRIVHUB_ROOT 通常没有 package.json，只认代码根会让版本段在这两类环境里消失，
   * 于是 A4 的缓存收益在 dev/3190 上永远验证不到。 */
  const candidates = [
    join(rootDir, 'package.json'),
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'package.json'),
  ]
  for (const p of candidates) {
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8')) as { version?: unknown }
      const v = typeof raw.version === 'string' ? raw.version.trim() : ''
      // 版本段只允许 [0-9A-Za-z._-]，与 nginx 的 location 正则、PLUGIN_NAME_RE 同口径
      if (/^[0-9][0-9A-Za-z._-]*$/.test(v)) return v
    } catch { /* 取不到就试下一个 */ }
  }
  return ''
}
const releaseVersion = readReleaseVersion()

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** A15：manifest 聚合缓存（目录扫描较重，5s TTL + 按需失效）。 */
let manifestCache: { at: number; value: ShellManifest[] } | null = null
const CACHE_TTL = 5000

async function collectManifests(): Promise<ShellManifest[]> {
  if (manifestCache && Date.now() - manifestCache.at < CACHE_TTL) return manifestCache.value
  const pluginsDir = join(rootDir, 'plugins')
  const out: ShellManifest[] = []
  const seenViews = new Map<string, string>() // view -> 插件 id（A19：barItems 冲突检测；同 slot 多组件是设计特性，不视为冲突）
  if (!existsSync(pluginsDir)) return out
  const entries = await readdir(pluginsDir, { withFileTypes: true })
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const mf = join(pluginsDir, ent.name, 'client', 'manifest.json')
    if (!existsSync(mf)) continue
    try {
      const raw = JSON.parse(await readFile(mf, 'utf8')) as Partial<ShellManifest>
      if (!raw.id || !Array.isArray(raw.slots)) continue
      /* 2026-12-09 提速（A3）：slots 为空的插件不返回给骨架。
       * 骨架拿到 entry 就会 import 它，而空壳插件（如 upload / upload-queue，功能已并入
       * files-explorer-v3）导入后一个槽都不注册 —— 白付 2 个请求 + 模块解析。
       * 加这一行，以后所有空壳插件自动免疫；插件文件本身保留（integrity 仍按源码断言）。 */
      if (raw.slots.length === 0) continue
      // A19：barItems view 冲突检测（view 决定图标栏点击分发，重复会被后者覆盖）
      for (const bi of raw.barItems ?? []) {
        const view = (bi as { view?: string }).view ?? bi.slot
        const prev = seenViews.get(view)
        if (prev && prev !== raw.id) console.warn(`[shell] barItems 冲突：view "${view}" 由 ${prev} 与 ${raw.id} 同时声明，后者将覆盖前者`)
        else seenViews.set(view, raw.id)
      }
      out.push({
        id: raw.id,
        title: raw.title ?? ent.name,
        icon: raw.icon ?? '📦',
        description: raw.description,
        slots: raw.slots,
        entry: `/privhub-plugins/${releaseVersion ? releaseVersion + '/' : ''}${ent.name}/index.js`,
        barItems: raw.barItems,
      })
    } catch { /* skip broken manifest */ }
  }
  manifestCache = { at: Date.now(), value: out }
  return out
}

export function apply(ctx: Context): void {
  const svc = ctx.privhub

  svc.route('/privhub/api/shell/manifest', async (req: IncomingMessage, res: ServerResponse) => {
    /* S16：插件清单含全部插件 id / 说明 / slot，不应向未登录者暴露完整清单。
     *
     * ⚠️ 但【不能】未登录一律 401 —— 骨架的登录框本身就是插件提供的
     * （privhub-auth 挂在 `auth` slot），而登录框挂载又依赖本接口返回 manifest。
     * 若直接拒绝，会形成死锁：拿不到 manifest → 渲染不出登录框 →
     * 永远停在「加载中…」→ 用户根本无从登录。
     * （该回归已在开发环境实测复现，详见 docs/PrivHub-修复计划-S16登录死锁.md）
     *
     * 因此按登录态【分级返回】：
     *   - 未登录：仅返回「渲染登录界面所需的最小集合」= 声明了 auth slot 的插件
     *     （实测 2 个：privhub-auth、privhub-shell；其余插件不暴露），并带 partial 标记；
     *   - 已登录：返回完整清单。
     * 骨架登录成功后会再拉一次（loadManifests），据此拿到全部插件。
     *
     * 实现要点：collectManifests() 的 5s TTL 缓存放的是【完整清单】，
     * 过滤发生在缓存之后，所以未登录/已登录共享同一份缓存且互不污染。
     */
    const u = svc.me(tokenOf(req))
    try {
      const manifests = await collectManifests()
      if (!u) {
        const minimal = manifests.filter((m) => (m.slots || []).includes('auth'))
        json(res, 200, { ok: true, manifests: minimal, partial: true })
        return
      }
      json(res, 200, { ok: true, manifests })
    } catch (e) {
      json(res, 500, { ok: false, error: 'manifest 聚合失败: ' + String(e) })
    }
  }, 'shell-manifest')
  console.log('[shell-debug] manifest route registered, privhub=' + (svc ? typeof svc.route : 'NO-SVC'))

  /* ---- 使用说明：只读帮助文档 ----
   *
   * 图标栏悬停气泡里的「查看完整说明」读的就是这里。文档放在**站内 privhub 项目**的
   * `使用说明/` 子目录（加密落盘，与其他站内文档一致）。
   *
   * ⚠️ 本路由**刻意不列进 privhub-admin-acl 的 GUARD_PATHS**：
   *   它是**产品说明**（不是用户数据），要求「人和 AI 都能看」——登录即可读，
   *   不按项目成员资格卡。为控制面，它**只**能从固定目录 `使用说明/` 读**单层** .md，
   *   文件名白名单正则 + realpath 双保险，杜绝路径穿越。不要把它改造成能传任意路径。
   */
  svc.route('/privhub/api/help', async (req: IncomingMessage, res: ServerResponse) => {
    const u = svc.me(tokenOf(req))
    if (!u) return json(res, 401, { ok: false, error: '未登录' })
    const helpDir = join(dataFilesDir, 'privhub', '使用说明')
    try {
      const url = new URL(req.url ?? '/', 'http://x')
      const doc = url.searchParams.get('doc')
      if (!doc) {
        // 目录列表（忽略非 .md；目录缺失时返回空表而不是报错）
        let names: string[] = []
        try {
          names = (await readdir(helpDir)).filter((n) => n.toLowerCase().endsWith('.md')).sort()
        } catch { /* 目录不存在 = 空 */ }
        json(res, 200, { ok: true, docs: names.map((name) => ({ name, title: name.replace(/\.md$/i, '') })) })
        return
      }
      // 单层文件名（禁 / 与 \），防穿越；扩张名限定 .md
      if (!/^[^/\\]+\.md$/i.test(doc)) return json(res, 400, { ok: false, error: '说明文件名不合法' })
      const target = join(helpDir, doc)
      if (!existsSync(target)) return json(res, 404, { ok: false, error: '说明文件不存在' })
      // 双保险：realpath 必须落在说明目录内（防 junction / symlink 逃逸）
      const [rootReal, targetReal] = await Promise.all([realpath(helpDir), realpath(target)])
      if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
        return json(res, 400, { ok: false, error: '路径无效' })
      }
      const text = await ctx.storage.readText(targetReal)
      json(res, 200, { ok: true, name: doc, title: doc.replace(/\.md$/i, ''), text })
    } catch (e) {
      json(res, 500, { ok: false, error: '说明文档读取失败: ' + String(e) })
    }
  }, 'shell-help')

  /* ── 家族合并路由（2026-11-24）：原 shell-favorites / shell-recent / shell-settings ── */
  registerFavoritesRoutes(ctx)
  registerRecentRoutes(ctx)
  registerSettingsRoutes(ctx)
  registerMemberRoutes(ctx)
}
