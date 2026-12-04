/**
 * 私域枢纽能力 Service：细粒度 ACL（privhub-svc-acl，S2）
 *
 * 以 cordis Service 形式暴露 `ctx.acl`：can / setRule / listRules / removeRule。
 * 规则存 data/acl.json。本 Service 只做「文件/目录级」的叠加判定：
 * 命中规则按规则裁决；未命中返回 undefined（由上层 core 权限引擎兜底）。
 * F14（privhub-admin-acl，批次②）用 ctx.intercept('privhub',{canAccess})
 * 把它叠到 core 权限引擎之上。
 *
 * 判定链（蓝图修订批次1 P0-2，I2 成员维度增强 · 2026-11-27）：
 *   ① 按 role 的显式规则（admin / user 等历史规则）逐条裁决 —— 老规则兼容；
 *   ② 按 `@members/<username>` 保留路径的成员标记规则（G16 项目成员管理写入）：
 *      命中说明该用户是该项目的成员，其 perm 由规则的 action 表达
 *      （view = 可见只读，edit = 可编辑，edit 蕴含 view）；
 *   ③ 对「已知成员档位」但无对应规则的动作显式拒绝（view 成员尝试 edit → deny），
 *      成员标记本身不再泄漏成文件路径；
 *   ④ 无角色规则、无成员标记 → 返回 undefined，交由上层 core 权限引擎兜底，
 *      避免改变既有「未命中即放行」的语义（个人空间/admin 的全过仍由上层负责）。
 *
 * @module privhub-svc-acl
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve, dirname, sep } from 'node:path'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
/* 只取叶子模块：读取系统 JSON 的统一入口（D4）。 */
import { readJsonStore, assertStoreWritable, msgOf } from '../../privhub-core/src/json-store'
/* 角色强弱单一来源（两套值域并列兼容，与 core/auth/cap 一致）。 */
import { roleRank } from '../../privhub-core/src/roles'
import z from '@deepseek-ai/schemastery'

/** 规则作用的目标类型。 */
export type AclTarget = 'file' | 'dir'

/** 一条 ACL 规则：允许或拒绝某个角色对某路径的某种操作。 */
export interface AclRule {
  id: string
  /** 项目名（空表示所有项目） */
  project: string
  /** 项目内路径（目录或文件；'' 表示项目根） */
  path: string
  /** 目标类型：dir 规则对其下所有子项继承 */
  target: AclTarget
  /** 适用角色：admin / user；空表示所有角色 */
  role: string
  /** 操作：view / upload / download / edit / delete；空表示所有操作 */
  action: string
  /** allow: true 放行 / false 拒绝 */
  allow: boolean
  /** 创建时间 */
  at: number
}

export interface AclInput {
  project: string
  path: string
  target?: AclTarget
  role?: string
  action?: string
  allow: boolean
}

export interface AclDecision {
  allow: boolean
  ruleId: string
}

export interface Config {
  file: string
}

export const Config: z<Config> = z.object({
  file: z.string().default(''),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    acl: AclService
  }
}

const dataRootDir = process.env.PRIVHUB_DATA_ROOT?.trim() || process.env.PRIVHUB_ROOT?.trim() || process.cwd()

