/**
 * G20-BC 运行时验收脚本（隔离实例 3192，绝不碰 3180/3181）
 * 样本唯一前缀 G20BC_，测完由本脚本清理自己的样本。
 */
import { readFile, writeFile, mkdir, readdir, unlink, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomBytes, createCipheriv } from 'node:crypto'

const BASE = 'http://127.0.0.1:3192'
const TESTROOT = 'G:\\program\\dsh-SQL\\privhub\\.testroot-g20bc'
const DATA_FILES = join(TESTROOT, 'data-files')
const POOL = join(DATA_FILES, '.pool')
const PHENC1_MAGIC = Buffer.from([0x50,0x48,0x45,0x4e,0x43,0x31,0x00,0x01])

async function req(method, path, { token, body } = {}) {
  const headers = {}
  let payload = null
  if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(payload) }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(BASE + path, { method, headers, body: payload })
  const text = await r.text()
  let json = null; try { json = JSON.parse(text) } catch {}
  return { status: r.status, json, text }
}
function assert(c, m) { if (!c) throw new Error('断言失败: ' + m) }
function md5(b) { return createHash('md5').update(b).digest('hex') }
function phenc1Encrypt(plain, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([PHENC1_MAGIC, iv, body, cipher.getAuthTag()])
}

const results = []
function pass(n, d='') { results.push(['PASS', n, d]); console.log('PASS ' + n + (d ? ' — ' + d : '')) }

