/**
 * I3 自持的单区间 RFC 7233 解析（消除对 ../../privhub-core 的 import）。
 *
 * 语义与 privhub-core/src/http-range.ts 逐字同源：
 * 只认一个区间；malformed / multiple / unsatisfiable 三种失败分开返回，
 * 调用方统一回 416 + Content-Range: bytes *\/total。
 *
 * @module privhub-svc-fileindex/http-range
 */

export type ParsedRange =
  | { ok: true; start: number; end: number; length: number }
  | { ok: false; reason: 'malformed' | 'multiple' | 'unsatisfiable' }

/**
 * 解析一个 Range 头。返回 null = 没有区间请求（调用方走整段分支）。
 */
export function parseSingleRange(header: string | null | undefined, totalSize: number): ParsedRange | null {
  if (!header) return null
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) return { ok: false, reason: 'unsatisfiable' }

  const trimmed = String(header).trim()
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { ok: false, reason: 'malformed' }
  const raw = trimmed.slice(trimmed.indexOf('=') + 1).trim()
  if (!raw) return { ok: false, reason: 'malformed' }
  /* 多区间有意不做；判在语法之前，好让"没实现"与"客户端发错"分得开。 */
  if (raw.includes(',')) return { ok: false, reason: 'multiple' }

  const m = raw.match(/^(\d*)-(\d*)$/)
  if (!m) return { ok: false, reason: 'malformed' }
  const [, rawStart, rawEnd] = m
  if (rawStart === '' && rawEnd === '') return { ok: false, reason: 'malformed' }
  if (totalSize === 0) return { ok: false, reason: 'unsatisfiable' }

  let start: number
  let end: number
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false, reason: 'unsatisfiable' }
    const len = Math.min(suffix, totalSize)
    start = totalSize - len
    end = totalSize - 1
  } else {
    start = Number(rawStart)
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { ok: false, reason: 'unsatisfiable' }
    if (rawEnd === '') {
      end = totalSize - 1
    } else {
      const e = Number(rawEnd)
      if (!Number.isSafeInteger(e) || e < start) return { ok: false, reason: 'unsatisfiable' }
      end = Math.min(e, totalSize - 1)
    }
  }
  return { ok: true, start, end, length: end - start + 1 }
}
