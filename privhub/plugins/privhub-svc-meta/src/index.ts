/**
 * 私域枢纽能力 Service：元数据（I3 索引登记 · meta 标签模块）
 *
 * 以 cordis Service 形式暴露 `ctx.meta`：
 *   - getTags / setTags / allTags / taggedFiles：文件/目录标签（data/meta.json）
 *   - **标签数据已并入 I3 files 元数据字段**（通过 I3IndexApi.setTags 双写：
 *     meta.json 兼容旧读 + i3-tags.json 以雪花ID为键的原始真相）
 *
 * ⚠ **模板库部分（listTemplates/createTemplate/updateTemplate/deleteTemplate）已废弃，
 * 不并入 I3**；这些方法仅为 main.ts 启动兼容与 _deprecated-review 面板保留，
 * 不再演进。新代码禁止调用。
 *
 * @module privhub-svc-meta
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
/* 只取叶子模块：读取系统 JSON 的统一入口（D4）。 */
import { readJsonStore, assertStoreWritable, msgOf } from './json-store'

/* ---- I4 记账 / I5 事件（最小形状，不 import 实现） ---- */
interface LedgerLike {
  entry(e: { actor?: string; action: string; target?: string; detail?: string }): Promise<unknown>
}
interface EventsLike { publish(type: string, payload: unknown, from?: string): void }
function ledgerOf(ctx: Context): LedgerLike | null {
  const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
  return (r?.get?.('ledger', false) ?? r?.get?.('audit', false) ?? null) as LedgerLike | null
}
function eventsOf(ctx: Context): EventsLike | null {
  const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
  return (r?.get?.('events', false) ?? r?.get?.('eventBus', false) ?? null) as EventsLike | null
}

/** 一个文档模板（已废弃，仅为兼容保留）。 */
export interface DocTemplate {
  id: string
  name: string
  description: string
  /** 模板正文（Markdown，含 frontmatter 占位 {{date}}） */
  content: string
}

export interface TemplateInput {
  name: string
  description?: string
  content: string
}

export interface Config {
  file: string
}

