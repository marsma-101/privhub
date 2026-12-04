/**
 * privhub-svc-events — I5 事件总线（蓝图 v2 I 级：订阅/发布广播）
 *
 * ## 两层设计（都保留，各司其职）
 *
 * 1. **声明登记簿**（原有，保留）：declareEmit(name, plugin, desc?) /
 *    declareListen(name, plugin, desc?) —— 插件在 apply 时声明「我发什么 / 我听什么」，
 *    snapshot() 出总表供控制台/自检对照。只做「声明 + 可见性」，不改变运行行为。
 *
 * 2. **订阅/发布总线**（本次改造新增，对齐蓝图 I5 契约）：
 *    - `events.subscribe(type, plugin, handler?)`：订阅某事件类型；handler 缺省时
 *      仅登记（等价 declareListen + 持久化），给 handler 时总线上真正收到广播。
 *    - `events.publish(type, payload)`：广播到该类型的全部订阅者。
 *
 * ## 发布纪律（蓝图要求：发布失败不阻塞发布方）
 *
 * publish 把每个订阅者的 handler 包成独立的微任务投递：
 *   - publish 调用本身**同步返回**，不等任何 handler；
 *   - handler 抛错 / 返回 rejected promise → 只记日志，**绝不冒回发布方**；
 *   - 一个订阅者挂了不影响其它订阅者收到广播。
 * （与 privhub-webhook「投递绝不影响写入路径」同一条军规，见其头注释 1。）
 *
 * ## 事件类型表（蓝图定稿，写入常量；预留扩展——未知类型照发但告警）
 *
 *   file: written / deleted / moved / uploaded / saved
 *   job:  started / atom / closed / failed
 *   volume: mounted / lowwater
 *   task: due-changed   （G4→G5 日历联动用）
 *   backup: restored    （G8→G10 事件解耦专用：G8 恢复后 publish，G10 订阅后自行对账）
 *   meta: changed       （I3 标签变更）
 *
 * 旧治理基线的事件名（audit:logged / file:changed / file:saved / meta:changed /
 * task:changed / dashboard:changed / roster:changed / personal:renamed /
 * file:moved / runtime:activated）仍在登记簿里正常登记——声明登记簿不设白名单，
 * 与新类型表互不干扰。
 *
 * ## 订阅表持久化
 *
 * 订阅关系落盘 `<dataRoot>/data/event-subscriptions.json`（经 ctx.storage 加密）：
 * 启动时读回合并（已内存登记的优先），每次订阅变更后写回。
 * 订阅表是**可重建数据**（各插件 apply 时都会重新 subscribe），因此读取走宽容模式：
 * 损坏时隔离存证 + 按空表继续，绝不让总线起不来。持久化的意义是审计可见
 * （谁在什么时候订阅了什么）与跨重启的登记快照。
 *
 * ## 调用纪律
 *
 * 本插件零相对 import（不依赖 privhub-core）；只依赖 cordis 框架与 storage 服务。
 *
 * @module privhub-svc-events
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'

/* ---------- 事件类型表（蓝图定稿） ---------- */

/** 事件类型 → 一句话语义（总表/自检/文档共用这一处）。 */
export const EVENT_TYPES = {
  'file:written': '文件写入/落盘完成',
  'file:deleted': '文件删除',
  'file:moved': '文件移动/改名',
  'file:uploaded': '文件上传完成',
  'file:saved': '文档保存广播（可带内容 doc）',
  'job:started': '任务链开始',
  'job:atom': '任务原子步骤完成',
  'job:closed': '任务链结束',
  'job:failed': '任务链失败',
  'volume:mounted': '存储卷挂载',
  'volume:lowwater': '存储卷水位低于阈值',
  'task:due-changed': '任务截止日变更（G4→G5 日历联动）',
  'backup:restored': '备份恢复完成（G8→G10 解耦专用）',
  'meta:changed': '元数据（标签）变更（I3）',
} as const

export type EventType = keyof typeof EVENT_TYPES

export const isKnownEventType = (t: string): t is EventType =>
  Object.prototype.hasOwnProperty.call(EVENT_TYPES, t)

/* ---------- 声明登记簿 ---------- */

export interface EventSpec {
  desc: string
  emits: string[]
  listens: string[]
}

/** 一条持久化的订阅关系。 */
export interface SubscriptionRecord {
  type: string
  plugin: string
  /** 订阅时刻（epoch 毫秒；从盘上读回的条目保留原值）。 */
  at: number
}

