#!/usr/bin/env node
/**
 * PrivHub 版本号统一检查 / 修正（推送 GitHub 后、打版本 tag 前跑）
 *
 * 背景（2026-12-08 主人定）：
 *   · 版本号最权威的来源是 **GitHub 上的 tag**，不是源码 package.json —— 因为此前
 *     `build-release.mjs --version 3.8.0` 只改 release 产物、不打回源码，导致源码
 *     停在 3.7.0 而 tag 到 v3.8.0。本脚本抓的就是这类"版本号不统一"。
 *   · 但发布流程是「先推 GitHub（不建 tag）→ 生产检验 → 通过才打 tag」，所以
 *     **开发期 package.json 会领先 tag**（如源码 3.8.1 / 最新 tag v3.8.0）——这是
 *     "待打 tag"的正常态，不是不一致。
 *
 * 因此本脚本的角色：
 *   · **一致性检查（权威 = package.json.version）**：package.json / package-lock.json 顶层 /
 *     lock packages[""] 三处必须相等；不等就是真不一致，--fix 把 lock 对齐 package.json。
 *   · **发布状态提示（参考 = GitHub 最新 tag）**：tag == 源码 → 已打 tag；tag < 源码 →
 *     待打 tag（正常）；tag > 源码 → 源码落后于已发布标签（异常，报警）。
 *
 * 用法（在 privhub/ 下）：
 *   node scripts/check-version.mjs              # 只检查，不写任何文件
 *   node scripts/check-version.mjs --json       # JSON 输出
 *   node scripts/check-version.mjs --fix        # 把 package-lock.json 对齐到 package.json 版本
 *   node scripts/check-version.mjs --offline    # 不连 GitHub，只做本地一致性检查
 *
 * 退出码：0 = 一致（含正常的待打 tag）；1 = 三处不一致 / 源码落后 tag / 检查出错；2 = --fix 写入失败。
 * 安全边界：不执行任何 git 写操作（不 push / 不 tag / 不 commit）；--fix 只改 package-lock.json。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = join(HERE, '..')
const argv = process.argv.slice(2)
const JSON_OUT = argv.includes('--json')
const FIX = argv.includes('--fix')
const OFFLINE = argv.includes('--offline')

const VERSION_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z._+-]+)?$/
const TAG_RE = /^refs\/tags\/v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z._+-]+)?)$/

function fail(msg) {
  if (JSON_OUT) console.log(JSON.stringify({ ok: false, error: msg }))
  else console.error('[check-version] ' + msg)
  process.exit(1)
}

function norm(v) {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return VERSION_RE.test(s) ? s.replace(/^v/, '') : null
}

function cmpVer(a, b) {
  const pa = a.split(/[-+]/)[0].split('.').map(Number)
  const pb = b.split(/[-+]/)[0].split('.').map(Number)
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i]
  return a.localeCompare(b)
}

/** 从 git ls-remote --tags 输出取最高版本 tag。 */
function highestTag(raw) {
  const versions = []
  for (const line of String(raw).split(/\r?\n/)) {
    const m = line.match(TAG_RE)
    if (m) { const v = norm(m[1]); if (v) versions.push(v) }
  }
  versions.sort(cmpVer)
  return versions.length ? versions[versions.length - 1] : null
}