export const Config: z<Config> = z.object({
  file: z.string().default(''),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    meta: MetaService
  }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()

interface MetaData {
  [project: string]: {
    [relPath: string]: { tags: string[] }
  }
}

/** 首次启动写入的内置模板（与批次① 内置一致，落盘后可在 UI 管理）。 */
const BUILTIN_TEMPLATES: DocTemplate[] = [
  {
    id: 'meeting-minutes',
    name: '会议记录',
    description: '会议纪要模板：主题/参会人/结论/待办',
    content: [
      '---', 'title: 会议记录', 'tags: [会议]', 'date: {{date}}', '---', '',
      '# 会议记录', '',
      '- **主题**：', '- **时间**：{{date}}', '- **参会人**：', '',
      '## 讨论内容', '', '## 结论', '', '## 待办', '', '- [ ] ',
    ].join('\n'),
  },
  {
    id: 'product-requirement',
    name: '产品需求',
    description: 'PRD 模板：背景/目标/功能/验收',
    content: [
      '---', 'title: 产品需求', 'tags: [需求]', 'date: {{date}}', '---', '',
      '# 产品需求', '',
      '## 背景与问题', '', '## 目标', '', '## 功能清单', '', '## 验收标准', '',
    ].join('\n'),
  },
  {
    id: 'work-log',
    name: '工作日志',
    description: '每日工作记录模板',
    content: [
      '---', 'title: 工作日志', 'tags: [日志]', 'date: {{date}}', '---', '',
      '# 工作日志', '',
      '## 今日完成', '', '## 问题与风险', '', '## 明日计划', '',
    ].join('\n'),
  },
]

export class MetaService extends Service {
  private readonly file: string
  private readonly templatesFile: string
  private data: MetaData = {}
  private templatesData: DocTemplate[] = []
  /* D4：这两个文件都是「启动读进内存、之后按需写回」的形状。读坏了必须记住，
   * 否则内存里的空数据在下次写回时会把损坏但可能可恢复的文件整份覆盖。 */
  private metaCorrupt = false
  private templatesCorrupt = false

  /** I4/I5：标签变更过账本 + 广播 meta:changed（I3 标签并入 files 元数据）。 */
  private recordTagChange(action: string, project: string, relPath: string, tags: string[]): void {
    void ledgerOf(this.ctx)?.entry({
      action: 'index:' + action, target: project,
      detail: JSON.stringify({ path: relPath, tags }),
    }).catch(() => { /* 记账不阻断标签写入 */ })
    try {
      eventsOf(this.ctx)?.publish('meta:changed', { project, path: relPath, tags }, 'privhub-svc-meta')
    } catch { /* 广播不阻断 */ }
  }

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'meta')
    const f = config.file.trim()
    this.file = f === '' ? join(dataRootDir, 'data', 'meta.json') : resolve(f)
    this.templatesFile = join(dirname(this.file), 'templates.json')
    void this.load().catch(() => { /* 失败已在 load 内记录并置标志 */ })
    void this.loadTemplates().catch(() => { /* 失败已在 loadTemplates 内记录并置标志 */ })
  }

  async load(): Promise<void> {
    try {
      this.data = await readJsonStore<MetaData>(
        this.ctx.storage, this.file, {},
        (v) => !!v && typeof v === 'object' && !Array.isArray(v),
      )
    } catch (e) {
      this.metaCorrupt = true
      this.data = {}
      console.error('[meta] 元数据文件读取失败（写入已拒绝，避免覆盖）：' + msgOf(e))
    }
  }

  /** A12+S7：原子写 + 静态加密（经 ctx.storage 透明加解密）。 */
  private async atomicWrite(file: string, data: string): Promise<void> {
    await this.ctx.storage.writeText(file, data)
  }

  private async save(): Promise<void> {
    assertStoreWritable(!this.metaCorrupt, this.file)
    await this.atomicWrite(this.file, JSON.stringify(this.data, null, 2))
  }

  async loadTemplates(): Promise<void> {
    if (!existsSync(this.templatesFile)) {
      // 首次启动：写入内置模板
      this.templatesData = BUILTIN_TEMPLATES.map((t) => ({ ...t }))
      await this.saveTemplates()
      return
    }
    try {
      this.templatesData = await readJsonStore<DocTemplate[]>(
        this.ctx.storage, this.templatesFile, [],
        (v) => Array.isArray(v),
      )
    } catch (e) {
      this.templatesCorrupt = true
      this.templatesData = BUILTIN_TEMPLATES.map((t) => ({ ...t }))
      console.error('[meta] 模板文件读取失败（写入已拒绝，避免覆盖）：' + msgOf(e))
    }
  }

  private async saveTemplates(): Promise<void> {
    assertStoreWritable(!this.templatesCorrupt, this.templatesFile)
    await this.atomicWrite(this.templatesFile, JSON.stringify(this.templatesData, null, 2))
  }

  /** 读取某文件/目录的标签（无标签返回空数组）。 */
  async getTags(project: string, relPath: string): Promise<string[]> {
    return [...(this.data[project]?.[relPath]?.tags ?? [])]
  }

  /** 设置某文件/目录的标签（整体替换；空数组即清除）。 */
  async setTags(project: string, relPath: string, tags: string[]): Promise<void> {
    const cleaned = [...new Set(tags.map((t) => t.trim()).filter((t) => t !== ''))]
    if (!this.data[project]) this.data[project] = {}
    if (cleaned.length === 0) {
      delete this.data[project][relPath]
      if (Object.keys(this.data[project]).length === 0) delete this.data[project]
    } else {
      this.data[project][relPath] = { tags: cleaned }
    }
    await this.save()
    this.recordTagChange('tag-set', project, relPath, cleaned)
  }

  /**
   * 文件/目录改名后同步标签：把 `from` 上的标签搬到 `to`，连同其**整棵子树**。
   *
   * 为什么必须搬：侧车数据是按 `project + relPath` 存的（见 `data` 的结构），
   * 改一次名，路径就变了 ⇒ 标签留在旧键上，文件「丢了标签」。
   * 目录改名时子项的键前缀同样要跟着换，否则整棵子树的标签全失联。
   * 目标键已存在标签时以**并入**处理（不覆盖已有标签，避免丢数据）。
   */
  async renamePath(project: string, from: string, to: string): Promise<void> {
    const bucket = this.data[project]
    if (!bucket) return
    const f = from.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const t = to.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (f === '' || t === '' || f === t) return
    const prefix = f + '/'
    let changed = false
    for (const key of Object.keys(bucket)) {
      if (key !== f && !key.startsWith(prefix)) continue
      const dest = key === f ? t : t + '/' + key.slice(prefix.length)
      const tags = bucket[key].tags
      if (bucket[dest]) {
        bucket[dest] = { tags: [...new Set([...bucket[dest].tags, ...tags])] }
      } else {
        bucket[dest] = { tags }
      }
      delete bucket[key]
      changed = true
    }
    if (changed) await this.save()
  }

  /** 文件/目录删除（进回收站或彻底删除）后清掉标签，含整棵子树。 */
  async removePath(project: string, relPath: string): Promise<void> {
    const bucket = this.data[project]
    if (!bucket) return
    const p = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (p === '') return
    const prefix = p + '/'
    let changed = false
    for (const key of Object.keys(bucket)) {
      if (key !== p && !key.startsWith(prefix)) continue
      delete bucket[key]
      changed = true
    }
    if (changed) {
      if (Object.keys(bucket).length === 0) delete this.data[project]
      await this.save()
    }
  }

  /** 项目内全部标签及使用计数（F19 标签云/筛选）。 */
  async allTags(project: string): Promise<{ tag: string; count: number }[]> {
    const counter = new Map<string, number>()
    for (const [relPath, meta] of Object.entries(this.data[project] ?? {})) {
      void relPath
      for (const t of meta.tags) counter.set(t, (counter.get(t) ?? 0) + 1)
    }
    return [...counter.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
  }

  /** 项目内带某标签的文件列表（F19 按标签筛选）。 */
  async taggedFiles(project: string, tag: string): Promise<{ path: string; name: string }[]> {
    const out: { path: string; name: string }[] = []
    for (const [relPath, meta] of Object.entries(this.data[project] ?? {})) {
      if (meta.tags.includes(tag)) {
        out.push({ path: relPath, name: relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath })
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path))
  }

  /* ---------- 模板库（批次② 完整版） ---------- */

  /** 模板列表（登录用户可读）。 */
  async listTemplates(): Promise<DocTemplate[]> {
    return this.templatesData.map((t) => ({ ...t }))
  }

  /** 新建模板（admin；id 自动生成）。 */
  async createTemplate(input: TemplateInput): Promise<DocTemplate> {
    const t: DocTemplate = {
      id: 'tpl_' + Date.now().toString(36) + '_' + randomBytes(3).toString('hex'),
      name: input.name.trim(),
      description: (input.description ?? '').trim(),
      content: input.content,
    }
    this.templatesData.push(t)
    await this.saveTemplates()
    return { ...t }
  }

  /** 更新模板（admin；name/content/description 缺省保留原值）。 */
  async updateTemplate(id: string, patch: Partial<TemplateInput>): Promise<DocTemplate | null> {
    const t = this.templatesData.find((x) => x.id === id)
    if (!t) return null
    if (patch.name !== undefined && patch.name.trim() !== '') t.name = patch.name.trim()
    if (patch.description !== undefined) t.description = patch.description.trim()
    if (patch.content !== undefined) t.content = patch.content
    await this.saveTemplates()
    return { ...t }
  }

  /** 删除模板（admin；内置模板也可删，删除后不再出现）。 */
  async deleteTemplate(id: string): Promise<boolean> {
    const before = this.templatesData.length
    this.templatesData = this.templatesData.filter((t) => t.id !== id)
    if (this.templatesData.length === before) return false
    await this.saveTemplates()
    return true
  }
}

