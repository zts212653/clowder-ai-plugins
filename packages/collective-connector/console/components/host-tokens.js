(function () {
  const channel = 'clowder-plugin-ui/v1';
  const names = [
    '--bg-page', '--bg-rail', '--bg-nav', '--bg-group', '--bg-field', '--bg-hover', '--bg-selected',
    '--line', '--line-strong', '--fg-strong', '--fg', '--fg-muted', '--accent', '--accent-hover',
    '--accent-soft', '--fg-on-accent', '--ok', '--warn', '--danger', '--focus', '--font-text', '--font-mono',
  ];
  const page = document.documentElement;
  const systemScheme = matchMedia('(prefers-color-scheme: dark)');
  const sent = new WeakMap();
  const activeFrames = 'iframe[data-frame-key^="collective."]:not([inert]):not([inert] *)';
  let pending = false;

  function frameOrigin(frame) {
    if (frame.hasAttribute('srcdoc') || !/^[a-z0-9_-]{16,128}$/i.test(frame.name)) return;
    const url = new URL(frame.src, location.origin);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password &&
        url.searchParams.get('hostOrigin') === location.origin) return url.origin;
  }

  function publish(ready) {
    const style = getComputedStyle(page);
    const mode = page.dataset.theme === 'dark' || page.dataset.theme === 'light'
      ? page.dataset.theme : systemScheme.matches ? 'dark' : 'light';
    const tokens = Object.fromEntries(names.map((name) => {
      const value = style.getPropertyValue(name).trim();
      return [name, name.startsWith('--font-') ? value.split(',').filter(
        (font) => !/["']?(?:Microsoft YaHei|微软雅黑)["']?/i.test(font),
      ).join(',') : value];
    }));
    const signature = JSON.stringify([mode, tokens]);
    document.querySelectorAll(activeFrames).forEach((frame) => {
      const origin = frameOrigin(frame);
      if (!origin || !frame.contentWindow) return;
      if (ready && (ready.source !== frame.contentWindow || ready.origin !== origin ||
          ready.data.nonce !== frame.name)) return;
      const key = JSON.stringify([origin, frame.name, signature]);
      if (!ready && sent.get(frame) === key) return;
      frame.contentWindow.postMessage({ channel, nonce: frame.name, type: 'host-tokens', mode, tokens }, origin);
      sent.set(frame, key);
    });
  }

  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      publish();
    });
  }

  onRender(schedule);
  new MutationObserver(schedule).observe(page, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme'],
  });
  systemScheme.addEventListener('change', schedule);
  window.addEventListener('message', (event) => {
    if (event.data?.channel === channel && event.data.type === 'ready') publish(event);
    if (event.origin === 'null' && event.data?.channel === 'collective-offline/v1' && event.data.type === 'retry') {
      const fallback = [...document.querySelectorAll(activeFrames)].find((frame) =>
        frame.contentWindow === event.source && /^[a-z0-9_-]{16,128}$/i.test(frame.name) &&
        event.data.nonce === frame.name && frame.getAttribute('srcdoc')?.includes('<meta name="collective-offline"'),
      );
      if (fallback) location.reload();
    }
  });
  schedule();
})();
