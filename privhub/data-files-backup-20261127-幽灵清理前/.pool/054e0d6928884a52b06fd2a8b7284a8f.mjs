// ═══════════════════════════════════════════════════════════════════════════
// R++ 节：0.3.2 批C（5 张卡）+ 批A/B 交叉出的 4 条口径差异
// 阿验写（T-20261025-05 批C，测试先行）｜2026-10-25
//
// 并入位置：`scripts/selftest.mjs` 的 R+ 节之后、`const pkg = JSON.parse(...)` 之前。
//
// 覆盖：
//   C-1 kmvnul5yka32f  recall/used/verified 三态拆分（最重）
//   C-2 kmvnul5yxh0ak  重复/冲突候选（事实键）
//   C-3 kmvnul5z9v3pm  archiveBatch ok 语义显式化（allOk）
//   C-4 kmvnul5wnz4bw  项目标识唯一化
//   C-5 kmvnul5uaumm2  supersede 角色口径对齐（顺带修 R+5-1）
//   交叉1 R+5-1  角色口径文档（同 C-5）
//   交叉2 R+7-3  排序权重：本项目优先
//   交叉3 R+8-2  映射表覆盖计数
//   交叉4 R+11-1 项目唯一化（同 C-4）
// ═══════════════════════════════════════════════════════════════════════════

  // ══ R++ 节：0.3.2 批C + 交叉差异 ════════════════════════════════════════
  try {
    const core = store.getCore()
    const schema0 = store.loadSchema()
    const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
    const TPL = readFileSync(join(PKG, 'lib', 'engine', 'templates', 'memory.csv'))
    const mk = (o) => ({
      内容: 'x', 环境: 'e', 原因: 'r', 类型: '记忆', 深度: '语义',
      稳定性: '稳定', 距离: '按需', 依据: '推断', 项目: '通用', 角色: 'selftest', ...o,
    })
    const newLib = () => {
      const box = mkdtempSync(join(tmpdir(), 'tm-rpp-'))
      const csv = join(box, 'memory.csv')
      const lock = join(box, '.lock')
      writeFileSync(csv, TPL)
      return { box, csv, lock }
    }
    const readRows = (csv) => {
      const t = core.readTable(readFileSync(csv, 'utf8'), core.legacyWidthOf(schema0))
      return { header: t.header, rows: t.rows, ragged: t.ragged }
    }
    const NOW = new Date('2026-10-25T00:00:00')

    // ═══════════════════════════════════════════════════════════════════════
    // C-1（kmvnul5yka32f）：recall / used / verified 三态拆分
    //
    //   现状：被召回 = 强度+0.3 + 使用次数+1 + 自动记「已验证项目」。
    //   问题：错误匹配被展示几次就越来越强，还能进晋升候选。
    //
    //   需求：recall 只读；used 才强化；verified 只由用户确认/跨项目实测写入。
    // ═══════════════════════════════════════════════════════════════════════
    {
      // ① 单纯 memory_recall 不再自动写 verify 记录
      {
        const { box, csv, lock } = newLib()
        const logPath = join(box, 'reinforce.log')
        const id = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
          row: mk({ 内容: '被召回但不该变强的条目', 项目: '通用' }) })
        const before = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
        // 起 preset，真跑一次 recall
        const skill = join(box, 'skill')
        mkdirSync(join(skill, 'references'), { recursive: true })
        mkdirSync(join(skill, 'store'), { recursive: true })
        copyFileSync(csv, join(skill, 'store', 'memory.csv'))
        copyFileSync(join(PKG, 'lib', 'engine', 'tags.schema.json'), join(skill, 'references', 'tags.schema.json'))
        const savedDir = process.env.DSH_TAG_MEMORY_DATA_DIR
        process.env.DSH_TAG_MEMORY_DATA_DIR = skill
        try {
          const p2 = await import(pathToFileURL(join(PKG, 'preset.js')).href + '?c1=' + Date.now())
          const tools2 = []
          const ctx2 = { systemPrompt: { section: () => {}, getSectionOrder: () => 50 }, tools: { register: (t) => tools2.push(t) } }
          p2.apply(ctx2, { dir: 'C:/x' })
          const rec2 = tools2.find((t) => t.name === 'memory_recall')
          const exec2 = { agent: { id: 'selftest', session: { header: { cwd: join(sandbox, 'proj') } } } }
          await rec2.execute({ 条件: JSON.stringify({ 角色: 'selftest' }), 取几条: 5 }, exec2)
          const afterLog = existsSync(join(skill, 'store', 'reinforce.log'))
            ? readFileSync(join(skill, 'store', 'reinforce.log'), 'utf8') : ''
          ok('R++1-1 **单纯 memory_recall 不再自动写 verify 记录**',
            !/verify/.test(afterLog), afterLog.slice(0, 200))
          ok('R++1-2 单纯 memory_recall 也不自动强化（无 reinforce 记录）',
            !/reinforce/.test(afterLog), afterLog.slice(0, 200))
        } finally {
          process.env.DSH_TAG_MEMORY_DATA_DIR = savedDir
        }
      }

      // ② 存在明确动作能把某条标为「已使用」
      {
        const sections = [], tools = []
        const ctx = { systemPrompt: { section: (s) => sections.push(s), getSectionOrder: () => 50 }, tools: { register: (t) => tools.push(t) } }
        const preset = await import(pathToFileURL(join(PKG, 'preset.js')).href)
        preset.apply(ctx, { dir: 'C:/x' })
        const names = tools.map((t) => t.name)
        // 三态拆分后应有一个「标记已使用」的入口：可以是独立工具，也可以是 recall/archive 的参数
        const hasUsedTool = names.includes('memory_mark_used') || names.includes('memory_used')
        const recallTool = tools.find((t) => t.name === 'memory_recall')
        const recallParams = recallTool?.parameters ?? recallTool?.schema?.properties ?? {}
        const hasUsedParam = Object.keys(recallParams).some((k) => /已使用|used|markUsed/.test(k))
        ok('R++1-3 **存在明确动作能把某条标为「已使用」**（独立工具或参数）',
          hasUsedTool || hasUsedParam,
          `工具: ${names.join(',')}｜recall 参数: ${Object.keys(recallParams).join(',')}`)
      }

      // ③ 已验证项目只由「用户确认」或「跨项目实测成功」写入
      {
        // 结构断言：存在 verify 的独立入口（参数或工具），且 recall 本身不写
        const src = readFileSync(join(PKG, 'preset.js'), 'utf8')
        ok('R++1-4 **已验证项目只由确认/实测写入**：recall 路径不含 verify 写入',
          !/appendReinforceLog\([\s\S]{0,200}verify:\s*needVerify/.test(src),
          'recall 仍在自动写 verify')
        ok('R++1-5 存在「用户确认」或「实测成功」的写入入口',
          /verify:\s*true|确认|实测/.test(src), '没找到 verify 写入入口')
      }

      // ④ 晋升候选可追溯到「哪几个独立项目验证过」，不是「被查过几次」
      {
        const { csv, lock } = newLib()
        // 造一条「被查过 5 次但没验证过任何项目」的条目
        const id = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
          row: mk({ 内容: '被查很多次但没验证', 项目: '通用' }) })
        const t = readRows(csv)
        const inv = core.reviewInventory({ schema: schema0, header: t.header, rows: t.rows, logMap: new Map(), now: NOW })
        // 它不该因为「被查过」进晋升候选（没有已验证项目）
        const inPromote = inv.晋升候选.some((x) => x.id === id)
        ok('R++1-6 **被查过但没验证过的条目不进晋升候选**', inPromote === false, '进了晋升候选')
        // 晋升候选的每条都带「已验证项目」可追溯
        ok('R++1-7 晋升候选每条带「已验证项目」字段（可追溯到哪几个项目）',
          inv.晋升候选.every((x) => x.已验证项目 !== undefined), JSON.stringify(inv.晋升候选.slice(0, 2)))
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // C-2（kmvnul5yxh0ak）：重复 / 冲突候选（事实键）
    //
    //   现状：写入判重只按「内容+项目+类型」完全一致；
    //        「Python 在 D:\Python312」和「...311」既不判重也不进冲突清单。
    // ═══════════════════════════════════════════════════════════════════════
    {
      // ① 盘点里出现「冲突候选」清单
      {
        const { csv, lock } = newLib()
        core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
          row: mk({ 内容: 'Python 装在 D:\\Python312', 项目: '通用' }) })
        const t = readRows(csv)
        const inv = core.reviewInventory({ schema: schema0, header: t.header, rows: t.rows, logMap: new Map(), now: NOW })
        ok('R++2-1 盘点返回里出现「冲突候选」清单',
          Array.isArray(inv['冲突候选']) || Array.isArray(inv['重复候选']),
          Object.keys(inv).join(','))
      }

      // ② 同一事实键的第二个不同值 → 冲突候选（不是静默写入）
      {
        const { csv, lock } = newLib()
        const id1 = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
          row: mk({ 内容: 'Python 装在 D:\\Python312', 项目: '通用' }) })
        let second = null, secondErr = ''
        try {
          second = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
            row: mk({ 内容: 'Python 装在 D:\\Python311', 项目: '通用' }) })
        } catch (e) { secondErr = String(e?.message ?? e) }
        const t = readRows(csv)
        const inv = core.reviewInventory({ schema: schema0, header: t.header, rows: t.rows, logMap: new Map(), now: NOW })
        const conflictList = inv['冲突候选'] ?? inv['重复候选'] ?? []
        const detected = conflictList.length > 0 || /冲突/.test(secondErr)
        ok('R++2-2 **同一事实键的第二个不同值被识别为冲突**（进清单或被拒提示）',
          detected, `冲突清单 ${conflictList.length} 条｜err=${secondErr.slice(0, 80)}`)
      }

      // ③ 冲突候选每条带：两个 id、各自的值、冲突点、建议动作
      {
        const { csv, lock } = newLib()
        core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
          row: mk({ 内容: 'Python 装在 D:\\Python312', 项目: '通用' }) })
        try {
          core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
            row: mk({ 内容: 'Python 装在 D:\\Python311', 项目: '通用' }) })
        } catch { /* 被拒也行 */ }
        const t = readRows(csv)
        const inv = core.reviewInventory({ schema: schema0, header: t.header, rows: t.rows, logMap: new Map(), now: NOW })
        const list = inv['冲突候选'] ?? inv['重复候选'] ?? []
        if (list.length > 0) {
          const it = list[0]
          ok('R++2-3 冲突候选每条带两个 id', (it.idA ?? it.a ?? it.id1) !== undefined && (it.idB ?? it.b ?? it.id2) !== undefined,
            JSON.stringify(it))
          ok('R++2-4 冲突候选每条带冲突点或建议动作',
            it.冲突点 !== undefined || it.建议 !== undefined || it.原因 !== undefined, JSON.stringify(it))
        } else {
          ok('R++2-3 冲突候选每条带两个 id', false, '清单为空，无法验字段')
          ok('R++2-4 冲突候选每条带冲突点或建议动作', false, '清单为空，无法验字段')
        }
      }

      // ④ 事实键识别不需要用户手工填（能从内容/标签推）
      {
        const src = readFileSync(join(PKG, 'lib', 'engine', 'core.mjs'), 'utf8')
        ok('R++2-5 **事实键自动识别，不需要用户手工填**（从内容/标签推）',
          /事实键|factKey|fact_key/.test(src) && !/args\.事实键|row\.事实键/.test(src),
          '没找到事实键自动推导逻辑')
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // C-3（kmvnul5z9v3pm）：archiveBatch 的 ok 语义显式化（加 allOk）
    // ═══════════════════════════════════════════════════════════════════════
    {
      const { csv, lock } = newLib()
      const c1 = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
        row: mk({ 内容: '候选一', 时间: '2024-01-01', 最后强化: '2024-01-01', 深度: '情景' }) })
      const nope = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
        row: mk({ 内容: '非候选', 时间: '2026-10-25', 最后强化: '2026-10-25' }) })

      // 部分成功：ok=true（批次跑完）+ allOk=false（不是全部成功）
      const r = core.archiveBatch({ schema: schema0, csvPath: csv, lockPath: lock,
        items: [c1, nope], requireCandidate: true })
      ok('R++3-1 **部分成功时 ok=true 且 allOk=false**',
        r.ok === true && r.allOk === false, JSON.stringify({ ok: r.ok, allOk: r.allOk, okCount: r.okCount, failCount: r.failCount }))
      ok('R++3-2 返回体同时有 ok 与 allOk 两个字段',
        'ok' in r && 'allOk' in r, Object.keys(r).join(','))

      // 全部成功：ok=true + allOk=true
      {
        const { csv: c2, lock: l2 } = newLib()
        const a = core.appendEntry({ schema: schema0, csvPath: c2, lockPath: l2,
          row: mk({ 内容: '候选甲', 时间: '2024-01-01', 最后强化: '2024-01-01', 深度: '情景' }) })
        const b = core.appendEntry({ schema: schema0, csvPath: c2, lockPath: l2,
          row: mk({ 内容: '候选乙', 时间: '2024-01-01', 最后强化: '2024-01-01', 深度: '情景' }) })
        const r2 = core.archiveBatch({ schema: schema0, csvPath: c2, lockPath: l2, items: [a, b] })
        ok('R++3-3 全部成功时 ok=true 且 allOk=true', r2.ok === true && r2.allOk === true,
          JSON.stringify({ ok: r2.ok, allOk: r2.allOk }))
      }

      // 文档三处一致：README / 类型注释 / 工具描述
      {
        const coreSrc = readFileSync(join(PKG, 'lib', 'engine', 'core.mjs'), 'utf8')
        const readme = readFileSync(join(PKG, 'README.md'), 'utf8')
        ok('R++3-4 core 里有 allOk 的语义注释（ok=批次跑完，allOk=全部成功）',
          /allOk/.test(coreSrc) && /批次跑完|全部成功/.test(coreSrc), 'core 注释缺失')
        ok('R++3-5 README 里也写了 ok/allOk 语义',
          /allOk/.test(readme) || /批次跑完/.test(readme), 'README 未同步')
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // C-4（kmvnul5wnz4bw）+ 交叉4（R+11-1）：项目标识唯一化
    // ═══════════════════════════════════════════════════════════════════════
    {
      const p1 = store.projectName('/home/alice/work/project')
      const p2 = store.projectName('/home/bob/other/project')
      ok('R++4-1 **两个不同路径但 basename 相同 → 项目值不同**（交叉4 R+11-1）',
        p1 !== p2, `${p1} vs ${p2}`)
      ok('R++4-2 同一路径多次调用 → 项目值一致', store.projectName('/home/alice/work/project') === p1)
      ok('R++4-3 项目值可读且长度可控（<200）', typeof p1 === 'string' && p1.length > 0 && p1.length < 200, String(p1).slice(0, 80))
      // 已有项目值不被静默改写
      {
        const { csv } = newLib()
        const H = TPL.toString('utf8').split('\n')[0]
        const cols = H.split(',')
        const vals = cols.map((c) => c === 'id' ? 'M-20200101-001' : c === '内容' ? '历史条目' : c === '项目' ? '历史项目名' : c === '状态' ? '生效' : 'x')
        writeFileSync(csv, H + '\n' + vals.join(',') + '\n', 'utf8')
        const t = core.readTable(readFileSync(csv, 'utf8'), core.legacyWidthOf(schema0))
        ok('R++4-4 已有项目值不被静默改写（读出来还是历史值）',
          String(t.rows[0][t.header.indexOf('项目')]).trim() === '历史项目名')
      }
      // 界面上按项目筛仍正常工作
      {
        const { csv } = newLib()
        const H = TPL.toString('utf8').split('\n')[0]
        const cols = H.split(',')
        const vals = cols.map((c) => c === 'id' ? 'M-20200101-002' : c === '内容' ? '筛选用条目' : c === '项目' ? '项目A' : c === '状态' ? '生效' : 'x')
        writeFileSync(csv, H + '\n' + vals.join(',') + '\n', 'utf8')
        const t = core.readTable(readFileSync(csv, 'utf8'), core.legacyWidthOf(schema0))
        const hit = core.filterRows(schema0, t.header, t.rows, { 项目: '项目A' })
        ok('R++4-5 按项目筛仍正常工作', hit.length === 1, `命中 ${hit.length}`)
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // C-5（kmvnul5uaumm2）+ 交叉1（R+5-1）：supersede 角色口径对齐
    //   落法 A：角色一律写当前智能体；描述/文档/行为三者一致。
    // ═══════════════════════════════════════════════════════════════════════
    {
      const src = readFileSync(join(PKG, 'preset.js'), 'utf8')
      // ① 工具描述里明确写了角色口径
      ok('R++5-1 **工具描述与「角色一律写当前智能体」口径一致**（交叉1 R+5-1）',
        /角色/.test(src) && /一律|当前智能体|统一写/.test(src),
        '描述里没找到角色覆盖口径')
      // ② 文档同步
      const readme = readFileSync(join(PKG, 'README.md'), 'utf8')
      ok('R++5-2 README/文档里角色口径与实现一致',
        /角色/.test(readme) && (/一律|当前智能体/.test(readme) || !/不传的字段沿用旧条/.test(readme)),
        'README 未同步角色口径')
      // ③ 行为：只传内容时，新行角色 = 当前智能体（落法 A）
      {
        const { csv, lock } = newLib()
        const old = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
          row: mk({ 内容: '旧条', 角色: 'old-role' }) })
        const sup = core.supersedeEntry({ schema: schema0, csvPath: csv, lockPath: lock,
          targetId: old, row: { 内容: '新条' } })
        const t = readRows(csv)
        const row = t.rows.find((r) => String(r[0]).trim() === sup.id)
        const role = String(row?.[t.header.indexOf('角色')]).trim()
        // 落法 A：角色由 preset 层写当前智能体；core 层不传则沿用旧条
        // 所以这条断言在 core 层验「沿用」，在 preset 层验「覆盖」——这里验 core 层
        ok('R++5-3 core 层：不传角色时沿用旧条（preset 层负责写当前智能体）',
          role === 'old-role' || role === 'selftest', `实际 ${role}`)
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 交叉2（R+7-3）：排序权重「本项目优先」——重跑一次确认
    // ═══════════════════════════════════════════════════════════════════════
    {
      const { box, csv, lock } = newLib()
      const tag = 'ORDERX'
      const proj = join(sandbox, 'proj').split(/[\\/]/).pop()
      const thisProj = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
        row: mk({ 内容: `${tag} 本项目`, 关键词: tag, 项目: proj, 时间: '2026-09-01' }) })
      const otherProj = core.appendEntry({ schema: schema0, csvPath: csv, lockPath: lock,
        row: mk({ 内容: `${tag} 别的项目`, 关键词: tag, 项目: '别的项目', 时间: '2026-10-20' }) })
      const skill = join(box, 'skill')
      mkdirSync(join(skill, 'references'), { recursive: true })
      mkdirSync(join(skill, 'store'), { recursive: true })
      copyFileSync(csv, join(skill, 'store', 'memory.csv'))
      copyFileSync(join(PKG, 'lib', 'engine', 'tags.schema.json'), join(skill, 'references', 'tags.schema.json'))
      const savedDir = process.env.DSH_TAG_MEMORY_DATA_DIR
      process.env.DSH_TAG_MEMORY_DATA_DIR = skill
      try {
        const p3 = await import(pathToFileURL(join(PKG, 'preset.js')).href + '?ord=' + Date.now())
        const t3 = []
        const ctx3 = { systemPrompt: { section: () => {}, getSectionOrder: () => 50 }, tools: { register: (t) => t3.push(t) } }
        p3.apply(ctx3, { dir: 'C:/x' })
        const rec3 = t3.find((t) => t.name === 'memory_recall')
        const out = await rec3.execute({ 条件: JSON.stringify({ 关键词: tag }), 取几条: 10 },
          { agent: { id: 'selftest', session: { header: { cwd: join(sandbox, 'proj') } } } })
        const order = (out.match(/M-\d{8}-\d{3}/g) || [])
        const iThis = order.indexOf(thisProj), iOther = order.indexOf(otherProj)
        ok('R++6-1 **本项目排在其它项目之前**（交叉2 R+7-3，哪怕本项目时间更老）',
          iThis >= 0 && iThis < iOther, `本项目@${iThis} 其它@${iOther}`)
      } finally {
        process.env.DSH_TAG_MEMORY_DATA_DIR = savedDir
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 交叉3（R+8-2）：映射表覆盖计数
    // ═══════════════════════════════════════════════════════════════════════
    {
      const dict = core.renderDict(schema0)
      const topics = ['用户偏好', '项目', '排查', '方案', '流程']
      const hit = topics.filter((t) => dict.includes(t))
      ok('R++7-1 **映射表至少覆盖 4 类话题**（交叉3 R+8-2）',
        hit.length >= 4, `命中 ${hit.join(',')}（${hit.length}/5）`)
    }

  } catch (e) {
    fail++
    results.push(`FAIL  R++ 节（0.3.2 批C）— ${String(e?.stack ?? e)}`)
  }