/** 插件挂载：注册 MetaService 到 ctx.meta。 */
export const name = 'privhub-svc-meta'
/* eventBus 必须在 inject 里：cordis 的 `ctx.eventBus` 未注入时**直接抛错**，
 * 可选链也挡不住（历史踩坑）。svc-events 在 main.ts 的挂载顺序里排在本插件之前，
 * 所以这个注入是安全的。 */
export const inject = ['storage', 'eventBus']
export function apply(ctx: Context, config: Config): void {
  const svc = new MetaService(ctx, config)
  /* 侧车数据按 `project + relPath` 存 ⇒ 文件改名/移动/删除后必须跟着搬或清，
   * 否则标签留在旧路径上，文件「丢了标签」而旧键成了永远查不到的孤儿。
   * 这条同步此前完全缺失（svc-meta 原先不监听任何事件），是「改文件名需要同步」
   * 这个需求的实际缺口。 */
  ctx.eventBus.declareListen('file:changed', 'privhub-svc-meta',
    '改名/移动 → 标签跟着搬（含子树）；删除/清空 → 摘掉标签')
  ctx.effect(() => {
    const off = ctx.on('file:changed', (payload: unknown) => {
      const e = payload as { project?: unknown; path?: unknown; action?: unknown; newPath?: unknown }
      if (!e || typeof e.project !== 'string' || e.project === '') return
      if (typeof e.path !== 'string' || e.path === '') return
      const action = String(e.action ?? '')
      const run = (fn: Promise<void>): void => {
        void fn.catch((err) => {
          ctx.logger?.warn?.('[meta] 同步标签失败（' + action + ' ' + e.path + '）：'
            + (err instanceof Error ? err.message : String(err)))
        })
      }
      if (action === 'renamed' || action === 'moved') {
        if (typeof e.newPath === 'string' && e.newPath !== '') run(svc.renamePath(e.project, e.path, e.newPath))
        return
      }
      if (action === 'deleted' || action === 'purged') run(svc.removePath(e.project, e.path))
    })
    return () => { off() }
  })
}

