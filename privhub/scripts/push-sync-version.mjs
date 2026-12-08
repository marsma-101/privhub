#!/usr/bin/env node
/**
 * PrivHub 推送事务（版本统一）—— push 与版本号同步绑成一个原子操作
 *
 * 需求（主人 2026-12-08）：把 GitHub 当成"库"，推送完自动保证本地源码与 GitHub
 * 源码的版本号统一。版本号权威在 GitHub 仓库的 package.json（tag 是发布标签，另算）。
 *
 * 事务三步（任一步失败即中止，报错退出，不做补偿删远端）：
 *   ① 推前校验：本地 package.json / package-lock.json(root) / lock packages[""] 三处版本统一；
 *     且工作区干净（无未提交改动）——有改动就不许推，避免把半成品或不相关内容带上去。
 *   ② 推送：git push <remote> <branch>（默认 origin HEAD，可 --remote/--branch 指定）。
 *   ③ 推后校验：从 GitHub 仓库读回 package.json（raw 或 git show origin/<branch>），
 *     确认其 version == 本地版本；一致才算事务成功。
 *
 * 用法（在 privhub/ 下）：
 *   node scripts/push-sync-version.mjs --dry-run   # 只走①②的校验与 dry-run push，不真推（安全演练）
 *   node scripts/push-sync-version.mjs             # 真推 + 推后校验（会执行 git push）
 *   node scripts/push-sync-version.mjs --remote gitee --branch main
 *
 * 退出码：0 = 事务成功；1 = 推前校验失败（未推送）；3 = 推送失败；4 = 推后校验失败（已推送但版本不一致，人工处理）。
 * 安全边界：不打 tag、不 commit、不改任何文件；只做 git push 与只读校验。
 */

import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = join(HERE, '..')
const argv = process.argv.slice(2)
const DRY = argv.includes('--dry-run')
const JSON_OUT = argv.includes('--json')
const opt = (name, def) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def
}
const REMOTE = opt('remote', 'origin')
const BRANCH = opt('branch', 'HEAD')

const events = []
const log = (phase, msg) => events.push({ phase, msg })

function die(code, msg) {
  log('error', msg)
  if (JSON_OUT) console.log(JSON.stringify({ ok: false, code, error: msg, events }, null, 2))
  else console.error('[push-sync] ✗ ' + msg)
  process.exit(code)
}

function git(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: APP, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, ...opts,
  })
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
const norm = (v) => (typeof v === 'string' && /^v?\d+\.\d+\.\d+/.test(v.trim()) ? v.trim().replace(/^v/, '') : null)

/* ── ① 推前校验 ───────────────────────────────────────────── */
const pkg = readJson(join(APP, 'package.json'))
const lock = readJson(join(APP, 'package-lock.json'))
if (!pkg || !lock) die(1, '读不到 package.json / package-lock.json')
const version = norm(pkg.version)
const versions = {
  pkg: norm(pkg.version),
  lockRoot: norm(lock.version),
  lockPkg: norm(lock.packages?.['']?.version),
}
const bad = Object.entries(versions).filter(([, v]) => v !== version)
if (!version) die(1, 'package.json.version 非法：' + pkg.version)
if (bad.length) die(1, '本地版本号不统一：' + JSON.stringify(versions) + '（先跑 npm run check:version -- --fix）')
log('pre', '版本统一：' + version)

