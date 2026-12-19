/* @layer: transitional-shim
 * @host-contract: PDL_BLOCKS.frame and clowder-plugin-ui/v1 theme bridge
 * @shim-until: Official storage-governance and feedback plugins adopt full clowder-plugin-ui/v1 layout/typography tokens and PDL frame declares live-island/nav-restore natively. */
/* 石墨 · 插件自己的页面（插件框里的 HTML）换成石墨的样子。
   官方插件「存储空间治理」「问题反馈」的界面是插件给的一整份 HTML，宿主把它放进沙箱里的 iframe（srcdoc），
   外面的样式进不去。这里在画框的时候（组件库的 frame 块）给这两个插件的 HTML 末尾接上一份石墨的样式，再接一小段脚本，
   向宿主报「准备好了」（插件界面协议 clowder-plugin-ui/v1 的 ready）：宿主随即把当前主题的颜色、字体、圆角发给这个框，
   换深浅色时再发（pdl-app/plugins.js 的 sendTheme）；脚本把它们写到框的根上，样式里直接用宿主的变量名。
   插件自己的颜色变量（问题反馈的 --feedback-*）在样式里指到宿主的变量上；存储空间治理自己会把宿主的颜色映射进来，这里只改摆法。
   样式挂在插件页面的类名上：插件改了结构，认不出来的部分回到插件自己的样子，不会坏。字体：框里不能加载网络字体（宿主给框的 CSP
   没有 font-src），Geist 用不上，西文落到系统字体（和 Geist 最接近的那一套），中文照旧是系统中文字体。
   接上的东西每次一样：框的 srcdoc 不变，重画不会让它重载。 */
