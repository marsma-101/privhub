/**
 * 私域枢纽能力 Service：功能权限开关（privhub-svc-cap）
 *
 * 以 cordis Service 形式暴露 `ctx.cap`：level / can / snapshot / set / reset。
 * 存 data/capabilities.json，只存「普通用户」那一列（管理员恒为 write）。
 *
 * 形态与 `privhub-svc-acl` 一致（本仓 L2 服务的既有做法）：本 Service **不注册任何
 * HTTP 路由**——路由在 `privhub-admin-cap`；消费方（各插件）直接 `ctx.cap.can(...)`。
 *
 * ## 为什么是「启动时读进内存、之后按需写回」
 *
 * 判定在每次请求上都发生（可能每请求多次），不可能每次读盘。所以整表读进内存，
 * 写回走 {@link assertStoreWritable}：读坏过就拒绝写，绝不把可能可恢复的配置清空。
 *
 * @module privhub-svc-cap
 */

import { join, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
/* 只取叶子模块：读取系统 JSON 的统一入口（D4）。 */
import { readJsonStore, assertStoreWritable, msgOf } from '../../privhub-core/src/json-store'
import z from '@deepseek-ai/schemastery'
import {
  FEATURES, defaultTable, normalizeTable, levelFor, allows, isLevel,
  type Level, type Actor, type FeatureSpec,
} from './core'

export interface Config {
  file: string
}

export const Config: z<Config> = z.object({
  file: z.string().default(''),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    cap: CapService
  }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()

/** 出网的单个功能视图（界面直接渲染）。 */
export interface FeatureView extends FeatureSpec {
  /** 普通用户当前级别（表值或默认值）。 */
  userLevel: Level
  /** 是否已偏离默认（界面上标「已改」）。 */
  changed: boolean
}

export class CapService extends Service {
  private readonly file: string
  private table: Record<string, Level> = {}
  /** D4：配置文件读坏过 —— 之后一律拒绝写入。 */
  private corrupt = false

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'cap')
    const f = config.file.trim()
    this.file = f === '' ? join(dataRootDir, 'data', 'capabilities.json') : resolve(f)
    this.table = defaultTable()
    void this.load().catch(() => { /* 失败已在 load 内记录并置标志 */ })
  }

  /** 载入配置（D4：损坏 → 隔离存证 + 记标志；写路径据此拒绝，绝不覆盖）。 */
  async load(): Promise<void> {
    try {
      const parsed = await readJsonStore<{ table?: unknown }>(
        this.ctx.storage, this.file, {},
        (v) => !!v && typeof v === 'object' && !Array.isArray(v),
      )
      // 只覆盖「表里出现过」的键；缺失/未知的一律回落默认值（见 core.normalizeTable）。
      const stored = normalizeTable((parsed as { table?: unknown })?.table)
      this.table = { ...defaultTable(), ...stored }
    } catch (e) {
      this.corrupt = true
      this.table = defaultTable()
      console.error('[cap] 功能开关配置读取失败（写入已拒绝，避免覆盖）：' + msgOf(e))
    }
  }

  private async save(): Promise<void> {
    assertStoreWritable(!this.corrupt, this.file)
    await this.ctx.storage.writeText(this.file, JSON.stringify({ table: this.table }, null, 2))
  }

  /** 配置是否曾读坏（界面据此提示，写操作会被拒）。 */
  isCorrupt(): boolean {
    return this.corrupt
  }

  /** 求 actor 对 feature 的有效级别（管理员恒为 write）。 */
  level(actor: Actor | null | undefined, feature: string): Level {
    return levelFor(actor, feature, this.table)
  }

  /** actor 是否满足对 feature 的 need（默认 read）。 */
  can(actor: Actor | null | undefined, feature: string, need: Level = 'read'): boolean {
    return allows(this.level(actor, feature), need)
  }

  /** 普通用户那一列（副本）。 */
  userTable(): Record<string, Level> {
    return { ...this.table }
  }

  /** 全部功能 + 当前级别（界面用）。 */
  snapshot(): FeatureView[] {
    return FEATURES.map((f) => {
      const userLevel = this.table[f.id] ?? f.userDefault
      return { ...f, userLevel, changed: userLevel !== f.userDefault }
    })
  }

  /**
   * 批量设置普通用户级别。返回实际生效的表。
   * 未知功能 id / 非法级别被静默丢弃（{@link normalizeTable}）。
   */
  async setMany(patch: unknown): Promise<Record<string, Level>> {
    const clean = normalizeTable(patch)
    if (Object.keys(clean).length === 0) return this.userTable()
    this.table = { ...this.table, ...clean }
    await this.save()
    return this.userTable()
  }

  /** 单个功能设置（未知功能 / 非法级别 → 抛错，避免静默无操作）。 */
  async set(feature: string, level: Level): Promise<Record<string, Level>> {
    if (!FEATURES.some((f) => f.id === feature)) throw new Error('未知功能：' + feature)
    if (!isLevel(level)) throw new Error('非法级别：' + String(level))
    return this.setMany({ [feature]: level })
  }

  /** 恢复全部默认（上线前的行为）。 */
  async reset(): Promise<Record<string, Level>> {
    this.table = defaultTable()
    await this.save()
    return this.userTable()
  }
}