export class AclService extends Service {
  private readonly file: string
  private rules: AclRule[] = []
  /** D4：规则文件读坏过 —— 之后一律拒绝写入。 */
  private corrupt = false

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'acl')
    const f = config.file.trim()
    this.file = f === '' ? join(dataRootDir, 'data', 'acl.json') : resolve(f)
    void this.load().catch(() => { /* 失败已在 load 内记录并置标志 */ })
  }

  /** 载入规则文件（D4：损坏 → 隔离存证 + 记标志；写路径据此拒绝，绝不覆盖）。 */
  async load(): Promise<void> {
    try {
      const parsed = await readJsonStore<{ rules?: AclRule[] }>(
        this.ctx.storage, this.file, {},
        (v) => !!v && typeof v === 'object' && Array.isArray((v as { rules?: unknown }).rules),
      )
      this.rules = Array.isArray(parsed.rules) ? parsed.rules : []
    } catch (e) {
      /* 注意：这里**只能**做到「不再覆盖」。读不到规则时本层仍会退化为「无规则」，
       * 即细粒度裁决失效、退回 core 的项目级权限 —— 这是本仓既有的失效姿态，
       * 收紧为 fail-closed 需要单独评估（会让所有文件访问在修复前一律被拒），
       * 已记入待改进清单。此处至少保证：规则文件不会被一次「新增规则」清空。 */
      this.corrupt = true
      this.rules = []
      console.error('[acl] 规则文件读取失败（写入已拒绝，避免覆盖）：' + msgOf(e))
    }
  }

  private async save(): Promise<void> {
    assertStoreWritable(!this.corrupt, this.file)
    await this.ctx.storage.writeText(this.file, JSON.stringify({ rules: this.rules }, null, 2))
  }

  /**
   * 新增/替换一条规则（同 project+path+role+action 视为覆盖）。
   * 支持 `@members/<username>` 保留路径（G16 项目成员管理写入的成员档位标记），
   * 这类路径不做斜杠裁剪，原样存盘以便 can() 识别。
   */
  async setRule(input: AclInput): Promise<AclRule> {
    const rawPath = (input.path ?? '').trim()
    const path = rawPath.startsWith(AclService.MEMBER_PREFIX)
      ? rawPath
      : rawPath.replace(/^\/+|\/+$/g, '')
    const rule: AclRule = {
      id: `${Date.now()}_${randomBytes(4).toString('hex')}`,
      project: input.project.trim(),
      path,
      target: input.target ?? 'dir',
      role: input.role ?? '',
      action: input.action ?? '',
      allow: input.allow,
      at: Date.now(),
    }
    this.rules = this.rules.filter((r) => !(r.project === rule.project && r.path === rule.path && r.role === rule.role && r.action === rule.action))
    this.rules.push(rule)
    await this.save()
    return rule
  }

  /** 列出全部规则。 */
  async listRules(): Promise<AclRule[]> {
    return [...this.rules]
  }

  /** 删除一条规则。 */
  async removeRule(id: string): Promise<boolean> {
    const before = this.rules.length
    this.rules = this.rules.filter((r) => r.id !== id)
    if (this.rules.length === before) return false
    await this.save()
    return true
  }

  /**
   * 规则里的角色串 与 用户实际角色 是否算命中（值域统一后的兼容层）。
   *
   * ACL 规则以 `role` 字符串存盘，历史规则里写的多半是 `'admin'` / `'user'`；
   * 而 I1 落盘的是新值域 `project_admin` / `sys_admin`。若仍按**字符串精确相等**
   * 判定，老 deny 规则对 project_admin 会**全部悄悄失效**（明明配了拒绝，文件又
   * 露出来）—— 这是安全方向上的回归。
   *
   * 判定统一走 core/roles 的 rank（单一来源），并按原语义分档：
   *   · 完全相同 → 命中；
   *   · 规则写 `user`（rank 0）→ **只**匹配 user（普通用户规则不外溢到管理层）；
   *   · 规则写 `admin` / `project_admin`（rank 1，管理层泛称）→ 匹配管理层**及以上**
   *     （admin ≡ project_admin，且 sys_admin 也命中，符合「上一级兼容下一级」）；
   *   · 规则写 `system_admin` / `sys_admin`（rank 2）→ 只匹配超管。
   */
  private roleMatches(ruleRole: string, userRole: string): boolean {
    if (ruleRole === userRole) return true
    const rr = roleRank(ruleRole)
    const ur = roleRank(userRole)
    if (rr < 0 || ur < 0) return false
    /* user 规则只对普通用户生效（保持历史语义：它表达「普通用户这一档」）。 */
    if (rr === 0) return ur === 0
    return ur >= rr
  }

  /* ---- I2 成员维度（G16 项目成员管理） ---- */

  /** 成员标记保留路径前缀。@members/<username> 永不当作真实文件路径参与裁决。 */
  private static readonly MEMBER_PREFIX = '@members/'

  /** 角色 rank：取 core 单一来源（两套值域并列；sys_admin/system_admin=2 全过，
   *  project_admin/admin=1 项目内管理权）。 */
  private static rankOf(role: string | undefined): number {
    return roleRank(role)
  }

  /** 取某用户在某项目的成员标记规则（G16 写入：role=user、action=view|edit、allow=true）。 */
  private memberRuleOf(project: string, username: string): AclRule | undefined {
    const prefix = AclService.MEMBER_PREFIX
    return this.rules.find(
      (r) => r.project === project && r.path.startsWith(prefix) && r.path.slice(prefix.length) === username,
    )
  }

  /**
   * 判定 user 对 project/path 的 action 是否被 ACL 放行。
   *
   * 判定顺序（P0-2）：老 role 规则 → sys_admin 全过 → project_admin 管理权
   * → @members 成员档位 → 上层兜底（undefined）。
   *
   * 规则匹配优先级：路径最具体 → 目录继承 → 项目根规则 → 全项目规则；
   * 同优先级下更精确的（role/action 命中）优先。
   * @returns 命中规则时返回裁决（allow + 规则 id）；未命中返回 undefined。
   */
  can(user: { username: string; role: string }, action: string, project: string, relPath = ''): AclDecision | undefined {
    // ① 老 role 规则：逐条裁决，行为完全不变（admin/system_admin 兼容靠 roleMatches）。
    const candidates = this.rules.filter((r) => {
      if (r.project !== '' && r.project !== project) return false
      // 成员标记路径不参与文件规则匹配，避免其 allow=true 误放行任意路径。
      if (r.path.startsWith(AclService.MEMBER_PREFIX)) return false
      if (r.role !== '' && !this.roleMatches(r.role, user.role)) return false
      if (r.action !== '' && r.action !== action) return false
      return true
    })
    if (candidates.length > 0) {
      // 按匹配深度排序：全项目规则 -2 < 项目根 -1 < 子路径（路径越长越具体）
      const depth = (r: AclRule): number => {
        if (r.project === '') return -2
        if (r.path === '') return -1
        const target = relPath.replace(/\\/g, '/')
        const rulePath = r.path.replace(/\\/g, '/')
        if (target === rulePath) return 10_000 + rulePath.length
        if (target.startsWith(rulePath + '/')) return rulePath.length
        return -3
      }
      const sorted = [...candidates].sort((a, b) => depth(b) - depth(a))
      const d = depth(sorted[0])
      if (d !== -3) {
        // 同深度多规则：拒绝优先（安全默认）
        const same = sorted.filter((r) => depth(r) === d)
        const deny = same.find((r) => !r.allow)
        const pick = deny ?? same[0]
        return { allow: pick.allow, ruleId: pick.id }
      }
    }

    // ② sys_admin（role≥2）：全过（含非成员项目）。显式 allow 而不是 undefined，
    //    确保个人空间/管理场景也不会因为角色规则缺席而被上层误判。
    const rank = AclService.rankOf(user.role)
    if (rank >= 2) return { allow: true, ruleId: 'role:sys_admin' }

    // ③ project_admin（role≥1）：项目内管理权（成员管理/删除/恢复等）。
    //    个人空间的隔离属于 core 职责（canAccess），ACL 层只表达「项目内管理放行」。
    if (rank >= 1) return { allow: true, ruleId: 'role:project_admin' }

    // ④ @members 成员档位：G16 写入的标记规则决定可见/可编辑。
    const member = this.memberRuleOf(project, user.username)
    if (member) {
      const perm = member.action === 'edit' ? 'edit' : 'view'
      const allowed = perm === 'edit' ? (action === 'view' || action === 'edit') : action === 'view'
      if (allowed) return { allow: true, ruleId: member.id }
      // view 成员对 edit/delete 等动作：显式拒绝，防止「只读成员可编辑」。
      if (member.allow) return { allow: false, ruleId: member.id }
    }

    // ⑤ 无角色规则、无成员标记：交回上层 core 权限引擎兜底（未命中即放行语义不变）。
    return undefined
  }
}

/** 插件挂载：注册 AclService 到 ctx.acl。 */
export const name = 'privhub-svc-acl'
export const inject = ['storage']
export function apply(ctx: Context, config: Config): void {
  new AclService(ctx, config)
}
