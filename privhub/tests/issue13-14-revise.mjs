/**
 * issue#13 / #14 打回修复回归（2026-12-23，依据阿测 + 小白两份蓝图裁决的 IF_REVISE）
 *
 * A. 前端回显与预对齐老密钥形态（静态契约，改动面守卫）
 * B. 小白①真复现：Windows 8.3 短路径（%TEMP%=C:\Users\ADMINI~1\...）下
 *    storeinfo/scan 与 storeops/scan+build 不再误报 400「卷不存在」，
 *    且扫描结果计数 + 条目明细（项目/显示路径/物理路径）可读。
 *    隔离实例 3207（3190+，绝不碰 3180/3181）。
 *
 *   node tests/issue13-14-revise.mjs
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = 3207
const BASE = `http://127.0.0.1:${PORT}`
const SYS_VOL = 'V0000000000000000000000000000000'

let pass = 0
let fail = 0
const failures = []
const okc = (cond, msg) => {
  if (cond) { pass++; console.log('  ✅ ' + msg) }
  else { fail++; failures.push(msg); console.log('  ❌ ' + msg) }
}

console.log('══ A. 前端回显 / 老密钥形态 / 0 候选前置指引（静态契约）══')
const FE = readFileSync(join(ROOT, 'plugins/privhub-store-ops/client/index.js'), 'utf8')
const PA = readFileSync(join(ROOT, 'plugins/privhub-svc-storage/src/storeops/prealign.ts'), 'utf8')
okc(/data-role="scan-msg"/.test(FE) && /class="ad-warn-block"/.test(FE), '扫描面板常驻可见错误块 scan-msg')
okc(/this\.scanMsg = '扫描登记未启动：'/.test(FE), 'startScan/startScanBuild 受理失败写 scanMsg（不只 toast）')
okc(FE.includes('老库扫描登记') && FE.includes('搬运解密入池'), '0 条候选补 bp-data §8.1 前置链路指引')
okc(FE.includes('oldKey: this.paOldKey'), 'previewPrealign/startPrealign 传 oldKey')
okc(FE.includes('32 字节文件') && FE.includes('密钥字符串') && FE.includes('paKeyFormLabel'), '界面显式呈现老密钥形态')
okc(PA.includes("t.startsWith('b64:')"), '后端 keySpecToKey 接受浏览器 32B 文件 b64: 形态')

/* ==================== B. 短路径真复现 ==================== */
console.log('\n══ B. Windows 8.3 短路径扫描登记（隔离实例 ' + PORT + '）══')
const tempEnv = (process.env.TEMP || '').trim()
const shortRoot = tempEnv && existsSync(tempEnv) && (await realpath(tempEnv)) !== tempEnv
  ? join(tempEnv, 'privhub-cc-revise-' + Date.now().toString(36))
  : null
if (!shortRoot) {
  console.log('  ⚠ 当前 %TEMP% 非 8.3 短路径，跳过短路径端到端（不判失败）')
} else {
  mkdirSync(join(shortRoot, '演示项目', '子目录'), { recursive: true })
  for (const name of ['甲文档.txt', '乙笔记.md', '丙副本.txt']) {
    writeFileSync(join(shortRoot, '演示项目', '子目录', name), 'short-path scan fixture ' + name + '\n', 'utf8')
  }
  const env = {
    ...process.env,
    PRIVHUB_ROOT: ROOT,
    PRIVHUB_DATA_ROOT: shortRoot,
    PRIVHUB_DATA_FILES: shortRoot,
    PRIVHUB_CONFIG_DIR: join(shortRoot, 'config'),
  }
  const child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(PORT)], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d))
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const req = async (path, method = 'GET', body = null, token = null) => {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
    let j; try { j = await r.json() } catch { j = null }
    return { status: r.status, json: j }
  }
  try {
    let alive = false
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(BASE + '/privhub/_version'); if (r.ok) { alive = true; break } } catch {}
      await sleep(300)
    }
    okc(alive, '隔离实例起得来（短路径根 ' + shortRoot + '）')
    if (alive) {
      const login = await req('/privhub/api/login', 'POST', { username: 'admin', password: 'admin123' })
      const token = login.json?.token
      okc(login.status === 200 && !!token, 'admin 登录')
      const vols = await req('/privhub/api/volumes/list', 'GET', null, token)
      okc(vols.status === 200 && (vols.json?.volumes || []).some((v) => v.id === SYS_VOL), 'volumes/list 识别系统库根卷（短路径）')
      const s1 = await req('/privhub/api/storeinfo/scan', 'POST', { volumeId: null }, token)
      okc(s1.status === 202 && s1.json?.ok, 'storeinfo/scan 默认库根 202（不再 400 卷不存在）')
      for (let i = 0; i < 40; i++) {
        const st = await req('/privhub/api/storeinfo/status', 'GET', null, token)
        if (!(st.json?.run?.running)) break
        await sleep(250)
      }
      const st = await req('/privhub/api/storeinfo/status', 'GET', null, token)
      const lr = st.json?.run?.lastResult
      okc(st.status === 200 && !st.json?.run?.lastError && lr && lr.scanned >= 3 && lr.created >= 3,
        '扫描结果计数正确（实测 ' + JSON.stringify({ scanned: lr?.scanned, created: lr?.created, updated: lr?.updated, failed: lr?.failed?.length ?? 0 }) + '）')
      const ent = await req('/privhub/api/storeinfo/entries?page=0&size=50', 'GET', null, token)
      const rows = ent.json?.entries || []
      okc(ent.status === 200 && rows.some((e) => e.project === '演示项目' && e.virtualPath === '子目录/甲文档.txt' && e.physicalPath),
        '扫描条目明细含项目/显示路径/物理路径（实测 ' + rows.length + ' 条）')
      const s2 = await req('/privhub/api/storeinfo/scan', 'POST', { volumeId: SYS_VOL }, token)
      okc(s2.status === 202 && s2.json?.ok, 'storeinfo/scan 显式系统卷 202（不再 400 卷不存在）')
      const sb = await req('/privhub/api/storeops/scan+build', 'POST', {}, token)
      okc(sb.status === 202 && sb.json?.ok, 'storeops/scan+build 202 受理')
      for (let i = 0; i < 40; i++) {
        const ms = await req('/privhub/api/storeops/move-status', 'GET', null, token)
        if (!(ms.json?.running)) break
        await sleep(250)
      }
      const ms = await req('/privhub/api/storeops/move-status', 'GET', null, token)
      okc(!/卷不存在/.test(ms.json?.lastError || ''), 'storeops/scan+build 扫描段无「卷不存在」异常（实测 lastError=' + JSON.stringify(ms.json?.lastError) + '）')
    }
  } finally {
    child.kill()
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(3000)])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    for (let i = 0; i < 6; i++) {
      try { rmSync(shortRoot, { recursive: true, force: true }); break } catch { await sleep(200) }
    }
  }
}

console.log(`\n${'='.repeat(60)}`)
console.log(`  issue13/14 打回修复回归：${pass} 通过 / ${fail} 失败`)
for (const f of failures) console.log('  ❌ ' + f)
console.log('='.repeat(60))
process.exit(fail === 0 ? 0 : 1)
