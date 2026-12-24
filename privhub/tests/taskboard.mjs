/**
 * 任务看板回归（PLAN-01 · privhub-task-board）
 *
 * 覆盖 R1–R9：读看板 / 建改删卡 / 拖拽改列 / 审核流（提交·通过·退回）/ 建改删列（卡片迁移）/
 * WIP 上限 / 内置「待审核」列（默认四列、不可删）/ 权限（401·403·400）/ 项目隔离 /
 * 加密落盘（PHENC1）。
 *
 * 使用独立项目 `_taskboard_reg`，结束后整项目删除并回收站清空；看板文件一并清除。
 * 磁盘断言仅在 PRIVHUB_TEST_ROOT 存在时执行（否则静默降级为空断言）。
 *
 * @module tests/taskboard
 */

import { readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  createSuite, ok, eq, includes, notIncludes, loginOk,
  GET, POST, PATCH, DEL, purgeTrashOfProject,
} from './lib.mjs'

const PROJECT = '_taskboard_reg'
const OTHER = '_taskboard_reg_b'

function boardPath(project) {
  const root = process.env.PRIVHUB_TEST_ROOT
  return root ? join(root, 'data', 'taskboards', project + '.json') : ''
}

export function build() {
  const s = createSuite('任务看板（taskboard）')
  let admin = ''
  let user1 = ''
  let cardId = ''

  s.test('未登录读看板 → 401', async () => {
    const r = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT))
    eq(r.status, 401, '未登录应 401')
  })

  s.test('登录（admin / user1）', async () => {
    admin = await loginOk('admin', 'admin123')
    user1 = await loginOk('user1', 'user123')
  })

  s.test('清理并新建测试项目', async () => {
    // 上一次异常退出可能留下同名项目：先软删 + 清空回收站，再新建
    await POST('/privhub/api/project-delete', { token: admin, body: { name: PROJECT } }).catch(() => null)
    await purgeTrashOfProject(admin, PROJECT)
    const r = await POST('/privhub/api/project-create', { token: admin, body: { name: PROJECT } })
    ok(r.json && r.json.ok, '新建项目失败：' + r.text.slice(0, 120))
  })

  s.test('无权限用户读看板 → 403', async () => {
    const r = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: user1 })
    eq(r.status, 403, '非项目成员应 403')
  })

  s.test('缺 project → 400（不是 403）', async () => {
    const r = await GET('/privhub/api/taskboard', { token: admin })
    eq(r.status, 400, '项目名无效应 400')
  })

  s.test('空看板返回默认四列（含内置「待审核」）', async () => {
    const r = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    ok(r.json && r.json.ok, '读看板失败：' + r.text.slice(0, 120))
    eq(r.json.board.columns.length, 4, '默认四列')
    eq(r.json.board.cards.length, 0, '默认无卡片')
    eq(r.json.board.columns[0].title, '待办', '首列标题')
    // 内置「待审核」列必须存在，且位置在「已完成」之前
    const ids = r.json.board.columns.map((c) => c.id)
    eq(ids.join(','), 'col_todo,col_doing,col_review,col_done', '列序：待办 / 进行中 / 待审核 / 已完成')
  })

  s.test('建卡成功', async () => {
    const r = await POST('/privhub/api/taskboard/cards', {
      token: admin,
      body: { project: PROJECT, title: '回归卡片', priority: 'high', labels: ['x', 'y'] },
    })
    ok(r.json && r.json.ok, '建卡失败：' + r.text.slice(0, 120))
    cardId = r.json.card.id
    eq(r.json.card.priority, 'high', '优先级')
    eq(r.json.card.columnId, 'col_todo', '默认落首列')
    eq(r.json.card.source, 'human', '第 1 期 source 固定 human')
    eq(r.json.card.createdBy, 'admin', '创建人 = 建卡时的登录用户（卡片正面要显示「谁建的」）')
  })

  s.test('创建人不可被 PATCH 篡改（始终是首次写入者）', async () => {
    await PATCH('/privhub/api/taskboard/cards', {
      token: admin, body: { project: PROJECT, id: cardId, createdBy: 'someone-else' },
    })
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    eq(g.json.board.cards.find((c) => c.id === cardId).createdBy, 'admin', 'createdBy 不被请求体改写')
  })

  s.test('空标题建卡 → 400', async () => {
    const r = await POST('/privhub/api/taskboard/cards', { token: admin, body: { project: PROJECT, title: '   ' } })
    eq(r.status, 400, '空标题应 400')
  })

  s.test('改卡成功（PATCH：标题 / 指派 / 标签）', async () => {
    const r = await PATCH('/privhub/api/taskboard/cards', {
      token: admin,
      body: { project: PROJECT, id: cardId, title: '回归卡片-改', assignee: 'user1', labels: ['z'] },
    })
    ok(r.json && r.json.ok, '改卡失败：' + r.text.slice(0, 120))
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    const card = g.json.board.cards.find((c) => c.id === cardId)
    eq(card.title, '回归卡片-改', '标题已改')
    eq(card.assignee, 'user1', '负责人已改')
    eq(card.labels.length, 1, '标签已改')
  })

  s.test('拖拽：卡片移到「进行中」列', async () => {
    const r = await POST('/privhub/api/taskboard/cards/move', {
      token: admin,
      body: { project: PROJECT, id: cardId, toColumnId: 'col_doing', order: 0 },
    })
    ok(r.json && r.json.ok, '移动失败：' + r.text.slice(0, 120))
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    eq(g.json.board.cards.find((c) => c.id === cardId).columnId, 'col_doing', '已改列')
  })

  s.test('移到不存在的列 → 404', async () => {
    const r = await POST('/privhub/api/taskboard/cards/move', {
      token: admin, body: { project: PROJECT, id: cardId, toColumnId: 'col_nope', order: 0 },
    })
    eq(r.status, 404, '目标列不存在应 404')
  })

  s.test('移动缺目标列 → 400（参数缺失与资源不存在分开）', async () => {
    const r = await POST('/privhub/api/taskboard/cards/move', {
      token: admin, body: { project: PROJECT, id: cardId, order: 0 },
    })
    eq(r.status, 400, '缺 toColumnId 应 400')
  })

  /* ---------- 审核流（R9）---------- */

  s.test('审核流：非法 action → 400', async () => {
    const r = await POST('/privhub/api/taskboard/cards/review', {
      token: admin, body: { project: PROJECT, id: cardId, action: 'nope' },
    })
    eq(r.status, 400, '未知 action 应 400')
  })

  s.test('审核流：提交审核 → 待审核', async () => {
    const r = await POST('/privhub/api/taskboard/cards/review', {
      token: admin, body: { project: PROJECT, id: cardId, action: 'submit' },
    })
    ok(r.json && r.json.ok, '提交审核失败：' + r.text.slice(0, 120))
    eq(r.json.columnId, 'col_review', '应回到待审核列')
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    eq(g.json.board.cards.find((c) => c.id === cardId).columnId, 'col_review', '卡片已在待审核列')
  })

  s.test('审核流：退回重做 → 进行中（相邻回退，禁跳列）+ 打「退回重做」标签', async () => {
    const r = await POST('/privhub/api/taskboard/cards/review', {
      token: admin, body: { project: PROJECT, id: cardId, action: 'reject' },
    })
    ok(r.json && r.json.ok, '退回失败：' + r.text.slice(0, 120))
    eq(r.json.columnId, 'col_doing', '退回相邻回退到进行中')
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    const card = g.json.board.cards.find((c) => c.id === cardId)
    eq(card.columnId, 'col_doing', '卡片已回进行中')
    ok(card.labels.includes('退回重做'), '应打上「退回重做」标签')
  })

  s.test('审核流：通过 → 已完成，并清掉「退回重做」标签', async () => {
    const mv = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: PROJECT, id: cardId, toColumnId: 'col_doing' } })
    ok(mv.json && mv.json.ok, '相邻前进到进行中失败：' + mv.text.slice(0, 120))
    await POST('/privhub/api/taskboard/cards/review', { token: admin, body: { project: PROJECT, id: cardId, action: 'submit' } })
    const r = await POST('/privhub/api/taskboard/cards/review', {
      token: admin, body: { project: PROJECT, id: cardId, action: 'approve' },
    })
    ok(r.json && r.json.ok, '通过失败：' + r.text.slice(0, 120))
    eq(r.json.columnId, 'col_done', '通过应落到已完成')
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    const card = g.json.board.cards.find((c) => c.id === cardId)
    eq(card.columnId, 'col_done', '卡片已在已完成')
    ok(!card.labels.includes('退回重做'), '通过后不应再带退回标签')
  })

  s.test('审核流：不存在的卡片 → 404', async () => {
    const r = await POST('/privhub/api/taskboard/cards/review', {
      token: admin, body: { project: PROJECT, id: 'nope', action: 'approve' },
    })
    eq(r.status, 404, '不存在应 404')
  })

  /* 2026-12-11 蓝图对齐（前端显示篇 §3.7）：看板列 = 任务状态，固定四列
   * （待办/进行中/待审核/已完成），不可增删；列只可改显示名与 WIP 上限。
   * 旧版这里测的是「自定义列」（建/改/删列、卡片迁移、删到只剩一列）——
   * 产品已明确返回「自定义列已废弃」，那 5 条断言测的是已删除的契约。
   * 下面改为钉住本期真实行为：自定义列被拒 + 固定四列仍在 + WIP 仍生效。 */
  s.test('自定义列已废弃：新建自定义列被拒（固定四列）', async () => {
    const r = await POST('/privhub/api/taskboard/columns', { token: admin, body: { project: PROJECT, title: '待验证' } })
    eq(r.status, 400, '新建自定义列应 400（蓝图 §3.7 固定四列，看板列=任务状态）')
    includes(r.text, '自定义列已废弃', '错误应说明自定义列已废弃')
  })

  s.test('内置四列可改显示名 + WIP 上限（本期真实可改的列配置）', async () => {
    const r = await PATCH('/privhub/api/taskboard/columns', {
      token: admin, body: { project: PROJECT, id: 'col_doing', title: '进行中-改', wipLimit: 1 },
    })
    ok(r.json && r.json.ok, '改列失败：' + r.text.slice(0, 120))
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    eq(g.json.board.columns.length, 4, '改名/WIP 不增加列（固定四列）')
    const col = g.json.board.columns.find((c) => c.id === 'col_doing')
    eq(col.title, '进行中-改', '列名已改')
    eq(col.wipLimit, 1, 'WIP 上限已设')
  })

  s.test('WIP 上限生效：超限流转被拒（蓝图 §3.7：新卡一律落待办，相邻流转受 WIP 约束）', async () => {
    // col_doing 的 WIP=1；新卡一律落 todo，再相邻前进到 col_doing。
    // 第一张成功，第二张被 WIP 挡下。（测试主卡当前在 col_done，不占名额。）
    const a = await POST('/privhub/api/taskboard/cards', { token: admin, body: { project: PROJECT, title: 'wip-1' } })
    ok(a.json && a.json.ok, '第一张应成功：' + a.text.slice(0, 120))
    const am = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: PROJECT, id: a.json.card.id, toColumnId: 'col_doing' } })
    ok(am.json && am.json.ok, '第一张相邻前进到 col_doing 应成功：' + am.text.slice(0, 120))
    const b = await POST('/privhub/api/taskboard/cards', { token: admin, body: { project: PROJECT, title: 'wip-2' } })
    ok(b.json && b.json.ok, '第二张建卡应成功（落待办）：' + b.text.slice(0, 120))
    const bm = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: PROJECT, id: b.json.card.id, toColumnId: 'col_doing' } })
    eq(bm.status, 400, '超过 WIP 上限应 400')
    includes(bm.text, 'WIP', '错误应说明 WIP 上限')
  })

  s.test('非法 WIP 值被拒', async () => {
    const { req } = await import('./lib.mjs')
    const r = await req('PATCH', '/privhub/api/taskboard/columns', { token: admin, body: { project: PROJECT, id: 'col_doing', wipLimit: 0 } })
    eq(r.status, 400, 'WIP=0 应 400')
  })

  s.test('固定四列不可删除：自定义列删除一律 400', async () => {
    for (const id of ['col_todo', 'col_doing', 'col_review', 'col_done']) {
      const r = await DEL('/privhub/api/taskboard/columns?project=' + encodeURIComponent(PROJECT) + '&id=' + encodeURIComponent(id), { token: admin })
      eq(r.status, 400, '内置状态列 ' + id + ' 不可删')
    }
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    eq(g.json.board.columns.length, 4, '固定四列仍在（删列不改变列数）')
    eq(g.json.board.cards.length, 3, '建卡数不变（主卡 + wip-1 成功 + wip-2 建卡成功但流转被 WIP 拒）')
  })

  s.test('内置「待审核」列不可删除 → 400', async () => {
    const r = await DEL('/privhub/api/taskboard/columns?project=' + encodeURIComponent(PROJECT) + '&id=col_review', { token: admin })
    eq(r.status, 400, '内置列不可删')
    includes(r.text, '内置列', '错误应说明是内置列')
  })

  s.test('列名/WIP 复位：不影响固定四列结构', async () => {
    await PATCH('/privhub/api/taskboard/columns', {
      token: admin, body: { project: PROJECT, id: 'col_doing', title: '进行中', wipLimit: null },
    })
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    eq(g.json.board.columns.length, 4, '固定四列')
    eq(g.json.board.columns.map((c) => c.id).join(','), 'col_todo,col_doing,col_review,col_done', '列序不变')
  })

  s.test('删卡成功', async () => {
    const r = await DEL('/privhub/api/taskboard/cards?project=' + encodeURIComponent(PROJECT) + '&id=' + encodeURIComponent(cardId), { token: admin })
    ok(r.json && r.json.ok, '删卡失败：' + r.text.slice(0, 120))
    const g = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(PROJECT), { token: admin })
    ok(!g.json.board.cards.some((c) => c.id === cardId), '卡片已删除')
  })

  s.test('删不存在的卡 → 404', async () => {
    const r = await DEL('/privhub/api/taskboard/cards?project=' + encodeURIComponent(PROJECT) + '&id=nope', { token: admin })
    eq(r.status, 404, '不存在应 404')
  })

  s.test('项目隔离：另一项目看板不含本项目的卡片', async () => {
    await POST('/privhub/api/project-create', { token: admin, body: { name: OTHER } }).catch(() => null)
    const r = await GET('/privhub/api/taskboard?project=' + encodeURIComponent(OTHER), { token: admin })
    ok(r.json && r.json.ok, '读另一项目看板失败')
    eq(r.json.board.cards.length, 0, '另一项目应为空看板')
  })

  s.test('看板文件加密落盘（PHENC1）', async () => {
    const f = boardPath(PROJECT)
    if (!f || !existsSync(f)) return // 无测试根：降级为空断言
    const head = readFileSync(f).subarray(0, 6).toString('latin1')
    eq(head, 'PHENC1', '看板应为加密落盘，实际头部 ' + JSON.stringify(head))
    const body = readFileSync(f).toString('latin1')
    notIncludes(body, '回归卡片', '明文不应出现卡片标题')
  })

  s.test('蓝图 §3.7 状态机：禁跳列、禁已完成回退、禁并发过期流转', async () => {
    const c = await POST('/privhub/api/taskboard/cards', { token: admin, body: { project: PROJECT, title: '状态机护栏' } })
    ok(c.json && c.json.ok, '建卡失败：' + c.text.slice(0, 120))
    const id = c.json.card.id
    const skip = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: PROJECT, id, toColumnId: 'col_done' } })
    eq(skip.status, 400, 'todo→done 跳列应 400')
    const stale = await POST('/privhub/api/taskboard/cards/move', {
      token: admin, body: { project: PROJECT, id, toColumnId: 'col_doing', expectedUpdatedAt: 1 },
    })
    eq(stale.status, 409, '过期更新时间的并发流转应 409')
    for (const col of ['col_doing', 'col_review', 'col_done']) {
      await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: PROJECT, id, toColumnId: col } })
    }
    const back = await POST('/privhub/api/taskboard/cards/move', { token: admin, body: { project: PROJECT, id, toColumnId: 'col_review' } })
    eq(back.status, 400, '已完成不得流回其它列')
    const edit = await PATCH('/privhub/api/taskboard/cards', { token: admin, body: { project: PROJECT, id, title: '改' } })
    eq(edit.status, 403, '已完成卡片不可编辑')
  })

  s.test('清理：删除测试项目并清空回收站', async () => {
    await POST('/privhub/api/project-delete', { token: admin, body: { name: PROJECT } }).catch(() => null)
    await POST('/privhub/api/project-delete', { token: admin, body: { name: OTHER } }).catch(() => null)
    await purgeTrashOfProject(admin, PROJECT)
    await purgeTrashOfProject(admin, OTHER)
    for (const p of [PROJECT, OTHER]) {
      const f = boardPath(p)
      if (f && existsSync(f)) { try { rmSync(f) } catch { /* 忽略 */ } }
    }
    ok(true, '已清理')
  })

  return s
}
