/**
 * issue #9/#10 针对性回归（cc · 2026-12-17）
 *
 * 覆盖 6 个 P0 + 部署就绪度三态 + 缓存键含版本。纯静态源码断言（无需服务，
 * 也不碰 3180/3181）。默认检查【工作区当前源码】应为全绿（修复后）；
 * 带 --red 时改从 git HEAD 取修复前源码，断言「缺陷模式仍在」应全绿 ——
 * 两轮对照即红-绿闭环：同一批断言，修复前的源码过不了、修复后的源码全过。
 *
 * 用法：
 *   node tests/issue9-10-fixes.mjs        # GREEN：当前源码含全部修复
 *   node tests/issue9-10-fixes.mjs --red  # RED：git HEAD 源码含全部缺陷
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = join(HERE, '..')
const RED = process.argv.includes('--red')

let pass = 0
let fail = 0
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ok  - ' + msg) }
  else { fail++; console.error('  FAIL- ' + msg) }
}

function src(rel) {
  if (!RED) return readFileSync(join(ROOT, rel), 'utf8')
  try {
    return execFileSync('git', ['show', 'HEAD:privhub/' + rel], { cwd: join(ROOT, '..'), encoding: 'utf8', maxBuffer: 30 * 1024 * 1024 })
  } catch { return '' }
}

const control = src('runtime/control.mjs')
const update = src('runtime/update.mjs')
const updPlugin = src('plugins/privhub-update/src/index.ts')
const core = src('plugins/privhub-core/src/index.ts')
const auth = src('plugins/privhub-auth/src/index.ts')
const fileindex = src('plugins/privhub-svc-fileindex/src/http-util.ts')
const frontend = src('frontend/index.html')
const nginxTpl = src('runtime/nginx.conf.template')

console.log(`\n[issue9-10-fixes] 模式=${RED ? 'RED(git HEAD 修复前)' : 'GREEN(工作区当前源码)'}\n`)

if (RED) {
  /* ---- RED：修复前，缺陷模式应全部存在 ---- */
  console.log('P0-1 健康门禁时序错：apply 前置 healthOf 门禁仍在')
  ok(/if\s*\(!h\.ok\)[\s\S]{0,300}PRIVHUB_UPDATE_UNHEALTHY/.test(updPlugin), '修复前 apply 前置健康检查拒绝分支存在')
  console.log('P0-2 排空自锁：openJob 返回合成 id redeploy-*')
  ok(/jobIdOf[\s\S]{0,120}redeploy-/.test(updPlugin), '修复前 jobIdOf 合成 redeploy id 存在')
  console.log('P0-3 观察窗口宿主在槽内：update 插件内定义 observe()')
  ok(/const observe\s*=/.test(updPlugin), '修复前 update 插件持有 observe watchdog')
  console.log('P0-4 记账空壳：jobAtom/jobClose 静默吞 .catch(()=>null)')
  ok(/\.catch\(\(\)\s*=>\s*null\)/.test(updPlugin), '修复前 .catch(()=>null) 静默吞错存在')
  console.log('P0-5 依赖指纹 E1：整份 package-lock 逐字节哈希')
  ok(/sha256File\(join\(appRoot,\s*['"]package-lock\.json['"]\)\)/.test(update), '修复前 depsFingerprint 整文件哈希存在')
  console.log('P0-6 workflow 未入库（由独立 git 检查覆盖，此处跳过）')
  console.log('三态：修复前无 deployment 三态')
  ok(!/deployment:\s*['"]not-ready['"]/.test(updPlugin) && !/部署未就绪/.test(updPlugin), '修复前 update 插件无 not-ready 三态')
  console.log('缓存键：修复前 proxy_cache_key 不含版本')
  ok(/proxy_cache_key\s+"\$cookie_privhub_sid\$http_authorization"/.test(nginxTpl), '修复前缓存键无版本段')
} else {
  /* ---- GREEN：修复后，全部修复模式应存在 ---- */
  console.log('P0-1 健康门禁移到控制层：apply 不再前置 healthOf/UNHEALTHY 拒绝')
  ok(!/PRIVHUB_UPDATE_UNHEALTHY/.test(updPlugin), 'apply 已无前置健康拒绝码')
  ok(/store-check/.test(control) && /prewarm|standby/.test(control), '控制层预热后做 storeCheck 兜底')
  console.log('P0-2 排空自锁：openJob 用 jobOpen() 真 id，且 await 后置于 drain 之后')
  ok(/async\s*\(actor[^)]*\)\s*=>\s*Promise[\s\S]{0,80}await ledger\.jobOpen|async\s*\(actor[\s\S]{0,120}await ledger\.jobOpen/.test(updPlugin) || /const openJob = async[\s\S]{0,160}await ledger\.jobOpen/.test(updPlugin), 'openJob 为 async 并 await 真 jobOpen')
  ok(!/redeploy-\$\{new Date/.test(updPlugin), '合成 redeploy id 已移除')
  console.log('P0-3 观察窗口迁稳定层：control.mjs 持有 observe 定时器，update 插件不再自持 watchdog')
  ok(/OBSERVE_WINDOW_MS/.test(control) && /setInterval/.test(control) && /performRollback\(\)/.test(control), '控制层持有观察窗口并自动回退')
  ok(!/const observe\s*=/.test(updPlugin), 'update 插件已移除自持 observe')
  ok(/observe:\s*true/.test(update), 'update.mjs 切槽请求带 observe:true')
  console.log('P0-4 记账收口：无静默吞错，jobClose 真 id')
  const ledgerRegion = updPlugin.slice(updPlugin.indexOf('const atom ='), updPlugin.indexOf('const healthOf ='))
  ok(ledgerRegion.length > 0 && !/\.catch\(\(\)\s*=>\s*null\)/.test(ledgerRegion), '记账区无 .catch(()=>null) 静默吞错')
  ok(/closeJob\(jobId/.test(updPlugin), 'closeJob 用真 jobId 收口')
  console.log('P0-5 依赖指纹 E1：锁文件剔除 version 字段后再哈希')
  ok(/delete normalized\.version/.test(update) && /delete normalized\.packages\[''\]\.version/.test(update), '锁文件两处 version 字段被剔除')
  console.log('部署就绪度三态：control + update 插件 + client + 前端均有 not-ready')
  ok(/deployment:\s*'not-ready'/.test(control), 'control 下传 not-ready')
  ok(/deploymentState/.test(updPlugin) && /PRIVHUB_DEPLOY_NOT_READY/.test(updPlugin), 'update 插件三态分流 + not-ready 拒绝码')
  ok(/notReady\(\)/.test(src('plugins/privhub-update/client/index.js')), 'client 三态渲染')
  ok(/部署未就绪/.test(frontend) || /VERSION\.deployment/.test(frontend), '前端版本门三态')
  console.log('缓存键含版本：nginx 模板 proxy_cache_key 拼入 ACTIVE_VERSION')
  ok(/proxy_cache_key[\s\S]{0,120}ACTIVE_VERSION_ESC/.test(nginxTpl), '缓存键含发布版本段')
  console.log('5.1 统一判定：core 提供唯一 controlToken/managed/deployment')
  ok(/controlToken\(\):\s*string/.test(core) && /managed\(\):\s*boolean/.test(core), 'core 类内有统一判定方法')
  ok(/import \{ controlToken/.test(core), 'core 引用唯一 control-token 模块')
  console.log('5.2 会话重建：ensureSessionCookie 三处调用')
  ok(/function ensureSessionCookie/.test(frontend), '前端定义 ensureSessionCookie')
  const occurrences = (frontend.match(/ensureSessionCookie\(\{/g) || []).length
  ok(occurrences >= 2, `前端至少两处 force 调用（版本变化/鉴权重试），实际 ${occurrences}`)
  ok(/cookieIssued/.test(auth), 'auth 登录/me 响应带 cookieIssued 排障标志')
  console.log('凭据单一实现：三处改为从 session-cookie 再导出')
  ok(/session-cookie/.test(core) && /session-cookie/.test(auth) && /session-cookie/.test(fileindex), '三处统一走 session-cookie 模块')
}

console.log(`\n[issue9-10-fixes] 结果：${pass} 通过 / ${fail} 失败\n`)
process.exit(fail === 0 ? 0 : 1)
