/**
 * g1upload —— G1 上传控制器（upload slot，不可见）：files-upload + files-upload-queue 前端并入。
 *
 * 批次4 编排重写：本模块把原先两个独立插件（privhub-files-upload 控制器、
 * privhub-files-upload-queue 队列抽屉）的前端并入 explorer-v3，统一收敛到 G1。
 *
 * 调用链（对应后端 G1 编排）：
 *   单次上传：POST /privhub/api/g1/upload       → I1 → I2(upload) → J2.create（含查重）→ I4
 *   断点续传：POST /privhub/api/g1/chunk-init / chunk-put / chunk-finish → J2 分片三原子 → I4
 *
 * 保留的正确机制：
 *   - XHR 上传进度（fetch 无上传进度事件，几 GB 视频不显示百分比用户会以为卡死）；
 *   - 413/409/401/403 终态不重试，仅网络/5xx 退避重试（UPLOAD_RETRY_*）；
 *   - 断点续传身份 project+目录+名+大小+mtime，服务端按 key 复用会话；
 *   - 查重 toast 聚合（J2.create 回带 duplicates/near，本模块只提示不阻断）；
 *   - 真·重试：控制器持有 File 句柄，队列「重试失败项」直接重传不再弹选择框。
 *
 * 依赖：只从同目录 deps.js 取桥（零跨插件 import，符合前端模块化契约）。
 *
 * @module privhub-files-explorer-v3/client/g1upload
 */

import { api, AUTH, nav, bus, VERSION, reactive } from './deps.js'

const UPLOAD_RETRY_MAX = 3
const UPLOAD_RETRY_DELAYS = [1500, 4000]
/** 超过阈值走分片（J2 分片三原子）；以下单次直传（bp-3B §五 P2-01：>64MB）。 */
const CHUNK_THRESHOLD = 64 * 1024 * 1024
/** 标签页级会话令牌：持久化在本标签页 sessionStorage（刷新保留、关闭标签页清除）。 */
const TAB_TOKEN_KEY = 'privhub_upload_tab_token'
const TAB_SESSIONS_KEY = 'privhub_upload_tab_sessions'
/** sessionStorage 本身不是响应式的：用这个计数器给队列 canResume 提供变更信号，
 *  否则上传在组件挂载之后失败时 computed 初次求值 false 就被缓存，续传/重试合并按钮永不出现。 */
const chunkSessionState = reactive({ version: 0 })
function tabToken() {
  try {
    let t = sessionStorage.getItem(TAB_TOKEN_KEY)
    if (!t) { t = 'tab_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10); sessionStorage.setItem(TAB_TOKEN_KEY, t) }
    return t
  } catch { return 'tab_memory' }
}
function rememberChunkSession(key, info) {
  try {
    const all = JSON.parse(sessionStorage.getItem(TAB_SESSIONS_KEY) || '{}')
    all[key] = { ...info, at: Date.now() }
    sessionStorage.setItem(TAB_SESSIONS_KEY, JSON.stringify(all))
  } catch { /* 会话存储不可用则不记 */ }
  chunkSessionState.version++
}
function forgetChunkSession(key) {
  try {
    const all = JSON.parse(sessionStorage.getItem(TAB_SESSIONS_KEY) || '{}')
    delete all[key]
    sessionStorage.setItem(TAB_SESSIONS_KEY, JSON.stringify(all))
  } catch { /* ignore */ }
  chunkSessionState.version++
}
function listChunkSessions() {
  try { return Object.values(JSON.parse(sessionStorage.getItem(TAB_SESSIONS_KEY) || '{}')) }
  catch { return [] }
}

class UploadError extends Error {
  constructor(message, opts = {}) {
    super(message)
    this.name = 'UploadError'
    this.retryable = !!opts.retryable
    this.status = opts.status || 0
    this.stale = !!opts.stale   // §5.1：409 PRIVHUB_CLIENT_STALE（版本过期，已弹阻断刷新层）
  }
}

function formatSize(n) {
  if (!Number.isFinite(n) || n <= 0) return '0B'
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(1) + 'GB'
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB'
  if (n >= 1024) return Math.round(n / 1024) + 'KB'
  return Math.round(n) + 'B'
}

async function fetchUploadLimitBytes() {
  try {
    const r = await api('/privhub/api/settings')
    const mb = Number(r && r.settings && r.settings.maxUploadMB)
    return Number.isFinite(mb) && mb > 0 ? Math.floor(mb) * 1024 * 1024 : 0
  } catch { return 0 }
}

/** XHR 二进制上传（带进度）。 */
function xhrUploadBytes(url, bytes, token, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url, true)
    xhr.setRequestHeader('authorization', 'Bearer ' + token)
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total) }
    xhr.onload = () => {
      let body = null
      try { body = JSON.parse(xhr.responseText) } catch { /* 非 JSON */ }
      resolve({ status: xhr.status, body, text: xhr.responseText })
    }
    xhr.onerror = () => reject(new UploadError('网络中断', { retryable: true, status: 0 }))
    xhr.ontimeout = () => reject(new UploadError('上传超时', { retryable: true, status: 0 }))
    xhr.onabort = () => reject(new UploadError('上传已取消', { retryable: false, status: 0 }))
    xhr.send(bytes)
  })
}

