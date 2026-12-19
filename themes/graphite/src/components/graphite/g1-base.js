/* @layer: transitional-shim
 * @host-contract: APP_CLASS, FONT_SETS, RADIUS_SETS, STYLE_DEFAULT, bgUrl, S.layout, pdlEntry
 * @shim-until: Host exposes declarative theme-level layout/wallpaper locks and localized builtin insert titles (clowder-ai#2374). */
/* 石墨 · 基础：叠在系统默认主题上。颜色在 theme.yaml 的 tokens 里，这里只放个人样式各档的取值。
   样式表里的选择器都带 .g-shell（画在 .app 外面的浮层用根节点上的 data-look），比默认主题自己的规则高一档，不用 !important。 */
'use strict';
APP_CLASS.push(function () { return 'g-shell'; });
/* 个人样式里选的还是「内置字体 / 系统字体」「紧凑 / 标准 / 圆润」，只是各自的取值换成石墨的。
   字体栈兼顾 macOS 与 Windows：内置字体在 Windows 下优先走宿主随包的可变字重 Noto Sans SC（保住 400/500/600 三档层次），缺字或未就绪时落到雅黑 UI；
   切到「系统字体」时西文先走 Segoe UI Variable / Segoe UI、中文走雅黑 UI，等宽字体末尾补齐中文无衬线回退，避免 Windows 代码块与路径里的中文落到新宋体 */
const G_SANS_BUNDLED = 'Geist, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif';
const G_SANS_SYSTEM = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif';
const G_MONO_TAIL = 'ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", monospace';
FONT_SETS.bundled = [FONT_SETS.bundled[0], G_SANS_BUNDLED, null, '"Geist Mono", ' + G_MONO_TAIL];
FONT_SETS.system = [FONT_SETS.system[0], G_SANS_SYSTEM, null, G_MONO_TAIL];
RADIUS_SETS.tight[1] = [4, 5, 8, 10]; RADIUS_SETS.normal[1] = [6, 7, 10, 14]; RADIUS_SETS.round[1] = [8, 10, 14, 18];
STYLE_DEFAULT.readSize = '14';
/* 石墨没有壁纸，也没有「两栏」布局（主题页里这两项不出现，见 g4-pages.css）。以前在别的主题下选过的偏好还存在本机：
   不拦的话 .app 会带上 bg-shell / layout-two，主区变透明、壁纸透出来，窄屏下主区被挤进一列窄的。
   只改「读出来是什么」，不碰存着的值：换回别的主题（会整页重新载入）时原样恢复 */
bgUrl = function () { return ''; };
Object.defineProperty(S, 'layout', { configurable: true, enumerable: true, get: function () { return 'three'; }, set: function () {} });
/* 默认主题插进页面里的入口，名字在它登记的那一刻就取成了字（engine/pdl.js 的 inserts），那时石墨的文案还没叠上去，
   之后再覆盖文案改不到它。成员页页头那个入口（默认主题叫「初次见面，组建你的猫猫小队」，石墨里是「组建小队」，
   文案在 i18n 的 nativeSetup.title，对话框的标题用的是同一条）在启动时照覆盖后的文案重取一次 */
const RETITLED = { 'members.detect': 'nativeSetup.title' };
onStart('boot', function () {
  document.documentElement.setAttribute('data-look', 'graphite');
  Object.keys(RETITLED).forEach(function (id) { const e = pdlEntry(id); if (e) e.title = tc(RETITLED[id]); });
  applyStyle();
});
