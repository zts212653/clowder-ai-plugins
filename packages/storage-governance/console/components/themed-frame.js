/*
 * This component supplies the Host's resolved presentation tokens to the
 * sandboxed HTML. The existing frame renderer delivers them on load and update.
 */
(function () {
  function themeMessage() {
    const page = document.documentElement;
    const theme = getComputedStyle(page);
    const tokens = {
      '--canvas': '--bg-page',
      '--surface-subtle': '--bg-nav',
      '--surface-card': '--bg-group',
      '--surface-field': '--bg-field',
      '--surface-hover': '--bg-hover',
      '--surface-selected': '--bg-selected',
      '--scrim': '--bg-scrim',
      '--shadow-raised': '--shadow-raised',
      '--hairline': '--line',
      '--hairline-strong': '--line-strong',
      '--fg-strong': '--fg-strong',
      '--body': '--fg',
      '--muted': '--fg-muted',
      '--primary': '--accent',
      '--primary-active': '--accent-hover',
      '--primary-soft': '--accent-soft',
      '--on-primary': '--fg-on-accent',
      '--success': '--ok',
      '--warning': '--warn',
      '--critical': '--danger',
      '--info': '--accent-fg',
      '--focus': '--focus',
      '--switch-on': '--switch-on',
      '--sans': '--font-text',
      '--mono': '--font-mono',
    };
    const colors = Object.fromEntries(
      Object.entries(tokens).map(([local, host]) => [local, theme.getPropertyValue(host).trim()]),
    );
    colors['--info'] ||= colors['--primary'];
    colors['--sans'] = colors['--sans']
      .split(',')
      .filter((font) => !/^(?:["'])?(?:Microsoft YaHei|微软雅黑)(?:["'])?$/i.test(font.trim()))
      .join(',');
    const mode = page.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    return { type: 'storage-governance.theme', mode, colors };
  }

  PDL_COMPONENTS['plugin:official.storage-governance/themed-frame'] = function (props, scope, root) {
    // Subscribe the frame to the Host's live `clowder-plugin-ui/v1` theme
    // channel as well as the legacy `storage-governance.theme` message. A
    // bare component frame does not inherit `data-frame-on-message` from the
    // view declaration, so without this the iframe stayed light after a
    // no-refresh theme switch (DEF-017).
    return pvBlocks([
      {
        type: 'frame',
        tall: true,
        key: 'storageGovernance.page',
        html: props.html,
        title: props.title,
        message: themeMessage(),
        on: { message: 'pluginFrameMessage' },
      },
    ], scope, root);
  };

  function syncThemedFrame() {
    const frame = document.querySelector('iframe[data-frame-key="storageGovernance.page"]:not([inert] *)');
    if (!frame) return;
    // A palette switch can update only the Host root styles without redrawing this view.
    const message = JSON.stringify(themeMessage());
    if (frame.getAttribute('data-frame-message') === message) return;
    frame.setAttribute('data-frame-message', message);
    frameMessage(frame);
  }

  onRender(syncThemedFrame);
  if (typeof PDL_THEME_SYNC !== 'undefined') PDL_THEME_SYNC.push(syncThemedFrame);
  if (typeof MutationObserver === 'function') {
    let pendingSync = false;
    new MutationObserver(function () {
      if (typeof requestAnimationFrame !== 'function') {
        syncThemedFrame();
        return;
      }
      if (pendingSync) return;
      pendingSync = true;
      requestAnimationFrame(function () {
        pendingSync = false;
        syncThemedFrame();
      });
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-skin', 'style', 'class'],
    });
  }
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemedFrame);
  }
})();