/** 订阅表落盘形状。 */
interface SubscriptionStore {
  version: 1
  subscriptions: SubscriptionRecord[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    eventBus: EventsRegistry
  }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()
/** 订阅表落盘路径（系统 JSON，经 storage 加密）。可用 PRIVHUB_EVENTS_SUB_FILE 覆盖（测试用）。 */
const SUB_FILE =
  process.env.PRIVHUB_EVENTS_SUB_FILE?.trim() || join(dataRootDir, 'data', 'event-subscriptions.json')

/** 订阅者回调：广播到达时执行。抛错只记日志，不影响发布方与其它订阅者。 */
export type SubscribeHandler = (payload: unknown) => void | Promise<void>

/** storage 的最小面（readText/writeText），避免拖入 svc-storage 的类型依赖。 */
interface StoreLike {
  readText(file: string): Promise<string>
  writeText(file: string, text: string): Promise<void>
}

export class EventsRegistry extends Service {
  private readonly reg = new Map<string, EventSpec>()
  /** type → 订阅插件集合（声明层：谁订了什么）。 */
  private readonly subs = new Map<string, Set<string>>()
  /** `type\u0000plugin` → handler（投递层）。无 handler 的订阅只登记不投递。 */
  private readonly handlers = new Map<string, Set<SubscribeHandler>>()
  /** 持久化状态：loaded=盘上已读回；corrupt=曾损坏（已隔离，本轮不再覆写）。 */
  private loaded = false
  private corrupt = false
  /** 落盘串行链：并发订阅变更不交错。 */
  private saveChain: Promise<unknown> = Promise.resolve()
  private readonly store: StoreLike | null
  private readonly file: string

  constructor(ctx: Context) {
    super(ctx, 'eventBus')
    this.file = resolve(SUB_FILE)
    /* storage 未挂载（极端精简装配）时退化为纯内存：总线能力不因持久化缺失而不可用。 */
    this.store = this.readStorage()
    void this.loadSubs()
  }

  /* ---------------- 声明登记簿（原有设计，保留） ---------------- */

  /** emit 方声明（同插件重复调用幂等） */
  declareEmit(name: string, plugin: string, desc = ''): void {
    const cur = this.reg.get(name) ?? { desc, emits: [], listens: [] }
    if (!cur.emits.includes(plugin)) cur.emits.push(plugin)
    if (desc && !cur.desc) cur.desc = desc
    this.reg.set(name, cur)
  }

  /** 监听方声明（同插件重复调用幂等） */
  declareListen(name: string, plugin: string, desc = ''): void {
    const cur = this.reg.get(name) ?? { desc, emits: [], listens: [] }
    if (!cur.listens.includes(plugin)) cur.listens.push(plugin)
    if (desc && !cur.desc) cur.desc = desc
    this.reg.set(name, cur)
  }

  /** 主动检查：emit 的事件无监听方时告警（不阻断） */
  warnIfNoListener(name: string, plugin: string): void {
    const cur = this.reg.get(name)
    if (cur && cur.listens.length === 0) {
      this.ctx.logger?.warn(`[events] ${plugin} emit '${name}' 但暂无监听方`)
    }
  }

  /** 完整注册表快照（控制台/运维展示） */
  snapshot(): Record<string, EventSpec> {
    return Object.fromEntries([...this.reg.entries()].sort((a, b) => a[0].localeCompare(b[0])))
  }

  /* ---------------- 订阅（蓝图 API） ---------------- */

  /**
   * 订阅事件类型。幂等：同插件重复订阅同一类型不重复登记；重复给 handler 时
   * 后给的替换先给的（避免叠加导致一事件多次触发）。
   *
   * @param type   事件类型（蓝图类型表内的名字；表外类型照订但告警——预留扩展）
   * @param plugin 订阅方插件名（审计可见）
   * @param handler 可选回调；缺省时只登记订阅关系（等价 declareListen + 持久化）
   * @returns 退订函数（插件卸载时调用；cordis 场景建议包进 ctx.effect）
   */
  subscribe(type: string, plugin: string, handler?: SubscribeHandler): () => void {
    if (!isKnownEventType(type)) {
      this.ctx.logger?.warn(`[events] ${plugin} subscribe '${type}'：不在蓝图事件类型表中（照常登记，属预留扩展）`)
    }
    this.declareListen(type, plugin)
    let set = this.subs.get(type)
    if (!set) { set = new Set(); this.subs.set(type, set) }
    set.add(plugin)
    if (handler) {
      const key = `${type}\u0000${plugin}`
      let hs = this.handlers.get(key)
      if (!hs) { hs = new Set(); this.handlers.set(key, hs) }
      hs.clear()
      hs.add(handler)
    }
    void this.persist()
    return () => this.unsubscribe(type, plugin, handler)
  }

