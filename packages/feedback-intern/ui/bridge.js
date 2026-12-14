const channel = 'clowder-plugin-ui/v1';
const nonce = window.name;
const pending = new Map();
let sequence = 0;
let closeHandler;

function sanitizeFont(value) {
  return value.split(',').map(font => font.trim())
    .filter(font => font && !/^["']?(?:Microsoft YaHei|微软雅黑)["']?$/i.test(font)).join(', ');
}
function applyTheme(data) {
  const root = document.documentElement;
  const mode = data.mode === 'dark' || data.mode === 'light'
    ? data.mode : (data.theme === 'dark' || data.theme === 'light' ? data.theme : null);
  if (mode) { root.dataset.theme = mode; root.style.colorScheme = mode; }
  const tokens = data.tokens;
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return;
  const pick = (...names) => {
    for (const name of names) {
      const value = tokens[name];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };
  const mapping = {
    '--feedback-canvas': pick('--bg-page'),
    '--feedback-surface': pick('--bg-group', '--bg-raised'),
    '--feedback-ink': pick('--fg', '--fg-strong'),
    '--feedback-heading': pick('--fg-strong', '--fg'),
    '--feedback-muted': pick('--fg-muted'),
    '--feedback-border': pick('--line-strong', '--line'),
    '--feedback-border-subtle': pick('--line'),
    '--feedback-accent': pick('--accent'),
    '--feedback-accent-hover': pick('--accent-hover', '--accent'),
    '--feedback-accent-fg': pick('--accent-fg', '--accent'),
    '--feedback-on-accent': pick('--fg-on-accent'),
    '--feedback-soft': pick('--bg-field', '--accent-soft'),
    '--feedback-accent-soft': pick('--accent-soft', '--bg-selected'),
    '--feedback-hover': pick('--bg-hover'),
    '--feedback-danger': pick('--danger'),
    '--feedback-danger-bg': pick('--danger-soft'),
    '--feedback-focus': pick('--focus', '--accent'),
    '--feedback-font': sanitizeFont(pick('--font-text')),
    '--feedback-mono': pick('--font-mono'),
  };
  for (const [target, value] of Object.entries(mapping)) if (value) root.style.setProperty(target, value);
}
window.addEventListener('message', event => {
  const data = event.data;
  if (event.source !== parent || !data || data.channel !== channel || data.nonce !== nonce) return;
  if (data.type === 'theme') { applyTheme(data); return; }
  if (data.type === 'before-close') { void closeHandler?.(); return; }
  const request = pending.get(data.requestId);
  if (!request) return;
  pending.delete(data.requestId); clearTimeout(request.timer);
  if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
});
if (typeof parent !== 'undefined' && parent && parent !== window && typeof parent.postMessage === 'function') {
  parent.postMessage({ channel, nonce, type: 'ready' }, '*');
}
export function beforeClose(action) {
  closeHandler = action;
  return bridge('close.guard', true);
}
window.addEventListener('keydown', event => {
  if (event.isComposing || event.key !== 'Escape' || !closeHandler) return;
  event.preventDefault();
  void closeHandler();
});
export function bridge(type, input) {
  const requestId = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId); reject(new Error('操作超时，请重新打开面板检查。'));
    }, 185000);
    pending.set(requestId, { resolve, reject, timer });
    parent.postMessage({ channel, nonce, requestId, type, ...(type === 'http' ? { request: input } : { value: input }) }, '*');
  });
}
/** Claim a one-shot Host intent prefill (e.g. issueReport). Returns null when the Host has none. */
export function claimIntent(name) {
  return bridge('intent', name);
}
export const call = async input => {
  const response = await bridge('http', { method: 'POST', path: 'feedback-intern/panel', body: { input } });
  const body = response.body;
  if (response.status < 200 || response.status >= 300 || body?.error) {
    throw Object.assign(new Error(body?.error ?? '反馈操作未完成'), { code: body?.code });
  }
  if (!body || !Object.hasOwn(body, 'result')) throw new Error('反馈面板收到无效响应');
  return body.result;
};