/** POST JSON（init / finish / 单次 create 用）。 */
function xhrPostJson(url, payload, token) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url, true)
    xhr.setRequestHeader('authorization', 'Bearer ' + token)
    xhr.setRequestHeader('content-type', 'application/json')
    xhr.onload = () => {
      let body = null
      try { body = JSON.parse(xhr.responseText) } catch { /* 非 JSON */ }
      resolve({ status: xhr.status, body, text: xhr.responseText })
    }
    xhr.onerror = () => reject(new UploadError('网络中断', { retryable: true, status: 0 }))
    xhr.ontimeout = () => reject(new UploadError('上传超时', { retryable: true, status: 0 }))
    xhr.onabort = () => reject(new UploadError('上传已取消', { retryable: false, status: 0 }))
    xhr.send(JSON.stringify(payload))
  })
}

/** 响应归类：5xx / 网络可重试；413/409/401/403 终态。
 *  ARCH-20261204-02 §5.1（A20）：nginx 版本门 409 `PRIVHUB_CLIENT_STALE` 不是业务冲突，
 *  是「旧页面被拒」——必须叫骨架弹阻断刷新层并终止该文件（不进重试循环）。 */
function responseError(r) {
  const status = Number(r && r.status) || 0
  const msg = (r && r.body && (r.body.error || (r.body.value && r.body.value.error)))
    || (status ? '服务器返回异常（HTTP ' + status + '）' : '网络错误')
  if (status === 409 && r.body && r.body.code === 'PRIVHUB_CLIENT_STALE') {
    try { window.PrivHub.markVersionStale && window.PrivHub.markVersionStale(r.body.error || '系统已更新，请刷新页面') } catch { /* 骨架缺席不影响抛错 */ }
    return new UploadError(msg, { status, retryable: false, stale: true })
  }
  if (status === 401) window.PrivHub.logout && window.PrivHub.logout()
  return new UploadError(msg, { status, retryable: status >= 500 })
}
function okBody(r) {
  if (r.status >= 200 && r.status < 300 && r.body && r.body.ok) return r.body.value || r.body
  throw responseError(r)
}

