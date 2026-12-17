/**
 * 托管判定与令牌发现的唯一权威实现（蓝图 bp-ops 5.1）。
 *
 * 消费者：privhub-core 的 PrivHubStore.controlAllowed / deployment 与
 *         privhub-update 的三态展示 —— 必须共用同一口径，不允许各自读 env 或文件。
 *
 * 口径（5.1①②③）：
 *   · 托管 = 存在控制层。直连/dev 一律判非托管，即使磁盘上残留令牌文件/激活记录。
 *   · 令牌发现顺序：env PRIVHUB_CONTROL_TOKEN 优先（控制层拉起槽时注入）；
 *     未注入时，仅「由控制层启动的槽」（PRIVHUB_SLOT 非空）才允许从控制层配置目录读
 *     control.token 文件。直连/dev 不得据此把自己判成托管。
 *   · 配置目录候选：PRIVHUB_CONFIG_DIR / PRIVHUB_HOME/config / STORE_CONFIG 父目录 /
 *     codeRoot/../.. / codeRoot。令牌长度 < 16 视为无效（非托管），不猜、不落默认值。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const TOKEN_MIN_LEN = 16

/** 当前进程是否由控制层拉起的槽（只有这种进程才有资格读令牌文件回退）。 */
export function isManagedSlot(): boolean {
  return (process.env.PRIVHUB_SLOT?.trim() || '') !== ''
}

/** 控制令牌：env 优先 → 仅控制槽读控制层配置目录的 control.token；取不到返回 ''。 */
export function controlToken(): string {
  const envToken = process.env.PRIVHUB_CONTROL_TOKEN?.trim() || ''
  if (envToken.length >= TOKEN_MIN_LEN) return envToken
  if (!isManagedSlot()) return '' // 直连/dev：残留令牌文件不改变非托管判定

  const codeRoot = process.env.PRIVHUB_ROOT?.trim() || process.cwd()
  const candidates = [
    process.env.PRIVHUB_CONFIG_DIR?.trim(),
    join(process.env.PRIVHUB_HOME?.trim() || codeRoot, 'config'),
    process.env.PRIVHUB_STORE_CONFIG?.trim() ? dirname(resolve(process.env.PRIVHUB_STORE_CONFIG)) : '',
    resolve(codeRoot, '..', '..'),
    codeRoot,
  ].filter((d): d is string => typeof d === 'string' && d.trim() !== '')

  for (const dir of candidates) {
    try {
      const f = join(dir, 'control.token')
      if (!existsSync(f)) continue
      const token = readFileSync(f, 'utf8').trim()
      if (token.length >= TOKEN_MIN_LEN) return token
    } catch { /* 换个候选继续 */ }
  }
  return ''
}

/** 是否托管（存在控制层授权）。与 controlToken() 同源，不另立口径。 */
export function managed(): boolean {
  return controlToken() !== ''
}

/** 部署形态标签：托管与非托管的界面口径统一从这里取。 */
export function deploymentLabel(isManaged: boolean): string {
  return isManaged ? '蓝绿双槽（blue-green）' : '单进程直连'
}