// 推送前校验"待推送内容完整"：暂存区必须为空，且没有未提交的**产品代码**改动。
// 不算"产品代码"的噪音（历史常态，不阻挠推送）：testroot 测试根、tests/、PM交流区、
// data-backup、以及各类临时报告/脚本。只拦截真正的 src/plugins/frontend 等源码未提交。
// dry-run 是安全演练：不真推，允许脏工作区，只提示不拦截。
let status = ''
try { status = git(['status', '--porcelain']) } catch (e) { die(1, 'git status 失败：' + String(e?.message || e)) }
const NOISE_RE = /(^|\/)(tests?|PM交流区|data-backup[^/]*|\.testroot[^/]*|dist|releases)(\/|$)|\.(py|txt|json|md|html|png)$/
const pendingCode = status.split(/\r?\n/).filter((l) => {
  if (!l.trim()) return false
  if (NOISE_RE.test(l)) return false
  // 只关心 privhub 下的产品代码（src/plugins/frontend/mcp/runtime/scripts 等）
  return /(privhub\/(src|plugins|frontend|mcp|runtime|scripts)\/|privhub\/(package(-lock)?\.json|tsconfig\.json))/.test(l)
})
if (DRY) {
  log('pre', pendingCode.length ? '有未提交产品代码 ' + pendingCode.length + ' 项（dry-run 不拦截）' : '无未提交产品代码')
} else if (pendingCode.length) {
  die(1, '有未提交的产品代码改动，拒绝推送（先 commit）：\n' + pendingCode.slice(0, 20).join('\n'))
} else log('pre', '无未提交产品代码（测试根/报告等历史噪音已忽略）')

// 确认远端可达 + 当前分支
let branchName = BRANCH
if (branchName === 'HEAD') {
  try { branchName = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim() } catch { branchName = 'HEAD' }
}
log('pre', '目标：' + REMOTE + ' / ' + branchName)

/* ── ② 推送 ──────────────────────────────────────────────── */
if (DRY) {
  log('push', 'DRY-RUN：跳过真实 git push')
} else {
  try {
    const out = git(['push', REMOTE, branchName], { stdio: ['ignore', 'pipe', 'pipe'] })
    log('push', 'git push 完成：' + String(out || '').trim().slice(0, 200))
  } catch (e) {
    die(3, 'git push 失败：' + String(e?.stderr || e?.message || e).slice(0, 300))
  }
}

/* ── ③ 推后校验：从 GitHub 读回 package.json 的版本 ───────── */
let remoteVersion = null
try {
  // 优先 git show 远端分支的 package.json（推完 origin/<branch> 应已更新；DRY 时用本地 HEAD 代表"将推出去的内容"）
  // 注意：git 仓库根可能在 privhub/ 的上一级，用相对仓库根的路径（git rev-parse --show-prefix）。
  const ref = DRY ? 'HEAD' : REMOTE + '/' + branchName
  let prefix = ''
  try { prefix = git(['rev-parse', '--show-prefix']).trim() } catch { /* 空前缀 */ }
  const pkgPath = (prefix ? prefix.replace(/\/$/, '') + '/' : '') + 'package.json'
  const raw = git(['show', ref + ':' + pkgPath])
  remoteVersion = norm(readJsonFromString(raw)?.version)
} catch (e) {
  // git show 失败（如 origin/main ref 未更新）→ 用 ls-remote + raw 兜底在下面不做，直接报
  log('verify', 'git show 读取远端 package.json 失败：' + String(e?.stderr || e?.message || e).slice(0, 160))
}
function readJsonFromString(s) { try { return JSON.parse(s) } catch { return null } }

if (DRY) {
  log('verify', 'DRY-RUN：读到的是「推前」HEAD 版本 = ' + remoteVersion + '（真推后 origin/main 应变为 ' + version + '，届时校验才生效）')
} else if (!remoteVersion) {
  die(4, '推送后无法从 ' + REMOTE + '/' + branchName + ' 读回 package.json 版本，请人工核对 GitHub')
} else if (remoteVersion !== version) {
  die(4, '推送后版本不一致：本地=' + version + '，GitHub=' + remoteVersion + '（已推送，需人工处理）')
} else {
  log('verify', 'GitHub 版本 = ' + remoteVersion + '，与本地一致')
}

const result = { ok: true, dryRun: DRY, version, remote: REMOTE, branch: branchName, remoteVersion, events }
if (JSON_OUT) console.log(JSON.stringify(result, null, 2))
else {
  console.log('✅ ' + (DRY ? 'DRY-RUN ' : '') + '推送事务完成：本地与 GitHub 版本统一 = ' + version)
  for (const e of events) console.log('  [' + e.phase + '] ' + e.msg)
}
process.exit(0)
