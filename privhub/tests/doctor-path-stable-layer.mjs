/**
 * 自检路径修复的模拟验证（不启服务、不碰 3180/3181）。
 *
 * 场景：模拟蓝绿升级后的真实布局——
 *   - PRIVHUB_HOME 指向稳定层，里面有 runtime/nginx/nginx.exe 与 runtime/mime-map.json；
 *   - codeRoot（PRIVHUB_ROOT / release 槽）指向一个**不含 runtime/** 的目录；
 *   - 进程标记为 behind nginx（PRIVHUB_BEHIND_NGINX=1）。
 *
 * 断言：修复后的解析顺序（PRIVHUB_NGINX_DIR > <PRIVHUB_HOME>/runtime > codeRoot 回退）
 * 能在稳定层找到 nginx 二进制和 mime-map.json；旧的「只认 codeRoot 下 runtime」
 * 写法在同一布局下必然找不到——红-绿对照，证明修复确实命中缺陷面。
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const results = []
const ok = (cond, msg) => {
  results.push({ cond: !!cond, msg })
  console.log((cond ? '  ✅ ' : '  ❌ ') + msg)
}

const sandbox = mkdtempSync(join(tmpdir(), 'doctor-paths-'))
const home = join(sandbox, 'home')           // 稳定层
const release = join(sandbox, 'releases', '3.8.2') // release 槽（无 runtime）
const nginxDir = join(home, 'runtime', 'nginx')
mkdirSync(nginxDir, { recursive: true })
mkdirSync(release, { recursive: true })
const nginxExe = join(nginxDir, process.platform === 'win32' ? 'nginx.exe' : 'nginx')
writeFileSync(nginxExe, 'fake-nginx-binary')
writeFileSync(join(home, 'runtime', 'mime-map.json'), JSON.stringify({ exts: { md: 'text/markdown', png: 'image/png' } }))

const J = (...p) => join(...p)
const NGINX_NAME = process.platform === 'win32' ? 'nginx.exe' : 'nginx'

try {
  console.log('模拟布局：')
  console.log('  PRIVHUB_HOME(稳定层) =', home)
  console.log('  codeRoot(release槽)   =', release, '（无 runtime/）')
  console.log('')

  // ---------- 红①：checkNginx 的 exe 解析 ----------
  console.log('红① nginx 路径解析：')
  const hostEnvHome = home
  const hostEnvNginxDir = '' // 没设 PRIVHUB_NGINX_DIR 时也必须靠稳定层找到
  const resolveExeFixed = (homeVal, codeRoot, envNginxDir) => {
    const dir = envNginxDir?.trim()
      || (homeVal ? J(homeVal, 'runtime', 'nginx') : '')
      || J(codeRoot, 'runtime', 'nginx')
    return J(dir, NGINX_NAME)
  }
  const exeFixed = resolveExeFixed(hostEnvHome, release, hostEnvNginxDir)
  const exeOld = J(release, 'runtime', 'nginx', NGINX_NAME) // 修复前：只认 codeRoot
  ok(existsSync(exeFixed), '修复后：exe 解析到稳定层 nginx 且文件存在 → ' + exeFixed)
  ok(!existsSync(exeOld), '对照：修复前只认 codeRoot 的 exe 不存在（复现红①根因） → ' + exeOld)

  // ---------- 红②：checkMimeTypes 的 nginxDir + MIME_MAP_PATH ----------
  console.log('红② MIME 路径解析：')
  const resolveNginxDirFixed = (homeVal, codeRoot, envNginxDir) =>
    envNginxDir?.trim()
    || (homeVal ? J(homeVal, 'runtime', 'nginx') : '')
    || J(codeRoot, 'runtime', 'nginx')
  const nginxDirFixed = resolveNginxDirFixed(hostEnvHome, release, hostEnvNginxDir)
  ok(existsSync(J(nginxDirFixed, NGINX_NAME)), '修复后：checkMimeTypes 的 nginxDir 解析到稳定层 nginx')
  ok(!existsSync(J(release, 'runtime', 'nginx', NGINX_NAME)), '对照：修复前 nginxDir=join(CODE_ROOT,runtime,nginx) 落空（复现红②根因）')

  const resolveMapFixed = (homeVal, moduleRuntimeDir) =>
    homeVal?.trim() ? J(homeVal, 'runtime', 'mime-map.json') : J(moduleRuntimeDir, 'mime-map.json')
  // 模拟插件模块上溯三级得到的 release/runtime（实际不存在 mime-map.json）
  const moduleRuntimeDir = J(release, 'runtime')
  const mapFixed = resolveMapFixed(hostEnvHome, moduleRuntimeDir)
  const mapOld = J(moduleRuntimeDir, 'mime-map.json')
  ok(existsSync(mapFixed), '修复后：MIME_MAP_PATH 指向稳定层 mime-map.json 且存在 → ' + mapFixed)
  ok(!existsSync(mapOld), '对照：修复前模块相对路径落到 release/runtime/mime-map.json 不存在（复现红②根因）')

  // ---------- 优先级：PRIVHUB_NGINX_DIR 必须压过稳定层（让 advice 生效） ----------
  console.log('优先级验证（PRIVHUB_NGINX_DIR 必须第一）：')
  const customNginx = join(sandbox, 'custom-nginx')
  mkdirSync(customNginx, { recursive: true })
  writeFileSync(J(customNginx, NGINX_NAME), 'custom')
  const exePriority = resolveExeFixed(hostEnvHome, release, customNginx)
  ok(exePriority === J(customNginx, NGINX_NAME), 'PRIVHUB_NGINX_DIR 优先于 PRIVHUB_HOME 稳定层（advice 真正生效）')

  // ---------- 回退：无 PRIVHUB_HOME 时保持原行为（直连/--spawn 不被破坏） ----------
  console.log('回退验证（无 PRIVHUB_HOME，直连/--spawn）：')
  const exeFallback = resolveExeFixed('', sandbox, '') // sandbox 下无 runtime，走 codeRoot 回退
  ok(exeFallback === J(sandbox, 'runtime', 'nginx', NGINX_NAME), '无 PRIVHUB_HOME 时回退到 codeRoot（原行为保留）')

  // ---------- 真实模块导入：确认改后的导出常量确实按 env 解析 ----------
  console.log('真实模块导入（设置 PRIVHUB_HOME 后动态 import nginx-types.ts）：')
  const previousEnv = process.env.PRIVHUB_HOME
  process.env.PRIVHUB_HOME = home
  try {
    // 直接导入真实源码模块（用 --import tsx/esm 加载 TS）
    const realMod = await import(pathToFileURL('G:/program/dsh-SQL/privhub/plugins/privhub-svc-fileindex/src/nginx-types.ts').href)
    ok(realMod.MIME_MAP_PATH === J(home, 'runtime', 'mime-map.json'),
      'nginx-types.MIME_MAP_PATH 在 PRIVHUB_HOME 下解析为稳定层 → ' + realMod.MIME_MAP_PATH)
  } finally {
    if (previousEnv === undefined) delete process.env.PRIVHUB_HOME
    else process.env.PRIVHUB_HOME = previousEnv
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.cond).length
console.log('')
console.log(`汇总：${results.length} 断言，${results.length - failed} 通过，${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
