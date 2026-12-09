PDL_COMPONENTS['plugin:official.paas-easter-egg/workbench'] = function (props, scope, root) {
  const view = pvDeep(props, root, scope);
  const item = view.export;
  const ready = item && item.threadId === view.threadId && /^paas-[a-f0-9]{32}$/.test(item.id) && /^[A-Za-z0-9+/]+={0,2}$/.test(item.base64);
  // A native anchor in the workbench shell preserves the iframe's script-only sandbox.
  const download = ready
    ? '<div class="paas-easter-egg-export"><a class="btn btn-sm" href="data:text/html;charset=utf-8;base64,' +
      item.base64 + '" download="' + item.id + '.html">' + h(view.download) + '</a></div>'
    : '';
  const panel = pvBlocks([{ type: 'frame', html: view.html, title: view.title }], scope, root);
  return floatPanel({ cls: 'plugin-float paas-easter-egg-float', title: view.title, pop: 'paasEasterEgg', body: panel + download });
};
