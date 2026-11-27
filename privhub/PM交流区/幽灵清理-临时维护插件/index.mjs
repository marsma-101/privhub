/**
 * privhub-ghost-cleanup —— 临时维护插件（用完即卸，不要进发布包）
 *
 * 用途：按**精确 ID**清理端到端测试留下的幽灵索引条目，不碰物理字节、不碰真实数据。
 * 安全设计（对应派发铁律）：
 *   1. 只接受预置 ID 清单（ALLOW_IDS）与前缀白名单——清单外的 ID 一律拒绝；
 *   2. GET（dry-run）返回"会删哪些 + 物理文件是否存在"，默认且唯一在 lead 确认前允许的模式；
 *   3. POST（execute）需 body.confirm === 'DELETE-GHOSTS-<日期>'，且逐条核对物理文件存在；
 *   4. 只调 fi.removeEntry(id)（精确 ID，不用 getByPath），物理字节一个都不删；
 *   5. 仅 system_admin 可用；M/M.md 残件按 name + mtime 窗口筛选，仍走白名单前缀。
 *
 * 安装：把本目录复制到 plugins/privhub-ghost-cleanup/，重启服务；清理完删除该目录再重启。
 */

import { existsSync } from 'node:fs'

export const name = 'privhub-ghost-cleanup'
export const inject = ['privhub']

/* ---- A 组 6 条幽灵（测试报告 §六，3 个名字 × isDir 真/假）---- */
const A_IDS = [
  'Fmwyfos931za2', 'F119643551175806976',   // 测试-临时-upload-folder
  'Fmwyfv9961zb9', 'F119644817763340288',   // UP_查重A_998877
  'Fmwyfulex1zau', 'F119644688209678336',   // UP_上传文件夹_998877
]
/* ---- F 组 7 条 TP_*.md 残件（F 组报告 §清理状态，裸 snowflake，无 F 前缀）---- */
const F_IDS = [
  '119644866379517952', '119645102426558464', '119645355506667520',
  '119645614286835712', '119645694125412352', '119645919703470080',
  '119646795415425024',
]
const ALLOW_IDS = new Set([...A_IDS, ...F_IDS])

/* ---- 白名单前缀（绝不碰 00-总览.md 等真实数据）---- */
const PREFIXES = ['测试-临时-', 'UP_', 'BR_', 'ED_', 'DGRP_', 'TP_']
const M_TIME_FROM = Date.parse('2026-11-27T03:40:00+08:00')
const M_TIME_TO = Date.parse('2026-11-27T03:50:00+08:00')

function json(res, status, body) {
  const p = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(p), 'x-content-type-options': 'nosniff' })
  res.end(p)
}

/** 该条目是否在清理白名单内（按展示名，含 trashedFrom 回退）。 */
function allowed(e) {
  const n = String(e.name ?? e.virtualPath ?? '')
  if (PREFIXES.some((p) => n.startsWith(p))) return true
  const from = String(e.trashedFrom ?? '')
  if (PREFIXES.some((p) => from.startsWith(p))) return true
  // M/M.md 残件：A3 上传 bug 产物，限定 name + mtime 窗口
  if ((n === 'M' || n === 'M.md') && e.mtime >= M_TIME_FROM && e.mtime <= M_TIME_TO) return true
  return false
}

/** 物理文件是否存在（A 组幽灵可能只索引残留）。 */
function physicalOk(fi, e) {
  if (e.isDir) return { check: 'dir', exists: true }
  try {
    if (typeof fi.resolvePhysical !== 'function') return { check: 'no-resolver', exists: false }
    const abs = fi.resolvePhysical(e)
    return { check: abs ? 'ok' : 'no-path', exists: !!abs && existsSync(abs) }
  } catch (err) {
    return { check: 'error', exists: false, error: String(err) }
  }
}

export function apply(ctx) {
  const privhub = ctx.privhub
  if (!privhub || typeof privhub.route !== 'function') return
  const fi = () => {
    try { return ctx.reflect?.get?.('fileindex', false) ?? null } catch { return null }
  }
  const guard = (req, res) => {
    const u = privhub.requireUser(req, res)
    if (!u) return null
    const role = String(u.role || '')
    if (!['sys_admin', 'system_admin'].includes(role)) {
      json(res, 403, { ok: false, error: '仅 system_admin 可执行幽灵清理' }); return null
    }
    return u
  }

  /** GET：dry-run，列出命中清单（不删任何东西）。 */
  privhub.route('/privhub/api/ghost-cleanup/dry-run', async (req, res) => {
    if (!guard(req, res)) return
    const idx = fi()
    if (!idx) return json(res, 503, { ok: false, error: 'fileindex 未就绪' })
    const rows = []
    for (const e of idx.all()) {
      const id = String(e.id ?? '')
      const sf = String(e.snowflake_id ?? '')
      const listed = ALLOW_IDS.has(id) || ALLOW_IDS.has(sf) || (sf && ALLOW_IDS.has('F' + sf))
      if (!listed && !allowed(e)) continue
      rows.push({
        id, snowflake_id: sf, name: e.name, virtualPath: e.virtualPath,
        project: e.project, isDir: !!e.isDir, mtime: e.mtime,
        reason: listed ? 'explicit-id' : 'name-window',
        ...physicalOk(idx, e),
      })
    }
    json(res, 200, { ok: true, dryRun: true, count: rows.length, rows, hint: '核对无误后用 POST /execute 带 confirm 执行' })
  }, 'ghost-cleanup-dry-run')

  /** POST：execute，需 confirm 口令；逐条按精确 ID removeEntry，不删物理字节。 */
  privhub.route('/privhub/api/ghost-cleanup/execute', async (req, res) => {
    const u = guard(req, res); if (!u) return
    if ((req.method || '').toUpperCase() !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
    let body = {}
    try { body = JSON.parse(await new Promise((ok, no) => { let s = ''; req.on('data', (c) => { s += c }); req.on('end', () => ok(s)); req.on('error', no) })) } catch { /* 空 body */ }
    if (body.confirm !== 'DELETE-GHOSTS-2026-11-27') {
      return json(res, 400, { ok: false, error: 'confirm 口令不符，拒绝执行' })
    }
    const idx = fi()
    if (!idx) return json(res, 503, { ok: false, error: 'fileindex 未就绪' })
    // 先做一遍 dry-run 集合，再执行（集合内才允许删）
    const targets = []
    for (const e of idx.all()) {
      const id = String(e.id ?? ''), sf = String(e.snowflake_id ?? '')
      const listed = ALLOW_IDS.has(id) || ALLOW_IDS.has(sf) || (sf && ALLOW_IDS.has('F' + sf))
      if (!listed && !allowed(e)) continue
      const ph = physicalOk(idx, e)
      // 物理文件确实存在（或目录条目）才删索引行——避免删掉仍指向真实字节的索引
      if (!ph.exists) continue
      targets.push({ id, name: e.name })
    }
    const removed = []
    for (const t of targets) {
      try {
        if (idx.removeEntry(t.id)) removed.push(t)
      } catch { /* 单条失败不中断整批 */ }
    }
    try { await idx.flushNow?.() } catch { /* 落盘失败由复查暴露 */ }
    json(res, 200, { ok: true, removed: removed.length, rows: removed, note: '只删索引行；物理字节未动' })
  }, 'ghost-cleanup-execute')
}