/** GitHub 最新 tag（权威发布态）；拉不到降级本地 tag 并标注。 */
function githubTag() {
  if (!OFFLINE) {
    try {
      const out = execFileSync('git', ['ls-remote', '--tags', 'origin'], {
        cwd: APP, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
      })
      return { tag: highestTag(out), source: 'github-tag' }
    } catch (e) {
      var remoteErr = String(e?.stderr || e?.message || e).slice(0, 200)
    }
  }
  try {
    const out = execFileSync('git', ['tag', '--list'], {
      cwd: APP, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
    })
    return {
      tag: highestTag(String(out).split(/\r?\n/).map((l) => 'refs/tags/' + l).join('\n')),
      source: OFFLINE ? 'local-tag(offline)' : 'local-tag(fallback)',
      remoteErr,
    }
  } catch { return { tag: null, source: 'none', remoteErr } }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

const pkgPath = join(APP, 'package.json')
const lockPath = join(APP, 'package-lock.json')
const pkg = readJson(pkgPath)
const lock = readJson(lockPath)
if (!pkg || !lock) fail('读不到 package.json 或 package-lock.json')

const target = norm(pkg.version)
if (!target) fail('package.json 的 version 不是合法语义版本：' + pkg.version)

const versions = {
  'package.json': norm(pkg.version),
  'package-lock.json(root)': norm(lock.version),
  'package-lock.json(packages[""])': norm(lock.packages?.['']?.version),
}
const mismatches = Object.entries(versions)
  .filter(([, v]) => v !== target)
  .map(([k, v]) => ({ file: k, actual: v, expected: target }))

const tagInfo = githubTag()
let releaseState = 'unknown'
if (tagInfo.tag) {
  const c = cmpVer(target, tagInfo.tag)
  releaseState = c === 0 ? 'tagged' : (c > 0 ? 'pending-tag' : 'source-behind-tag')
}

const result = {
  ok: mismatches.length === 0 && releaseState !== 'source-behind-tag',
  targetVersion: target,
  versions,
  mismatches,
  release: { tag: tagInfo.tag, source: tagInfo.source, state: releaseState },
  ...(tagInfo.remoteErr ? { remoteWarning: tagInfo.remoteErr } : {}),
  fixed: false,
}

if (FIX && mismatches.length) {
  try {
    // package-lock.json 顶层 "version" 是第 1 个；packages[""].version 紧随其后是第 2 个。
    // 用精确行索引改写，只动这两个，不碰 dependencies 里的同名 version。
    let text = readFileSync(lockPath, 'utf8')
    const lines = text.split(/\r?\n/)
    let replaced = 0
    for (let i = 0; i < lines.length && replaced < 2; i++) {
      if (/^\s*"version"\s*:\s*"/.test(lines[i])) {
        lines[i] = lines[i].replace(/("version"\s*:\s*")[^"]+(")/, '$1' + target + '$2')
        replaced++
      }
    }
    if (replaced !== 2) throw new Error('只找到 ' + replaced + ' 处 version 字段，预期 2 处')
    // 保留原文件换行风格（Windows 通常是 CRLF）
    const nl = text.includes('\r\n') ? '\r\n' : '\n'
    writeFileSync(lockPath, lines.join(nl), 'utf8')
    result.fixed = true
    result.ok = releaseState !== 'source-behind-tag'
    const after = readJson(lockPath)
    result.after = {
      'package-lock.json(root)': norm(after.version),
      'package-lock.json(packages[""])': norm(after.packages?.['']?.version),
    }
  } catch (e) {
    if (JSON_OUT) console.log(JSON.stringify({ ...result, ok: false, fixError: String(e) }))
    else console.error('[check-version] --fix 写入失败：' + String(e))
    process.exit(2)
  }
}

const stateText = { tagged: '已打 tag', 'pending-tag': '待打 tag（正常：先推代码、生产检验通过再打）', 'source-behind-tag': '源码落后于已发布 tag（异常）', unknown: '未知' }

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log('开发目标版本号（package.json）：' + target)
  for (const [k, v] of Object.entries(versions)) {
    console.log('  ' + (v === target ? '✅' : '❌') + ' ' + k + ' = ' + v)
  }
  console.log('发布状态：' + (tagInfo.source.includes('github') ? 'GitHub' : '本地') + ' 最新 tag = ' + (tagInfo.tag || '无') + ' → ' + stateText[releaseState])
  if (tagInfo.remoteErr) console.log('⚠️ GitHub 拉取失败，已降级到本地 tag。本机直连 GitHub 不通，需 dev-sidecar 代理在跑；核对代理后重试。原始错误：' + tagInfo.remoteErr)
  if (result.fixed) console.log('🔧 已 --fix：package-lock.json 对齐到 ' + target)
  else if (mismatches.length) console.log('❌ 发现 ' + mismatches.length + ' 处不一致（加 --fix 自动修正）')
  else if (releaseState === 'source-behind-tag') console.log('❌ 源码落后于已发布 tag，请人工核对')
  else console.log('✅ 版本号统一')
}

process.exit(result.ok ? 0 : 1)
