/**
 * deps — 对外部桥的依赖收敛点。
 *
 * 全插件只在这里解构 window.PrivHub / window.Vue，其余模块一律从本模块 import。
 * 好处：桥的键增删只需改这一处；也让「谁依赖骨架」一眼可见。
 *
 * @module privhub-files-explorer-v3/client/deps
 */

/* 2026-11-27 修：g1upload.js（G1 上传并入）从本模块 import VERSION 做版本过期提示，
 * 但这里漏导出，导致浏览器 import 整个 explorer-v3 抛
 * "does not provide an export named 'VERSION'" → 文件浏览 V3 加载失败。
 * 骨架在 window.PrivHub.VERSION 上提供了它（frontend/index.html）。 */
const { api, nav, bus, AUTH, fileIcon, previewImageUrl, previewPdfUrl, VERSION } = window.PrivHub
const { reactive } = window.Vue

export { api, nav, bus, AUTH, fileIcon, previewImageUrl, previewPdfUrl, VERSION, reactive }
