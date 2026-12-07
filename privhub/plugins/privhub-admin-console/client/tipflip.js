/**
 * tipflip — ⓘ 悬停气泡的边缘翻转（2026-12-05 UI 第二批，验收缺陷 D1/D2）。
 *
 * 第一批的 .ad-tip 固定「向上弹出 + 水平居中」：触发器贴着视口顶边时气泡被裁掉
 * （D1），贴着右缘时右半截出屏（D2）。CSS 本身不知道触发器在视口的哪个位置，
 * 所以由这里在**打开前量一次**触发器矩形，把结论写到宿主元素的
 * data-tip-y / data-tip-x 上，再由 styles.js 里对应的选择器完成翻转：
 *
 *   data-tip-y="down"         上方空间不足 → 改为向下弹（箭头翻到气泡上沿）
 *   data-tip-x="right"/"left" 贴右/左缘 → 气泡改右/左对齐（不再居中溢出）
 *
 * 设计纪律：
 *   · 零依赖、约 40 行 —— 只保留 floating-ui 那套「先量可用空间再定方向」的
 *     最小骨架，不引入定位库；
 *   · 判定是纯函数（tipPlacement），可被静态测试直接断言，不依赖真实布局；
 *   · 只在 mouseover / focusin 时算一次（气泡尺寸固定，页面滚动时随触发器走）。
 *
 * @module privhub-admin-console/client/tipflip
 */

/** 气泡与触发器之间的间距（与 CSS 的 `calc(100% + 8px)` 保持一致）。 */
const GAP = 8

/**
 * 纯函数：根据触发器矩形与视口尺寸决定气泡该朝哪边。
 * @param {{top:number,bottom:number,left:number,width:number}} rect 触发器视口矩形
 * @param {number} tipW 气泡宽度（px）
 * @param {number} tipH 气泡高度（px）
 * @param {number} vw 视口宽
 * @param {number} vh 视口高
 * @returns {{y:'up'|'down', x:''|'right'|'left'}}
 */
export function tipPlacement(rect, tipW, tipH, vw, vh) {
  const r = rect || { top: 0, bottom: 0, left: 0, width: 0 }
  /* 竖直：默认向上。上方放不下「气泡高 + 间距」，且下方比上方更宽裕 → 向下。
   * 下方也更窄时仍向上（宁可贴顶裁一点，也不把气泡推到完全看不见的位置）。 */
  const spaceAbove = Number(r.top) || 0
  const spaceBelow = (Number(vh) || 0) - (Number(r.bottom) || 0)
  const y = (spaceAbove < (Number(tipH) || 0) + GAP && spaceBelow > spaceAbove) ? 'down' : 'up'

  /* 水平：默认居中。气泡中心 ± 半宽越界 → 贴边对齐。右缘优先判，
   * 因为右对齐时左边界只会更靠内，不会再撞左缘。 */
  const cx = (Number(r.left) || 0) + (Number(r.width) || 0) / 2
  const half = (Number(tipW) || 246) / 2
  let x = ''
  if (cx + half > (Number(vw) || 0) - GAP) x = 'right'
  else if (cx - half < GAP) x = 'left'
  return { y, x }
}

/**
 * 量一次宿主（.ad-info / .ph-info）与它的气泡，写 data-tip-*。
 * @param {HTMLElement} host
 * @param {{innerWidth:number,innerHeight:number,getComputedStyle?:Function}} [vp] 视口（测试可注入）
 */
export function placeTip(host, vp) {
  if (!host || typeof host.querySelector !== 'function' || typeof host.getBoundingClientRect !== 'function') return
  const tip = host.querySelector('.ad-tip') || host.querySelector('.ph-tip')
  if (!tip) return
  const view = vp || (typeof window !== 'undefined' ? window : null)
  if (!view) return
  const rect = host.getBoundingClientRect()
  const vw = view.innerWidth || 0
  const vh = view.innerHeight || 0
  const { y, x } = tipPlacement(rect, tip.offsetWidth || 246, tip.offsetHeight || 0, vw, vh)
  if (host.dataset) {
    host.dataset.tipY = y
    if (x) host.dataset.tipX = x
    else delete host.dataset.tipX
  }
}

/**
 * 绑定一次文档级委托（mouseover / focusin）。返回解绑函数。
 * 用事件委托而不是逐实例绑定：面板里的 ⓘ 是 v-for 动态生成的，
 * 逐个绑会在重渲染后失效，委托则永远跟着 DOM 走。
 */
export function bindTipFlip() {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => {}
  }
  const onOver = (e) => {
    const t = e && e.target
    if (!t || typeof t.closest !== 'function') return
    const host = t.closest('.ad-info')
    if (host) placeTip(host)
  }
  document.addEventListener('mouseover', onOver)
  document.addEventListener('focusin', onOver)
  return () => {
    document.removeEventListener('mouseover', onOver)
    document.removeEventListener('focusin', onOver)
  }
}
