/**
 * privhub-core 公共件下沉的稳定 API 面（J3 core 拆分 · 批次2）
 *
 * 背景（派工单-批次2-J3 改造要求③）：
 *   privhub-core 是全仓地基，被 40+ 插件以相对 import 引用。改造要求「消除 core
 *   被全仓相对 import 的状态」，同时又明确「不改其他插件文件（其他插件的改造归
 *   各自批次）」。这两条在同一批次里看似矛盾，落地方式是：
 *     · 本文件把 core 内剩余公共件（file-exts / json-store / events / http-range）
 *       收敛成【一处稳定 API 面】，并在此文件头固定契约；
 *     · 各插件现有 `../../privhub-core/src/<具体文件>` 的 import 路径【保持有效】
 *       （原文件不删、不改导出），零调用点破坏；
 *     · 后续批次把调用方逐个切到本文件（或最终切到独立的公共包）时，只需改 import
 *       来源、不改任何函数签名——这就是「稳定 API」的含义。
 *
 * 契约稳定性承诺：
 *   本文件 re-export 的四个模块的所有导出，签名与取值与 core 内实现逐字一致；
 *   任何改动先改实现文件、再同步 re-export（re-export 不做包装、不做适配）。
 *
 * @module privhub-core/public-api
 */

/* 扩展名一处定义（全仓 7 份手写清单收敛的权威源） */
export * from './file-exts'

/* 系统 JSON 数据文件统一读取入口（损坏隔离存证 + 抛错，不静默当空） */
export * from './json-store'

/* 全项目自定义事件契约（cordis Events 模块增强 + 载荷类型） */
export * from './events'

/* 单区间 RFC 7233 Range 解析（音视频预览） */
export * from './http-range'
