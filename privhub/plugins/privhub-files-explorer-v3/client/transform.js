/**
 * transform —— G1 加解密入口挂点（P0-3，路由到 G7 就地换形态）。
 *
 * 右键菜单「加密/解密」项经本模块走 G1 后端
 * POST /privhub/api/g1/transform（I1 → I2(edit) → I4 → I5 g7:transform-request → G7）。
 * G1 后端发事件调 G7（privhub-storeops 已订阅，走六原子链就地换形态），回 202 受理；
 * 换形态异步执行，进度见 G13 状态看板 / move-status。
 *
 * 这里做成独立 slot（transform slot，不可见）是为了把「菜单项 → 后端挂点」
 * 这段编排从 panel.js 里解耦：panel 只 emit `g1:transform`，本模块负责发请求 +
 * 成功后的刷新/提示。
 *
 * ## 完成闭环（ARCH-20261204-02 §2.3 / 蓝图 A17）
 *
 * 202 受理之后**不能假装已完成**，但普通成员也没有状态看板入口。所以受理后：
 *   ① `bus.emit('g1:transform:pending', { id, name, mode })` → 文件列表挂「处理中」角标；
 *   ② 启动**单文件确认轮询**：每 5 秒查 `/privhub/api/g1/file-state`，看该条目的
 *      `encrypted` 是否翻转到目标形态；
 *   ③ 命中 → toast「加密/解密已完成」+ 刷新列表 + 摘角标 + 停轮询；
 *      超时（10 分钟）→ toast「处理仍在后台进行，请稍后确认文件状态」并摘角标。
 *
 * 轮询走全局 `api()`（总则 2）：401 时骨架自动登出，这里再以 `AUTH.user` 为空
 * 作为停轮询的终态条件，绝不在登出后继续打请求。
 *
 * 依赖：只从同目录 deps.js 取桥（零跨插件 import）。
 *
 * @module privhub-files-explorer-v3/client/transform
 */

import { api, bus, AUTH } from './deps.js'

/** 轮询间隔与超时上限（§2.3：5 秒间隔 / 10 分钟上限）。 */
const POLL_MS = 5000
const POLL_TIMEOUT_MS = 10 * 60 * 1000

/** 当前标签页在跑的确认轮询：id → timer（避免重复受理同一文件时叠多个轮询）。 */
const pollers = new Map()

/** 摘角标 + 停轮询（完成/超时/登出三条退场路径共用）。 */
function settle(id) {
  const t = pollers.get(id)
  if (t) { clearInterval(t); pollers.delete(id) }
  bus.emit('g1:transform:done', { id })
}

/**
 * 单文件确认轮询（§2.3）。
 *
 * @param {string} id      索引稳定 id
 * @param {string} project 所属项目
 * @param {'encrypt'|'decrypt'} mode 目标形态
 * @param {string} name    展示名（toast 用）
 */
function startConfirmPolling(id, project, mode, name) {
  if (pollers.has(id)) return
  const startedAt = Date.now()
  const label = mode === 'encrypt' ? '加密' : '解密'
  const wantEncrypted = mode === 'encrypt'
  const timer = setInterval(async () => {
    /* 终态 ①：会话没了（api() 的 401 路径已触发登出）→ 停轮询，不再打请求。 */
    if (!AUTH.user) { settle(id); return }
    /* 终态 ②：超过 10 分钟上限 → 保留 ARCH-20261204-01 §2 的短期兜底文案口径。 */
    if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
      settle(id)
      window.PrivHub.toast('「' + name + '」处理仍在后台进行，请稍后确认文件状态', 'warn')
      return
    }
    let r
    try {
      r = await api('/privhub/api/g1/file-state?id=' + encodeURIComponent(id)
        + '&project=' + encodeURIComponent(project))
    } catch {
      return /* 网络抖动：下一轮再试，不改变状态 */
    }
    if (!r || r.ok !== true) {
      /* 404（文件被删/索引重建）与 503（索引未就绪）都不该无限轮询：
       * 前者是终态，后者重试一次也大概率没好 —— 一并摘角标交给用户手动确认。 */
      if (r && (r.ok === false)) { settle(id) }
      return
    }
    if (r.encrypted === wantEncrypted) {
      settle(id)
      window.PrivHub.toast('「' + name + '」' + label + '已完成', 'success')
      bus.emit('g1:transform:settled', { id, project, mode, name })
    }
  }, POLL_MS)
  pollers.set(id, timer)
}

/** 发加解密请求：mode=encrypt|decrypt，entry 带 name / id。 */
async function requestTransform(entry, project, path, mode) {
  const name = entry && entry.name ? entry.name : ''
  const label = mode === 'encrypt' ? '加密' : '解密'
  if (!name) { window.PrivHub.toast('无法' + label + '：缺少文件信息', 'error'); return }
  try {
    const r = await api('/privhub/api/g1/transform', {
      method: 'POST',
      body: JSON.stringify({
        id: entry.id || '', project, path, mode,
      }),
    })
    if (r.ok) {
      /* 202 受理：换形态由 G7 异步执行。挂角标 + 起确认轮询，让触发者看得到完成。 */
      window.PrivHub.toast('「' + name + '」的' + label + '已提交，处理中', 'warn')
      if (entry.id) {
        bus.emit('g1:transform:pending', { id: entry.id, name, mode })
        startConfirmPolling(entry.id, project, mode, name)
      }
      bus.emit('files:refresh', {})
      return
    }
    window.PrivHub.toast(label + '失败：' + (r.error || '未知错误'), 'error')
  } catch {
    window.PrivHub.toast(label + '请求失败', 'error')
  }
}

const G1Transform = {
  name: 'g1-transform',
  data() { return {} },
  methods: {
    onTransform(p) {
      if (!p || !p.entry) return
      void requestTransform(p.entry, p.project, p.path, p.mode)
    },
  },
  mounted() {
    this._off = bus.on('g1:transform', (p) => { this.onTransform(p) })
  },
  beforeUnmount() {
    if (this._off) this._off()
    /* 组件退场 = 本标签页不再展示角标，轮询没有意义，全部停掉。 */
    for (const t of pollers.values()) clearInterval(t)
    pollers.clear()
  },
  template: `<div style="display:none"></div>`,
}

export { G1Transform, requestTransform }
