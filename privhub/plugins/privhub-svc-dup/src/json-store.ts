/**
 * I3 合并后 dup 模块自持的 JSON 读取入口（消除 ../../privhub-core 相对 import）。
 * 语义与 privhub-core/src/json-store.ts 同源（D4：损坏隔离 + 详见 fileindex 的同名文件）。
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'

export class UserVisibleError extends Error {
  readonly userVisible = true
  constructor(message: string) { super(message); this.name = 'UserVisibleError' }
}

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

export interface JsonReadable { readText(file: string): Promise<string> }
export const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

async function quarantine(file: string, payload: Buffer): Promise<string | null> {
  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 8)
  const target = `${file}.corrupt-${hash}.bak`
  try { if (!existsSync(target)) await writeFile(target, payload, { flag: 'wx' }) }
  catch { if (!existsSync(target)) return null }
  return target
}

export async function readJsonStore<T>(
  storage: JsonReadable, file: string, fallback: T,
  check?: (value: unknown) => boolean,
): Promise<T> {
  if (!existsSync(file)) return fallback
  let text: string
  try { text = await storage.readText(file) }
  catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return fallback
    const raw = await readFile(file).catch(() => null)
    const reason = '读取或解密失败：' + msgOf(e)
    if (raw === null) throw new CorruptDataError(file, null, reason)
    const q = await quarantine(file, raw)
    throw new CorruptDataError(file, q, reason)
  }
  if (text.trim() === '') return fallback
  let parsed: unknown
  try { parsed = JSON.parse(text) }
  catch (e) {
    const q = await quarantine(file, Buffer.from(text, 'utf8'))
    throw new CorruptDataError(file, q, 'JSON 解析失败：' + msgOf(e))
  }
  if (check ? !check(parsed) : parsed === null) {
    const q = await quarantine(file, Buffer.from(text, 'utf8'))
    throw new CorruptDataError(file, q, '内容形状与预期不符')
  }
  return parsed as T
}

export function assertStoreWritable(healthy: boolean, file: string): void {
  if (healthy) return
  throw new UserVisibleError(
    `${basename(file)} 此前被检测为损坏（已隔离存证）。为避免覆盖可能还能恢复的内容，`
    + '本次写入已拒绝。请人工修复，或确认可丢弃后删除该文件，再重启服务。',
  )
}
