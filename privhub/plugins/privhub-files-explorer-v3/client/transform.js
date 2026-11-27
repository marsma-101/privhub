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
 * 依赖：只从同目录 deps.js 取桥（零跨插件 import）。
 *
 * @module privhub-files-explorer-v3/client/transform
 */

import { api, bus } from './deps.js'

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
      /* 202 受理：换形态由 G7 异步执行，不在这里假装已完成。 */
      window.PrivHub.toast('「' + name + '」的' + label + '已提交，进度见状态看板', 'warn')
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
  },
  template: `<div style="display:none"></div>`,
}

export { G1Transform, requestTransform }
