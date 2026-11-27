/**
 * G4 路由契约 shim —— 描述 `ctx.privhub.route` 的最小形状（零跨插件相对 import）。
 *
 * 独立成文件是为了让 `declare module '@deepseek-ai/cordis'` 在 core 的
 * `PrivhubService` 已在场时不去重复声明同名 Context 字段（重复声明会触发 TS2717）。
 * 这里只定义函数签名；实际装配仍由 ctx.privhub 提供。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

export type PrivhubRoute = (
  path: string,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  label?: string,
) => void
