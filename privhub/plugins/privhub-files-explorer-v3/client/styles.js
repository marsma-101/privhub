/**
 * styles — 本插件注入的全部样式（不依赖骨架 CSS）。
 *
 * 两段分别为：V3 界面样式、右侧详情面板样式。import 本模块即完成注入。
 *
 * @module privhub-files-explorer-v3/client/styles
 */

/* ================= 样式注入（V3 专属，不依赖骨架 CSS） ================= */
const styleEl = document.createElement('style')
styleEl.textContent = `
.v3-tn { display:flex; align-items:center; gap:6px; padding:5px 6px; border-radius:6px; font-size:13px; cursor:pointer; position:relative; }
.v3-tn:hover { background:var(--panel2); }
.v3-tn.active { background:var(--accent-soft, rgba(90,130,200,.15)); color:var(--accent); }
.v3-tn .v3-name { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.v3-tn .v3-dots { visibility:hidden; width:22px; height:22px; border-radius:5px; text-align:center; line-height:20px; font-size:13px; color:var(--muted); flex-shrink:0; }
.v3-tn:hover .v3-dots { visibility:visible; }
.v3-tn .v3-dots:hover { background:var(--panel); color:var(--text); }
.v3-tabs { display:flex; align-items:center; gap:2px; padding:5px 10px 0; border-bottom:1px solid var(--line); background:var(--panel); overflow-x:auto; scrollbar-width:none; }
.v3-tab { flex-shrink:0; display:flex; align-items:center; gap:6px; padding:5px 10px; border-radius:7px 7px 0 0; font-size:12.5px; cursor:pointer; color:var(--muted); border:1px solid transparent; border-bottom:none; white-space:nowrap; max-width:200px; }
.v3-tab:hover { background:var(--panel2); color:var(--text); }
.v3-tab.on { background:var(--panel2); color:var(--accent); border-color:var(--line); font-weight:600; }
.v3-tab .v3-tab-name { overflow:hidden; text-overflow:ellipsis; }
.v3-tab .v3-tab-x { width:16px; height:16px; border-radius:50%; text-align:center; line-height:15px; font-size:11px; flex-shrink:0; }
.v3-tab .v3-tab-x:hover { background:var(--line); color:var(--danger); }
.v3-content { flex:1; overflow:auto; padding:16px 22px; background:var(--bg); }
/* 有 viewer 上场时，内容区整块让给它（第二步 b）：去内边距、纵向铺满、不滚动，
 * 宿主自己的只读预览（.v3-md / .v3-text）同时让位。
 *
 * 谁的地谁管：这条规则写在【宿主自己的样式】里、挂在【宿主自己的状态类】上
 * （panel.js 的 contentClass 由 viewer 会话的返回值驱动）。
 * 迁前它是 office2 注入的 .v3-content--office + iframe.office2-frame ——
 * 插件按类名声称拥有别人的容器，正是硬约束 5 要治的那种写法。 */
.v3-content--viewer { display:flex; flex-direction:column; padding:0; overflow:hidden; }
.v3-content--viewer .v3-md, .v3-content--viewer .v3-text, .v3-content--viewer .v3-office-page { display:none; }
/* 图片 / PDF 铺满（本轮新增形态）：与 --viewer / --editor 同一范式 ——
 * 状态由**宿主自己派生**（panel.js 的 fillLayout，写进响应式 data）、规则写在
 * **宿主自己的样式**里、插件一个字节都不参与。
 * 与 --viewer 的区别是「谁上场」：--viewer 是插件 viewer 上场、宿主让位；
 * 这里是**宿主亲儿子**（img / iframe 由宿主模板直接渲染），语义不同，故另开一个状态类。
 *
 * 治的是什么（用户原话：「背景和背景大小别做限制，给 100%」「现在分好几层，大小还有的格式有限制」）：
 *   ① 去掉 .v3-content 的内边距（迁前 16px 22px ⇒ 图片/PDF 四周一圈留白）；
 *   ② 去掉 PDF 的写死高度（迁前 100vh 减 260px，与实际 chrome 高度无关，必然对不上）；
 *   ③ 去掉装饰性边框与圆角（迁前给 PDF 套了个相框、给图片加了 8px 圆角）；
 *   ④ 图片居中且不超出、可点开放大；PDF 的高度整个交给容器（让页面自己的背景当背景）。
 * ⚠ 文本阅读排版一行不动：.v3-md 的 max-width:900px 是**有意**为阅读舒适设的，
 *   这条状态类只作用于图片 / PDF 这两个宿主分支（office 走 viewer 契约，文本走只读排版）。
 * ⚠ 这一大段是 CSS 模板串的内容：注释里一律不写反引号（会当场结束模板串，b 批踩过）。 */
.v3-content--fill { display:flex; flex-direction:column; padding:0; overflow:hidden; }
.v3-content--fill .v3-img-wrap { flex:1 1 auto; min-height:0; display:flex; align-items:center; justify-content:center; overflow:auto; }
.v3-content--fill .v3-img { border-radius:0; }
.v3-content--fill .v3-pdf { flex:1 1 auto; min-height:0; }
.v3-content--fill .v3-media-wrap { flex:1 1 auto; min-height:0; display:flex; align-items:center; justify-content:center; overflow:auto; }
/* 内嵌编辑模式（md/txt）：内容区改纵向布局，编辑区撑满整个中间栏。
 *
 * 第二步 c：状态来自**宿主自己的响应式状态**（panel.js 的 editorLayout，由插件经 bus 报
 * 「编辑态开/关」后由宿主写进 data），不再用 .v3-content:has(.md-inline-root) ——
 * 那是按**别人的后代**反查布局，等于让插件按类名声称拥有宿主的内容区（交底 §6-5）。
 * 编辑器的落点也归宿主：.v3-editor-host 这个舱位由宿主创建与销毁，插件只往它里面放节点。
 * ⚠ 这一大段是 CSS 模板串的**内容**：里面的反引号会当场结束模板串（第二步 b 在这里
 *   留下过一次语法错误，整块样式模块因此不解析），所以 CSS 注释里一律不写反引号。 */
.v3-content--editor { display:flex; flex-direction:column; padding:0; overflow:hidden; }
.v3-content--editor .v3-md, .v3-content--editor .v3-text { display:none; }
.v3-content--editor .v3-editor-host { flex:1 1 auto; min-height:0; display:flex; }
.v3-content--editor .v3-editor-host .md-inline-root { flex:1 1 auto; min-height:0; }
.v3-content--editor .v3-editor-host .md-src { font-size:var(--v3-preview-font, 13.5px) !important; }
/*
 * 标签行 = 标签栏 + 右侧操作区（详情 / ⋯）。
 *
 * 操作区为什么放在【标签行】而不是内容区：
 *   内容区会被 Office 预览的 iframe 整块占满（office2 从顶部铺到底），
 *   任何悬浮在内容区之上的按钮都会压到 iframe 自身的工具条上——实测到的重叠干涉。
 *   标签行是唯一不被内容遮挡的空白带，放这里与内容天然互不干扰。
 *   同时它不额外增加顶栏层数：按钮与标签同一行。
 */
.v3-tabrow { display:flex; align-items:stretch; background:var(--panel); border-bottom:1px solid var(--line); }
.v3-tabrow .v3-tabs { flex:1; min-width:0; border-bottom:none; background:transparent; }
.v3-tabops { position:relative; display:flex; align-items:center; gap:4px; padding:0 8px 0 4px; flex-shrink:0; }
/* 编辑器操作舱位（edit-md 的三个下拉 teleport 进来）：与标签同一行，空时不占位。 */
.v3-editor-ops { display:flex; align-items:center; gap:4px; }
.v3-editor-ops:empty { display:none; }
/* ⋯ 菜单：锚在操作区上。操作区没有 overflow，菜单不会被裁掉
 * （标签栏本身 overflow-x:auto，菜单若放它内部会被裁）。 */
.v3-menu { position:absolute; top:32px; right:6px; z-index:var(--z-menu,30); min-width:172px; background:var(--panel2); border:1px solid var(--line); border-radius:8px; padding:5px 0; box-shadow:0 10px 28px rgba(0,0,0,.25); }
.v3-menu-item { display:flex; align-items:center; gap:8px; padding:6px 12px; font-size:12.5px; cursor:pointer; color:var(--text); white-space:nowrap; }
.v3-menu-item:hover { background:var(--panel); color:var(--accent); }
.v3-menu-item .v3-menu-k { margin-left:auto; color:var(--muted); font-size:11.5px; }
.v3-menu-sep { height:1px; background:var(--line); margin:5px 0; }
.v3-menu-row { display:flex; align-items:center; gap:2px; padding:5px 12px; font-size:12.5px; color:var(--muted); }
.v3-menu-row .v3-fs { cursor:pointer; padding:1px 7px; border-radius:5px; }
.v3-menu-row .v3-fs:hover { background:var(--panel); color:var(--accent); }
/* 编辑期间的只读预览隐藏 / 编辑区尺寸：规则本体已上移到 .v3-content--editor 那一组
 * （宿主状态类旁边），这里不再重复。 */
.v3-op-btn { font-size:12px; padding:4px 10px; border-radius:6px; background:transparent; border:1px solid var(--line); color:var(--muted); cursor:pointer; }
.v3-op-btn:hover { color:var(--accent); border-color:var(--accent); }
.v3-md { font-size:var(--v3-preview-font, 13.5px); line-height:1.75; color:var(--text); max-width:900px; }
/* Office 提取正文（.doc / .pptx 这类没有专属 viewer 的）：白纸容器。
 * 2026-10-09 用户要求 —— 画布跟随主题、正文留白纸（参照 nowen-note）。
 * 为什么需要它：.v3-md 的文字色跟主题（深色主题下是浅色字），若直接压在白纸上会看不见；
 * 这里把「纸上的字」一律钉成浅色主题的深色字/浅色代码底 —— 纸恒白、字恒深，两套主题下都读得清。
 * ⚠ 与 --viewer 让位：.docx/.xlsx 有 viewer 上场时（宿主给整个内容区加 --viewer），
 *   这块纸必须一起 display:none，否则会在 viewer 后面露出一圈白边（见上面那条）。 */
.v3-office-page { max-width:900px; margin:0 auto; background:#fff; border-radius:8px; padding:28px 36px; box-shadow:0 1px 3px rgba(0,0,0,.12); }
.v3-office-page .v3-md { color:#1f2329; max-width:none; }
.v3-office-page .v3-md pre, .v3-office-page .v3-md code { background:#f2f4f7; border-color:#e2e6ee; color:#1f2329; }
.v3-office-page .v3-md th { background:#f2f4f7; }
.v3-office-page .v3-md th, .v3-office-page .v3-md td { border-color:#e2e6ee; }
.v3-office-page .v3-md blockquote { color:#5c6779; }
.v3-office-page .v3-md a { color:#3a63be; }
.v3-md h1,.v3-md h2,.v3-md h3 { margin:16px 0 8px; }
.v3-md pre { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px; overflow:auto; font-size:12.5px; }
.v3-md code { background:var(--panel); padding:1px 5px; border-radius:4px; font-size:12.5px; }
.v3-md pre code { background:transparent; padding:0; }
.v3-md table { border-collapse:collapse; margin:8px 0; font-size:12.5px; }
.v3-md th,.v3-md td { border:1px solid var(--line); padding:5px 10px; }
.v3-md th { background:var(--panel); }
.v3-md blockquote { border-left:3px solid var(--accent); margin:8px 0; padding:2px 12px; color:var(--muted); }
.v3-md a { color:var(--accent); }
.v3-text { font-size:var(--v3-preview-font, 13.5px); white-space:pre-wrap; word-break:break-all; color:var(--text); font-family:Consolas,Menlo,monospace; }
/* 结构化只读预览（csv/tsv → 表格）：nowen-note 的 detectRenderMode 在本仓的对应物。
 * 外层**沿用 .v3-text 类名**（panel.js 模板里两个分支都带它）—— 于是上面 --viewer / --editor
 * 的让位规则与 clearInjected 的清场逻辑一字都不用改；这里只覆盖「表格不需要」的那几条
 * （不折行、不按等宽排版）。
 * ⚠ 这里**不要写 display** —— 让位规则靠 display:none 生效，这里一旦给 display 就会盖掉它们
 *   （.v3-content--editor .v3-text 是 0,2,0，比这里的 0,1,0 高，但只在"没给 display"时才轮得到它赢）。
 * ⚠ 表格字号**不写死**：让它从 .v3-text 继承，A+/A− 的字号控制因此对表格同样有效。 */
.v3-text-table { white-space:normal; word-break:normal; font-family:inherit; overflow:auto; max-width:100%; }
.v3-csv { border-collapse:collapse; }
.v3-csv td { border:1px solid var(--line); padding:4px 9px; max-width:420px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; vertical-align:top; }
.v3-csv td.v3-csv-head { background:var(--panel); font-weight:600; }
/* 图片：宿主亲儿子形态之一。这里只保留「不超出容器」这一条媒体自身约束 ——
 * 装饰性的边框圆角与固定底色一律不加（让图片自己的背景当背景），
 * 铺满时的高度与居中由下面的 .v3-content--fill 那一组决定。
 * 迁前是 max-width:100% + border-radius:8px：只限宽不给高，外层又是内联 text-align:center，
 * 加上 .v3-content 的 16px/22px 内边距 ⇒ 图片四周一圈留白、且高度没人管。 */
.v3-img { max-width:100%; max-height:100%; }
/* 图片外层：没有铺满形态时的兜底居中（与迁前那个内联 text-align:center 的 div 等价） */
.v3-img-wrap { text-align:center; }
/* PDF：宽高都交给容器，不加边框圆角。
 * 迁前是 width:100% + height:calc(100vh - 260px) + 1px 边框 + 8px 圆角 ——
 * 写死高度与实际 chrome 高度无关（标签行/顶栏一变就对不上），边框圆角等于给
 * 浏览器内置 PDF 阅读器套了个相框，页面自己的背景反而显示不出来。 */
.v3-pdf { width:100%; height:100%; border:0; display:block; background:var(--bg); }
/* 音视频（2026-10-09）：宿主亲儿子第三支，与图片/PDF 同一族（铺满形态也走 .v3-content--fill）。
 * 只给"不超出容器"这一条 —— 与图片同口径：不加边框圆角、不写死高度、不加装饰底色。
 * ⚠ audio 要单独放开高度：它继承 max-height:100% 会在铺满布局里被压成一条缝（原生控件高度是固定的）。
 * ⚠ 兜底支路（浏览器播不了那种容器）只放说明与下载入口：不铺满、不留一大片空白。 */
.v3-media-wrap { text-align:center; }
.v3-media { max-width:100%; max-height:100%; }
.v3-media-wrap audio.v3-media { width:100%; max-width:560px; max-height:none; }
.v3-media-fallback { display:inline-flex; flex-direction:column; align-items:center; gap:8px; padding:28px 24px; color:var(--muted); }
.v3-media-dl { font-size:12.5px; color:var(--accent); text-decoration:none; border:1px solid var(--line); border-radius:6px; padding:4px 10px; }
.v3-media-dl:hover { background:var(--panel); }
.v3-loading { color:var(--muted); font-size:13px; padding:60px 0; text-align:center; }
/* 大文件只读说明：一行克制的提示（不占位改动布局，滚走即不可见） */
.v3-readonly-hint { margin:0 0 12px; padding:6px 10px; border-left:3px solid var(--line); background:var(--panel); color:var(--muted); font-size:12.5px; line-height:1.6; border-radius:0 6px 6px 0; }
.file-table-row .v3-row-dots { visibility:hidden; margin-left:auto; width:22px; height:22px; border-radius:5px; text-align:center; line-height:20px; font-size:13px; color:var(--muted); cursor:pointer; flex-shrink:0; }
.file-table-row:hover .v3-row-dots { visibility:visible; }
.file-table-row .v3-row-dots:hover { background:var(--panel); color:var(--accent); }
/* 「处理中」角标（ARCH-20261204-02 §2.3）：加密/解密 202 受理后的可感知信号。
 * 列表与网格两个视图共用同一条规则，文案由模板提供（角标只是容器）。 */
.v3-pending-badge { display:inline-block; margin-left:6px; padding:0 6px; border-radius:8px; font-size:10.5px; line-height:16px; background:var(--warn); color:#fff; white-space:nowrap; vertical-align:middle; }
.file-card .v3-pending-badge { margin-left:0; margin-top:3px; }

/* ================= 文件区重排（2026-11-13 二次）：中间列表 + 右侧可伸缩边栏 =================
 * 文件夹与文件一起进中间区；上传/新建/查重/详情合并进右侧边栏（操作/详情两标签，side.js）。
 * 边栏可拖左缘伸缩、可收起（右缘把手唤回）。全部走原型令牌 --p-*，深浅主题自动跟随。 */
.v3-main { flex:1; min-width:0; min-height:0; display:flex; position:relative; overflow:hidden; }
.v3-main > .v3-content { flex:1; min-width:0; }
.v3-files { flex:1; min-width:0; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
.v3-files-main { flex:1; min-width:0; display:flex; flex-direction:column; overflow:hidden; }
/* 文件区头部（2026-11-16 已删除整条）：面包屑/计数/上级/整理/详情 全部并入
   表头行，路径显示交给框架层的 T2 位置链 —— 两处显示同一段路径等于白占一行。
   下面这条规则保留给「网格视图」等仍可能用到 main-head 的场景；列表视图不再渲染它。 */
.v3-files-head { display:none; }
.v3-files-count { font-size:12px; white-space:nowrap; }
/* 表头行右侧的工具区：计数 + ℹ详情 + ⋯整理（原第 4 层的内容）。 */
.file-table-head .head-tools {
  display:flex; align-items:center; justify-content:flex-end; gap:6px; white-space:nowrap;
}
.file-table-head .head-count { font-size:11.5px; color:var(--muted); }
.v3-op-btn.mini { padding:2px 7px; font-size:12px; line-height:1.5; }
.v3-headops { position:relative; display:flex; align-items:center; }
.v3-head-menu { right:0; top:34px; min-width:210px; }
.v3-menu-row .v3-fs.on { background:var(--accent-soft, rgba(90,130,200,.14)); color:var(--accent); font-weight:600; }
.v3-op-btn.on { color:var(--accent); border-color:var(--accent); }
.v3-op-btn.danger { color:var(--danger); }
.v3-op-btn.danger:hover { border-color:var(--danger); color:var(--danger); }
.v3-op-btn[disabled] { opacity:.5; cursor:not-allowed; }

/* 批量操作条：仅选中时出现，替代原先散在头部的五个按钮 */
.v3-batchbar {
  display:flex; align-items:center; gap:8px; flex-wrap:wrap;
  padding:7px 16px; border-bottom:1px solid var(--line);
  background:var(--accent-soft, rgba(90,130,200,.10)); font-size:12.5px;
}
.v3-batchbar-n { font-weight:600; color:var(--accent); }
.v3-files-body { flex:1; min-height:0; overflow-y:auto; padding:14px 16px; }

/* 网格卡片：文件夹带淡底区分；选中/悬停反馈；复选框与 ⋯ 悬停显现 */
.file-card.dir { background:var(--panel); }
.file-card .v3-card-check { position:absolute; top:6px; left:6px; opacity:0; transition:opacity .15s; }
.file-card:hover .v3-card-check, .file-card.sel .v3-card-check { opacity:1; }
.file-card .v3-row-dots { position:absolute; top:4px; right:4px; visibility:hidden; width:22px; height:22px; border-radius:5px; text-align:center; line-height:20px; font-size:13px; color:var(--muted); cursor:pointer; }
.file-card:hover .v3-row-dots { visibility:visible; }
.file-card .v3-row-dots:hover { background:var(--panel2); color:var(--accent); }
.file-table-row.dir .col-name { font-weight:600; }

/* ---- 右侧可伸缩边栏（side.js）：操作 / 详情 两标签 ---- */
.v3-side {
  position:relative; flex-shrink:0; min-width:220px; max-width:420px;
  border-left:1px solid var(--p-border, var(--line));
  background:var(--p-surface, var(--panel));
  display:flex; flex-direction:column; overflow:hidden;
}
.v3-side.dragging { user-select:none; }
.v3-side-grip { position:absolute; left:0; top:0; bottom:0; width:5px; cursor:col-resize; z-index:var(--z-raised, 5); }
.v3-side-grip:hover, .v3-side.dragging .v3-side-grip { background:var(--p-indigo, var(--accent)); opacity:.35; }
.v3-side-head { display:flex; align-items:center; gap:6px; padding:8px 10px; border-bottom:1px solid var(--p-border, var(--line)); flex-shrink:0; }
.v3-side-tabs { display:flex; gap:4px; flex:1; min-width:0; }
.v3-side-tab {
  flex:1; padding:6px 8px; border-radius:8px; border:1px solid transparent; background:transparent;
  color:var(--p-muted, var(--muted)); font-size:12.5px; cursor:pointer; white-space:nowrap;
}
.v3-side-tab:hover { color:var(--p-indigo, var(--accent)); }
.v3-side-tab.on {
  background:linear-gradient(135deg, var(--p-indigo, var(--accent-solid)), var(--p-blue, var(--accent-solid)));
  color:#fff; font-weight:600; box-shadow:0 3px 10px color-mix(in srgb, var(--p-indigo, var(--accent)) 25%, transparent);
}
.v3-side-close { width:24px; height:24px; border-radius:6px; border:none; background:transparent; color:var(--p-muted, var(--muted)); cursor:pointer; flex-shrink:0; }
.v3-side-close:hover { background:var(--p-surface2, var(--panel2)); color:var(--danger); }
.v3-side-body { flex:1; min-height:0; overflow-y:auto; padding:12px; display:flex; flex-direction:column; gap:6px; scrollbar-width:thin; scrollbar-color:var(--p-border, var(--line)) transparent; }
.v3-side-body::-webkit-scrollbar { width:8px; }
.v3-side-body::-webkit-scrollbar-track { background:transparent; }
.v3-side-body::-webkit-scrollbar-thumb { background:var(--p-border, var(--line)); border-radius:4px; }
.v3-side-body::-webkit-scrollbar-thumb:hover { background:var(--p-indigo, var(--accent)); }
.v3-side-target {
  display:flex; flex-direction:column; gap:2px; padding:10px 12px; margin-bottom:4px;
  border-radius:10px; border:1px solid var(--p-border, var(--line));
  background:linear-gradient(135deg, color-mix(in srgb, var(--p-indigo, var(--accent)) 8%, transparent), color-mix(in srgb, var(--p-cyan, var(--accent)) 6%, transparent));
}
.v3-side-target-ico { font-size:16px; }
.v3-side-target-name { font-size:13px; font-weight:700; color:var(--p-text, var(--text)); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.v3-side-target-sub { font-size:10.5px; color:var(--p-muted, var(--muted)); }
.v3-side-sec { margin:10px 2px 4px; font-size:10.5px; letter-spacing:.08em; color:var(--p-faint, var(--muted)); }
.v3-side-filehead { display:flex; align-items:center; gap:8px; padding:2px 2px 8px; border-bottom:1px dashed var(--p-border, var(--line)); margin-bottom:6px; }
.v3-side-filename { flex:1; min-width:0; font-size:13px; font-weight:700; color:var(--p-text, var(--text)); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.v3-side-links { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
.v3-side-tip { margin-top:auto; padding-top:12px; font-size:10.5px; line-height:1.7; color:var(--p-faint, var(--muted)); }
.v3-act {
  display:flex; align-items:center; gap:9px; width:100%; text-align:left;
  padding:8px 11px; border-radius:9px; border:1px solid var(--p-border, var(--line));
  background:var(--p-surface2, var(--panel2)); color:var(--p-text, var(--text));
  font-size:12.5px; cursor:pointer; transition:.15s;
}
.v3-act:hover { border-color:var(--p-indigo, var(--accent)); color:var(--p-indigo, var(--accent)); transform:translateY(-1px); }
.v3-act:focus-visible { outline:2px solid var(--p-indigo, var(--accent)); outline-offset:1px; }
.v3-act[disabled] { opacity:.45; cursor:not-allowed; transform:none; }
.v3-act.primary {
  background:linear-gradient(135deg, var(--p-indigo, var(--accent-solid)), var(--p-blue, var(--accent-solid)));
  border-color:transparent; color:#fff; font-weight:600;
  box-shadow:0 4px 12px color-mix(in srgb, var(--p-indigo, var(--accent)) 25%, transparent);
}
.v3-act.primary:hover { filter:brightness(1.08); color:#fff; }
.v3-act-ico { font-size:14px; width:18px; text-align:center; flex-shrink:0; }
.v3-act-link {
  padding:5px 10px; border-radius:99px; border:1px solid var(--p-border, var(--line));
  background:transparent; color:var(--p-muted, var(--muted)); font-size:11.5px; cursor:pointer;
}
.v3-act-link:hover { color:var(--p-indigo, var(--accent)); border-color:var(--p-indigo, var(--accent)); }
/* 收起后的右缘把手：一键唤回边栏 */
.v3-side-reopen {
  position:absolute; right:0; top:50%; transform:translateY(-50%);
  width:22px; padding:12px 0; border:1px solid var(--p-border, var(--line)); border-right:none;
  border-radius:8px 0 0 8px; background:var(--p-surface, var(--panel)); color:var(--p-muted, var(--muted));
  cursor:pointer; z-index:var(--z-raised, 5); font-size:12px;
}
.v3-side-reopen:hover { color:var(--p-indigo, var(--accent)); border-color:var(--p-indigo, var(--accent)); }

/* 窄屏：边栏改为覆盖层（不挤压列表），宽度上限放宽到视口 */
@media (max-width: 900px) {
  .v3-side { position:absolute; right:0; top:0; bottom:0; z-index:var(--z-drawer, 40); box-shadow:var(--p-shadow, 0 12px 32px rgba(20,29,51,.18)); max-width:86vw; }
}
`
document.head.appendChild(styleEl)

