/**
 * 索引管理路由（蓝图 3-D §3.2 / §4.2）—— 哈希倒排表建表与项目清单层。
 *
 * 挂 `ctx.privhub.route`，全部要求 **system_admin**（与 storeinfo/storeops 同口径：
 * 全库扫描/建表是超管工具）。路由一览：
 *
 *   POST /privhub/api/index/hash/build     建表（202 异步 + 进度可见）
 *   GET  /privhub/api/index/hash/status    建表进度 / 倒排表摘要
 *   GET  /privhub/api/index/hash/lookup    按内容哈希反查条目 id（跨项目）
 *   GET  /privhub/api/index/summary        项目清单层（每项目只给统计，不含明细）
 *
 * ## 建表为什么是后台任务（202）
 *
 * 老库一次性建表要逐文件读字节算 SHA-256，几十 GB 是分钟级。受理即回 202，
 * 进度写进 `status`，管理台轮询。建表走**线程池**算哈希（crypto.sha256Pooled），
 * 主线程不阻塞（与 issue #7 的批量搬移同一口径）。
 *
 * ## 三层渐进式披露（§4.2）
 *
 * 项目清单层只返回 `{ project, files, bytes }`，不返回任何文件明细；项目目录层 /
 * 文件明细层由既有的 `/api/list`（走单项目分片）承担。这里只补「清单层」。
 *
 * @module privhub-svc-fileindex/index-admin
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { json } from './http-util'
import { msgOf } from './json-store'
import type { FileIndexService } from './index'
import type { FileEntry } from './core'

/** role 三档 rank（与 core 同口径；就地实现避免相对 import）。 */
function roleAtLeast(role: string | undefined, min: 'system_admin'): boolean {
  const rank: Record<string, number> = { user: 0, project_admin: 1, admin: 1, sys_admin: 2, system_admin: 2 }
  return (rank[String(role ?? '')] ?? -1) >= rank[min]
}

interface CryptoLike {
  sha256Pooled?(bytes: Buffer): Promise<string>
  sha256?(bytes: Buffer): string
}

/** 建表任务的运行态（管理台轮询）。 */
interface BuildState {
  building: boolean
  startedAt: number
  finishedAt: number
  total: number
  done: number
  computed: number
  skipped: number
  failed: number
  lastError: string
}

function emptyBuild(): BuildState {
  return {
    building: false, startedAt: 0, finishedAt: 0,
    total: 0, done: 0, computed: 0, skipped: 0, failed: 0, lastError: '',
  }
}

