/* @layer: transitional-shim
 * @host-contract: pdlInsertsApply, PDL_THEME_RAW.slots, PDL_SLOTS
 * @shim-until: Host PDL engine preserves slot plugin ref nodes across insert passes without mutating base slots (clowder-ai#2427). */
/* 石墨 · 主题里接住插件入口的引用节点，每次重算插入时都还在。
   石墨用只带 ref 的节点决定插件入口摆在哪：记忆插件那一行藏在侧栏里，存储空间治理和问题反馈挪进设置的「系统」组
   （推导脚本，theme.yaml 的 slots）。引擎遇到这种节点，就用插件的入口替换它（pdl.js，pdlInsertsApply）。
   用户没有自己的布局文档时，生效的入口表就是主题声明的那一份，不是拷贝（tree.js，pdlEffectiveSync），替换直接落在声明上；
   下一次重算（又一个插件登记、插件的子树取回来）先拿掉所有插进来的节点，替换后的那个也在其中，引用就没了，
   入口回到插件自己的锚点（侧栏顶上）。这里在每次重算之前，把声明里由引用换来的节点换回主题原来的引用节点。
   同一个入口表里只要声明了指向某个插件入口的引用，插件的入口就只会落在引用处，所以表里带它的 ins 的节点都是引用换来的。
   已报给上游（zts212653/clowder-ai#2427）；引擎改成不动主题声明之后，这一支可以删掉。 */
'use strict';
(function () {
  const apply = pdlInsertsApply;
  pdlInsertsApply = function () {
    const raw = (typeof PDL_THEME_RAW !== 'undefined' && PDL_THEME_RAW.slots) || {};
    Object.keys(raw).forEach(function (slot) {
      const declared = raw[slot] && raw[slot].kids, live = PDL_SLOTS[slot] && PDL_SLOTS[slot].kids;
      if (!Array.isArray(declared) || !Array.isArray(live)) return;
      declared.forEach(function (node) {
        if (!node || !/^plugin:/.test(node.ref || '')) return;
        const at = live.findIndex(function (x) { return x && x.ins === node.ref; });
        if (at >= 0) live.splice(at, 1, pdlThemeText(node));
      });
    });
    return apply.apply(this, arguments);
  };
})();
