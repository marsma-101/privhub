/**
 * PrivHub 审计插件（privhub-admin-audit）—— 2026-11-27 改造后角色变更
 *
 * 新蓝图判定（新蓝图对照改造计划 §二）：admin-audit **并入 I4**。
 * 查询面已全部并入 privhub-svc-audit（一个 I4 出全 API）：
 *   /privhub/api/audit / export / recent / stats 由 I4 直接注册，
 *   另新增蓝图路径 /privhub/api/ledger/query（查账行为本身记账）。
 *
 * 本文件退化为**空声明插件**：保留插件目录与插件名，是为了
 *   ① 装配发现器扫描 plugins/ 时不因目录消失而报「插件加载失败」；
 *   ② privhub-admin-audit-panel（纯前端）按 manifest inject 本插件名判定可用性，
 *      保留声明可让面板在 I4 查询面上零改动继续工作。
 * 不再注册任何路由、不再维护环形缓冲、不再监听 audit:logged ——
 * 全部职责由 I4（privhub-svc-audit）承担。后续批次确认无引用后可整目录删除。
 *
 * @module privhub-admin-audit
 */

import type { Context } from '@deepseek-ai/cordis'

export const name = 'privhub-admin-audit'
export const inject: string[] = []

export function apply(ctx: Context): void {
  ctx.logger?.info?.('[admin-audit] 查询面已并入 I4（privhub-svc-audit /privhub/api/audit|ledger），本插件为空声明。')
}