export function registerIndexAdminRoutes(ctx: Context, svc: FileIndexService): void {
  const privhub = ctx.privhub
  const build: BuildState = emptyBuild()

  const guard = (req: IncomingMessage, res: ServerResponse, method: 'GET' | 'POST'): boolean => {
    const u = privhub.requireUser(req, res)
    if (!u) return false
    if (!roleAtLeast(u.role, 'system_admin')) {
      json(res, 403, { ok: false, error: '仅系统管理员可管理索引' })
      return false
    }
    if ((req.method ?? 'GET').toUpperCase() !== method) {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return false
    }
    return true
  }

  const cryptoOf = (): CryptoLike | null => {
    try {
      const r = (ctx as unknown as { reflect?: { get?: (k: string, d?: unknown) => unknown } }).reflect
      return (r?.get?.('crypto', false) as CryptoLike | undefined) ?? null
    } catch { return null }
  }

  const storageOf = (): { readBuffer(file: string): Promise<Buffer> } => ctx.storage as never

  /** 算一条内容的 SHA-256：优先线程池（不阻塞主线程），缺失/失败回落内置。 */
  const hashOf = async (bytes: Buffer): Promise<string> => {
    const c = cryptoOf()
    if (c && typeof c.sha256Pooled === 'function') {
      try { return await c.sha256Pooled(bytes) } catch { /* 回落 */ }
    }
    if (c && typeof c.sha256 === 'function') return c.sha256(bytes)
    const { createHash } = await import('node:crypto')
    return createHash('sha256').update(bytes).digest('hex')
  }

  /* ---------------- 建表（202 异步） ---------------- */

  const runBuild = (): void => {
    void (async () => {
      try {
        /* 待命槽不跑后台写任务（蓝绿纪律：与 storeinfo/storeops 同口径）。 */
        if (privhub.standby) { build.lastError = '当前进程处于蓝绿待命槽，建表不可用'; return }
        const targets = svc.all().filter((e) => !e.isDir && !e.trashed)
        build.total = targets.length
        const byProject = new Map<string, string[]>()
        for (const e of targets) {
          const arr = byProject.get(e.project)
          if (arr) arr.push(e.id)
          else byProject.set(e.project, [e.id])
        }
        const storage = storageOf()
        for (const e of targets) {
          build.done++
          /* 已有哈希（含老列 sha256）→ 跳过，不重算。 */
          const existing = (e.contentHash ?? e.sha256 ?? '').trim().toLowerCase()
          if (/^[0-9a-f]{64}$/.test(existing)) { build.skipped++; continue }
          const abs = svc.resolvePhysical(e)
          if (!abs) { build.failed++; continue }
          try {
            const bytes = await storage.readBuffer(abs) // 透明解密，明文哈希口径
            const h = await hashOf(bytes)
            svc.setContentHash(e.id, h)
            build.computed++
          } catch (err) {
            build.failed++
            if (!build.lastError) build.lastError = e.project + '/' + e.virtualPath + '：' + msgOf(err)
          }
        }
        /* 条目字段已写 contentHash；落盘分片 + 重建倒排表侧车。 */
        await svc.flushNow()
        const snap = svc.exportHashSnapshot()
        svc.hashSidecar.replaceAll(snap, Date.now())
        await svc.hashSidecar.flush()
        build.finishedAt = Date.now()
      } catch (e) {
        build.lastError = '建表异常：' + msgOf(e)
      } finally {
        build.building = false
      }
    })()
  }

  privhub.route('/privhub/api/index/hash/build', async (req, res) => {
    if (!guard(req, res, 'POST')) return
    if (build.building) { json(res, 409, { ok: false, error: '已有建表任务在进行中', ...build }); return }
    Object.assign(build, emptyBuild())
    build.building = true
    build.startedAt = Date.now()
    runBuild()
    json(res, 202, { ok: true, started: true, building: true, total: build.total })
  }, 'index-hash-build')

  privhub.route('/privhub/api/index/hash/status', async (req, res) => {
    if (!guard(req, res, 'GET')) return
    const stats = svc.hashTableStats()
    const info = svc.hashSidecar.info()
    json(res, 200, {
      ok: true,
      building: build.building,
      totalHashes: stats.totalHashes,
      entries: stats.entries,
      builtAt: info.builtAt || build.finishedAt || 0,
      corrupt: info.corrupt,
      progress: { done: build.done, total: build.total, computed: build.computed, skipped: build.skipped, failed: build.failed },
      lastError: build.lastError || null,
    })
  }, 'index-hash-status')

  privhub.route('/privhub/api/index/hash/lookup', async (req, res) => {
    if (!guard(req, res, 'GET')) return
    const url = new URL(req.url ?? '/', 'http://x')
    const hash = (url.searchParams.get('hash') ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(hash)) { json(res, 400, { ok: false, error: 'hash 必须是 64 位十六进制 SHA-256' }); return }
    const hits = svc.findByContentHash(hash)
    json(res, 200, {
      ok: true,
      ids: hits.map((e) => e.id),
      snowflakeIds: hits.map((e) => e.snowflake_id ?? e.id),
    })
  }, 'index-hash-lookup')

  /* ---------------- 项目清单层（§4.2：只给统计，不含明细） ---------------- */

  privhub.route('/privhub/api/index/summary', async (req, res) => {
    if (!guard(req, res, 'GET')) return
    const acc = new Map<string, { project: string; files: number; bytes: number }>()
    for (const e of svc.all()) {
      if (e.isDir || e.trashed) continue
      const cur = acc.get(e.project) ?? { project: e.project, files: 0, bytes: 0 }
      cur.files++
      cur.bytes += Number(e.size) || 0
      acc.set(e.project, cur)
    }
    const projects = [...acc.values()].sort((a, b) => (a.project < b.project ? -1 : 1))
    json(res, 200, { ok: true, projects })
  }, 'index-summary')
}

/** 类型导出：`FileEntry` 仅用于文档锚点，避免 lint 报未使用。 */
export type { FileEntry }
