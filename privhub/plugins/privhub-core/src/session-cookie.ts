/**
 * 会话 Cookie / 凭据解析的【唯一实现】（蓝图 bp-ops 5.2「静态与业务同一判定」）。
 *
 * 历史缺陷：core、privhub-auth、privhub-svc-fileindex/http-util 各持一份逐字相同的
 * cookieToken/tokenOf/sessionSetCookie，任一处漂移都会让「接口有效而静态资源无效」
 * 这类分裂静默发生。三份合并到本模块，三者只做再导出，不再各自定义。
 *
 * 为什么需要第二条通道：插件前端经 `import('/privhub-plugins/...')` 加载，浏览器对
 * 动态 import 这类子资源请求【无法附加自定义请求头】，Bearer 用不了，只能靠 Cookie。
 * Cookie 只作 Bearer 缺失时的回退，接口鉴权语义不变。
 */

import type { IncomingMessage } from 'node:http'

/** 会话 Cookie 名。 */
export const SESSION_COOKIE = 'privhub_sid'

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

/** 取请求携带的会话 token：优先 Authorization: Bearer，回退会话 Cookie。 */
export function tokenOf(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization
  if (h) {
    const m = /^Bearer\s+(.+)$/i.exec(h)
    if (m) return m[1]
  }
  return cookieToken(req)
}

/** 下发会话 Cookie：HttpOnly + SameSite=Strict + Max-Age。 */
export function sessionSetCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
}

/** 清除会话 Cookie（属性需与下发时一致，否则浏览器不会覆盖）。 */
export function sessionClearCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
}