/** 只重试「换一次可能成功」的失败；终态错误立即抛出。 */
async function withUploadRetry(fn, onRetry) {
  let lastErr = null
  for (let attempt = 1; attempt <= UPLOAD_RETRY_MAX; attempt++) {
    try { return await fn() } catch (e) {
      lastErr = e instanceof UploadError ? e : new UploadError('网络错误', { retryable: true, status: 0 })
      if (!lastErr.retryable || attempt >= UPLOAD_RETRY_MAX) throw lastErr
      const delay = UPLOAD_RETRY_DELAYS[attempt - 1] || 4000
      if (onRetry) onRetry(lastErr, attempt, delay)
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  throw lastErr || new UploadError('上传失败')
}

/** 断点续传文件身份（不读内容算哈希，10GB 文件算哈希比上传还慢）。 */
function fileUploadKey(project, sub, name, file) {
  const s = tabToken() + '\u0000' + project + '\u0000' + sub + '\u0000' + name + '\u0000' + file.size + '\u0000' + (file.lastModified || 0)
  let h1 = 0x811c9dc5, h2 = 0x01000193
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

/** 单次上传：原始字节走 XHR（后端 G1 → J2.create 含查重）；小文件才走这里。 */
function uploadSingle(file, project, sub, name) {
  /* BUG-A1：G1 重写时漏了 name，后端 g1/upload 只拿到目录 path，
   * J2.create 以目录名为 logicalPath → 根目录上传 400、文件夹上传把文件名登记成父目录名。
   * 这里把 name 补回查询串（与老 /api/upload 契约一致），编码防注入/特殊字符。 */
  const url = '/privhub/api/g1/upload?project=' + encodeURIComponent(project)
    + '&path=' + encodeURIComponent(sub)
    + '&name=' + encodeURIComponent(name)
  return withUploadRetry(async () => okBody(await xhrUploadBytes(url, file, AUTH.token)))
}

/** 分片上传：init → 补缺片 → finish，全程 J2 分片三原子。 */
async function uploadChunked(file, project, sub, name, emitProgress) {
  const key = fileUploadKey(project, sub, name, file)
  const init = await withUploadRetry(async () => okBody(await xhrPostJson('/privhub/api/g1/chunk-init', {
    project, path: sub, name, size: file.size, key,
  }, AUTH.token)))
  rememberChunkSession(key, { key, sessionId: init.sessionId, project, sub, name, size: file.size })
  const chunkSize = Number(init.chunkSize) || 8 * 1024 * 1024
  const total = Math.max(1, Number(init.total) || Math.ceil(file.size / chunkSize))
  const sizeOf = (i) => i < total - 1 ? chunkSize : Math.max(0, file.size - (total - 1) * chunkSize)
  const got = new Set((Array.isArray(init.uploaded) ? init.uploaded : []).map(Number))
  let doneBytes = 0
  for (const i of got) doneBytes += sizeOf(i)
  if (got.size > 0) emitProgress(doneBytes, file.size)
  const sendChunk = (i) => {
    const base = doneBytes - (got.has(i) ? sizeOf(i) : 0)
    return withUploadRetry(async () => {
      const blob = file.slice(i * chunkSize, Math.min(file.size, (i + 1) * chunkSize))
      /* BUG-A2：/g1/chunk-init 返回 sessionId（J2.chunkInit），不是老兼容路由的 uploadId。
       * 读 uploadId 会拼出 ?id=undefined → 404 E_SESSION，分片上传永远断在第一片。 */
      const url = '/privhub/api/g1/chunk-put?id=' + encodeURIComponent(init.sessionId) + '&index=' + i
      okBody(await xhrUploadBytes(url, blob, AUTH.token, (loaded) => emitProgress(base + loaded, file.size)))
    }).then(() => { if (!got.has(i)) { got.add(i); doneBytes += sizeOf(i) } })
  }
  for (let i = 0; i < total; i++) { if (got.has(i)) continue; await sendChunk(i) }
  /* finish 若回「还缺分片」，补传一轮再合并（分片在两次请求间被清理）。 */
  for (let round = 0; ; round++) {
    try {
      const out = await withUploadRetry(async () => {
        const r = await xhrPostJson('/privhub/api/g1/chunk-finish', { id: init.sessionId }, AUTH.token)
        if (r.status === 409 && r.body && Array.isArray(r.body.missing)) {
          const err = responseError(r); err.retryable = false; err.missing = r.body.missing; throw err
        }
        return okBody(r)
      })
      forgetChunkSession(key)   // 合并成功：清掉本标签页会话记录，避免残留「可续传」按钮
      return out
    } catch (e) {
      if (round === 0 && e && Array.isArray(e.missing) && e.missing.length) {
        for (const i of e.missing) { got.delete(i); doneBytes = 0; for (const j of got) doneBytes += sizeOf(j); await sendChunk(i) }
        continue
      }
      throw e
    }
  }
}

/* ============ G1 上传控制器（upload slot） ============ */
const G1UploadController = {
  name: 'g1-upload-controller',
  data() { return { nav, _dirTarget: null, _failed: [], _interruptedFiles: new Map() } },
  methods: {
    collectEntries(dataTransfer) {
      return new Promise((resolve) => {
        const files = [], entries = []
        for (const it of dataTransfer.items || []) {
          const en = it.webkitGetAsEntry && it.webkitGetAsEntry()
          if (en) entries.push(en)
        }
        if (entries.length === 0) {
          for (const f of dataTransfer.files || []) { f._relPath = f.name; files.push(f) }
          resolve(files); return
        }
        const walk = (item, path) => new Promise((res) => {
          if (item.isFile) item.file((f) => { f._relPath = path + item.name; files.push(f); res() }, () => res())
          else if (item.isDirectory) {
            const reader = item.createReader()
            const readBatch = () => reader.readEntries(async (list) => {
              if (list.length === 0) { res(); return }
              for (const en of list) await walk(en, path + item.name + '/')
              readBatch()
            }, () => res())
            readBatch()
          } else res()
        })
        Promise.all(entries.map((en) => walk(en, ''))).then(() => resolve(files))
      })
    },
    takeDirTarget() {
      const t = this._dirTarget
      this._dirTarget = null
      return t === null || t === undefined ? nav.path || '' : String(t)
    },
    async handleFiles(fileList) {
      const files = Array.from(fileList)
      const base = this.takeDirTarget()
      if (!files.length || !nav.project) return
      const dest = base ? nav.project + '/' + base : nav.project
      if (!confirm('上传 ' + files.length + ' 个文件到「' + dest + '」？同名文件由服务端拒绝（不会静默覆盖）。')) return
      await this.uploadAll(files, base)
    },
    handleDirFiles(fileList) {
      const files = Array.from(fileList).map((f) => { f._relPath = f.webkitRelativePath || f.name; return f })
      if (!files.length || !nav.project) return
      const base = this.takeDirTarget()
      const top = files[0]._relPath.split('/')[0]
      if (!confirm('上传文件夹「' + top + '」及其全部内容（' + files.length + ' 个文件）到「' + nav.project + '/' + (base ? base + '/' + top : top) + '」？')) return
      void this.uploadAll(files, base)
    },
    async ensureDirs(dirs, project) {
      for (const d of dirs) {
        try { await api('/privhub/api/mkdir', { method: 'POST', body: JSON.stringify({ project, path: d.parent, name: d.name }) }) } catch { /* 已存在 */ }
      }
    },
    async uploadAll(files, baseArg, projectArg) {
      const project = projectArg || nav.project
      if (!project) return
      if (VERSION && VERSION.stale) { window.PrivHub.toast('系统已更新，请刷新页面后再上传', 'warn'); return }
      nav.uploading = true; nav.uploadDone = 0; nav.uploadTotal = files.length
      const base = baseArg !== undefined && baseArg !== null ? String(baseArg) : nav.path || ''
      let okCount = 0
      const fails = [], dupHits = [], landed = []
      const dirSet = new Set()
      for (const f of files) {
        const rel = f._relPath || f.name
        const parts = rel.split('/')
        if (parts.length > 1) {
          let acc = ''
          for (let i = 0; i < parts.length - 1; i++) { acc = acc ? acc + '/' + parts[i] : parts[i]; dirSet.add(base ? base + '/' + acc : acc) }
        }
      }
      await this.ensureDirs([...dirSet].sort((a, b) => a.split('/').length - b.split('/').length).map((p) => ({
        parent: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '', name: p.split('/').pop(),
      })), project)
      const limitBytes = await fetchUploadLimitBytes()
      for (const f of files) {
        /* §5.1：本批前面某个文件已判定版本过期（阻断层已弹）→ 剩余文件不再发请求。 */
        if (VERSION && VERSION.stale) break
        const rel = f._relPath || f.name
        const sub = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
        const name = rel.includes('/') ? rel.split('/').pop() : rel
        f._uploadName = name; f._uploadSub = sub
        bus.emit('upload:progress', { name, sub, status: 'uploading', index: nav.uploadDone, total: files.length })
        if (limitBytes > 0 && Number(f.size) > limitBytes) {
          const msg = '文件过大：' + formatSize(f.size) + '，上限 ' + formatSize(limitBytes)
          fails.push({ name, sub, error: msg }); this._failed.push({ file: f, base, project })
          bus.emit('upload:progress', { name, sub, status: 'fail', error: msg, index: nav.uploadDone, total: files.length })
          nav.uploadDone++; continue
        }
        const fullSub = base ? base + (sub ? '/' + sub : '') : sub
        let lastPct = -1, lastAt = 0
        const emitProgress = (loaded, total) => {
          if (!total) return
          const pct = Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)))
          const now = Date.now()
          if (pct === lastPct && now - lastAt < 500) return
          lastPct = pct; lastAt = now
          bus.emit('upload:progress', { name, sub, status: 'uploading', percent: pct, loaded, size: total, index: nav.uploadDone, total: files.length })
        }
        try {
          const j = f.size >= CHUNK_THRESHOLD
            ? await uploadChunked(f, project, fullSub, name, emitProgress)
            : await uploadSingle(f, project, fullSub, name)
          okCount++
          this._interruptedFiles.delete(fileUploadKey(project, fullSub, name, f))
          /* BUG-A4：后端 J2.create 命中查重只返回 { dedup:true }（无 duplicates/near 明细），
           * 旧代码读 j.duplicates/j.near 恒为空 → 提示永不显示。这里兼容两种口径：
           * 若后端给了明细就显示"与 X 相同"，否则按 dedup 标志给一条不点名-existing 的提示。 */
          const nDup = (j.duplicates || []).length, nNear = (j.near || []).length
          if (nDup || nNear) {
            const hit = (j.duplicates || [])[0] || (j.near || [])[0]
            dupHits.push({ name, rel, match: hit ? hit.path : '', exact: nDup > 0, near: nNear > 0 })
          } else if (j && j.dedup) {
            dupHits.push({ name, rel, match: '', exact: true, near: false })
          }
          bus.emit('upload:progress', { name, sub, status: 'ok', percent: 100, index: nav.uploadDone, total: files.length })
          const logicalPath = (base ? base + '/' : '') + rel
          landed.push({ project, path: logicalPath, name })
          bus.emit('file:uploaded', { project, path: logicalPath, name })
        } catch (e) {
          const err = e instanceof UploadError ? e : new UploadError('上传失败')
          /* §5.3 说明书口径：大文件失败后重新选择同一文件 → 自动跳过已传分片、从断点继续。
           * 只在「大文件 + 非终态」分支补这句提示（终态如超限/同名重选也没用；
           * 版本过期已由阻断刷新层接管，再叠文案反而干扰）。 */
          let msg = err.message || '上传失败'
          if (f.size >= CHUNK_THRESHOLD && err.retryable !== false && !err.stale) {
            msg += '（大文件失败后重新选择同一文件会自动跳过已传分片、从断点继续）'
          }
          /* BUG-A5：记录失败状态，批量重试时区分终态（400/409/404/413/401/403）与可重试态；
           * 终态重发同一坏请求永远失败，应提示用户重新选择/改名，而不是假装可重试。 */
          fails.push({ name, sub, error: msg, status: err.status, retryable: err.retryable })
          this._failed.push({ file: f, base, project, error: msg, status: err.status, retryable: err.retryable })
          if (f.size >= CHUNK_THRESHOLD && err.retryable !== false && !err.stale) {
            this._interruptedFiles.set(fileUploadKey(project, fullSub, name, f),
              { file: f, project, sub: fullSub, name, at: Date.now() })
          }
          bus.emit('upload:progress', { name, sub, status: 'fail', error: msg, terminal: !err.retryable, index: nav.uploadDone, total: files.length })
        }
        nav.uploadDone++
      }
      nav.uploading = false
      bus.emit('upload:done', { ok: okCount, total: files.length, fails })
      if (fails.length === 0) window.PrivHub.toast('已上传 ' + okCount + '/' + files.length + ' 个文件')
      else if (okCount > 0) window.PrivHub.toast('已上传 ' + okCount + '/' + files.length + ' 个，失败 ' + fails.length + ' 个', 'warn')
      else window.PrivHub.toast('上传失败 ' + fails.length + ' 个文件：' + (fails[0].error || '未知原因'), 'error')
      /* bp-fe §3.13.2 二：上传完成提示与详情侧栏同源给出落盘去向＋卷名＋物理路径＋物理名，
       * 不让用户面对「默认写入盘、热盘和老盘都找不到」的不可解释状态。 */
      if (landed.length) {
        const first = landed[0]
        try {
          const phys = await api('/privhub/api/g1/file-physical?project=' + encodeURIComponent(first.project)
            + '&path=' + encodeURIComponent(first.path))
          if (phys && phys.ok) {
            const msg = phys.aligned
              ? '这份文件' + (phys.destinationText || '已落盘') + '到「' + phys.volumeLabel + '」，物理名 ' + phys.physicalName
                + '，位置 ' + phys.physicalPath + '（点开详情侧栏可随时看到真实物理位置）'
              : '文件已上传，但' + (phys.hint || '物理位置待核对') + '；点击文件进详情侧栏查看'
            window.PrivHub.toast(msg, phys.aligned ? 'success' : 'warn')
            bus.emit('file:landed', phys)
          }
        } catch { /* 落点说明失败不阻断上传结果 */ }
      }
      if (dupHits.length) {
        const d = dupHits[0]
        const tail = dupHits.length > 1 ? '（等 ' + dupHits.length + ' 个文件）' : ''
        window.PrivHub.toast((d.exact ? '内容重复：' : '内容高度相似：') + d.name
          + (d.match ? ' 与已有 ' + d.match + (d.exact ? ' 内容相同' : ' 相似') : ' 与项目内已有文件内容相同')
          + tail + '，两份都保留了，可自行删除其一', 'warn')
      }
      await nav.openDir(project, base)
      this._dirTarget = null
    },
    retryFailed() {
      const all = (this._failed || []).slice()
      /* BUG-A5：终态错误（参数错误/同名冲突/会话失效/超限/无权限）重发同一请求必然再失败，
       * 只把可重试项重新排队；终态项提示用户改名或重新选择文件。 */
      const terminal = all.filter((it) => it.retryable === false)
      const failed = all.filter((it) => it.retryable !== false)
      if (!failed.length) {
        window.PrivHub.toast(terminal.length
          ? '失败项需重新选择文件或改名后再上传（参数/同名/超限类错误无法直接重试）'
          : '没有可重试的文件（刷新页面后需重新选择）', 'warn')
        bus.emit('upload:request')
        return
      }
      const groups = new Map()
      for (const it of failed) {
        const key = it.project + '\u0000' + it.base
        if (!groups.has(key)) groups.set(key, { project: it.project, base: it.base, files: [] })
        groups.get(key).files.push(it.file)
      }
      this._failed = terminal
      void (async () => { for (const g of groups.values()) await this.uploadAll(g.files, g.base, g.project) })()
    },
    /** P2-01 手动「续传」按钮：恢复本标签页「已中断/部分失败」的分片会话；
     *  24h 过期或标签页已关闭（无本标签页 File 句柄）不可用并提示「从头上传」。 */
    async resumeInterrupted() {
      const map = this._interruptedFiles || new Map()
      const now = Date.now()
      const live = [...map.entries()].filter(([, rec]) => now - rec.at <= 24 * 3600 * 1000)
      if (!live.length) {
        window.PrivHub.toast('没有可续传的分片会话（会话过期或标签页已关闭，请从头上传）', 'warn')
        return
      }
      for (const [key, rec] of live) {
        map.delete(key)
        try { await uploadChunked(rec.file, rec.project, rec.sub, rec.name, () => {}) }
        catch (e) { forgetChunkSession(key); window.PrivHub.toast('续传失败：' + (e && e.message ? e.message : e) + '，请从头上传', 'warn') }
      }
    },
  },
  async mounted() {
    this._onDragOver = (e) => { e.preventDefault() }
    this._onDrop = async (e) => {
      e.preventDefault()
      if (!nav.project) return
      this._dirTarget = null
      const files = await this.collectEntries(e.dataTransfer)
      await this.handleFiles(files)
    }
    document.addEventListener('dragover', this._onDragOver)
    document.addEventListener('drop', this._onDrop)
    this._offReq = bus.on('upload:request', (payload) => {
      this._dirTarget = payload && payload.path !== undefined && payload.path !== null ? String(payload.path) : null
      this.$refs.fileInput && this.$refs.fileInput.click()
    })
    this._offReqDir = bus.on('upload:request-dir', (payload) => {
      this._dirTarget = payload && payload.path !== undefined && payload.path !== null ? String(payload.path) : null
      this.$refs.dirInput && this.$refs.dirInput.click()
    })
    this._offRetry = bus.on('upload:retry-failed', () => { this.retryFailed() })
    this._offResume = bus.on('upload:resume-session', () => { this.resumeInterrupted() })
    this._offRetryMerge = bus.on('upload:retry-merge', async () => {
      for (const s of listChunkSessions()) {
        if (Date.now() - s.at > 24 * 3600 * 1000) continue
        const r = await api('/privhub/api/g1/chunk-retry-merge', { method: 'POST', body: JSON.stringify({ id: s.sessionId }) })
        if (r && r.ok) {
          forgetChunkSession(s.key)
          window.PrivHub.toast('重试合并成功：' + s.name, 'ok')
        } else if (r && r.error && !r.error.includes('不是「合并失败」')) {
          window.PrivHub.toast('重试合并失败：' + r.error, 'warn')
        }
      }
    })
  },
  beforeUnmount() {
    document.removeEventListener('dragover', this._onDragOver)
    document.removeEventListener('drop', this._onDrop)
    if (this._offReq) this._offReq()
    if (this._offReqDir) this._offReqDir()
    if (this._offRetry) this._offRetry()
    if (this._offResume) this._offResume()
    if (this._offRetryMerge) this._offRetryMerge()
  },
  template: `
    <div style="display:none">
      <input ref="fileInput" type="file" multiple @change="e => { handleFiles(e.target.files); e.target.value = '' }" />
      <input ref="dirInput" type="file" webkitdirectory multiple @change="e => { handleDirFiles(e.target.files); e.target.value = '' }" />
    </div>
  `,
}

