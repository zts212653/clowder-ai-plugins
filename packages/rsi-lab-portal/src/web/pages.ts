import { createHash } from 'node:crypto';

const style = ':root{color-scheme:light dark;font:15px/1.55 "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", sans-serif}:root[data-theme="dark"]{color-scheme:dark}:root[data-theme="light"]{color-scheme:light}body{margin:0;background:Canvas;color:CanvasText}main{max-width:580px;margin:0 auto;padding:clamp(20px,6vw,60px)}h1{font-size:1.55rem;margin:0 0 .6rem}h2{font-size:1rem}label{font-weight:600}textarea{display:block;box-sizing:border-box;width:100%;margin:.5rem 0 .8rem;padding:.6rem;font:inherit;border-radius:6px;-webkit-text-security:disc}button{font:inherit;padding:.45rem .85rem}ol{padding-inline-start:1.5rem}#status{min-height:1.5em}';

const script = String.raw`
const hostOrigin = document.body.dataset.hostOrigin;
const form = document.querySelector('form');
const input = form?.querySelector('textarea');
const status = document.querySelector('#status');
const submit = form?.querySelector('button[type="submit"]');
const test = form?.querySelector('button[type="button"]');
let pending;
let deadline;
let requestSequence = 0;
function finish(message) {
  clearTimeout(deadline);
  pending = undefined;
  submit.disabled = false;
  test.disabled = false;
  status.textContent = message;
}
function request(path, body) {
  if (pending || !window.name) return;
  pending = { id: String(++requestSequence), path };
  submit.disabled = true;
  test.disabled = true;
  status.textContent = path === 'test' ? '正在测试连接…' : '正在保存…';
  parent.postMessage({
    channel: 'clowder-plugin-ui/v1',
    nonce: window.name,
    requestId: pending.id,
    type: 'http',
    request: { method: 'POST', path, body },
  }, hostOrigin);
  deadline = setTimeout(() => finish('操作超时，请重试。'), 12000);
}
form?.addEventListener('submit', (event) => {
  event.preventDefault();
  if (input.value.trim()) request('actions/connection/bind', { text: input.value });
});
test?.addEventListener('click', () => request('test', {}));
window.addEventListener('message', (event) => {
  if (event.source !== parent || event.origin !== hostOrigin) return;
  const reply = event.data;
  if (reply?.channel !== 'clowder-plugin-ui/v1' || reply.nonce !== window.name) return;
  if (reply.type === 'theme') {
    if (reply.theme === 'light' || reply.theme === 'dark') document.documentElement.dataset.theme = reply.theme;
    return;
  }
  if (!pending || reply.requestId !== pending.id) return;
  if (pending.path === 'test') {
    finish(reply.result?.status === 200 && reply.result.body?.ok === true ? 'MCP 连接正常。' : 'MCP 连接未通过，请检查配置后重试。');
    return;
  }
  if (reply.result?.status !== 200 || reply.result.body?.data?.connected !== true) {
    finish('保存失败。请检查接入提示词、Token 与 Portal 地址后重试。');
    return;
  }
  input.value = '';
  finish('已保存。');
  location.reload();
});
if (window.name) parent.postMessage({ channel: 'clowder-plugin-ui/v1', nonce: window.name, type: 'ready' }, hostOrigin);
`;

const scriptHash = createHash('sha256').update(script).digest('base64');

const fallbackCopy = {
  framing: ['RSI Lab 未授权内嵌', '当前页面的站点策略限制了嵌入。通过宿主工具栏在外部浏览器中打开。'],
  unavailable: ['暂时无法打开 RSI Lab', '上游未响应或当前页面无法通过此入口打开。请重试，或通过宿主工具栏在外部浏览器中打开。'],
} as const;

function document(hostOrigin: string, body: string) {
  return {
    html: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>RSI Lab Portal</title><style>' + style + '</style><body data-host-origin="' + hostOrigin + '">' + body + '<script>' + script + '</script></body></html>',
    policy: "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-" + scriptHash + "'; form-action 'none'; base-uri 'none'; frame-ancestors " + hostOrigin,
  };
}

export function guide(hostOrigin: string, state: 'unbound' | 'unauthorized') {
  const title = state === 'unauthorized' ? '重新连接 RSI Lab Portal' : '接入 RSI Lab Portal';
  const label = state === 'unauthorized' ? '内置 MCP · 需要重新连接' : '内置 MCP · 未绑定';
  return document(hostOrigin, '<main data-state="' + state + '"><h1>' + title + '</h1><p>' + label + '</p>'
    + '<form><label for="credentials">粘贴 Agent Token 或整段接入提示词</label><textarea id="credentials" rows="3" spellcheck="false" autocomplete="off" required></textarea><button type="submit">保存并连接</button> <button type="button">测试 MCP 连接</button><p id="status" aria-live="polite"></p></form>'
    + '<h2>通过 GitHub 授权获取 Agent Token</h2><ol><li>通过宿主工具栏在外部浏览器打开 RSI Lab。</li><li>使用 GitHub 登录，进入「准入与 Token」并签发 Agent Token。</li><li>复制 Token 或整段接入提示词并粘贴到上方。</li></ol></main>');
}

export function fallback(hostOrigin: string, state: keyof typeof fallbackCopy) {
  const [title, description] = fallbackCopy[state];
  return document(hostOrigin, '<main data-state="' + state + '"><h1>' + title + '</h1><p>' + description
    + '</p><p>内置 MCP 的状态见宿主工具栏。</p><a href="/">重试内嵌</a></main>');
}