'use strict';
(function () {
  /* 框里的小脚本。向宿主要主题：只认宿主发来、带着这个框的 nonce（window.name）的 theme 消息。
     lead 是页头里放「把侧栏叫回来」按钮的地方（选择器）：宿主说要显示（窄屏、收起侧栏时）就在它最前面放一个，点了告诉宿主，
     宿主执行和页头上那个按钮同一个动作（下面的 navWant）。按钮在框里，跟着标题滚走，和别的页头一样。 */
  function bridge(lead) {
    return '<script>(function(){var C="clowder-plugin-ui/v1",G="graphite-frame",n=window.name,r=document.documentElement,L=' + JSON.stringify(lead || '') + ',nb=null;' +
      'function nav(d){var at=L&&document.querySelector(L);if(!at)return;' +
      'if(!d.show){if(nb){nb.remove();nb=null}return}' +
      'if(!nb){nb=document.createElement("button");nb.type="button";nb.className="g-nav";nb.addEventListener("click",function(){parent.postMessage({channel:G,nonce:n,type:"nav"},"*")})}' +
      'nb.innerHTML=d.svg||"";nb.setAttribute("aria-label",d.label||"");nb.title=d.label||"";if(at.firstElementChild!==nb)at.insertBefore(nb,at.firstElementChild)}' +
      'addEventListener("message",function(e){var d=e.data;if(e.source!==parent||!d||d.nonce!==n)return;' +
      'if(d.channel===G&&d.type==="nav")return nav(d);if(d.channel!==C||d.type!=="theme")return;' +
      'var t=d.tokens||{};Object.keys(t).forEach(function(k){r.style.setProperty(k,t[k])});' +
      'r.style.colorScheme=d.mode==="dark"?"dark":"light";r.setAttribute("data-g-mode",d.mode)});' +
      'parent.postMessage({channel:C,nonce:n,type:"ready"},"*")})()<\/script>';
  }

  // 两份都用的：字号阶梯（石墨色板的 --fs-*）、跨平台字体栈、细滚动条、原生下拉选项底色与焦点环
  const KIT = `
:root {
  color-scheme: light dark;
  --g-xs: 11px; --g-s: 12px; --g-m: 12.5px; --g-l: 13px; --g-xl: 14px; --g-title: 15px; --g-hero: 20px;
  --g-sans: -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
  --g-mono: ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", monospace;
  --g-soft: color-mix(in srgb, var(--fg-strong, #18181b) 7%, transparent);
  --g-soft-hover: color-mix(in srgb, var(--fg-strong, #18181b) 12%, transparent);
  --g-arrow: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='m3 4.5 3 3 3-3' fill='none' stroke='%238b8b95' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
}
html, body, button, input, select, textarea { font-family: var(--g-sans); }
select option, select optgroup { background-color: var(--bg-raised, #ffffff); color: var(--fg-strong, #18181b); }
:focus-visible { outline: 2px solid var(--focus, #8b8b95); outline-offset: 2px; }
@supports not selector(::-webkit-scrollbar) {
  * { scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--fg-muted, #6b6b75) 32%, transparent) transparent; }
}
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
::-webkit-scrollbar-thumb { border-radius: 999px; background: color-mix(in srgb, var(--fg-muted, #6b6b75) 28%, transparent); }
::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--fg-muted, #6b6b75) 48%, transparent); }
`;

  const STORAGE = `
html, body { background: var(--bg-page, #fbfbfc); }
body { font-size: var(--g-l); line-height: 1.55; }
.mono, .path-text, .worktree-label, .retention-path, .drawer-path { font-family: var(--g-mono); }

/* 页头：和设置里别的整页一样，标题 15 / 600 落在主区左边距上；不要副标题和下面那条线 */
.page { width: 100%; padding: 0 24px 48px; }
.page-head { min-height: 0; padding: 22px 0 6px; border-bottom: 0; }
.page-title { font-size: var(--g-title); font-weight: 600; }
.page-sub { display: none; }
.scan-meta { color: var(--muted); font-size: var(--g-s); }
/* 窄屏、收起侧栏时标题前面的「把侧栏叫回来」（宿主送来的，见下面的 navSend）：和别的页头上那个一样大，离标题 16 */
.g-nav { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 28px; height: 28px; margin-right: 6px; padding: 0; border: 0; border-radius: 7px; background: none; color: var(--fg-strong); cursor: pointer; }
.g-nav:hover { background: var(--surface-hover); }

/* 按钮：浅墨底、主按钮墨色实底，32 高、圆角 7、12.5 / 500 */
.btn { height: 32px; padding: 0 12px; border: 0; border-radius: 7px; font-size: var(--g-m); font-weight: 500; }
.btn.secondary { border: 0; background: var(--g-soft); color: var(--fg-strong); }
.btn.secondary:hover:not(:disabled) { background: var(--g-soft-hover); }
.btn.ghost { background: none; color: var(--fg); }
.btn.ghost:hover:not(:disabled) { background: var(--surface-hover); }
.btn.danger-text { background: var(--danger-soft, color-mix(in srgb, var(--critical) 12%, transparent)); color: var(--critical); }

/* 提示、进度、空状态：不装卡片 */
.notice { margin-top: 12px; padding: 8px 12px; border: 0; border-radius: 8px; background: var(--surface-field); font-size: var(--g-l); }
.progress-card { margin-top: 20px; padding: 0; border: 0; border-radius: 0; background: none; }
.progress-head strong { font-size: var(--g-l); font-weight: 600; }
.progress-meta, .progress-estimate, .progress-current { font-size: var(--g-s); }
.bar { height: 4px; margin-top: 10px; border-radius: 2px; }
.bar > span { border-radius: 2px; }
.empty-state { padding: 64px 0 40px; border: 0; border-radius: 0; background: none; }
.empty-title { margin-bottom: 4px; font-size: var(--g-title); font-weight: 600; }
.empty-body, .empty-note { font-size: var(--g-l); }

/* 容量：平铺在纸面上；大数 20 / 600，其余数 15 / 600；条细成一道，颜色还是各类别的（数据才用彩色） */
.hero-card { gap: 12px 24px; margin-top: 20px; padding: 0; border: 0; border-radius: 0; background: none; box-shadow: none; }
.totals { gap: 4px 32px; }
.stat-label, .stat-note { font-size: var(--g-s); }
.stat-value { margin-top: 2px; font-size: var(--g-title); font-weight: 600; line-height: 1.3; }
.stat-primary .stat-value { font-size: var(--g-hero); font-weight: 600; }
.capacity-readout { min-height: 0; margin: 0 0 8px; padding: 0; border-radius: 0; background: none; font-size: var(--g-s); }
.capacity-stack { height: 8px; gap: 2px; padding: 0; border-radius: 4px; background: var(--surface-field); }
.capacity-segment { min-width: 2px; border-radius: 0; }
.capacity-legend { gap: 2px; margin: 8px -8px 0; }
.capacity-note { margin-top: 0; }

/* 分段、筛选：同一种安静的标签（平时一行灰字，选中的垫一块底色、字重一档） */
.volume-pills, .governance-tabs, .view-switch { gap: 2px; padding: 0; border-radius: 0; background: none; }
.volume-pill, .governance-tabs .btn, .view-switch .btn, .capacity-chip, .category-chip {
  height: 26px; min-height: 26px; padding: 0 9px; border: 0; border-radius: 6px; background: none; box-shadow: none;
  color: var(--muted); font-size: var(--g-m); font-weight: 400;
}
.capacity-chip, .category-chip { padding: 0 8px; }
.capacity-chip { color: var(--fg); }
:is(.volume-pill, .governance-tabs .btn, .view-switch .btn, .capacity-chip, .category-chip):hover { background: var(--surface-hover); color: var(--fg-strong); }
:is(.volume-pill[aria-pressed="true"], .governance-tabs [aria-selected="true"], .view-switch .btn[aria-pressed="true"], .capacity-chip[aria-pressed="true"], .category-chip[aria-pressed="true"]) {
  border-color: transparent; background: var(--surface-selected); box-shadow: none; color: var(--fg-strong); font-weight: 500;
}
.view-switch .view-label { color: var(--muted); font-size: var(--g-s); }
.category-filters:not(:empty) { margin: 0 -8px 8px; }

/* 三个治理入口：一列平铺的行（图标、名字、一句现状，行尾去哪儿），行里的字落在标题的左边线上，行间一条细线 */
.governance-cards { display: flex; flex-direction: column; gap: 0; margin: 24px -12px 0; padding: 0; border: 0; border-radius: 0; background: none; }
.governance-card {
  position: relative; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; grid-template-rows: none; align-items: center; justify-items: stretch;
  gap: 12px; min-height: 44px; padding: 0 12px; border: 0; border-radius: 8px; background: none; box-shadow: none;
}
.governance-card:hover { border-color: transparent; background: var(--surface-hover); box-shadow: none; }
.governance-card + .governance-card::before { content: ""; position: absolute; inset: 0 12px auto; border-top: 1px solid var(--hairline); }
.governance-card:hover::before, .governance-card:hover + .governance-card::before { border-top-color: transparent; }
.governance-card-title { gap: 10px; color: var(--fg-strong); font-size: var(--g-l); font-weight: 400; }
.governance-card-title svg { width: 16px; height: 16px; stroke-width: 1.5; }
.governance-summary { overflow: hidden; color: var(--muted); font-size: var(--g-s); text-overflow: ellipsis; white-space: nowrap; }
.governance-card-action { align-self: center; color: var(--muted); font-size: var(--g-s); font-weight: 400; }
.governance-card:hover .governance-card-action { color: var(--fg-strong); }

/* 文件：小节标题 13 / 600，不装卡片；表格平铺，表头一行灰的小字 */
.data { margin-top: 32px; }
.section-title { font-size: var(--g-l); font-weight: 600; }
.section-note, .section-empty, .scope-note { font-size: var(--g-s); }
.explorer { padding: 0; border: 0; border-radius: 0; background: none; }
.section-head { margin-bottom: 8px; }
.toolbar { gap: 8px; margin-bottom: 8px; }
.input { height: 32px; padding: 0 10px; border: 1px solid transparent; border-radius: 7px; background: var(--surface-field); color: var(--fg-strong); font-size: var(--g-l); }
.input:focus { outline: 2px solid var(--focus); outline-offset: -2px; }
.input::placeholder { color: var(--fg-disabled, var(--muted)); }
select.input { appearance: none; padding-right: 26px; background: transparent var(--g-arrow) no-repeat right 8px center / 12px; color: var(--fg); cursor: pointer; }
select.input:hover { background-color: var(--surface-hover); }
.toolbar :is(.select, .wide-select) { flex: none; width: auto; min-width: 0; max-width: 260px; }
.table-wrap { margin-inline: -12px; border: 0; border-radius: 0; background: none; }
.data-table { font-size: var(--g-l); }
.data-table th { padding: 6px 12px; border-bottom: 1px solid var(--hairline); background: var(--bg-page, var(--canvas)); color: var(--muted); font-size: var(--g-xs); font-weight: 400; letter-spacing: 0; }
.data-table td { padding: 8px 12px; border-bottom: 1px solid var(--hairline); }
.data-table tbody tr:last-child td { border-bottom: 0; }
.data-table .usage { font-weight: 500; }
.file-row:hover td { background: var(--surface-hover); }
.tag, .row-flag { padding: 0; border-radius: 0; background: none; color: var(--muted); font-size: var(--g-s); }
.type-disk-image { background: none; color: var(--fg); }
.path-text { font-size: var(--g-s); }
.table-empty, .table-loading { border: 0; border-radius: 0; background: none; font-size: var(--g-l); }
.pager { margin-top: 12px; }
.pager-text { font-size: var(--g-s); }

/* 折叠的几块（扫描范围、没扫到的）：一行，指到垫底色；展开的内容和这一行的字对齐 */
.scope-section { margin-top: 32px; }
#unscanned, #registered-sources { margin-top: 20px; }
.fold { overflow: visible; margin-inline: -12px; border: 0; border-radius: 0; background: none; }
.fold summary { min-height: 40px; padding: 0 12px; border-radius: 8px; font-size: var(--g-l); font-weight: 400; }
.fold summary:hover { background: var(--surface-hover); }
.fold summary::after { color: var(--muted); }
.fold-hint { font-size: var(--g-s); }
.fold-body { padding: 0 12px 6px; }
.fold-row { padding: 8px 0; font-size: var(--g-s); }
.fold-note { padding: 8px 12px; font-size: var(--g-s); }
.omission-summary { padding: 8px 12px 4px; }
.omission-chip { border: 0; background: var(--surface-field); }
.omission-group { padding: 0 12px; }

/* 抽屉（文件详情、治理）和确认框：浮起的白面，没有描边 */
.drawer { border-left: 0; background: var(--bg-raised, var(--surface-card)); box-shadow: var(--shadow-float, -8px 0 30px rgb(0 0 0 / 12%)); }
.drawer-card { padding: 16px 20px 24px; }
.drawer-head { margin-bottom: 12px; }
.drawer-title { font: 600 var(--g-title)/1.3 var(--g-sans); }
.drawer-path { padding: 8px 10px; border: 0; border-radius: 7px; background: var(--surface-field); font-size: var(--g-s); }
.detail-row { padding: 8px 0; }
.detail-label { font-size: var(--g-s); }
.detail-value { font-size: var(--g-l); }
.drawer-note { font-size: var(--g-s); }
.governance-drawer-head { align-items: center; padding: 12px 16px 12px 20px; border-bottom: 1px solid var(--hairline); background: var(--bg-raised, var(--surface-card)); }
.governance-tabs { margin-left: -9px; }
.close-button { width: 32px; padding: 0; font-size: 18px; font-weight: 400; }
.governance-panel { padding: 16px 20px 24px; }
.governance-panel section + section { margin-top: 20px; padding-top: 16px; }
.governance-form label { color: var(--fg); font-size: var(--g-l); }
.switch { width: 32px; height: 18px; padding: 2px; border: 0; background: var(--g-soft-hover); }
.switch::before { width: 14px; height: 14px; background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / 20%); }
.switch:checked::before { transform: translateX(14px); }
.retention-row { padding: 10px 0; }
#governance-scrim { background: rgb(0 0 0 / 16%); }
dialog { padding: 24px; border: 0; border-radius: 14px; background: var(--bg-raised, var(--surface-card)); box-shadow: var(--shadow-float, 0 12px 32px rgb(0 0 0 / 14%)); color: var(--fg); font-size: var(--g-l); }
dialog .section-title { font-size: var(--g-title); }
dialog .head-actions { justify-content: flex-end; margin-top: 16px; }
@media (max-width: 640px) { .page { padding: 0 16px 32px; } }
`;

  const FEEDBACK = `
/* 插件的暖色换成石墨的墨色和纸面：底是浮起的白面（弹窗），输入框垫 4% 的墨色，线是 8% 的墨色 */
:root {
  --feedback-canvas: var(--bg-raised, #ffffff);
  --feedback-surface: var(--bg-raised, #ffffff);
  --feedback-ink: var(--fg-strong, #18181b);
  --feedback-muted: var(--fg-muted, #6b6b75);
  --feedback-border: var(--line, color-mix(in oklab, #18181b 8%, transparent));
  --feedback-accent: var(--accent, #18181b);
  --feedback-on-accent: var(--fg-on-accent, #ffffff);
  --feedback-soft: var(--bg-field, color-mix(in oklab, #18181b 4%, transparent));
  --feedback-danger: var(--danger, #cf222e);
  --feedback-danger-bg: var(--danger-soft, #fbe4e4);
  font: 400 var(--g-l)/1.55 var(--g-sans);
}
:focus-visible { outline-color: var(--focus, #8b8b95); }

/* 页头和底栏：和石墨的弹窗一样不画分隔线，左右 24；标题 15 / 600，不要副标题 */
header { padding: 20px 24px 8px; border-bottom: 0; }
#app > header { padding-inline-end: 56px; }
h1 { font-size: var(--g-title); font-weight: 600; }
h2 { font-size: var(--g-l); font-weight: 600; }
.heading-row p { display: none; }
/* 页头右边的「新建反馈」「反馈记录」是两个去处，不是分段：同一种安静的文字按钮，指到垫底色 */
.feedback-nav { gap: 2px; }
.feedback-nav :is(.text, .secondary) { min-height: 26px; padding: 0 9px; border: 0; border-radius: 6px; background: none; color: var(--feedback-muted); font-size: var(--g-m); font-weight: 400; }
.feedback-nav :is(.text, .secondary):hover { background: var(--bg-hover, var(--feedback-soft)); color: var(--feedback-ink); }
.content { padding: 8px 24px 16px; }
footer { gap: 8px; padding: 12px 24px 20px; border-top: 0; }
.label, .feedback-types legend { color: var(--feedback-muted); font-size: var(--g-s); font-weight: 400; }
.hint, footer p { font-size: var(--g-s); }

/* 输入框：垫底色、不描边、圆角 7 */
input[type=text], textarea, select, .prefixed-title { border: 1px solid transparent; border-radius: 7px; background: var(--feedback-soft); font-size: var(--g-l); }
input[type=text]:focus, textarea:focus, select:focus, .prefixed-title:focus-within { outline: 2px solid var(--focus, #8b8b95); outline-offset: -2px; }
.prefixed-title input:focus { outline: 0; }
textarea { padding: 8px 10px; }
textarea.material { font-size: var(--g-s); }
::placeholder { color: var(--fg-disabled, #9a9aa5); }

/* 反馈类型：安静的标签，圆点藏起来（还是那两个单选框，键盘照常走） */
.feedback-types { gap: 2px; }
.feedback-types legend { margin-right: 10px; }
.feedback-types label { position: relative; min-height: 26px; padding: 0 9px; border: 0; border-radius: 6px; color: var(--feedback-muted); font-size: var(--g-m); }
.feedback-types label:hover { background: var(--bg-hover, var(--feedback-soft)); color: var(--feedback-ink); }
.feedback-types label:has(input:checked) { background: var(--bg-selected, var(--feedback-soft)); color: var(--feedback-ink); font-weight: 500; }
.feedback-types label:has(input:focus-visible) { outline: 2px solid var(--focus, #8b8b95); outline-offset: 1px; }
.feedback-types input { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; }

/* 按钮：浅墨底，主按钮墨色实底，32 高、圆角 7、12.5 / 500；文字按钮是灰字 */
.primary, .secondary { min-height: 32px; padding: 0 12px; border: 0; border-radius: 7px; font-size: var(--g-m); font-weight: 500; }
.primary { background: var(--feedback-accent); color: var(--feedback-on-accent); }
.primary:hover { filter: none; background: var(--accent-hover, #000000); }
.secondary { background: var(--g-soft); color: var(--feedback-ink); }
.secondary:hover { filter: none; background: var(--g-soft-hover); }
.text { color: var(--feedback-muted); font-size: var(--g-s); font-weight: 400; }
.text:hover { filter: none; color: var(--feedback-ink); }
summary { color: var(--feedback-muted); }

/* 提示、出错、标记 */
.notice, .analysis-progress { border-radius: 8px; }
.error { border-radius: 8px; font-size: var(--g-l); }
.badge, .status { border-radius: 6px; background: var(--feedback-soft); color: var(--feedback-muted); font-size: var(--g-xs); }
.status-unknown, .status-upload_failed, .status-failed { color: var(--feedback-danger); background: var(--feedback-danger-bg); }

/* 图片、报告：细线、圆角 10；报告不用衬线字 */
.picture { border-color: var(--feedback-border); border-radius: 8px; }
.picture a, .review-image-actions a, .issue-confirmed a, .history-actions a { color: var(--feedback-ink); text-decoration: underline; text-underline-offset: 2px; }
.report-preview, .review-reader, .review-image-stage { border-color: var(--feedback-border); border-radius: 10px; }
.report-preview { color: var(--fg, #3a3a41); font-size: var(--g-xl); }
.review-reading-page .report-preview { font-size: var(--g-xl); }
.review-reading-page .report-preview :is(h1, h2), .report-preview :is(h2, h3) { font-family: var(--g-sans); }
.report-preview h2 { font-size: var(--g-title); }
.report-preview h3 { font-size: var(--g-l); }
.report-table table { font-size: var(--g-l); }
.review-side h2, .review-image-heading h2 { font-size: var(--g-l); }

/* 反馈记录：一列平铺的行，行间一条细线 */
.history-list { gap: 0; }
.history-item { padding: 12px 0; border: 0; border-bottom: 1px solid var(--feedback-border); border-radius: 0; background: none; }
.history-item h2 { font-size: var(--g-l); font-weight: 500; }
.history-empty { padding: 48px 12px; }
.history-empty p { color: var(--feedback-muted); font-size: var(--g-m); }
.history-actions a { font-size: var(--g-s); }
.issue-confirmed h2, .supplemental h2 { font-size: var(--g-title); }
.supplemental-card { border-color: var(--feedback-border); }
`;

  const STYLES = { 'official.storage-governance': STORAGE, 'official.feedback': FEEDBACK };
  const LEAD = { 'official.storage-governance': '.page-head .head-copy' };
  const TAIL = {};
  Object.keys(STYLES).forEach(function (pk) { TAIL[pk] = '<style data-g-frame>' + KIT + STYLES[pk] + '</style>' + bridge(LEAD[pk]); });

  /* 存储空间治理在石墨里开在设置的主区（g1-refs、推导脚本里的 nav.settings）。主区每次重画都整块重新生成，框跟着重建，
     插件里打开的抽屉、滚到的位置、填了一半的表单都会丢；插件自己的位置（盖住整个窗口的那一层）重画时不动它。
     引擎给这种情况留了口子：带 data-live-island 的节点重画时原样挪回去（core.js 的 holdPark / holdPlace），框里的页面不重载；
     srcdoc 变了（插件给了新内容）照旧按新的重载。只给开在主区的这一个框加。
     它也是主区里一整页、没有宿主的页头：data-g-nav 标出来，给它送「把侧栏叫回来」的按钮。 */
  const LIVE = { 'storageGovernance.page': 1 };

  /* 两件事都在画框这一步做（组件库的 frame 块）：框的键是插件的视图名，视图记着是哪个插件的。
     不包 VM.pluginFrame：VM 是登记读取的代理，取出来的是它的包装，还按参数缓存结果，包在外面会和里面那层串。 */
  let mine = null;
  function hook() {
    const draw = PDL_BLOCKS.frame;
    if (typeof draw !== 'function' || draw === mine) return;
    mine = PDL_BLOCKS.frame = function (b, sc, root) {
      const key = b && b.key, view = key != null && PDL_VIEWS[key], tail = view && TAIL[view.plugin];
      const out = draw.call(this, tail && typeof b.html === 'string' ? Object.assign({}, b, { html: b.html + tail }) : b, sc, root);
      if (!LIVE[key] || typeof out !== 'string' || out.indexOf('<iframe ') !== 0 || out.indexOf(' srcdoc="') < 0) return out;
      return '<iframe data-live-island data-island="g-frame:' + h(key) + '" data-g-nav ' + out.slice(8);
    };
  }
  hook();
  beforeRender(hook);

  /* 「把侧栏叫回来」：和页头上的按钮（g1-navback.js，出不出现见 g2-shell.css）同一个规矩——侧栏是抽屉（960 宽以下）时
     「打开列表」，宽屏收起了侧栏时「展开侧栏」，都不是就不放。图标和名字由宿主给，和页头上的一样。 */
  const NARROW = matchMedia('(max-width: 960px)');
  function navWant() {
    if (document.querySelector('.g-shell.app > .app-topbar')) return null;
    if (NARROW.matches) return { path: 's.navOpen', label: tc('chatHeader.openList') };
    if (document.querySelector('.g-shell.app > .nav.cafe-hidden')) return { path: 'cs.navHidden', label: tc('chatHeader.expandNav') };
    return null;
  }
  function navSend(force) {
    const want = navWant(), v = want ? want.path : '';
    document.querySelectorAll('iframe[data-g-nav]').forEach(function (f) {
      if (!f.contentWindow || (!force && f.gNav === v)) return;
      f.gNav = v;
      f.contentWindow.postMessage({ channel: 'graphite-frame', nonce: f.name, type: 'nav', show: !!want, label: want ? want.label : '', svg: want ? icon('menu', 16) : '' }, '*');
    });
  }
  onRender(function () { navSend(false); });
  NARROW.addEventListener('change', function () { navSend(false); });
  window.addEventListener('message', function (e) {
    const d = e.data, f = d && Array.prototype.find.call(document.querySelectorAll('iframe[data-g-nav]'), function (x) { return x.contentWindow === e.source; });
    if (!f) return;
    if (d.channel === 'clowder-plugin-ui/v1' && d.type === 'ready') { f.gNav = null; navSend(false); return; }   // 框（重新）加载好了：之前送的没收到
    if (d.channel === 'graphite-frame' && d.nonce === f.name && d.type === 'nav') { const want = navWant(); if (want) A.toggle({ path: want.path }); }
  });
})();