/* ============ G1 上传队列（upload-queue slot）——原 files-upload-queue 前端并入 ============ */
const G1UploadQueue = {
  name: 'g1-upload-queue',
  data() { return { open: false, items: [] } },
  computed: {
    failedCount() { return this.items.filter((x) => x.status === 'fail').length },
    /* 读响应式 chunkSessionState.version 建立依赖：sessionStorage 变更即时触发重算。 */
    canResume() { void chunkSessionState.version; return listChunkSessions().some((s) => Date.now() - s.at <= 24 * 3600 * 1000) },
    terminalCount() { return this.items.filter((x) => x.status === 'fail' && x.terminal).length },
    overallPercent() {
      const known = this.items.filter((x) => Number(x.size) > 0)
      if (!known.length) return null
      const total = known.reduce((a, x) => a + Number(x.size), 0)
      const done = known.reduce((a, x) => a + (x.status === 'ok' ? Number(x.size) : Number(x.loaded) || 0), 0)
      return Math.max(0, Math.min(100, Math.round((done / total) * 100)))
    },
  },
  methods: {
    upsert(item) {
      const i = this.items.findIndex((x) => x.name === item.name && x.sub === item.sub)
      if (i >= 0) this.items.splice(i, 1, { ...this.items[i], ...item })
      else this.items.push(item)
    },
    retryAll() {
      this._retrying = true
      /* 终态失败项不进入重试态：它们不会被重发，保持 fail 并显示"需重新选择"提示。 */
      this.items = this.items.map((x) => x.status === 'fail' && !x.terminal ? { ...x, status: 'uploading', error: '', percent: 0, loaded: 0 } : x)
      bus.emit('upload:retry-failed')
      clearTimeout(this._retryTimer)
      this._retryTimer = setTimeout(() => {
        if (!this._retrying) return
        this._retrying = false
        this.items = this.items.map((x) => x.status === 'uploading' ? { ...x, status: 'fail', error: x.error || '重试未开始（可能已取消选择）' } : x)
      }, 60000)
    },
    resume() { bus.emit('upload:resume-session') },
    retryMerge() { bus.emit('upload:retry-merge') },
    clearDone() {
      this.items = this.items.filter((x) => x.status === 'uploading' || x.status === 'fail')
      if (this.items.length === 0) this.open = false
    },
  },
  mounted() {
    this._offP = bus.on('upload:progress', (p) => {
      this.open = true; this._retrying = false
      clearTimeout(this._retryTimer); this.upsert(p)
    })
    this._offD = bus.on('upload:done', () => {
      this._retrying = false; clearTimeout(this._retryTimer)
      clearTimeout(this._clearTimer)
      this._clearTimer = setTimeout(() => { this.clearDone() }, 30000)
    })
  },
  beforeUnmount() {
    if (this._offP) this._offP()
    if (this._offD) this._offD()
    clearTimeout(this._clearTimer); clearTimeout(this._retryTimer)
  },
  template: `
    <div v-if="open" style="position:fixed;right:14px;bottom:14px;z-index:var(--z-drawer,1200);width:360px;background:var(--panel2);border:1px solid var(--line);border-radius:12px;box-shadow:0 14px 40px rgba(0,0,0,.2);overflow:hidden">
      <div style="display:flex;align-items:center;padding:10px 14px;border-bottom:1px solid var(--line);font-size:13px;font-weight:600">
        <span>📥 上传队列</span>
        <span v-if="overallPercent !== null" style="margin-left:8px;font-size:11px;font-weight:400;color:var(--muted)">{{ overallPercent }}%</span>
        <span class="spacer"></span>
        <span style="font-size:11px;color:var(--muted);cursor:pointer" @click="open = false">收起</span>
      </div>
      <div style="max-height:280px;overflow:auto;padding:6px 10px">
        <div v-for="it in items" :key="it.sub + '/' + it.name" style="padding:6px 4px;font-size:12.5px;border-bottom:1px dashed var(--line)">
          <div style="display:flex;align-items:center;gap:8px">
            <span>{{ it.status === 'ok' ? '✅' : it.status === 'fail' ? '❌' : '⏳' }}</span>
            <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" :title="it.sub ? it.sub + '/' + it.name : it.name">{{ it.sub ? it.sub + '/' : '' }}{{ it.name }}</span>
            <span v-if="it.status === 'uploading' && it.percent !== undefined" style="color:var(--muted);font-size:11px">{{ it.percent }}%</span>
            <span v-if="it.status === 'fail'" style="color:var(--danger);font-size:11px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" :title="it.error || '失败'">{{ it.error || '失败' }}</span>
          </div>
          <div v-if="it.status === 'uploading' && it.percent !== undefined" style="margin-top:4px;height:3px;background:var(--line);border-radius:2px;overflow:hidden">
            <div :style="{ width: it.percent + '%', height: '100%', background: 'var(--accent, #4c8dff)', transition: 'width .2s' }"></div>
          </div>
          <div v-if="it.status === 'uploading' && it.error" style="margin-top:3px;font-size:11px;color:var(--warn)">{{ it.error }}</div>
        </div>
        <div v-if="items.length === 0" style="font-size:12px;color:var(--muted);text-align:center;padding:14px">队列为空</div>
      </div>
      <div v-if="failedCount > 0 || canResume" style="padding:8px 12px;border-top:1px solid var(--line);display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <button v-if="failedCount > 0" class="small-btn" @click="retryAll">↻ 重试失败项（{{ failedCount - terminalCount }}）</button>
        <button v-if="canResume" class="small-btn" @click="resume">⏭ 续传（已中断/部分失败会话）</button>
        <button v-if="canResume" class="small-btn" @click="retryMerge">🔧 重试合并</button>
        <span v-if="terminalCount" style="font-size:11px;color:var(--warn)">{{ terminalCount }} 项需重新选择/改名（参数/同名/超限类无法直接重试）</span>
        <span v-else style="font-size:11px;color:var(--muted)">自动续传=同标签页重选同文件跳过已传分片；手动续传=恢复未完会话</span>
      </div>
    </div>
  `,
}

export { G1UploadController, G1UploadQueue }