  /** 退订（通常不必手动调：插件随 cordis 卸载时内存态自动消亡）。 */
  unsubscribe(type: string, plugin: string, handler?: SubscribeHandler): void {
    if (handler) {
      const key = `${type}\u0000${plugin}`
      const hs = this.handlers.get(key)
      if (hs) { hs.delete(handler); if (hs.size === 0) this.handlers.delete(key) }
    }
    const set = this.subs.get(type)
    if (set) { set.delete(plugin); if (set.size === 0) this.subs.delete(type) }
    void this.persist()
  }

  /* ---------------- 发布（蓝图 API） ---------------- */

  /**
   * 发布事件：广播到该类型的全部订阅者。
   *
   * **异步不阻塞**：本方法同步返回；每个 handler 各自包成独立微任务，
   * 抛错/reject 只记日志，绝不冒回发布方，订阅者之间互不影响。
   * I5 只广播，不做任何业务逻辑。
   *
   * @param type    事件类型
   * @param payload 载荷（自由形状；契约归各事件的声明/文档管，总线不校验）
   * @param from    可选发布方插件名（进登记簿与告警日志，便于排查）
   */
  publish(type: string, payload: unknown, from?: string): void {
    if (from) this.declareEmit(type, from)
    if (!isKnownEventType(type)) {
      this.ctx.logger?.warn(`[events] ${from ?? '匿名'} publish '${type}'：不在蓝图事件类型表中（照常广播）`)
    }
    const key = `${type}\u0000`
    /* ── P0-4：转发到 cordis `ctx.emit` ────────────────────────────────────────
     * 总线有两个消费面：`eventBus.subscribe(type, ...)`（本服务自己的 handler 表）
     * 与 `ctx.on(type, ...)`（cordis 事件；全仓大量既有消费方：Webhook、svc-meta、
     * svc-dup、storeops 编排器…）。
     *
     * 旧实现只投递第一面，于是凡走 `bus.publish` 的业务事件（file:changed /
     * file:saved / task:changed / file:moved / meta:changed…）都到不了 `ctx.on`
     * 监听者 —— Webhook 订阅形同虚设，标签/查重索引的改名跟随也静默失效。
     * `audit:logged` 之所以「看起来正常」，是因为 svc-audit 自己额外 ctx.emit 过一次。
     *
     * 转发**同步且吞异常**，与下面总线投递同一军规：发布失败绝不冒回发布方。 */
    try {
      ;(this.ctx.emit as unknown as (name: string, payload: unknown) => void)(type, payload)
    } catch (e) {
      this.ctx.logger?.warn(`[events] 转发 '${type}' 到 ctx.emit 失败（不影响发布方）: ${msgOf(e)}`)
    }
    let delivered = 0
    for (const [k, hs] of this.handlers) {
      if (!k.startsWith(key)) continue
      for (const h of hs) {
        delivered++
        /* 微任务投递：publish 已返回之后才执行；每 handler 一个独立链，互不传染 */
        void Promise.resolve().then(() => h(payload)).catch((e: unknown) => {
          const plugin = k.slice(key.length)
          this.ctx.logger?.warn(`[events] 订阅者 ${plugin} 处理 '${type}' 失败（不影响发布方）: ${msgOf(e)}`)
        })
      }
    }
    if (delivered === 0) {
      const spec = this.reg.get(type)
      if (spec && spec.listens.length > 0) {
        /* 有声明监听方但没走 subscribe 注册 handler：旧式 ctx.on 消费方，
         * 广播经 cordis emit 之外没有总线投递对象——这不是错误，只提示。 */
        this.ctx.logger?.warn(`[events] publish '${type}' 无总线订阅 handler（${spec.listens.length} 个插件声明监听，可能走 ctx.on 直连）`)
      } else {
        this.warnIfNoListener(type, from ?? '匿名')
      }
    }
  }

  /** 某事件类型当前的订阅者名单（运维/自检用）。 */
  subscribers(type: string): string[] {
    return [...(this.subs.get(type) ?? [])].sort()
  }

