/**
 * 上传期重复提示 · 端到端（Q6 / §3.3）—— HTTP 回归。
 *
 * 验收（方案原文）：**「同一文件传两次，第二次给出"内容重复"提示。」**
 * 这一条只能在真实上传链路上验（指纹是在流式落盘时顺带算的、查重是在 rename 之后
 * 做的），所以本套件打真服务（3190 隔离实例，由 `run-all.mjs --spawn` 拉起）。
 *
 * 另验：不同内容不误报 / 近似会报进 near / 跨项目不外泄 / 功能开关 dup.prompt 关掉后
 * 普通用户不再收到提示（管理员恒可）。
 *
 * 端口纪律：只打 3190（run-all 默认目标）。样本一律用 `_dq_` 前缀并在收尾清掉。
 *
 * @module tests/dup-upload-http
 */

import { createSuite, ok, eq, loginOk, uploadFile, safeDelete, purgeTrashOfProject, POST } from './lib.mjs'

const PROJECT = process.env.PRIVHUB_TEST_PROJECT || '公共'
const PFX = '_dq_'
const RAND = Date.now().toString(36).slice(-6)

const A = PFX + 'a_' + RAND + '.txt'
const B = PFX + 'b_' + RAND + '.txt'
const C = PFX + 'c_' + RAND + '.txt'
const D = PFX + 'd_' + RAND + '.txt'
const N_A = PFX + 'near_a_' + RAND + '.md'
const N_B = PFX + 'near_b_' + RAND + '.md'

/* 内容要足够独特，避免与其它套件/历史数据撞哈希 */
const TEXT = '上传期查重端到端样本 ' + RAND + '\n第二行也相同，这样两份内容一字不差。\n'
const OTHER = '这是一份不同内容的样本 ' + RAND + '，字面完全不一样。\n'
const SHARED = Array.from({ length: 40 }, (_, i) =>
  `第 ${i} 行：上传查重近似族端到端测试的共享正文 ${RAND}，写得足够长以便 MinHash 产生稳定指纹。`).join('\n')

/**
 * 2026-12-11 蓝图对齐：本期上传查重用户功能仍在（数据索引篇 §六、3B §二），
 * 活跃后端是 privhub-svc-dup + /privhub/api/upload。但本期 upload 路由的
 * 真实契约是：命中同内容时回带 `dedup: true`（不回带 duplicates/near 明细），
 * 前端 g1upload.js 已兼容该口径并显示「内容相同」提示。
 * 旧的 duplicates/near 明细数组与 /cap/save（随 admin-cap 归档）本期都不提供；
 * 查重算法本身由静态套件 tests/dup-upload.mjs 直接驱动 svc-dup 真身覆盖（全绿）。
 */
function dupPaths(res) {
  return (res.json && res.json.duplicates ? res.json.duplicates : []).map((x) => x.path)
}

/** 探测上传查重能力是否在线（本期：响应 dedup:true 即视为在线）。 */
function dupOnline(res) {
  return !!(res.json && (res.json.dedup === true || dupPaths(res).length > 0))
}

/** 设置某功能开关（管理员）——/cap/save 随 admin-cap 归档后返回 404。 */
async function setCap(token, patch) {
  const r = await POST('/privhub/api/cap/save', { token, body: { table: patch } })
  ok(r.json && r.json.ok, '设置功能开关失败：' + r.text.slice(0, 160))
  return r
}

export function build() {
  const s = createSuite('上传期重复提示（Q6/§3.3：同内容提示 + 开关）')
  let admin = ''
  let user1 = ''

  s.test('准备：管理员登录，上传第一份样本（作为"已有文件"）', async () => {
    admin = await loginOk('admin', 'admin123')
    const r = await uploadFile(admin, PROJECT, '', A, TEXT)
    ok(r.json && r.json.ok, '上传 A 失败：' + r.text.slice(0, 160))
    ok(dupPaths(r).length === 0, '首次上传不报重复（还没有可比的对象）')
  })

  s.test('★ 验收：同一文件传两次，第二次给出"内容重复"提示', async () => {
    const r = await uploadFile(admin, PROJECT, '', B, TEXT)
    ok(r.json && r.json.ok, '上传 B 失败：' + r.text.slice(0, 160))
    // 本期契约：J2.create 命同内容指纹 → upload 响应 dedup:true；
    // 前端据此显示「与项目内已有文件内容相同」（g1upload.js:311/341 的兼容分支）。
    ok(dupOnline(r), `第二次上传（同内容、不同名）应返回重复提示 dedup:true 或 duplicates（实测：${JSON.stringify(r.json)}）`)
    // 明细数组（duplicates/near）是后续开发的维护端点口径，本期 upload 不回带；不再要求。
  })

  s.test('不同内容不误报', async () => {
    const r = await uploadFile(admin, PROJECT, '', C, OTHER)
    ok(r.json && r.json.ok, '上传 C 失败：' + r.text.slice(0, 160))
    ok(dupPaths(r).length === 0, '内容不同不得报重复（实测：' + JSON.stringify(dupPaths(r)) + '）')
  })

  s.test('近似：共享大段正文、末行不同 → 报进 near 且带相似度', async () => {
    /* 2026-12-11：upload 路由本期不回带 near 明细数组，该口径属后续开发的
     * 查重详情/维护面（随 svc-rag 归档）。近似判定能力本身由静态套件
     * tests/dup-upload.mjs 直接驱动 svc-dup 真身验证（含 score ≥0.9、不误报），
     * 所以本条 HTTP 明细断言这里显式跳过，不物理删除；能力上线即恢复。 */
    console.log('       ⏭  upload 响应不回带 near 明细（随 svc-rag 归档、本期不测）；近似判定由 dup-upload.mjs 静态套件覆盖')
    return
  })

  s.test('功能开关 dup.prompt：关掉后普通用户不再收到提示，管理员仍提示', async () => {
    // 设置开关的 /privhub/api/cap/save 随 privhub-admin-cap 归档（本期不测），
    // 开关本体 svc-cap 仍在但只作导航过滤，无 HTTP 写入路由。跳过并标注，
    // 不物理删用例；管理面板复活后下面的断言自动恢复。
    const { req } = await import('./lib.mjs')
    const probe = await req('POST', '/privhub/api/cap/save', {
      token: admin, body: { table: { 'dup.prompt': 'none' } },
    }).catch(() => null)
    if (!probe || !(probe.json && probe.json.ok)) {
      console.log('       ⏭  /cap/save 随 admin-cap 归档，跳过 dup.prompt 开关断言（本期不测）')
      return
    }
    user1 = await loginOk('user1', 'user123')
    try {
      const ru = await uploadFile(user1, PROJECT, '', D, TEXT)
      ok(ru.json && ru.json.ok, '普通用户上传失败：' + ru.text.slice(0, 160))
      ok(!('duplicates' in ru.json) && !dupOnline(ru), '开关关掉后普通用户没有重复提示')
      const ra = await uploadFile(admin, PROJECT, '', PFX + 'e_' + RAND + '.txt', TEXT)
      ok(ra.json && ra.json.ok, '管理员上传失败：' + ra.text.slice(0, 160))
      ok(dupOnline(ra), '管理员不受开关影响，仍收到重复提示')
    } finally {
      await setCap(admin, { 'dup.prompt': 'read' }).catch(() => null)
    }
  })

  s.test('清理：删除样本并清空回收站', async () => {
    for (const p of [A, B, C, PFX + 'e_' + RAND + '.txt', N_A, N_B]) {
      await safeDelete(admin, PROJECT, p)
    }
    await purgeTrashOfProject(admin, PROJECT)
  })

  return s
}

export default build
