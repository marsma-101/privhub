/**
 * I3 自持的 HTTP 小工具（消除对 ../../privhub-core/src/index 的 import）。
 *
 * json() 与 tokenOf() 语义与 core 逐字同源：
 *   · json：写 JSON 信封 + 安全响应头基线；
 *   · tokenOf：Authorization: Bearer 优先，回退会话 Cookie（privhub_sid）。
 *
 * @module privhub-svc-fileindex/http-util
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** 会话 Cookie 名（与 core 的 SESSION_COOKIE 同值）。 */
export const SESSION_COOKIE = 'privhub_sid'

/** 写 JSON 信封 + 安全头。 */
export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

/** 从 Cookie 头解析会话 token。 */
export function cookieToken(req: IncomingMessage): string | undefined {
  const raw = req.headers.cookie
  if (!raw) return undefined
  for (const seg of raw.split(';')) {
    const i = seg.indexOf('=')
    if (i < 0) continue
    if (seg.slice(0, i).trim() !== SESSION_COOKIE) continue
    const v = seg.slice(i + 1).trim()
    if (v === '') return undefined
    try { return decodeURIComponent(v) } catch { return v }
  }
  return undefined
}

/** 取请求携带的会话 token：Bearer 优先，回退 Cookie。 */
export function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization
  if (h) {
    const m = /^Bearer\s+(.+)$/i.exec(h)
    if (m) return m[1]
  }
  return cookieToken(req)
}
