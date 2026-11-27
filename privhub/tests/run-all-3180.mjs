#!/usr/bin/env node
/**
 * 在 **3180（固定开发/测试端口）** 上跑全部可跑的回归套件。
 *
 * ## 为什么需要这个脚本
 *
 * 主人 2026-11-16 明确要求：**3180 就是开发测试端口，不要每次换端口。**
 * 但 `tests/run-all.mjs` 有一条硬守卫——它**拒绝**指向 3180/3181
 * （`PRODUCTION_PORTS`，理由是真数据），并且默认用 `--spawn` 另起一个
 * 隔离实例到 3190。于是每次「验证一下」都要换地址，主人得跟着改 URL。
 *
 * 这个脚本换一种做法：**复用已在 3180 运行的那个实例**，逐套件驱动
 * `PRIVHUB_TEST_BASE=http://127.0.0.1:3180`，不再另起端口。
 *
 * ## 覆盖范围（诚实说明）
 *
 * 分三类，脚本如实分组打印：
 *   ① HTTP 套件——可直接指向 3180（smoke / cap / butler-lane / me-rules ...）
 *   ② 静态套件——根本不需要服务（frontend-templates / layer-nav / ...）
 *   ③ 自包含套件——**测试自身**会起 3193/3195/3196（store-config /
 *      preview-limits / rag-resilience）。这些端口不是我选的，消除不了；
 *      脚本把它们单列，并注明「这些不是换端口」。
 *
 * ## 用法
 *
 *   node tests/run-all-3180.mjs            # 跑①②
 *   node tests/run-all-3180.mjs --with-self # 连③一起（会短暂占用 3193/3195/3196）
 *
 * 退出码：全过 0，有失败 1。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BASE = 'http://127.0.0.1:3180'
const argv = process.argv.slice(2)
const withSelf = argv.includes('--with-self')

/** ① 直接用 HTTP 打 3180 的套件。 */
const HTTP_SUITES = ['smoke.mjs', 'cap.mjs', 'butler-lane.mjs', 'me-rules.mjs']

/** ② 不需要服务的静态套件（跑完就是跑完，与端口无关）。 */
const STATIC_SUITES = [
  'frontend-templates.mjs', 'layer-nav.mjs', 'admin-console.mjs',
  'personal-ui.mjs', 'iconbar.mjs', 'integrity.mjs', 'file-exts.mjs',
]

/** ③ 测试自己会起端口的（3193/3195/3196），只在 --with-self 时跑。 */
const SELF_SUITES = ['store-config.mjs', 'preview-limits.mjs', 'rag-resilience.mjs']

const run = (args, env = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, {
    cwd: join(HERE, '..'),
    stdio: 'inherit',
    env: { ...process.env, NO_PROXY: 'localhost,127.0.0.1', ...env },
  })
  p.on('exit', (code) => resolve(code === 0))
  p.on('error', () => resolve(false))
})

/** 某个文件是否导出了 build()（能当 HTTP 套件驱动）。 */
const runHttpSuite = (file) => run(['-e', `
  Promise.all([import('./tests/${file}'), import('./tests/lib.mjs')])
    .then(async ([m, l]) => {
      const r = await m.build().run()
      process.exit(l.report([{ suite: '${file.replace(/\.mjs$/, '')}', results: r }]) ? 0 : 1)
    })
    .catch((e) => { console.error(e); process.exit(1) })
`], { PRIVHUB_TEST_BASE: BASE })

let allOk = true
const summary = []

const note = (name, ok) => {
  summary.push({ name, ok })
  if (!ok) allOk = false
}

/* 先确认 3180 活着：它没跑的话，①类全部会红，那报告会很难看且没意义。 */
console.log('[3180] 目标：' + BASE)
try {
  const r = await fetch(BASE + '/privhub/_version', { signal: AbortSignal.timeout(5000) })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const j = await r.json()
  console.log('[3180] 服务在线，版本 ' + (j.version || '?') + (j.managed ? '（蓝绿托管）' : '（单进程）'))
} catch (e) {
  console.error('[3180] 服务不可用：' + (e && e.message ? e.message : String(e)))
  console.error('[3180] 请先启动： npm run dev   （端口 3180）')
  process.exit(1)
}

console.log('\n[3180] ① 指向 3180 的 HTTP 套件')
for (const f of HTTP_SUITES) {
  if (!existsSync(join(HERE, f))) { console.log('  跳过（不存在）: ' + f); continue }
  const ok = await runHttpSuite(f)
  note(f, ok)
}

console.log('\n[3180] ② 静态套件（不需要服务）')
for (const f of STATIC_SUITES) {
  if (!existsSync(join(HERE, f))) { console.log('  跳过（不存在）: ' + f); continue }
  const ok = await run([join(HERE, f)])
  note(f, ok)
}

if (withSelf) {
  console.log('\n[3180] ③ 自包含套件（测试自身会起 3193/3195/3196——这不是我在换端口）')
  for (const f of SELF_SUITES) {
    if (!existsSync(join(HERE, f))) { console.log('  跳过（不存在）: ' + f); continue }
    const needsTsx = /rag-resilience/.test(f)
    const ok = await run(needsTsx ? ['--import', 'tsx/esm', join(HERE, f)] : [join(HERE, f)])
    note(f, ok)
  }
}

console.log('\n========================================================')
const failed = summary.filter((s) => !s.ok)
for (const s of summary) console.log((s.ok ? '  ✅ ' : '  ❌ ') + s.name)
console.log('  合计 ' + summary.length + ' 套，失败 ' + failed.length)
console.log('========================================================')
process.exit(allOk ? 0 : 1)
