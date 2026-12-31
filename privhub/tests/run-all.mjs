/**
 * PrivHub 回归总入口（O4）
 *
 *   node tests/run-all.mjs --spawn      # 自动拉起隔离实例（3190）后跑全部
 *   node tests/run-all.mjs              # 跑全部（需目标已在跑）
 *   PRIVHUB_TEST_BASE=http://127.0.0.1:3190 node tests/run-all.mjs
 *
 * **在 3180 上验证请用 `node tests/run-all-3180.mjs`**（2026-11-16 主人要求：
 * 3180 就是开发/测试端口，不要每次换端口）。本文件出于「不碰真实数据」的
 * 安全约束，仍然拒绝指向 3180/3181 —— 那条守卫保留，它防的是误把生产当测试；
 * 而 run-all-3180.mjs 走的是另一条路：**复用已在 3180 跑着的实例**逐套件驱动，
 * 不另起端口，也不放松这条守卫。
 *
 * 安全约束：默认只指向隔离测试实例。**显式禁止指向生产端口 3180/3181**
 * （那里的 data/ 与 data-files/ 是真实数据）。测试会清理自己创建的产物，
 * 但任何测试都不应触碰真实数据。
 *
 * @module tests/run-all
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, sep } from 'node:path'
import { existsSync, mkdirSync, symlinkSync, renameSync, rmSync, readdirSync } from 'node:fs'
import { report, waitForServer, BASE } from './lib.mjs'
import { build as buildSmoke } from './smoke.mjs'
import { build as buildProductionSmoke } from './production-smoke.mjs'
import { build as buildSecurity } from './security.mjs'
import { build as buildHardening } from './hardening.mjs'
import { build as buildFirstScreen } from './first-screen.mjs'
import { build as buildPersonalSpace } from './personal-space.mjs'
import { build as buildPersonalRename } from './personal-rename.mjs'
import { build as buildAgentSandbox } from './agent-sandbox.mjs'
import { build as buildTaskboard } from './taskboard.mjs'
import { build as buildSelfService } from './selfservice.mjs'
import { build as buildMeRules } from './me-rules.mjs'
import { build as buildAclFileFilter } from './acl-file-filter.mjs'
import { build as buildDupVerdict } from './dup-verdict.mjs'
import { build as buildDupUploadHttp } from './dup-upload-http.mjs'
import { build as buildDupNearDelete } from './dup-near-delete.mjs'
import { build as buildUploadLimit } from './upload-limit.mjs'
import { build as buildUploadChunked } from './upload-chunked.mjs'
import { build as buildEditLock } from './edit-lock.mjs'
import { build as buildDashboard } from './dashboard.mjs'
import { build as buildTaskCalendar } from './task-calendar.mjs'
import { build as buildLinkId } from './link-id.mjs'
import { build as buildCap } from './cap.mjs'
import { build as buildModelProfiles } from './model-profiles.mjs'
import { build as buildWebhook } from './webhook.mjs'
import { build as buildButlerLane } from './butler-lane.mjs'
import { build as buildRoster } from './roster.mjs'
import { build as buildAclRoleValues } from './acl-role-values.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

/** 生产端口黑名单：绝不允许把测试打到真实数据上。 */
const PRODUCTION_PORTS = new Set(['3180', '3181'])

const args = process.argv.slice(2)
const shouldSpawn = args.includes('--spawn')
const TEST_PORT = Number(process.env.PRIVHUB_TEST_PORT || new URL(BASE).port || 3190)
const TEST_ROOT = process.env.PRIVHUB_TEST_ROOT || join(HERE, '.testroot')

let child = null

/**
 * 清空隔离测试根里的**数据**子目录（data / data-files / config），保留代码 junction。
 *
 * 为什么要清：`--spawn` 过去只 mkdir 不清空，上一轮残留会污染下一轮（同名 409 /
 * 项目名已存在 / rename ENOENT / 「清理后残留 N 个」），让人误以为产品坏了。
 *
 * 安全护栏（任一不满足就**拒绝清空**并退出，宁可不跑也不误删）：
 *   1. 目标路径解析后必须位于本仓库 `tests/` 目录下；
 *   2. 目录名必须以 `.testroot` 开头（与 .testroot-g20bc 之类历史隔离根同名系）；
 *   3. 不是 `tests/` 本身、不是仓库根、不是 `data`（真实数据根）。
 * 清之前把旧数据整体 rename 成 `.testroot-backup-<时间戳>`（同盘 rename，零拷贝），
 * 只保留最近一份备份，其余旧备份删除。
 */