  /** 订阅表快照（控制台/自检用）。 */
  subscriptionsSnapshot(): Record<string, string[]> {
    return Object.fromEntries([...this.subs.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([t, s]) => [t, [...s].sort()]))
  }

  /* ---------------- 持久化 ---------------- */

  private readStorage(): StoreLike | null {
    try {
      /* 不进 inject：总线不因 storage 缺失而拒绝挂载（登记簿是更底层的能力）。
       * 构造期内 cordis 的 ctx.storage 代理尚未生效（provide 未完成 ⇒ 取即抛），
       * 所以必须走 reflect.get：第二参 false = 服务未就绪也不抛，拿不到就当没有。
       * （实测探针：构造函数内 ctx.storage throw，reflect.get 正常返回。） */
      const s = this.ctx.reflect?.get?.('storage', false) as StoreLike | undefined
      return s && typeof s.readText === 'function' && typeof s.writeText === 'function' ? s : null
    } catch { return null }
  }

  /** 启动时读回持久化订阅（宽容模式：损坏隔离后按空表继续——订阅表可重建）。 */
  private async loadSubs(): Promise<void> {
    if (!this.store) { this.loaded = true; return }
    /* 不用 existsSync 做前置闸：storage 可能是任何实现（加密/明文/测试替身），
     * 「文件存在与否」由 readText 自己回答。读失败且盘上确无此文件 → 按没有数据；
     * 读失败且盘上有文件 → 损坏，隔离存证后按空表继续。 */
    let text: string
    try {
      text = await this.store.readText(this.file)
    } catch {
      if (existsSync(this.file)) {
        this.corrupt = true
        this.ctx.logger?.warn(`[events] 订阅表 ${this.file} 读取失败（按空表继续，插件重订阅后会重建）`)
        await this.quarantine()
      }
      this.loaded = true
      return
    }
    try {
      if (text.trim() === '') { this.loaded = true; return }
      const parsed = JSON.parse(text) as SubscriptionStore
      const list = Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : []
      for (const r of list) {
        if (!r || typeof r.type !== 'string' || typeof r.plugin !== 'string') continue
        /* 内存已登记的优先（插件 apply 的 subscribe 一定会在），盘上只补缺。 */
        if (!this.subs.get(r.type)?.has(r.plugin)) {
          let set = this.subs.get(r.type)
          if (!set) { set = new Set(); this.subs.set(r.type, set) }
          set.add(r.plugin)
        }
      }
      this.loaded = true
    } catch (e) {
      /* 内容损坏：隔离存证后按空表继续（订阅是可重建数据，各插件会重新 subscribe）。 */
      this.corrupt = true
      this.loaded = true
      this.ctx.logger?.warn(`[events] 订阅表 ${this.file} 内容损坏（按空表继续，插件重订阅后会重建）: ${msgOf(e)}`)
      await this.quarantine()
    }
  }

  /** 损坏存证：原字节另存 `<原名>.corrupt-<哈希8>.bak`（按内容命名，幂等）。 */
  private async quarantine(): Promise<void> {
    try {
      const raw = await readFile(this.file).catch(() => null)
      if (raw === null) return
      const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8)
      const target = `${this.file}.corrupt-${hash}.bak`
      if (!existsSync(target)) await writeFile(target, raw, { flag: 'wx' }).catch(() => {})
    } catch { /* 存证失败不阻断（原文件保持原样未动） */ }
  }

  /** 变更后写回（串行链；loaded 前不写以免盖掉盘上未读回的条目；损坏后不写以免覆盖存证原文）。 */
  private async persist(): Promise<void> {
    if (!this.store || !this.loaded || this.corrupt) return
    this.saveChain = this.saveChain.then(async () => {
      const list: SubscriptionRecord[] = []
      for (const [type, set] of this.subs) for (const plugin of set) list.push({ type, plugin, at: Date.now() })
      list.sort((a, b) => a.type.localeCompare(b.type) || a.plugin.localeCompare(b.plugin))
      const body = JSON.stringify({ version: 1, subscriptions: list } satisfies SubscriptionStore, null, 2)
      try { await this.store!.writeText(this.file, body) } catch (e) {
        this.ctx.logger?.warn(`[events] 订阅表写盘失败（不影响订阅功能，仅持久化滞后）: ${msgOf(e)}`)
      }
    }).catch(() => { /* 链上任何一步失败不断链 */ })
  }
}

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export const name = 'privhub-svc-events'
export const inject: string[] = []
export function apply(ctx: Context): void {
  new EventsRegistry(ctx)
}
