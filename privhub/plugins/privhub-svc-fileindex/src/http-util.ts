/**
 * I3 自持的 HTTP 小工具（json 就地实现）。
 *
 * 凭据解析（cookieToken/tokenOf/sessionSetCookie）不再自持副本：统一从
 * privhub-core/src/session-cookie 再导出，保证「静态资源鉴权与业务接口鉴权同一口径」
 * （蓝图 5.2）。这里仍按原名导出，http-util 的既有调用方签名不变。
 *
 * @module privhub-svc-fileindex/http-util
 */

import type { ServerResponse } from 'node:http'

/* 凭据/Cookie 唯一实现来自 core 单一模块，本文件只做再导出。 */
export { SESSION_COOKIE, cookieToken, tokenOf, sessionSetCookie, sessionClearCookie } from '../../privhub-core/src/session-cookie'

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