/** 插件挂载：注册 CapService 到 ctx.cap，并挂一条**只读** HTTP 路由。 */
export const name = 'privhub-svc-cap'
export const inject = ['storage']

/* 只读路由依赖的最小服务形状（不 import 实现，避免装配期强依赖 / 循环）。 */
interface AuthLike {
  requireUser(req: IncomingMessage, res: ServerResponse): { username: string; role: string } | null
}
interface WebServerLike {
  register(opts: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }, label?: string): () => void
}

/* 响应工具就地实现（与 core 同款 envelope）。本插件的纪律是「只取叶子模块」，
 * 不 import core/index —— 它在 L2 先于 core 挂载，避免把整份 core 拉进本模块的求值链。 */
function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

export function apply(ctx: Context, config: Config): void {
  const cap = new CapService(ctx, config)

  /* GET /privhub/api/cap/me —— 当前登录用户的「能力标识」（功能 → 有效级别）。
   *
   * 为什么放在本插件而不是另设一个 admin-cap 插件：服务本体在这里，路由只是它的
   * 只读投影；前端 `loadCap` 需要它来按开关隐藏导航项（员工不该看的入口）。
   *
   * 装配时序：本插件在 L2 先于 core/auth 挂载，若把 webServer/privhubAuth 写进
   * `inject`，整个 cap 服务会一直等到 auth 就绪才提供，拖慢所有 inject 'cap' 的
   * 消费方（admin-acl 必须在 auth 注册路由前完成 svc.route 包装）。所以用
   * `ctx.inject(...)` 另起子 fiber：cap 服务立刻可用，路由等两个依赖就绪后再注册。
   *
   * 权限：任意登录用户（只回「我自己的」级别，不设管理门槛；未登录 401）。
   * 该路由不触碰任何文件 → 不需要进 admin-acl 的 GUARD_PATHS。 */
  ctx.inject(['webServer', 'privhubAuth'], (c: Context) => {
    const auth = (c as unknown as { privhubAuth: AuthLike }).privhubAuth
    const webServer = (c as unknown as { webServer: WebServerLike }).webServer
    if (!auth || !webServer) return
    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return json(res, 405, { ok: false, error: 'method not allowed' })
      }
      const u = auth.requireUser(req, res)   // 未登录时自行写 401
      if (!u) return
      const levels: Record<string, Level> = {}
      for (const f of FEATURES) levels[f.id] = cap.level(u, f.id)
      json(res, 200, { ok: true, role: u.role, levels })
    }
    c.effect(() => {
      const off = webServer.register({ kind: 'exact', path: '/privhub/api/cap/me', handler }, 'cap-me')
      return () => { if (typeof off === 'function') off() }
    }, 'cap-me')
  })
}