/* ================= 右侧详情面板（preview slot） ================= */
const detailStyle = document.createElement('style')
detailStyle.textContent = `
.v3-detail { width: 320px; border-left: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; overflow: hidden; flex-shrink: 0; }
.v3-detail-head { padding: 12px 14px; border-bottom: 1px solid var(--line); display: flex; align-items: center; gap: 8px; }
.v3-detail-head .v3-detail-name { flex: 1; font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v3-detail-close { cursor: pointer; color: var(--muted); }
.v3-detail-close:hover { color: var(--danger); }
.v3-detail-body { flex: 1; overflow: auto; padding: 12px 14px; }
.v3-detail-kv { display: flex; gap: 8px; padding: 5px 0; font-size: 12.5px; border-bottom: 1px dashed var(--line); }
.v3-detail-kv .k { flex-shrink: 0; width: 62px; color: var(--muted); }
.v3-detail-kv .v { word-break: break-all; }
.v3-detail-tags { margin-top: 10px; }
.v3-detail-tags .v3-detail-tag { display: inline-block; margin: 2px 4px 2px 0; padding: 2px 9px; border-radius: 10px; background: var(--accent-soft, rgba(90,130,200,.14)); color: var(--accent); font-size: 11.5px; }
.v3-detail-tags input { width: 100%; padding: 5px 9px; margin-top: 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font-size: 12px; outline: none; }
/* 反向链接条目（§2.4）：可点击定位到来源文件 */
.v3-bl-item { padding: 4px 7px; margin-top: 3px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel2); cursor: pointer; }
.v3-bl-item:hover { border-color: var(--accent); }
.v3-bl-name { font-size: 12px; color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v3-bl-snippet { font-size: 11.5px; color: var(--muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v3-detail-actions { margin-top: 12px; display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.v3-detail-act { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 9px 4px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel2); cursor: pointer; font-size: 11.5px; color: var(--text); position: relative; }
.v3-detail-act:hover { border-color: var(--accent); color: var(--accent); }
.v3-detail-act .v3-detail-act-ico { font-size: 17px; }
.v3-detail-act.dev { cursor: not-allowed; opacity: .55; }
.v3-detail-act.dev:hover { border-color: var(--line); color: var(--text); }
.v3-detail-act .v3-dev-badge { position: absolute; top: -6px; right: -6px; font-size: 9px; background: var(--warn); color: #fff; border-radius: 8px; padding: 0 5px; line-height: 14px; }
`
document.head.appendChild(detailStyle)
