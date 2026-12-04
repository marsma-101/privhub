/**
 * 角色值域与判定 —— 全仓**单一事实来源**（叶子模块，零 import）。
 *
 * 两套值域并存（2026-12-03 统一）：
 *   · 新值域（I1 / 蓝图修订批次1 P0-2，落盘用）：`user / project_admin / sys_admin`
 *   · 老值域（core 历史数据 / 老会话）：`user / admin / system_admin`
 * 两者语义一一对应：`admin` ≡ `project_admin`（管理层），`system_admin` ≡ `sys_admin`（最高）。
 *
 * 为什么必须一处定义：此前 auth 有自己的 `normalizeRole`、core 有内联的非法值兜底、
 * svc-cap 有独立 `ROLE_LEVEL`，三处各写一份导致 `project_admin` 在 core 被判非法、
 * 被降级成 `user`（🟡项目级全 403），cap 对 `sys_admin` 判 -1（运行时新建超管无权限）。
 * 现在所有判定都走本模块，值域漂移只可能发生在一个地方。
 *
 * @module privhub-core/roles
 */

/** 角色值域（新老两套并列）。 */
export type Role = 'user' | 'project_admin' | 'sys_admin' | 'admin' | 'system_admin'

/** 角色强弱排序（数字越大权限越高）。判定一律用它，别写 `=== 'admin'`。 */
export const ROLE_RANK: Record<Role, number> = {
  user: 0,
  project_admin: 1,
  admin: 1,
  sys_admin: 2,
  system_admin: 2,
}

/** 角色的强弱档位；未知/非法值一律 -1（最小权限）。 */
export function roleRank(x: unknown): number {
  if (typeof x !== 'string') return -1
  return Object.prototype.hasOwnProperty.call(ROLE_RANK, x) ? ROLE_RANK[x as Role] : -1
}

export function isRole(x: unknown): x is Role {
  return roleRank(x) >= 0
}

/**
 * **保留原值**地归一：已知值（新老两套）原样返回，未知值告警后按 `user`。
 *
 * 用于「读取磁盘」的场景（core.loadUsers）：磁盘上写着 `project_admin` 就必须
 * 原样保留，不能因为 core 只认老值域就改写成 `user`（那会把项目管理员降级）。
 */
export function normalizeRole(raw: unknown, warn?: (s: string) => void): Role {
  if (isRole(raw)) return raw
  warn?.('角色值非法（' + String(raw) + '），按「用户」处理。')
  return 'user'
}

/**
 * 归一到 I1 **新值域**（对外/落盘用）：`admin → project_admin`、`system_admin → sys_admin`。
 * 用于 auth 的账号载入，保证登录返回的 role 与新值域一致（前端据此判层级）。
 */
export function canonicalRole(raw: unknown): 'user' | 'project_admin' | 'sys_admin' {
  const rank = roleRank(raw)
  if (rank >= 2) return 'sys_admin'
  if (rank >= 1) return 'project_admin'
  return 'user'
}

/** a 是否至少和 min 同级。 */
export function roleAtLeast(a: unknown, min: Role): boolean {
  return roleRank(a) >= (ROLE_RANK[min] ?? 99)
}

/** 是否算「管理层」（项目管理员 / 系统管理员）。 */
export function isManagerRole(role: unknown): boolean {
  return roleRank(role) >= 1
}

/** 是否算「系统管理员」（最高级）。 */
export function isSystemRole(role: unknown): boolean {
  return roleRank(role) >= 2
}
