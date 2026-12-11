const campaignBridge = (() => {
  const channel = 'clowder-plugin-ui/v1';
  const nonce = window.name;
  const pending = new Map();
  let sequence = 0;

  function applyTheme(data) {
    const root = document.documentElement;
    const mode = data.mode === 'dark' || data.mode === 'light'
      ? data.mode
      : (data.theme === 'dark' || data.theme === 'light' ? data.theme : null);
    if (mode) {
      root.dataset.theme = mode;
      root.style.colorScheme = mode;
    }
    const tokens = data.tokens;
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return;
    const pick = (...names) => {
      for (const name of names) {
        const value = tokens[name];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
      return '';
    };
    const mapped = {
      '--paas-canvas': pick('--bg-page'),
      '--paas-ink': pick('--fg', '--fg-strong'),
      '--paas-section': pick('--bg-group', '--bg-raised'),
      '--paas-border': pick('--line'),
      '--paas-input-border': pick('--line-strong', '--line'),
      '--paas-brand': pick('--accent'),
      '--paas-accent': pick('--accent'),
      '--paas-accent-hover': pick('--accent-hover', '--accent'),
      '--paas-on-accent': pick('--fg-on-accent'),
      '--paas-status': pick('--warn', '--accent'),
      '--paas-muted': pick('--fg-muted'),
      '--paas-explore': pick('--fg-muted', '--fg'),
      '--paas-scenario': pick('--bg-field', '--bg-group'),
      '--paas-scenario-ink': pick('--fg', '--fg-strong'),
    };
    for (const [name, value] of Object.entries(mapped)) {
      if (value) root.style.setProperty(name, value);
    }
    // A Host that sends tokens without a mode still gets a dark color-scheme.
    if (!mode && /^#[0-9a-f]{6}$/i.test(mapped['--paas-canvas'])) {
      const value = parseInt(mapped['--paas-canvas'].slice(1), 16);
      const luminance = 0.2126 * ((value >> 16) & 0xff) + 0.7152 * ((value >> 8) & 0xff) + 0.0722 * (value & 0xff);
      root.dataset.theme = luminance < 128 ? 'dark' : 'light';
      root.style.colorScheme = root.dataset.theme;
    }
  }

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== parent || !data || data.channel !== channel || data.nonce !== nonce) return;
    if (data.type === 'theme') {
      applyTheme(data);
      return;
    }
    const request = pending.get(data.requestId);
    if (!request) return;
    pending.delete(data.requestId);
    clearTimeout(request.timer);
    if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
  });

  if (parent && parent !== window && typeof parent.postMessage === 'function') {
    parent.postMessage({ channel, nonce, type: 'ready' }, '*');
  }

  function send(type, input) {
    const requestId = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('操作超时，请刷新凭证后重试。'));
      }, 15_000);
      pending.set(requestId, { resolve, reject, timer });
      parent.postMessage({ channel, nonce, requestId, type, ...(type === 'http' ? { request: input } : { value: input }) }, '*');
    });
  }

  async function call(body) {
    const response = await send('http', { method: 'POST', path: 'api', body });
    if (!response || response.status < 200 || response.status >= 300 || !response.body?.result) {
      throw new Error(response?.body?.error || '工作台操作未完成。');
    }
    return response.body.result;
  }

  async function downloadHtml(filename, text) {
    try {
      await send('download', { filename, text, mediaType: 'text/html; charset=utf-8' });
      return true;
    } catch (error) {
      if (error.message !== 'plugin frame message download') throw error;
      await send('clipboard.text', text);
      return false;
    }
  }

  return { send, call, downloadHtml };
})();