function cleanTestRootData(testRoot) {
  const testsDir = resolve(HERE)
  const abs = resolve(testRoot)
  const inTests = abs.startsWith(testsDir + sep)
  const name = abs.split(sep).pop() || ''
  if (!inTests || !name.startsWith('.testroot') || abs === testsDir) {
    /* 自定义测试根（显式 PRIVHUB_TEST_ROOT 指到别处）不满足「.testroot*」命名约定：
     * 不清理、只提示 —— 清理是便利，不是正确性前提；误删才是不可接受的。 */
    console.warn('[run-all] 跳过测试根清空：路径不在 tests/.testroot* 约定下 → ' + abs
      + '（若确认是隔离根，可手动清理 data/ 与 data-files/）')
    return
  }
  if (!existsSync(abs)) return
  /* 只动这三个子目录；代码 junction 与其它残留目录一律不碰。 */
  const dataDirs = ['data', 'data-files', 'config'].filter((d) => existsSync(join(abs, d)))
  if (dataDirs.length === 0) return

  /* 旧数据整体备份（同盘 rename，不复制）；保留最近一份，其余清掉。 */
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const backup = join(abs, '.data-backup-' + stamp)
  try {
    mkdirSync(backup, { recursive: true })
    for (const d of dataDirs) {
      try { renameSync(join(abs, d), join(backup, d)) } catch { /* 单目录 rename 失败：下一步用 rm 兜底 */ }
    }
    console.log('[run-all] 已把上一轮数据移到备份：' + backup)
  } catch (e) {
    console.warn('[run-all] 数据备份目录创建失败（改用直接清理）：' + (e instanceof Error ? e.message : String(e)))
  }
  for (const d of dataDirs) {
    try { rmSync(join(abs, d), { recursive: true, force: true }) } catch (e) {
      /* Windows 上偶尔有句柄未释放（EPERM）；不硬失败，交给后面的 mkdir 与套件自清。 */
      console.warn('[run-all] 清理 ' + d + ' 失败（' + (e instanceof Error ? e.message : String(e)) + '）—— 继续，残留可能造成个别假失败')
    }
  }
  /* 保留最近一份备份，删除更早的（避免越堆越多）。 */
  try {
    const olds = readdirSync(abs, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('.data-backup-'))
      .map((e) => e.name).sort()
    for (const old of olds.slice(0, Math.max(0, olds.length - 1))) {
      try { rmSync(join(abs, old), { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
  } catch { /* 忽略 */ }
}

async function main() {
  // 硬性守卫生效：防止误把回归打到生产/开发主数据
  const basePort = new URL(BASE).port
  if (PRODUCTION_PORTS.has(basePort)) {
    console.error(`[run-all] 拒绝执行：目标端口 ${basePort} 是生产/开发环境（真实数据）。`)
    console.error('[run-all] 请使用隔离实例（默认 3190）或加 --spawn 自动拉起。')
    process.exit(2)
  }

  if (shouldSpawn) {
    // 审核指出：旧版只建空目录，而全仓没有任何代码创建默认项目「公共」，
    // 导致 smoke 的「项目列表可见」必然失败 —— --spawn 从未真正跑通过。
    // 这里补齐最小可测环境：数据目录 + 三个项目 + 代码 junction。
    //
    // 2026-12-03：旧版**只 mkdir、不清空** tests/.testroot，上一轮残留的
    // data/（用户/会话/审计/查重索引…）与 data-files/（S11测试…/管家测试… 等历史项目）
    // 会让下一轮出现大量假失败：同名文件 409、项目名已存在、rename ENOENT、
    // 「清理后应残留 0 个」…。因此在建环境前**先清空** data / data-files / config
    // 三个数据子目录；代码 junction（src/plugins/frontend/node_modules）保留不动。
    // 安全护栏：只清「路径确实落在 tests/ 下、且目录名是 .testroot*」的根；
    // 清前把旧数据整体改名备份到 .testroot-backup-<时间戳>（只保留最近一份），
    // 绝不碰 3180/3181 的真实数据根。
    cleanTestRootData(TEST_ROOT)
    mkdirSync(join(TEST_ROOT, 'data'), { recursive: true })
    for (const p of ['公共', 'A项目', 'B项目']) {
      mkdirSync(join(TEST_ROOT, 'data-files', p), { recursive: true })
    }
    for (const d of ['src', 'plugins', 'frontend', 'node_modules']) {
      const link = join(TEST_ROOT, d)
      if (!existsSync(link)) {
        try { symlinkSync(join(ROOT, d), link, 'junction') } catch { /* 已存在或权限不足 */ }
      }
    }
    // 关键：把测试根也告诉【测试进程自身】，否则各套件里的磁盘落盘断言
    // 会因为拿不到 PRIVHUB_TEST_ROOT 而静默跳过（= 空断言，看着通过其实没验）。
    process.env.PRIVHUB_TEST_ROOT = TEST_ROOT
    console.log(`[run-all] 启动隔离测试实例：root=${TEST_ROOT} port=${TEST_PORT}`)
    child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/main.ts', '--port', String(TEST_PORT)], {
      cwd: TEST_ROOT,
      // PRIVHUB_TEST_ROOT 透传给测试，供「磁盘落盘校验」类用例定位测试根
      env: { ...process.env, PRIVHUB_ROOT: TEST_ROOT, PRIVHUB_TEST_ROOT: TEST_ROOT },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (d) => process.env.PRIVHUB_TEST_VERBOSE && process.stdout.write('[server] ' + d))
    child.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d))
  }

  const alive = await waitForServer(shouldSpawn ? 60000 : 15000)
  if (!alive) {
    console.error(`[run-all] 无法连接 ${BASE} —— 请先启动服务，或加 --spawn 自动拉起`)
    await shutdown()
    process.exit(1)
  }
  console.log(`[run-all] 目标服务就绪：${BASE}`)

  // 首屏链放最前：它验证「能不能进得去」，是其它一切用例的前提
  const suites = [
    buildFirstScreen(), buildSmoke(), buildProductionSmoke(), buildSecurity(), buildHardening(),
    buildPersonalSpace(), buildPersonalRename(), buildAgentSandbox(), buildTaskboard(),
    buildSelfService(),
    // 我的规则（owner-only 自由文本）：未登录401 / 默认空 / 保存往返 / 超长400 /
    // 非法JSON400 / B 与 admin 读不到他人。建临时账号并在收尾清掉，不影响别的套件。
    buildMeRules(),
    // 2026-12-03 P1-3：ACL 角色值域（老值 admin/user 规则对新值 project_admin 生效）。
    // 建临时 project_admin 账号并自清，放个人空间类之后，避免影响目录断言。
    // （放最后，避免它写的临时 ACL 规则在失败路径污染后续上传/查重类套件。）
    // W-A 新增：文件级 ACL 在 图谱/全文/查重 三处的过滤 + near 近似去重（放最后，避免
    // 它建的用例文件影响前面套件的目录/查重类断言）
    buildAclFileFilter(),
    // W-D 新增：查重判定（verdict 分类 / canDelete 只读标记 / 近似族）。同样放最后。
    buildDupVerdict(),
    // Q6 新增：上传期重复提示（同内容提到 duplicates / 近似提到 near / dup.prompt 开关）。
    // 它上传的样本在收尾已清掉；放在查重类之后，避免样本影响前面的目录类断言。
    buildDupUploadHttp(),
    // Q7 新增：近似/版本族删除开关（allowNearDelete 单一事实来源；只读 + 改/复位开关）。
    buildDupNearDelete(),
    // issue #1 新增：上传上限与设置同源（0=不限）、超限 413 可读、收尾恢复设置。
    // 它会临时把上限改成 1MB 再改回，放在上传/查重类之后，避免影响别的上传样本。
    buildUploadLimit(),
    // issue #1 中期项 B6：分片上传 + 断点续传（init/重复 init/乱序重复分片/跨用户/abort）。
    // 同样会临时改上限再恢复；样本在收尾清掉。
    buildUploadChunked(),
    buildEditLock(),
    // Z 批新增：项目看板（纵向分区页；含智能体 X-Agent-Key 写入车道）
    buildDashboard(),
    // 智能体名册（T 批）：登录态读写 + 智能体凭密钥自注册 + 看板 agents 组件投影。
    // 它是**全局**一份名册，收尾只删自己建过的条目；放在看板之后（两者共用 tasks 数据形状）。
    buildRoster(),
    // 任务日历（client-only 插件；验它依赖的任务看板 dueDate 契约）
    buildTaskCalendar(),
    // 双链 ID 化（Q4 / §2.6）：改名被引用文件 → 图谱边与反链不断（验收条）+ /kg/resolve
    buildLinkId(),
    // 功能权限开关：改开关 → 立刻生效 → 复位；收尾 reset 保证不留偏离默认的配置
    buildCap(),
    // 多 Profile 模型配置（§1.2）+ 生成参数（Q2）：增删改切 + 旧形状兼容 + 参数夹界限；
    // 收尾清掉自建 profile 并把 maxRetries 复位，不留被改动的模型配置
    buildModelProfiles(),
    // Webhook 事件订阅：放最后 —— 它会在测试期挂上指向本进程 sink 的订阅，
    // 清理用例保证跑完不留订阅（残留会让后续每个写入都去重试三次）。
    buildWebhook(),
    // 宿主机智能体管家车道（①地基）：管家钥匙类型/本机约束/总开关+分项开关/通道隔离。
    // 它建临时用户与密钥并在收尾清掉；放最后，避免其开关改动影响前面的套件。
    buildButlerLane(),
    // ACL 角色值域（P1-3）：放最后 —— 它临时给「公共」写 deny 规则，清理在 finally 里，
    // 但万一失败也不该污染前面套件的上传/查重断言。
    buildAclRoleValues(),
  ]
  const results = []
  for (const s of suites) results.push({ suite: s.name, results: await s.run() })

  let pass = report(results)

  // 静态检查（不需要服务）：前端模板编译与已知显示 bug 回归
  console.log('\n[run-all] 运行静态与冷启动检查：前端模板 / 管理控制台 / 审计可靠性 / 交付完整性 / 首次部署 / 存储根与密钥安全 / A 批修复断言 / 预览上限断言 / 明文迁移 / JSON 损坏防护 / 并发写串行化 / 音视频 Range / 图谱布局 / 左栏导航 / 新层级导航 / 项目总览聚合 / 标题碰撞 / 思维导图 / 蓝绿运行时契约 / HTTP 更新源 / job 收口')
  for (const script of ['frontend-templates.mjs', 'admin-console.mjs', 'personal-ui.mjs', 'audit-reliability.mjs', 'integrity.mjs', 'first-run.mjs', 'store-config.mjs', 'rag-resilience.mjs', 'model-parsing.mjs', 'link-parsing.mjs', 'dup-upload.mjs', 'storage-migration.mjs', 'json-corruption.mjs', 'write-serialization.mjs', 'preview-limits.mjs', 'preview-twin.mjs', 'doctor-repair-disabled.mjs', 'storeops-perf.mjs', 'mig-dedup.mjs', 'file-exts.mjs', 'nginx-direct.mjs', 'media-preview.mjs', 'office-doc.mjs', 'kg-layout.mjs', 'iconbar.mjs', 'layer-nav.mjs', 'roles.mjs', 'overview-aggregate.mjs', 'title-collision.mjs', 'mcp-protocol.mjs', 'mindmap.mjs', 'runtime-contract.mjs', 'update-source.mjs', 'migrator-verify.mjs', 'p0-stopgap.mjs', 'volumes-layer.mjs', 'migration-tools.mjs', 'job-close.mjs',
      // P0-1（2026-12-18）9 个孤儿套件入闸：此前写了但从不在本清单里，等于没写。
      // 前 4 个为纯静态源码断言；migration-ui-http 打 3190 主服务（只读 status）；
      // 其余自 spawn 隔离实例（3197/3198/3193），串行执行端口不冲突。
      'legacy-crossroot-fallback.mjs', 'issue9-10-fixes.mjs', 'storeops-panel-verify.mjs',
      'migration-ui-http.mjs', 'migration-compat.mjs', 'doctor-path-stable-layer.mjs',
      'storeinfo-verify.mjs', 'storeops-verify.mjs', 'format-matrix.mjs',
      // 2026-12-18 迁移前探测留痕：repeat 清单/保留规则/体检聚合/查重入口四项的红绿守卫。
      'pre-migration-probe.mjs',
      // issue#13（2026-12-21）：jobClose 收口 + drain 超时/人工出口回归（进程内 import .ts 真身 + 3205 隔离实例）。
      'issue13-close-drain.mjs',
      // issue#13 前端界面回归（2026-12-21，小白）：真实挂载 status-panel.js，覆盖
      // 健康 / mixed / 纯僵尸三场景的排空卡片与 hint 行为，含「自带问题」守卫
      // （纯僵尸场景 hint 被隐藏、僵尸无专属标识）——纯组件级，不 spawn 服务。
      'frontend-issue13-ui.mjs',
      // issue#14（2026-12-22）：目标盘预对齐（蓝图 3-C §6.9）红绿行为 + 3206 隔离实例 HTTP 端到端。
      'issue14-prealign.mjs',
      // issue#13/#14 打回修复（2026-12-23）：3 处 jobClose 告警后的前端回显/老密钥形态与 8.3 短路径扫描（3207）。
      'issue13-14-revise.mjs',
      // issue#16（2026-12-29）：.pool 物理统计 + 预对齐全异步轮询 + 默认卷与入口边界（隔离实例 3210）。
      'issue16-pool-stats.mjs',
      // 2026-12-30：②迁移前置自动扫目标库与改指向（隔离实例 3223，本地真实文件 + 空新卷）。
      'issue16-migration-preflight.mjs',
      // 2026-12-30：联合测试 6 项 FAIL 修复定向回归（隔离实例 3240，PHENC1 老库真实闭环）。
      'issue16-joint-fix-verify.mjs',
      // 2026-12-31 issue#17：backup:run 0 原子空壳 / drain / close 回归（隔离实例 3208 + 桩控制层 3299）。
      'issue17-empty-shell.mjs',
      // 2026-12-31 issue#18：调度器失败策略 / 记账不空吞 / 失败可观测回归（隔离实例 3209）。
      'issue18-scheduler-failure.mjs',
      // 2026-12-31 issue#18 小白 REVISE：失败任务/告警可见、备份暂停大白话、提示条一致（纯组件级）。
      'frontend-issue18-ui.mjs',
      // 2026-12-31 issue#19：按卷累加扫描结果 + 常规扫描 sha256 + 逐文件明细（隔离实例 3212）。
      'issue19-scan-per-volume.mjs']) {
    /* 2026-11-27：migrator-verify.mjs 随物理迁移器卸载已删除；缺文件时跳过并标注，
     * 不再让 MODULE_NOT_FOUND 打断整批回归（既有测试文件仍在则照常跑）。 */
    if (!existsSync(join(HERE, script))) {
      console.log(`[run-all] 跳过不存在的测试脚本：${script}（对应功能已卸载）`)
      continue
    }
    const okStatic = await runChild(join(HERE, script))
    if (!okStatic) pass = false
  }

  await shutdown()
  process.exit(pass ? 0 : 1)
}

/** 运行一个独立测试脚本（继承 stdio，返回是否全部通过）。 */function runChild(script) {
  return new Promise((resolve) => {
    /* 需要读 TS 源码（并以 `import()` 直接装载 .ts）的脚本，自身必须以 tsx 转译运行：
     *   · rag-resilience.mjs  —— 读 `src/web-server.ts` 的源码文本；
     *   · file-exts.mjs       —— 动态 `import()` 共享定义 `plugins/privhub-core/src/file-exts.ts`
     *                            （本机 Node 24 本身也能剥类型，但走 tsx 与全仓口径一致、更稳）；
     *   · office-doc.mjs      —— 同上（读 `file-exts.ts`），另外直接 import `svc-office/src/index.ts`
     *                            来驱动 `read()` 的契约断言。
     *   · model-parsing.mjs   —— 进程内 `import()` 真身 `plugins/privhub-svc-model/src/index.ts`
     *                            （纯函数 + 假上游端到端），必须走 tsx。
     *   · link-parsing.mjs    —— 进程内 `import()` 真身 `plugins/privhub-svc-links/src/*.ts`
     *                            （双链解析 + 改名不断链 + 登记表损坏守卫），必须走 tsx。
     *   · dup-upload.mjs      —— 进程内 `import()` 真身 `plugins/privhub-svc-dup/src/*.ts`
     *                            （三层指纹 + 上传查重服务 + 索引损坏守卫 + 开关默认值），必须走 tsx。
     *   · storage-migration.mjs —— 进程内挂真身 `plugins/privhub-svc-storage/src/index.ts`
     *                            （造一个各类文件齐全的 data/，验证迁移的守卫与保底），必须走 tsx。
     *   · json-corruption.mjs —— `import()` 真身 `plugins/privhub-core/src/json-store.ts`
     *                            （进程内验语义 + 另起隔离实例验 HTTP 行为），必须走 tsx。
     *   · write-serialization.mjs —— 【不需要 tsx】：它自带隔离实例（内部用 tsx 拉服务），
     *                            脚本自身只发 HTTP、不 import 任何 .ts 源码。
     *   · media-preview.mjs   —— 进程内 `import()` 真身 `plugins/privhub-core/src/http-range.ts`
     *                            （纯函数区间解析断言 + 另起隔离实例验 HTTP Range），必须走 tsx。
     *   · overview-aggregate.mjs —— 进程内 `import()` 真身 `privhub-project-dashboard/src/overview.ts`
     *                            （L1 总览的桶归类 / 卡点口径 / 均值分母 / null≠0），必须走 tsx。
     * 其余静态脚本不需要，保持原样调用。 */
    /*   · roles.mjs —— 进程内 `import()` 真身 `plugins/privhub-svc-cap/src/core.ts`
     *                  （三层角色的分级判定是纯函数，直接对真身断言最可信），必须走 tsx。
     * P0-1（2026-12-18）新增的 4 个（均为进程内 import .ts 真身，必须走 tsx）：
     *   · legacy-crossroot-fallback.mjs —— import storeops/resolve.ts 与 storeinfo/index.ts
     *   · doctor-path-stable-layer.mjs  —— import svc-fileindex/src/nginx-types.ts
     *   · storeinfo-verify.mjs           —— import svc-storage/index.ts 与 svc-fileindex/index.ts
     *   · storeops-verify.mjs            —— import storeops/index.ts 与 fileindex/core.ts */
    const needsTsx = /(rag-resilience|file-exts|office-doc|model-parsing|link-parsing|dup-upload|storage-migration|json-corruption|media-preview|overview-aggregate|roles|volumes-layer|migration-tools|doctor-repair-disabled|legacy-crossroot-fallback|doctor-path-stable-layer|storeinfo-verify|storeops-verify|issue13-close-drain|issue14-prealign|issue16-pool-stats|issue17-empty-shell|issue18-scheduler-failure)\.mjs$/.test(script)
    const args = needsTsx ? ['--import', 'tsx/esm', script] : [script]
    const p = spawn(process.execPath, args, { cwd: ROOT, stdio: 'inherit' })
    p.on('exit', (code) => resolve(code === 0))
    p.on('error', () => resolve(false))
  })
}

/**
 * 停止子进程。
 * 注意：child.killed 只表示「信号已发出」，不代表进程已退出
 * （审核实测：kill() 后 killed 立即为 true，故旧写法里的 SIGKILL 永不执行，
 *  服务若忽略 SIGTERM 就会残留占端口）。这里改为等待 exit 事件，超时再强杀。
 */
async function shutdown() {
  if (!child) return
  if (child.exitCode !== null || child.signalCode !== null) return
  const done = new Promise((r) => child.once('exit', r))
  child.kill()
  const timedOut = await Promise.race([
    done.then(() => false),
    new Promise((r) => setTimeout(() => r(true), 1500)),
  ])
  if (timedOut) {
    child.kill('SIGKILL')
    await Promise.race([done, new Promise((r) => setTimeout(r, 1500))])
  }
}

process.on('SIGINT', async () => { await shutdown(); process.exit(130) })

main().catch(async (e) => {
  console.error('[run-all] 运行异常：', e)
  await shutdown()
  process.exit(1)
})
