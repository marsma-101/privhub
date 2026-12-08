/**
 * styles — 管理控制台的全部样式（import 即注入）。
 *
 * 全部类名带 `ad-` 前缀，且样式作用域限定在 `.admin-root` 之内，
 * 不会影响骨架与其它插件的界面；卸载本插件时样式一并消失。
 *
 * 变量统一用 `--admin-*` 前缀（需求里的视觉规范），值映射到主题变量，
 * 因此暗色模式自动跟随，无需第二套配色。
 *
 * @module privhub-admin-console/client/styles
 */

const CSS = `
/* ============ 变量（管理后台专用；值映射主题变量，暗色自动跟随） ============ */
.admin-root {
  --admin-sidebar-w: 240px;
  --admin-sidebar-collapsed-w: 64px;
  --admin-topbar-h: 56px;
  --admin-bg: var(--bg, #f7f8fa);
  --admin-card-bg: var(--panel2, #fff);
  --admin-border: var(--line, #e5e7eb);
  --admin-text: var(--text, #111827);
  --admin-text-muted: var(--muted, #6b7280);
  --admin-primary: var(--accent, #4a7bd6);
  --admin-danger: var(--danger, #dc2626);
  --admin-warn: var(--warn, #c07a2b);
  /* 2026-12-05 UI 第二批：补齐语义色的「成功」与三档淡底。
   * 迁前 .ad-chip.on / .ad-toast.is-success 写死 #3f9d63（浅色主题下尚可，
   * 深色主题不跟随）；警告/危险的淡底则是手写 rgba(…)，切主题不同相。
   * 统一走骨架令牌，回退值保证控制台在骨架未升级时仍能独立渲染。 */
  --admin-ok: var(--ok, #1f6b45);
  --admin-ok-soft: var(--ok-soft, rgba(63, 157, 99, .14));
  --admin-danger-soft: var(--danger-soft, rgba(208, 90, 90, .07));
  --admin-warn-soft: var(--warn-soft, rgba(192, 122, 43, .10));
  /* FE-03 P3-1：半径与间距直接引用骨架刻度（值不变，只是不再各写一份）。
   * 颜色那 7 条 「var(变量, 原值)」 的映射是对的，保留 —— 回退值让本插件
   * 在骨架尚未升级时仍能独立渲染。 */
  --admin-radius: var(--r-3, 8px);
  --admin-gap: var(--sp-4, 16px);
  --admin-row-h: 40px;
  /* FE-03 P0-2：本控制台自己的「强调淡底」改为跟随骨架令牌（带原值回退，
   * 保证控制台在骨架未升级时仍能独立渲染）。迁前是写死的 rgb(90,130,200)，
   * 那个蓝既不是浅色也不是深色主题的 accent。 */
  --admin-primary-soft: var(--accent-soft, rgba(90, 130, 200, .14));
  --admin-shadow: var(--sh-1, 0 1px 2px rgba(0, 0, 0, .06), 0 2px 8px rgba(0, 0, 0, .04));

  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  font-size: 13px;
  color: var(--admin-text);
  background: var(--admin-bg);
}

/* ============ 顶部栏 ============ */
.ad-topbar {
  flex: 0 0 var(--admin-topbar-h);
  height: var(--admin-topbar-h);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
  background: var(--admin-card-bg);
  border-bottom: 1px solid var(--admin-border);
}
.ad-drawer-btn { display: none; }
.ad-iconbtn {
  flex: 0 0 auto;
  width: 28px; height: 28px;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--admin-border); border-radius: 6px;
  background: transparent; color: var(--admin-text-muted);
  font-size: 13px; cursor: pointer;
}
.ad-iconbtn:hover { color: var(--admin-primary); border-color: var(--admin-primary); }

/* 面包屑 = 位置 + 页标题（末级加粗放大，替代被删掉的页标题横带） */
.ad-crumb { display: flex; align-items: center; gap: 6px; font-size: 13px; min-width: 0; }
.ad-crumb-item { color: var(--admin-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
.ad-crumb-item.linkable { cursor: pointer; }
.ad-crumb-item.linkable:hover { color: var(--admin-primary); text-decoration: underline; }
.ad-crumb-item.on { color: var(--admin-text); font-weight: 600; font-size: 15px; }
.ad-crumb-sep { color: var(--admin-border); }

/* 全局搜索（2026-11-17 做成真的：页面直达 + 用户/项目实体，键盘可达） */
.ad-search {
  position: relative;
  flex: 1 1 auto; max-width: 420px; margin: 0 auto;
  display: flex; align-items: center; gap: 6px;
  padding: 0 10px; height: 32px;
  background: var(--admin-bg);
  border: 1px solid var(--admin-border); border-radius: 16px;
}
.ad-search:focus-within { border-color: var(--admin-primary); }
/* G16 第一期搜索降级：置灰提示「仅按名本地筛选」（G17 恢复全局搜索时删这两条即可）。 */
.ad-search { opacity: .82; }
.ad-search:focus-within { opacity: 1; }
.ad-search-icon { font-size: 12px; opacity: .7; }
.ad-search-input {
  flex: 1; min-width: 0; border: none; outline: none; background: transparent;
  color: var(--admin-text); font-size: 13px;
}
/* 搜索下拉：绝对定位浮在内容之上，不占布局高度 */
.ad-search-pop {
  position: absolute; top: calc(100% + 6px); left: 0; right: 0;
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border); border-radius: 10px;
  box-shadow: 0 12px 32px rgba(0,0,0,.18);
  max-height: 380px; overflow-y: auto; z-index: 80;
  padding: 6px;
}
.ad-search-group-title {
  font-size: 11px; color: var(--admin-text-muted);
  padding: 6px 10px 3px; letter-spacing: .04em;
}
.ad-search-item {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 10px; border-radius: 7px; cursor: pointer;
  font-size: 13px; color: var(--admin-text);
}
.ad-search-item.on { background: var(--admin-primary-soft); color: var(--admin-primary); }
.ad-search-item.pending { opacity: .6; }
.ad-search-item-icon { flex: 0 0 18px; text-align: center; font-size: 13px; }
.ad-search-item-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ad-search-item-sub { font-size: 11px; color: var(--admin-text-muted); white-space: nowrap; }
.ad-search-hint {
  font-size: 11px; color: var(--admin-text-muted);
  padding: 6px 10px 2px; border-top: 1px solid var(--admin-border); margin-top: 4px;
}
.ad-search-empty { padding: 14px 10px; font-size: 12.5px; color: var(--admin-text-muted); text-align: center; }
.ad-topbar-right { margin-left: auto; display: flex; align-items: center; gap: 8px; }
/* 帮助按钮：圆形 ?，低调但随时可点（新手引导的常驻入口） */
.ad-help-btn { border-radius: 50%; font-weight: 700; font-size: 13px; }
.ad-back-btn { white-space: nowrap; }

/* ============ 主体：侧栏 + 内容 ============ */
.ad-body { flex: 1; min-height: 0; display: flex; position: relative; }

.ad-side {
  position: relative;
  flex: 0 0 var(--admin-sidebar-w);
  width: var(--admin-sidebar-w);
  display: flex; flex-direction: column;
  background: var(--admin-card-bg);
  border-right: 1px solid var(--admin-border);
  overflow: hidden;
  transition: width .16s ease, flex-basis .16s ease;
}
.admin-root.side-collapsed .ad-side {
  flex-basis: var(--admin-sidebar-collapsed-w);
  width: var(--admin-sidebar-collapsed-w);
}
/* 窄屏抽屉的关闭按钮：平时隐藏，<1024px 抽屉态显示在右上角 */
.ad-side-close { display: none; position: absolute; top: 8px; right: 8px; z-index: 2; }
.ad-side-body { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 8px 12px; }

.ad-group { margin-bottom: 10px; }
.ad-group-title {
  display: flex; align-items: center; gap: 7px;
  padding: 6px 8px 4px;
  font-size: 11px; letter-spacing: .06em;
  color: var(--admin-text-muted); white-space: nowrap;
}
.ad-group-text { overflow: hidden; }
.admin-root.side-collapsed .ad-group-text { display: none; }

.ad-nav-item {
  display: flex; align-items: center; gap: 9px;
  height: 34px; padding: 0 8px; margin-bottom: 2px;
  border-radius: 6px; cursor: pointer;
  border-left: 3px solid transparent;
  color: var(--admin-text); white-space: nowrap;
  transition: background .12s, color .12s;
}
.ad-nav-item:hover { background: var(--admin-bg); }
.ad-nav-item.on {
  background: var(--admin-primary-soft);
  border-left-color: var(--admin-primary);
  color: var(--admin-primary); font-weight: 600;
}
.ad-nav-item.pending { color: var(--admin-text-muted); }
.ad-nav-icon { flex: 0 0 18px; text-align: center; font-size: 13px; }
.ad-nav-text { flex: 1; overflow: hidden; text-overflow: ellipsis; font-size: 13px; }
.ad-nav-pending {
  font-size: 10px; padding: 1px 5px; border-radius: 8px;
  background: rgba(128, 128, 128, .14); color: var(--admin-text-muted);
}
/* G16 槽位裁剪：废弃入口标记（置灰 + 「已废弃」角标，仍可点进兼容旧链接）。 */
.ad-nav-item.deprecated { opacity: .62; }
.ad-nav-deprecated {
  font-size: 10px; padding: 1px 5px; border-radius: 8px;
  background: rgba(128, 128, 128, .12); color: var(--admin-text-muted);
}
/* 组内低频项（默认收起）：比主项略轻，展开后仍与主项同族的对齐方式。 */
.ad-nav-more-item { opacity: .92; }
/* 「+ 更多 N 项 / − 收起」：低调的文字按钮，不抢主项注意力 */
.ad-nav-more {
  display: block; width: 100%; text-align: left;
  padding: 4px 14px 4px 34px; margin: 1px 0 2px;
  font-size: 11.5px; color: var(--admin-text-muted);
  background: none; border: none; cursor: pointer; border-radius: 6px;
  transition: color .14s, background .14s;
}
.ad-nav-more:hover { color: var(--admin-primary); background: rgba(128,128,128,.06); }
.admin-root.side-collapsed .ad-nav-more { display: none; }
.admin-root.side-collapsed .ad-nav-text,
.admin-root.side-collapsed .ad-nav-pending,
.admin-root.side-collapsed .ad-nav-deprecated { display: none; }
.admin-root.side-collapsed .ad-nav-item { justify-content: center; padding: 0; }

.ad-drawer-mask { display: none; }

/* ============ 内容区 ============ */
.ad-content { flex: 1; min-width: 0; min-height: 0; overflow: auto; }
.ad-content-inner {
  max-width: 1440px;
  min-height: 100%;
  padding: var(--admin-gap);
  display: flex; flex-direction: column; gap: 12px;
}
.ad-sh { display: flex; flex-direction: column; gap: 10px; }
.ad-sh-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ad-sh-title { font-size: 15px; font-weight: 600; }
.ad-sh-meta { font-size: 12px; color: var(--admin-text-muted); }
.ad-sh-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.ad-detail-toggle { display: none; }

.ad-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--admin-border); }
.ad-tab {
  padding: 7px 14px; font-size: 13px; cursor: pointer;
  color: var(--admin-text-muted); border-bottom: 2px solid transparent;
}
.ad-tab:hover { color: var(--admin-text); }
.ad-tab.on { color: var(--admin-primary); border-bottom-color: var(--admin-primary); }
.ad-tab-badge {
  margin-left: 5px; font-size: 11px; padding: 0 6px; border-radius: 9px;
  background: var(--admin-primary-soft); color: var(--admin-primary);
}

/* 视图容器：白卡片承载既有管理界面 */
.ad-view {
  flex: 1; min-height: 0;
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border);
  border-radius: var(--admin-radius);
  box-shadow: var(--admin-shadow);
  overflow: auto;
  display: flex; flex-direction: column;
}
/* 既有管理面板（用户管理/权限/审计/标签/模板/回收站/设置/智能体接入）自带
 * 页面级外壳与「关闭」按钮 —— 在外壳里导航由侧栏负责，这些按钮没有意义，
 * 这里统一隐藏；面板内部结构与业务逻辑原封不动。 */
.ad-view .view-inner > .modal-foot { display: none; }
.ad-view .view-page { height: auto; }
.ad-view .view-inner { width: 100%; max-width: none; height: auto; }
.ad-view input, .ad-view select, .ad-view textarea { font-family: inherit; }

.ad-panel { padding: 14px 16px 18px; display: flex; flex-direction: column; gap: 12px; min-height: 0; }

/* 页面级一句通俗说明（2026-12-08 UI 重排 v1 第 5 点）。
 * 放在 .ad-view 顶部、页面内容之前：先解释「这一页是干什么的」，再给操作。
 * 浅色底 + 左侧主色条，与 ad-hint-block 区分开（后者是页内提示，可带操作）。 */
.ad-page-hint {
  flex: 0 0 auto;
  margin: 12px 16px 0;
  padding: 9px 12px;
  font-size: 12.5px; line-height: 1.7;
  color: var(--admin-text-muted, var(--muted));
  background: var(--admin-bg, var(--bg));
  border: 1px solid var(--admin-border, var(--line));
  border-left: 3px solid var(--admin-primary, var(--accent));
  border-radius: var(--admin-radius, 8px);
}

/* 既有视图（回收站等）自带「整页三段式」外壳：在外壳内容区里改为占满卡片。
 * 只调整容器高度与内边距，不动它们内部任何业务结构与样式。 */
.ad-view .main-head { flex: 0 0 auto; border-bottom: 1px solid var(--admin-border); padding: 10px 14px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ad-view .main-body { flex: 1; min-height: 0; overflow: auto; padding: 0; }
.ad-view .main-body .empty { padding: 40px 20px; text-align: center; color: var(--admin-text-muted); line-height: 1.9; }

/* ============ 按钮三档 ============ */
/* 2026-12-05 UI 第二批：补骨架令牌回退 —— .ad-pnl 外壳会被审计等 admin-root
 * 之外的视图复用，那里 --admin-* 未定义，缺回退会让按钮变成无边框透明块。 */
.ad-btn {
  padding: 6px 12px; font-size: 13px; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--admin-border, var(--line));
  background: var(--admin-card-bg, var(--panel2)); color: var(--admin-text, var(--text));
  transition: border-color .12s, color .12s, filter .12s;
  white-space: nowrap;
}
.ad-btn:hover { border-color: var(--admin-primary, var(--accent)); color: var(--admin-primary, var(--accent)); }
.ad-btn:disabled { opacity: .5; cursor: not-allowed; }
.ad-btn:disabled:hover { border-color: var(--admin-border, var(--line)); color: var(--admin-text, var(--text)); }
.ad-btn-sm { padding: 4px 10px; font-size: 12px; }
.ad-btn-primary { background: var(--accent-solid, var(--admin-primary)); border-color: var(--accent-solid, var(--admin-primary)); color: #fff; }
.ad-btn-primary:hover { color: #fff; background: var(--accent-hover, var(--admin-primary)); }
.ad-btn-danger { background: transparent; border-color: var(--admin-danger, var(--danger)); color: var(--admin-danger, var(--danger)); }
.ad-btn-danger:hover { background: var(--admin-danger, var(--danger)); color: #fff; border-color: var(--admin-danger, var(--danger)); }

.ad-input {
  padding: 7px 10px; font-size: 13px; border-radius: 6px;
  border: 1px solid var(--admin-border);
  background: var(--admin-bg); color: var(--admin-text); outline: none;
}
.ad-input:focus { border-color: var(--admin-primary); }
.ad-filterbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ad-filterbar .ad-input { min-width: 220px; }
.ad-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--admin-text-muted); cursor: pointer; }
.ad-dim { font-size: 12px; color: var(--admin-text-muted, var(--muted)); }

/* ============ 表单字段（存储迁移等自渲染面板复用） ============ */
.ad-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
.ad-label { display: inline-flex; align-items: center; gap: 5px; font-size: 12.5px; color: var(--admin-text-muted); }
.ad-field .ad-input { width: 100%; box-sizing: border-box; }
.ad-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
/* 悬停说明图标：只做提示，不抢焦点 */
.ad-help { cursor: help; opacity: .7; font-size: 12px; }
.ad-help:hover { opacity: 1; }

/* ============ 进度条 ============ */
.ad-progress { height: 8px; border-radius: 4px; background: var(--admin-border); overflow: hidden; margin-top: 6px; }
.ad-progress-bar { height: 100%; background: var(--admin-primary); transition: width .3s ease; }

/* ============ 概览：入口卡片（2026-11-16 按原型 S23.1 重设计，11-17 补键盘可达） ============
   卡片 = 职责域（去向 + 能干什么 + 真实计数）。搜索已统一收进顶栏，
   概览页内不再有第二个搜索框（原 .ad-ov-search 已删）。 */
.ad-ov-grid {
  /* 5 张卡在宽屏上排成「3 + 2」会留一大块空洞（实测截图很显眼）。
   * 改为固定 3 列 + 行高一致，最后一行两张各占半宽，视觉上不散。 */
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px;
}
@media (max-width: 1200px) { .ad-ov-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 760px) { .ad-ov-grid { grid-template-columns: 1fr; } }
.ad-ov-card {
  min-height: 168px;
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border);
  border-radius: var(--admin-radius);
  padding: 16px 18px 14px;
  box-shadow: var(--admin-shadow);
  cursor: pointer; transition: border-color .16s, transform .16s, box-shadow .16s;
  display: flex; flex-direction: column; gap: 8px;
}
.ad-ov-card:hover {
  border-color: var(--admin-primary);
  transform: translateY(-1px);
  box-shadow: 0 6px 20px rgba(0,0,0,.10);
}
/* 键盘焦点可见（卡片是 role=link + tabindex=0，必须给焦点轮廓） */
.ad-ov-card:focus-visible, .ad-ov-link:focus-visible, .ad-nav-more:focus-visible {
  outline: 2px solid var(--admin-primary); outline-offset: 2px;
}
.ad-ov-head { display: flex; align-items: center; gap: 9px; }
.ad-ov-icon { font-size: 17px; line-height: 1; }
.ad-ov-title { font-size: 14px; font-weight: 600; color: var(--admin-text); flex: 1; }
.ad-ov-go { font-size: 13px; color: var(--admin-text-muted); transition: transform .16s, color .16s; }
.ad-ov-card:hover .ad-ov-go { color: var(--admin-primary); transform: translateX(2px); }
.ad-ov-desc { font-size: 12px; line-height: 1.7; color: var(--admin-text-muted); min-height: 2.6em; }
.ad-ov-nums { display: flex; align-items: baseline; gap: 10px; }
.ad-ov-num { font-size: 22px; font-weight: 600; color: var(--admin-text); }
.ad-ov-num em { font-size: 11.5px; font-weight: 400; font-style: normal; color: var(--admin-text-muted); margin-left: 2px; }
.ad-ov-num.ad-ov-na { color: var(--admin-text-muted); font-weight: 400; }
.ad-ov-sub { font-size: 11.5px; color: var(--admin-text-muted); }
.ad-ov-also { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
.ad-ov-link {
  font-size: 11.5px; padding: 3px 9px; border-radius: 99px; cursor: pointer;
  background: transparent; color: var(--admin-text-muted);
  border: 1px solid var(--admin-border); transition: .14s;
}
.ad-ov-link:hover { color: var(--admin-primary); border-color: var(--admin-primary); }

/* ============ 概览：最近活动（2026-11-17） ============
   管理员进来第一个问题往往是"刚才发生了什么"。数据 = /audit?limit=5。 */
.ad-ov-recent {
  margin-top: 16px;
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border);
  border-radius: var(--admin-radius);
  padding: 12px 16px;
}
.ad-ov-recent-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.ad-ov-recent-title { font-size: 13px; font-weight: 600; color: var(--admin-text); }
.ad-ov-recent-row {
  display: flex; align-items: center; gap: 12px;
  padding: 6px 4px; border-radius: 6px; cursor: pointer;
  font-size: 12.5px; color: var(--admin-text);
}
.ad-ov-recent-row:hover { background: var(--admin-bg); }
.ad-ov-recent-time { flex: 0 0 76px; color: var(--admin-text-muted); font-size: 11.5px; }
.ad-ov-recent-user { flex: 0 0 90px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ad-ov-recent-act { flex: 0 0 84px; color: var(--admin-primary); }
.ad-ov-recent-target { flex: 1; min-width: 0; color: var(--admin-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ad-hint-block {
  margin-top: 4px; padding: 10px 12px;
  font-size: 12px; line-height: 1.8; color: var(--admin-text-muted);
  background: var(--admin-bg);
  border: 1px solid var(--admin-border); border-radius: var(--admin-radius);
}
.ad-hint-block code, .ad-warn-block code { font-family: ui-monospace, Consolas, monospace; }
.ad-warn-block {
  margin-top: 8px; padding: 8px 10px; font-size: 12px; line-height: 1.7;
  color: var(--admin-warn);
  background: var(--admin-warn-soft);
  border: 1px solid rgba(192, 122, 43, .3); border-radius: 6px;
}

/* 只读信息卡（备份 / 水印） */
.ad-section-card {
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border);
  border-radius: var(--admin-radius);
  padding: 12px 14px;
}
.ad-section-card-head { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.ad-section-card-title { font-size: 13px; font-weight: 600; }
.ad-section-card-head .ad-btn { margin-left: auto; }
.ad-kv { display: flex; gap: 10px; padding: 5px 0; font-size: 12.5px; align-items: baseline; }
.ad-kv-k { flex: 0 0 150px; color: var(--admin-text-muted); }
.ad-kv-v { flex: 1; word-break: break-all; line-height: 1.7; }
.ad-chip { font-size: 11.5px; padding: 1px 9px; border-radius: 10px; }
.ad-chip.on { color: var(--admin-ok); background: var(--admin-ok-soft); }
.ad-chip.off { color: var(--admin-text-muted); background: rgba(128, 128, 128, .14); }

/* ============ 数据表 ============ */
.ad-table-wrap { overflow: auto; border: 1px solid var(--admin-border); border-radius: var(--admin-radius); }
.ad-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.ad-table th, .ad-table td { padding: 0 10px; height: var(--admin-row-h); text-align: left; border-bottom: 1px solid var(--admin-border); }
.ad-table th { font-size: 12px; font-weight: 500; color: var(--admin-text-muted); background: var(--admin-bg); position: sticky; top: 0; z-index: 1; }
.ad-table tbody tr:last-child td { border-bottom: none; }
.ad-table tbody tr:hover td { background: var(--admin-bg); }
.ad-table tbody tr.on td { background: var(--admin-primary-soft); }
.ad-table tbody tr.clickable { cursor: pointer; }
.ad-table td.nowrap, .ad-table th.nowrap { white-space: nowrap; }
.ad-th-check, .ad-td-check { width: 36px; }
.ad-table-empty { text-align: center; color: var(--admin-text-muted); height: 80px; }

/* ============ 空 / 加载 / 错误 ============ */
.ad-empty {
  flex: 1; min-height: 200px;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 10px; padding: 36px 20px; text-align: center;
}
.ad-empty-icon { font-size: 30px; opacity: .8; }
.ad-empty-title { font-size: 14px; font-weight: 600; }
.ad-empty-desc { font-size: 12.5px; color: var(--admin-text-muted); max-width: 460px; line-height: 1.8; }
.ad-empty-hint { font-size: 11.5px; color: var(--admin-text-muted); max-width: 460px; line-height: 1.7; opacity: .85; }

.ad-skeleton { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.ad-skeleton.is-grid { flex-direction: row; flex-wrap: wrap; }
.ad-skeleton.is-grid .ad-sk-item { flex: 1 1 180px; }
.ad-sk-item { display: flex; flex-direction: column; gap: 7px; }
.ad-sk-bar {
  height: 12px; border-radius: 6px;
  background: linear-gradient(90deg, var(--admin-border) 25%, var(--admin-bg) 37%, var(--admin-border) 63%);
  background-size: 400% 100%;
  animation: ad-shimmer 1.4s ease infinite;
}
.ad-sk-bar.w40 { width: 40%; }
.ad-sk-bar.w55 { width: 55%; }
.ad-sk-bar.w70 { width: 70%; }
@keyframes ad-shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }

.ad-error {
  margin: 14px; padding: 12px 14px;
  display: flex; align-items: flex-start; gap: 10px;
  border: 1px solid var(--admin-danger); border-radius: var(--admin-radius);
  background: var(--admin-danger-soft);
}
.ad-error-icon { font-size: 16px; }
.ad-error-body { flex: 1; min-width: 0; }
.ad-error-title { font-size: 13px; font-weight: 600; color: var(--admin-danger); }
.ad-error-detail { margin-top: 4px; font-size: 12px; color: var(--admin-text-muted); line-height: 1.7; }

/* ============ 面板四态外壳（三态示范模板，2026-12-05 UI 第一批） ============
 * 一个面板同一时刻只呈现「加载 / 空 / 错误 / 有数据」四态中的一种：
 * 面板根节点挂 :data-state，四块 .ad-st-* 常驻 DOM，由 CSS 互斥显隐。
 * 这样状态切换不依赖 v-if 重建，也避免「四态各写一套散装样式」。
 * 参考 codex 小样的 .panel[data-state] 结构，类名统一 ad- 前缀以免污染其它插件。 */
/* 2026-12-05 UI 第二批：给外壳补骨架令牌回退 —— 本套类名也会被挂在 admin-root
 * 之外的 slot（如审计日志独立视图）复用，缺回退时边框/底色会静默消失。 */
.ad-pnl {
  display: flex; flex-direction: column; min-width: 0;
  border: 1px solid var(--admin-border, var(--line));
  border-radius: var(--admin-radius, var(--r-3, 8px));
  background: var(--admin-card-bg, var(--panel2));
  box-shadow: var(--admin-shadow, var(--sh-1));
}
.ad-pnl-head {
  display: flex; align-items: center; gap: 8px;
  padding: 10px 14px; border-bottom: 1px solid var(--admin-border, var(--line)); min-height: 44px;
}
.ad-pnl-title { font-size: var(--fs-md, 15px); font-weight: 600; }
.ad-pnl-tools { margin-left: auto; display: flex; align-items: center; gap: 6px; }
.ad-pnl-body { padding: 14px; flex: 1 1 auto; min-width: 0; }
.ad-pnl-body.tight { padding: 0; }
.ad-pnl-foot {
  padding: 8px 14px; border-top: 1px solid var(--admin-border, var(--line));
  display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--admin-text-muted, var(--muted));
}
/* 四态互斥：同一面板内只出现一种 */
.ad-pnl-state { display: none; }
.ad-pnl[data-state="loading"] .ad-st-loading,
.ad-pnl[data-state="empty"] .ad-st-empty,
.ad-pnl[data-state="error"] .ad-st-error,
.ad-pnl[data-state="data"] .ad-st-data { display: block; }
.ad-pnl[data-state="error"] { border-color: var(--admin-danger, var(--danger)); }
.ad-pnl[data-state="error"] .ad-pnl-head { background: var(--admin-danger-soft); }
.ad-pnl-msg { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
.ad-pnl-msg b { font-size: var(--fs-base, 13px); color: var(--admin-text, var(--text)); }
.ad-pnl-msg p { font-size: var(--fs-sm, 12px); color: var(--admin-text-muted, var(--muted)); max-width: 56ch; line-height: 1.7; }
.ad-pnl-msg .ad-actions { margin-top: 2px; }
/* 骨架屏：与 .ad-skeleton 同观感，供四态外壳内联使用 */
.ad-skel { display: grid; gap: 10px; }
.ad-skel i {
  display: block; height: 12px; border-radius: var(--r-1, 4px);
  background: linear-gradient(90deg, var(--admin-border, var(--line)) 0%, var(--admin-bg, var(--bg)) 40%, var(--admin-border, var(--line)) 80%);
  background-size: 220% 100%; animation: ad-shimmer 1.3s linear infinite;
}
.ad-skel i:nth-child(2) { width: 82%; }
.ad-skel i:nth-child(3) { width: 64%; }
.ad-skel i:nth-child(4) { width: 74%; }

/* ============ ⓘ 悬停说明（非常用操作的轻量解释，2026-12-05） ============
 * 参照 codex 小样的 .info/.tip：纯 CSS，hover/focus 触发，不占布局、不拦点击。
 * 类名加 ad- 前缀，避免与插件里其它 .info（如总览的 .ov-reason.info）撞名。
 *
 * 2026-12-05 UI 第二批（验收缺陷 D1/D2）：边缘翻转。
 *   第一批的 .ad-tip 固定向上、水平居中 —— 贴着视口顶边时气泡被裁掉，
 *   贴着右缘时气泡右半截出屏。现由下面的 placeTip()（~30 行，零依赖）在
 *   hover/focus 时量一次触发器矩形，把结果写成 data-tip-y / data-tip-x：
 *     data-tip-y="down"         上方放不下 → 改为向下弹（箭头翻到底部）
 *     data-tip-x="right"/"left" 贴右/左缘 → 气泡改右/左对齐（不再居中溢出）
 *   位置判定只在打开时算一次（气泡尺寸固定、页面滚动时随触发器走），
 *   与 floating-ui 同思路但只保留本项目需要的那一小段。 */
.ad-info {
  position: relative; display: inline-grid; place-items: center;
  width: 15px; height: 15px; flex: 0 0 15px; padding: 0;
  border: 0; border-radius: 50%; background: var(--admin-bg, var(--bg)); color: var(--admin-text-muted, var(--muted));
  font-size: 10px; font-weight: 700; line-height: 1; cursor: help;
}
.ad-info:hover, .ad-info:focus { background: var(--admin-primary-soft); color: var(--admin-primary, var(--accent)); outline: none; }
.ad-info .ad-tip {
  position: absolute; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%);
  width: 246px; max-width: calc(100vw - 16px);
  padding: 9px 11px; z-index: var(--z-tooltip, 40);
  background: var(--admin-card-bg, var(--panel2)); color: var(--admin-text, var(--text));
  border: 1px solid var(--line-strong, var(--admin-border, var(--line)));
  border-radius: var(--r-2, 6px); box-shadow: var(--admin-shadow, var(--sh-2));
  font-size: var(--fs-sm, 12px); font-weight: 400; line-height: 1.7; text-align: left;
  opacity: 0; visibility: hidden; transition: .12s; pointer-events: none;
}
.ad-info .ad-tip b { display: block; margin-bottom: 2px; }
.ad-info .ad-tip::after {
  content: ""; position: absolute; top: 100%; left: 50%; margin-left: -5px;
  border: 5px solid transparent; border-top-color: var(--admin-card-bg, var(--panel2));
}
.ad-info:hover .ad-tip, .ad-info:focus .ad-tip { opacity: 1; visibility: visible; }

/* 翻转：贴顶 → 向下弹（箭头挪到气泡上沿） */
.ad-info[data-tip-y="down"] .ad-tip { bottom: auto; top: calc(100% + 8px); }
.ad-info[data-tip-y="down"] .ad-tip::after {
  top: auto; bottom: 100%; margin-left: -5px;
  border-top-color: transparent; border-bottom-color: var(--admin-card-bg);
}
/* 翻转：贴右/左缘 → 改右/左对齐（箭头跟着挪，仍指向触发器中心附近） */
.ad-info[data-tip-x="right"] .ad-tip { left: auto; right: 0; transform: none; }
.ad-info[data-tip-x="right"] .ad-tip::after { left: auto; right: 5px; margin-left: 0; }
.ad-info[data-tip-x="left"] .ad-tip { left: 0; right: auto; transform: none; }
.ad-info[data-tip-x="left"] .ad-tip::after { left: 5px; margin-left: 0; }

/* ============ 批量操作栏 ============ */
.ad-bulk {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 8px 12px;
  background: var(--admin-primary-soft);
  border: 1px solid var(--admin-primary);
  border-radius: var(--admin-radius);
}
.ad-bulk-count { font-size: 12.5px; font-weight: 600; color: var(--admin-primary); }
.ad-bulk-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ad-bulk .ad-btn:last-child { margin-left: auto; }

/* ============ 列表-详情容器 ============ */
.ad-ld { flex: 1; min-height: 0; display: flex; }
.ad-ld.dragging { user-select: none; cursor: col-resize; }
.ad-ld-list {
  flex: 0 0 auto; min-width: 0;
  display: flex; flex-direction: column;
  border-right: 1px solid var(--admin-border);
  overflow: auto;
}
.ad-ld-grip { flex: 0 0 4px; cursor: col-resize; background: transparent; transition: background .15s; }
.ad-ld-grip:hover { background: var(--admin-primary); opacity: .45; }
.ad-ld-detail { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: auto; }
.ad-ld-backbar { display: none; padding: 8px 10px; border-bottom: 1px solid var(--admin-border); }

/* 列表项：主标题 / 副标题 / 状态徽章 / 最近更新；选中态浅主色 + 左侧主色条 */
.ad-li {
  display: flex; flex-direction: column; gap: 3px;
  padding: 8px 10px; cursor: pointer;
  border-left: 3px solid transparent;
  border-bottom: 1px solid var(--admin-border);
}
.ad-li:hover { background: var(--admin-bg); }
.ad-li.on { background: var(--admin-primary-soft); border-left-color: var(--admin-primary); }
.ad-li-top { display: flex; align-items: center; gap: 6px; }
.ad-li-title { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ad-li-sub { font-size: 12px; color: var(--admin-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ad-li-foot { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--admin-text-muted); }
.ad-li-badge { font-size: 11px; padding: 0 7px; border-radius: 9px; background: var(--admin-primary-soft); color: var(--admin-primary); }
.ad-listpane { flex: 1; min-height: 0; overflow: auto; outline: none; }
.ad-listpane:focus-visible { box-shadow: inset 0 0 0 2px var(--admin-primary-soft); }
.ad-ld-hint { padding: 26px 14px; text-align: center; font-size: 12.5px; color: var(--admin-text-muted); }

/* 详情区（右侧） */
.ad-detail-body { padding: 14px 16px 18px; display: flex; flex-direction: column; gap: 4px; }
.ad-detail-title { font-size: 14px; font-weight: 600; word-break: break-all; }
.ad-detail-sub { font-size: 12px; color: var(--admin-text-muted); margin-bottom: 10px; word-break: break-all; }
.ad-detail-actions { display: flex; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
.ad-detail-actions .ad-btn { text-decoration: none; display: inline-flex; align-items: center; }
.ad-danger-zone {
  margin-top: 18px; padding: 12px 14px;
  border: 1px solid var(--admin-danger); border-radius: var(--admin-radius);
  background: var(--admin-danger-soft);
}
.ad-danger-title { font-size: 12.5px; font-weight: 600; color: var(--admin-danger); }
.ad-danger-desc { font-size: 12px; color: var(--admin-text-muted); line-height: 1.7; margin: 4px 0 10px; }

/* ============ 确认弹窗 ============ */
.ad-mask {
  position: fixed; inset: 0; z-index: var(--z-panel, 1300);
  background: rgba(0, 0, 0, .42);
  display: flex; align-items: center; justify-content: center;
}
.ad-dialog {
  width: 460px; max-width: 92vw; max-height: 86vh;
  display: flex; flex-direction: column;
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border); border-radius: var(--admin-radius);
  box-shadow: 0 16px 50px rgba(0, 0, 0, .3);
  padding: 18px;
}
.ad-dialog.danger { border-color: var(--admin-danger); }
.ad-dialog-head { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; }
.ad-dialog-icon { font-size: 16px; }
.ad-dialog-title { min-width: 0; }
.ad-dialog-body { margin-top: 12px; font-size: 13px; line-height: 1.8; overflow: auto; }
.ad-dialog-msg { color: var(--admin-text); }
.ad-dialog-detail {
  margin-top: 8px; padding: 8px 10px; font-size: 12px;
  color: var(--admin-text-muted); background: var(--admin-bg);
  border: 1px solid var(--admin-border); border-radius: 6px; word-break: break-all;
}
.ad-dialog-req { margin-top: 12px; }
.ad-dialog-req-hint { font-size: 12px; color: var(--admin-text-muted); margin-bottom: 6px; }
.ad-dialog-req .ad-input { width: 100%; }
.ad-dialog-foot { margin-top: 16px; display: flex; justify-content: flex-end; gap: 10px; }

/* ============ Toast ============ */
.ad-toasts {
  position: fixed; right: 18px; bottom: 18px; z-index: var(--z-toast, 1400);
  display: flex; flex-direction: column; gap: 8px; align-items: flex-end;
  pointer-events: none;
}
.ad-toast {
  pointer-events: auto;
  display: flex; align-items: center; gap: 8px;
  max-width: 380px; padding: 9px 12px;
  font-size: 12.5px; line-height: 1.6;
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border); border-left-width: 3px;
  border-radius: var(--admin-radius);
  box-shadow: 0 8px 26px rgba(0, 0, 0, .18);
  animation: ad-toast-in .18s ease;
}
.ad-toast.is-success { border-left-color: var(--admin-ok); }
.ad-toast.is-error { border-left-color: var(--admin-danger); }
.ad-toast.is-warn { border-left-color: var(--admin-warn); }
.ad-toast.is-info { border-left-color: var(--admin-primary); }
.ad-toast-msg { flex: 1; min-width: 0; word-break: break-word; }
.ad-toast-x {
  border: none; background: transparent; cursor: pointer;
  color: var(--admin-text-muted); font-size: 11px;
}
@keyframes ad-toast-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }

/* ============ 响应式 ============ */
/* 1024–1279：侧栏折叠为图标，列表与详情仍并排 */
@media (max-width: 1279px) {
  .admin-root .ad-side { flex-basis: var(--admin-sidebar-collapsed-w); width: var(--admin-sidebar-collapsed-w); }
  .admin-root .ad-group-text,
  .admin-root .ad-nav-text,
  .admin-root .ad-nav-pending { display: none; }
  .admin-root .ad-nav-item { justify-content: center; padding: 0; }
  .admin-root .ad-collapse-btn { display: none; }
}
/* <1024：侧栏变抽屉（汉堡菜单打开），列表与详情仍并排 */
@media (max-width: 1023px) {
  .admin-root .ad-drawer-btn { display: inline-flex; }
  .admin-root .ad-side {
    position: absolute; top: 0; bottom: 0; left: 0; z-index: 60;
    flex-basis: var(--admin-sidebar-w); width: var(--admin-sidebar-w);
    transform: translateX(-102%);
    transition: transform .2s ease;
    box-shadow: 0 0 30px rgba(0, 0, 0, .22);
  }
  .admin-root.side-drawer-open .ad-side { transform: none; }
  .admin-root .ad-group-text,
  .admin-root .ad-nav-text { display: revert; }
  .admin-root .ad-nav-item { justify-content: flex-start; padding: 0 8px; }
  .admin-root .ad-side-close { display: inline-flex; }
  .admin-root.side-drawer-open .ad-drawer-mask {
    display: block; position: absolute; inset: 0; z-index: 50; background: rgba(0, 0, 0, .35);
  }
  .admin-root .ad-crumb-item { max-width: 150px; }
}
/* <768：列表与详情二选一。窄屏隐藏搜索框（顶栏空间让给位置与返回），
 * 侧栏抽屉承担全部导航。ad- 前缀全仓只有本插件在用，统一带 .admin-root 作用域。 */
@media (max-width: 767px) {
  .admin-root .ad-topbar { gap: 6px; padding: 0 8px; }
  .admin-root .ad-search { display: none; }
  .admin-root .ad-content-inner { padding: 10px; }
  .admin-root .ad-ld { position: relative; }
  .admin-root .ad-ld-list { flex-basis: 100% !important; width: 100% !important; border-right: none; }
  .admin-root .ad-ld-grip { display: none; }
  .admin-root .ad-ld-detail { display: none; }
  .admin-root .ad-ld.show-detail .ad-ld-list { display: none; }
  .admin-root .ad-ld.show-detail .ad-ld-detail { display: flex; }
}

/* ---- 存储卷面板 ---- */
.st-bar-track {
  height: 8px;
  background: var(--admin-border, var(--line));
  border-radius: 4px;
  overflow: hidden;
}
.st-bar {
  height: 100%;
  border-radius: 4px;
  transition: width .3s ease;
}
.st-bar-ok { background: var(--admin-ok); }
.st-bar-warn { background: var(--admin-warn); }
.st-bar-danger { background: var(--admin-danger); }
.st-bar-off { background: #999; width: 100% !important; opacity: .35; }

/* ============ 新手引导弹层（2026-11-17） ============
   按需出现，平时完全不存在；首次自动弹一次，顶栏 ? 可重看。 */
.ad-guide-mask {
  position: fixed; inset: 0; z-index: 300;
  background: rgba(15, 23, 42, .45);
  display: flex; align-items: center; justify-content: center;
  padding: 20px;
  animation: ad-guide-fade .18s ease;
}
@keyframes ad-guide-fade { from { opacity: 0 } to { opacity: 1 } }
.ad-guide {
  width: 100%; max-width: 460px;
  background: var(--admin-card-bg);
  border: 1px solid var(--admin-border);
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, .28);
  overflow: hidden;
  animation: ad-guide-pop .22s cubic-bezier(.2, .9, .3, 1.2);
}
@keyframes ad-guide-pop { from { opacity: 0; transform: translateY(10px) scale(.97) } to { opacity: 1; transform: none } }
.ad-guide-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 14px 18px 0;
}
.ad-guide-badge {
  font-size: 11px; font-weight: 600; letter-spacing: .04em;
  color: var(--admin-primary); background: var(--admin-primary-soft);
  padding: 3px 10px; border-radius: 99px;
}
.ad-guide-x { border: none; }
.ad-guide-body { padding: 14px 22px 6px; text-align: left; }
.ad-guide-icon { font-size: 34px; line-height: 1; margin-bottom: 10px; }
.ad-guide-title { font-size: 17px; font-weight: 700; margin: 0 0 8px; color: var(--admin-text); }
.ad-guide-text { font-size: 13.5px; line-height: 1.75; color: var(--admin-text); margin: 0 0 10px; }
.ad-guide-tip {
  font-size: 12px; line-height: 1.7; color: var(--admin-text-muted);
  background: var(--admin-bg); border-radius: 8px; padding: 9px 12px; margin: 0 0 12px;
}
.ad-guide-action { width: 100%; justify-content: center; }
.ad-guide-foot {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 18px 16px; gap: 12px;
}
.ad-guide-dots { display: flex; gap: 7px; }
.ad-guide-dot {
  width: 8px; height: 8px; border-radius: 50%; cursor: pointer;
  background: var(--admin-border); transition: .16s;
}
.ad-guide-dot.on { background: var(--admin-primary); transform: scale(1.25); }
.ad-guide-nav { display: flex; align-items: center; gap: 8px; }
.ad-guide-skip { color: var(--admin-text-muted); border-color: transparent; background: transparent; }
.ad-guide-skip:hover { color: var(--admin-text); }

/* ============ 概览「新手第一步」提示条（可关闭，不再常驻） ============ */
.ad-ov-start {
  display: flex; align-items: center; gap: 12px;
  margin-top: 16px; padding: 12px 16px;
  background: var(--admin-primary-soft);
  border: 1px solid var(--admin-border);
  border-radius: var(--admin-radius);
}
.ad-ov-start-ic { font-size: 20px; line-height: 1; }
.ad-ov-start-tx { flex: 1; font-size: 13px; line-height: 1.6; color: var(--admin-text); }
.ad-ov-start-tx b { color: var(--admin-primary); }
.ad-ov-start-x {
  flex: 0 0 auto; width: 24px; height: 24px; border-radius: 6px;
  border: none; background: transparent; color: var(--admin-text-muted);
  cursor: pointer; font-size: 12px;
}
.ad-ov-start-x:hover { color: var(--admin-text); background: rgba(128,128,128,.12); }
@media (max-width: 767px) {
  .admin-root .ad-ov-start { flex-wrap: wrap; }
  .admin-root .ad-guide { max-width: 100%; }
}
`

/* import 即注入：<style> 只插一次（同插件的模块可能被多次 import）。 */
const MARK = 'data-privhub-admin-console'
if (!document.querySelector('style[' + MARK + ']')) {
  const el = document.createElement('style')
  el.setAttribute(MARK, '')
  el.textContent = CSS
  document.head.appendChild(el)
}
