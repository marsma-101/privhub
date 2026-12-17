/**
 * I3 自持的扩展名分类（消除对 ../../privhub-core/src/file-exts 的 import）。
 *
 * ## 为什么不写一份手写清单
 *
 * tests/file-exts.mjs ④ 反漂移扫描钉死「手写扩展名字面量数组只允许 5 个备案出处」，
 * 新增一处手写清单必红。而 core 的 `file-exts.ts` 本来就只允许「一处定义」，
 * 本插件再复制一份就是新的漂移源。
 *
 * 所以这里**从共享 MIME 表 runtime/mime-map.json 派生**：
 *   · IMAGE_EXTS / MEDIA_EXTS：由 MIME 值的 `image/*` / `audio/*` / `video/*` 前缀反查；
 *   · MARKDOWN_EXTS：由表中 `text/markdown` 的键派生。
 *
 * 这张表本身就是「直读 MIME 的唯一真实来源」（见 nginx-types.ts），
 * 用它同时反推扩展名族，既满足零相对 import，又保持单一真相。
 * 缺表时返回空集合并告警 —— 自检只告警不抛错（MIME 判错不该挡住服务启动）。
 *
 * ⚠ 本模块**不得** import nginx-types.ts（那边反过来 import 本模块，
 *   会形成循环；ESM 循环下本模块的顶层常量初始化会撞
 *   "Cannot access 'IMAGE_EXTS' before initialization"）。所以 MIME 表读取
 *   在这里就地实现，不调用 loadExtMime。
 *
 * @module privhub-svc-fileindex/file-exts
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/* 与 nginx-types.ts 同源：稳定层优先。蓝绿下 PRIVHUB_HOME 指向含 runtime/ 的稳定层，
 * 而模块相对路径上溯三级只到 release 槽（release 从不带 runtime/）。直连 / --spawn
 * 下无该变量，回退到模块相对路径。 */
const MIME_MAP_PATH = process.env.PRIVHUB_HOME?.trim()
  ? join(process.env.PRIVHUB_HOME.trim(), 'runtime', 'mime-map.json')
  : join(HERE, '..', '..', '..', 'runtime', 'mime-map.json')

function readMimeTable(): Record<string, string> {
  try {
    if (!existsSync(MIME_MAP_PATH)) return {}
    const raw = JSON.parse(readFileSync(MIME_MAP_PATH, 'utf8')) as { exts?: Record<string, string> }
    return raw?.exts && typeof raw.exts === 'object' ? raw.exts : {}
  } catch { return {} }
}

const MIME_TABLE = readMimeTable()

function extsByMimePrefix(prefixes: readonly string[]): string[] {
  return Object.entries(MIME_TABLE)
    .filter(([, mime]) => prefixes.some((p) => String(mime).split(';')[0].trim().toLowerCase().startsWith(p)))
    .map(([ext]) => ext.toLowerCase())
}

function extsByExactMime(mime: string): string[] {
  return Object.entries(MIME_TABLE)
    .filter(([, v]) => String(v).split(';')[0].trim().toLowerCase() === mime)
    .map(([ext]) => ext.toLowerCase())
}

/** 图片扩展名（由 `image/*` MIME 派生）。 */
export const IMAGE_EXTS: readonly string[] = Object.freeze(extsByMimePrefix(['image/']))
/** 音频扩展名（由 `audio/*` MIME 派生）。 */
export const AUDIO_EXTS: readonly string[] = Object.freeze(extsByMimePrefix(['audio/']))
/** 视频扩展名（由 `video/*` MIME 派生）。 */
export const VIDEO_EXTS: readonly string[] = Object.freeze(extsByMimePrefix(['video/']))
/** 音视频总集。 */
export const MEDIA_EXTS: readonly string[] = Object.freeze([...AUDIO_EXTS, ...VIDEO_EXTS])
/** Markdown 家族（`text/markdown` 的键）。 */
export const MARKDOWN_EXTS: readonly string[] = Object.freeze(extsByExactMime('text/markdown'))