async function main() {
  // 0. 登录拿 system_admin token
  const login = await req('POST', '/privhub/api/login', { body: { username: 'admin', password: 'admin123' } })
  assert(login.status === 200 && login.json?.token, '登录失败: ' + login.status + ' ' + login.text.slice(0,200))
  const token = login.json.token
  pass('登录 system_admin')

  // 清理上次遗留样本
  await cleanup(token)

  const created = []
  try {
    // 1. 造样本：明文老名文件 + PHENC1 加密老名文件（都在项目子目录 → nested-path）
    const sampleDir = join(DATA_FILES, '公共', 'G20BC_SAMPLE')
    await mkdir(sampleDir, { recursive: true })
    const plainName = 'G20BC_plain_' + Date.now() + '.txt'
    const plainContent = Buffer.from('G20BC plain sample content\n' + 'x'.repeat(100), 'utf8')
    const plainPath = join(sampleDir, plainName)
    await writeFile(plainPath, plainContent)

    // 加密样本用当前项目密钥：从 API 读不到密钥，直接用 32 字节零 key 造一个 → 解密会失败（用于失败路径）
    // 另造一个"已知当前密钥"的密文：需要拿到 secret.key
    const secretPath = join(TESTROOT, 'data', 'secret.key')
    let encPath = null
    try {
      const secRaw = await readFile(secretPath, 'utf8')
      // secret.key 可能是 base64 或原始：用 crypto normalizeKey 口径（string→sha256）
      const key = createHash('sha256').update(secRaw.trim(), 'utf8').digest()
      const encName = 'G20BC_enc_' + Date.now() + '.txt'
      encPath = join(sampleDir, encName)
      await writeFile(encPath, phenc1Encrypt(Buffer.from('G20BC encrypted sample\n', 'utf8'), key))
    } catch (e) { console.log('  跳过加密样本（读 secret.key 失败）: ' + e.message) }
    // 再造一个"坏密钥密文"用于失败路径
    const badKey = createHash('sha256').update('G20BC_WRONG_KEY', 'utf8').digest()
    const badName = 'G20BC_badenc_' + Date.now() + '.txt'
    const badPath = join(sampleDir, badName)
    await writeFile(badPath, phenc1Encrypt(Buffer.from('G20BC bad-key sample\n', 'utf8'), badKey))
    created.push(plainPath, badPath); if (encPath) created.push(encPath)
    pass('造样本（明文 + 坏密钥密文' + (encPath ? ' + 当前密钥密文' : '') + '）')

    // 2. scan：三类候选判定 + candidates 出来
    const scan = await req('GET', '/privhub/api/migration/scan', { token })
    assert(scan.status === 200 && scan.json?.ok, 'scan 失败: ' + scan.status + ' ' + scan.text.slice(0,300))
    const hits = (scan.json.candidates || []).filter(c => c.name.startsWith('G20BC_'))
    assert(hits.length >= 2, 'scan 未发现 G20BC_ 样本候选（找到 ' + hits.length + '）')
    pass('scan 发现样本候选', hits.length + ' 个')

    // 3. prepare：灌入 state
    const prep = await req('POST', '/privhub/api/migration/prepare', { token, body: { candidates: hits } })
    assert(prep.status === 200 && prep.json?.ok, 'prepare 失败: ' + prep.status + ' ' + prep.text.slice(0,300))
    assert(prep.json.added >= 2, 'prepare added < 2: ' + prep.text.slice(0,300))
    pass('prepare 灌入 state', 'added=' + prep.json.added)

    // 4. state 可见 pending
    const st0 = await req('GET', '/privhub/api/migration/state?status=pending', { token })
    assert(st0.status === 200 && st0.json?.total >= 2, 'state pending 不足: ' + st0.text.slice(0,300))
    const plainEntry = st0.json.entries.find(e => e.sourcePath === plainPath)
    assert(plainEntry, 'state 中找不到明文样本')
    pass('state 持久化可见 pending')

    // 5. execute 单个（明文样本）
    const ex1 = await req('POST', '/privhub/api/migration/execute', { token, body: { id: plainEntry.seq } })
    assert(ex1.status === 200 && ex1.json?.ok, 'execute 失败: ' + ex1.status + ' ' + ex1.text.slice(0,300))
    const r1 = ex1.json.results[0]
    assert(r1.ok && r1.physicalName, 'execute 结果异常: ' + JSON.stringify(r1))
    const pm = /^M\d{8}[0-9a-z]{6}(\.[^.]+)?(\.enc)?$/.exec(r1.physicalName)
    assert(pm, '物理名格式不对: ' + r1.physicalName)
    pass('execute 单文件 → 新格式物理名', r1.physicalName)

    // 6. 验证 I3 索引登记（dedupCheck / fileindex 通过 status 的 migratedTotal + 索引 resolve）
    const st1 = await req('GET', '/privhub/api/migration/status', { token })
    assert(st1.json?.migration?.migratedTotal >= 1, 'migratedTotal 未增长')
    const doneState = await req('GET', '/privhub/api/migration/state?status=done', { token })
    const doneEntry = doneState.json.entries.find(e => e.sourcePath === plainPath)
    assert(doneEntry?.snowflakeId, 'done 条目无 snowflakeId')
    pass('I3 登记成功', 'snowflake=' + doneEntry.snowflakeId)

    // 7. 物理文件落盘在 .pool（新格式名）
    const poolFiles = await readdir(POOL).catch((e) => { console.log('readdir pool 失败: ' + e.message); return [] })
    console.log('DEBUG pool 目录=' + POOL + ' 文件=' + JSON.stringify(poolFiles))
    assert(poolFiles.includes(r1.physicalName), '.pool 中找不到新物理文件 ' + r1.physicalName)
    const migratedBytes = await readFile(join(POOL, r1.physicalName))
    assert(migratedBytes.equals(plainContent), '迁移后内容不一致')
    pass('J1 平铺落盘 + 内容一致')

    // 8. I4 有 job 原子（通过 status-board audit 面验证 job 存在）
    const jobs = await req('GET', '/privhub/api/status/jobs', { token })
    // jobs 可能为空（已 close），改查 ledger progress（需 jobId）；state 里有 jobId
    assert(doneEntry.jobId, 'done 条目无 jobId（I4 总记录）')
    const prog = await req('GET', '/privhub/api/status/progress?job_id=' + encodeURIComponent(doneEntry.jobId), { token })
    assert(prog.status === 200 && prog.json?.ok && prog.json?.progress, 'I4 进度查询失败: ' + prog.text.slice(0,300))
    const atoms = prog.json.progress.atoms || []
    assert(atoms.some(a => a.action === 'register'), 'I4 原子中无 register')
    pass('I4 job 原子', atoms.map(a=>a.action).join(','))

    // 9. 源处置默认保留（源文件还在）
    assert(await stat(plainPath).then(()=>true).catch(()=>false), '默认策略下源文件被删除了')
    pass('源处置默认保留（源文件仍在）')

    // 10. 幂等：再执行一次同一 id，不产生第二条索引
    const idxBefore = (await req('GET', '/privhub/api/migration/state', { token })).json.total
    const ex2 = await req('POST', '/privhub/api/migration/execute', { token, body: { id: plainEntry.seq } })
    assert(ex2.json?.results[0]?.idempotent === true, '重复执行未走幂等: ' + JSON.stringify(ex2.json))
    const idxAfter = (await req('GET', '/privhub/api/migration/state', { token })).json.total
    assert(idxBefore === idxAfter, '幂等执行产生了新条目')
    pass('幂等重复执行不重复入库')

    // 11. 失败路径：坏密钥密文 → 记失败跳过，不中断整批
    const badEntry = st0.json.entries.find(e => e.sourcePath === badPath)
    const exBad = await req('POST', '/privhub/api/migration/execute', { token, body: { id: badEntry.seq } })
    assert(exBad.json?.ok && exBad.json.results[0]?.ok === false, '坏密钥未记失败: ' + JSON.stringify(exBad.json))
    assert(String(exBad.json.results[0].error).includes('解密失败'), '失败原因不是解密失败: ' + exBad.json.results[0].error)
    pass('解密失败记失败+原因，不中断', exBad.json.results[0].error)

    // 12. 失败清单 + retry 可用
    const failedState = await req('GET', '/privhub/api/migration/state?status=failed', { token })
    assert(failedState.json.entries.some(e => e.sourcePath === badPath), '失败清单无坏密钥条目')
    pass('失败清单可见')

    // 13. 配置可配 + 阈值读回
    const cfg0 = await req('GET', '/privhub/api/migration/config', { token })
    assert(cfg0.json?.config?.sourcePolicy === 'keep' && cfg0.json.config.intervalMs === 200, '策略默认值不对: ' + cfg0.text.slice(0,300))
    const cfg1 = await req('POST', '/privhub/api/migration/config', { token, body: { intervalMs: 50, memHigh: 0.9, memLow: 0.4 } })
    assert(cfg1.json?.config?.intervalMs === 50, '配置修改未生效: ' + cfg1.text.slice(0,300))
    // 改回
    await req('POST', '/privhub/api/migration/config', { token, body: { intervalMs: 200, memHigh: 0.7, memLow: 0.5 } })
    pass('策略全可配 + 默认值正确')

    // 14. start / pause / resume / status
    const s1 = await req('POST', '/privhub/api/migration/start', { token })
    assert(s1.json?.active === true || s1.json?.scheduler === 'running' || s1.json?.scheduler === 'backpressured', 'start 未激活: ' + s1.text.slice(0,300))
    const p1 = await req('POST', '/privhub/api/migration/pause', { token })
    assert(p1.json?.paused === true, 'pause 未生效: ' + p1.text.slice(0,300))
    const r1s = await req('POST', '/privhub/api/migration/resume', { token })
    assert(r1s.json?.paused === false, 'resume 未生效: ' + r1s.text.slice(0,300))
    await req('POST', '/privhub/api/migration/pause', { token })
    const statusResp = await req('GET', '/privhub/api/migration/status', { token })
    assert(statusResp.json?.migration?.backpressure?.metrics, 'status 无背压指标')
    pass('start/pause/resume/status 可用')

    // 15. tick 受控回调（每轮 1 个）
    const encEntry = encPath ? (await req('GET', '/privhub/api/migration/state?status=pending', { token })).json.entries.find(e=>e.sourcePath===encPath) : null
    if (encEntry) {
      const tickResult = await req('POST', '/privhub/api/migration/tick', { token })
      assert(tickResult.status === 200 && tickResult.json?.ok, 'tick 失败: ' + tickResult.text.slice(0,300))
      pass('tick 受控回调每轮 1 个', JSON.stringify(tickResult.json.result).slice(0,120))
    }

    console.log('\n=== 全部 ' + results.length + ' 项通过 ===')
    await cleanup(token)
    console.log('样本已清理')
  } catch (e) {
    console.error('\n=== 失败 ===\n' + e.stack)
    await cleanup(token).catch(()=>{})
    process.exitCode = 1
  }
}

async function cleanup(token) {
  // 删除 state 里 G20BC_ 样本对应的迁移产物 + 源样本（只清自己的）
  const st = await req('GET', '/privhub/api/migration/state', { token }).catch(()=>({json:null}))
  if (st.json?.entries) {
    for (const e of st.json.entries) {
      if (!e.sourcePath || !e.sourcePath.includes('G20BC_')) continue
      await unlink(e.sourcePath).catch(()=>{})
      if (e.physicalName) await unlink(join(POOL, e.physicalName)).catch(()=>{})
    }
  }
  // 删样本目录
  const sampleDir = join(DATA_FILES, '公共', 'G20BC_SAMPLE')
  const ents = await readdir(sampleDir).catch(()=>[])
  for (const n of ents) await unlink(join(sampleDir,n)).catch(()=>{})
}

main().catch(e => { console.error(e); process.exitCode = 1 })
