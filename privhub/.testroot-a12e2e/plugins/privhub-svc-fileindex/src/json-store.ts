/**
 * I3 自持的 JSON 数据文件读取入口（消除对 ../../privhub-core 的 import）。
 *
 * 语义与 privhub-core/src/json-store.ts 逐字同源（D4）：
 *   · 文件不存在/空 → fallback；
 *   · 读/解密失败、JSON 非法、顶层 null、形状不符 → 隔离存证 + 抛错；
 *   · readJsonStoreLenient 只给「派生数据」用（隔离 + 日志 + 返回 fallback）。
 *
 * 为什么复制而不 import：派工单铁律「消除对 ../../privhub-core 的相对 import」。
 * 本模块只依赖 node: 内置；逻辑是冻结口径（与 core 同值），不是手写清单，
 * 不触发 tests/file-exts.mjs 的反漂移扫描。
 *
 * @module privhub-svc-fileindex/json-store
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'

/** 消息可安全展示给用户的错误（兜底 catch 据此决定是否回显 message）。 */
export class UserVisibleError extends Error {
  readonly userVisible = true
  constructor(message: string) {
    super(message)
    this.name = 'UserVisibleError'
  }
}

/** 数据文件损坏：已隔离存证，本次操作中止（绝不以空数据继续）。 */
export class CorruptDataError extends UserVisibleError {
  constructor(readonly file: string, readonly quarantine: string | null, reason: string) {
    super(
      `系统数据文件已损坏，为避免覆盖已中止本次操作：${basename(file)}（${reason}）。`
      + (quarantine ? `原内容已隔离保存为 ${basename(quarantine)}。` : '')
      + '请人工修复，或确认可丢弃后删除该文件再重试；处理前请勿让它被覆盖。',
    )
    this.name = 'CorruptDataError'
  }
}

/** 只需要 readText 即可（各插件的 StorageLike 形状都能直接传进来）。 */
export interface JsonReadable {
  readText(file: string): Promise<string>
}

/** 把任意 catch 到的东西取成一句可读文本。 */
export const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 把损坏内容逐字节另存为 `<原名>.corrupt-<哈希8>.bak`（按内容命名，幂等）。 */
async function quarantine(file: string, payload: Buffer): Promise<string | null> {
  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 8)
  const target = `${file}.corrupt-${hash}.bak`
  try {
    if (!existsSync(target)) await writeFile(target, payload, { flag: 'wx' })
  } catch {
    if (!existsSync(target)) return null
  }
  return target
}

/** 严格读取：损坏 → 隔离存证 + 抛错。 */
export async function readJsonStore<T>(
  storage: JsonReadable,
  file: string,
  fallback: T,
  check?: (value: unknown) => boolean,
): Promise<T> {
  return loadStore(storage, file, fallback, true, check) as Promise<T>
}

/** 宽容读取：损坏 → 隔离 + 日志 + 返回 fallback（只给派生数据用）。 */
export async function readJsonStoreLenient<T>(storage: JsonReadable, file: string, fallback: T): Promise<T> {
  return loadStore(storage, file, fallback, false) as Promise<T>
}

/** 「内存缓存 + 以后写回」的服务在写回前调用，防止覆盖损坏原文。 */
export function assertStoreWritable(healthy: boolean, file: string): void {
  if (healthy) return
  throw new UserVisibleError(
    `${basename(file)} 此前被检测为损坏（已隔离存证）。为避免把可能还能恢复的内容覆盖掉，`
    + '本次写入已拒绝。请人工修复，或确认可丢弃后删除该文件，再重启服务。',
  )
}

async function loadStore<T>(
  storage: JsonReadable, file: string, fallback: T, strict: boolean,
  check?: (value: unknown) => boolean,
): Promise<T> {
  const corrupt = async (payload: Buffer, reason: string): Promise<T> => {
    const q = await quarantine(file, payload)
    console.error(`[json-store] 数据文件损坏：${file}（${reason}${q ? '，已隔离 ' + q : ''}）`)
    if (strict) throw new CorruptDataError(file, q, reason)
    return fallback
  }

  if (!existsSync(file)) return fallback

  let text: string
  try {
    text = await storage.readText(file)
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return fallback
    const raw = await readFile(file).catch(() => null)
    const reason = '读取或解密失败：' + msgOf(e)
    if (raw === null) {
      console.error(`[json-store] 数据文件无法读取：${file}（${reason}，且无法隔离）`)
      if (strict) throw new CorruptDataError(file, null, reason)
      return fallback
    }
    return corrupt(raw, reason)
  }

  if (text.trim() === '') return fallback

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    return corrupt(Buffer.from(text, 'utf8'), 'JSON 解析失败：' + msgOf(e))
  }
  if (check) {
    if (!check(parsed)) return corrupt(Buffer.from(text, 'utf8'), '内容形状与预期不符')
  } else if (parsed === null) {
    return corrupt(Buffer.from(text, 'utf8'), '顶层内容为 null（不是有效的存储结构）')
  }
  return parsed as T
}
