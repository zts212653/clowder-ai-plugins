import { createHash } from 'node:crypto';

const style = ':root{color-scheme:light dark;font:15px/1.55 system-ui,sans-serif}body{margin:0;background:Canvas;color:CanvasText}main{max-width:580px;margin:0 auto;padding:clamp(20px,6vw,60px)}h1{font-size:1.55rem;margin:0 0 .6rem}h2{font-size:1rem}label,summary{font-weight:600}textarea{display:block;box-sizing:border-box;width:100%;margin:.5rem 0 .8rem;padding:.6rem;font:inherit;border-radius:6px;-webkit-text-security:disc}button{font:inherit;padding:.45rem .85rem}ol{padding-inline-start:1.5rem}#status{min-height:1.5em}.connected{display:flex;min-height:100vh;flex-direction:column}.connected details{padding:.4rem .8rem}.connected form{max-width:540px}iframe{display:block;flex:1;width:100%;border:0}';

const script = String.raw`
const form = document.querySelector('form');
const input = form.querySelector('textarea');
const status = document.querySelector('#status');
const submit = form.querySelector('button[type="submit"]');
const test = form.querySelector('button[type="button"]');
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
  }, form.dataset.hostOrigin);
  deadline = setTimeout(() => finish('操作超时，请重试。'), 12000);
}
form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (input.value.trim()) request('actions/connection/bind', { text: input.value });
});
test.addEventListener('click', () => request('test', {}));
window.addEventListener('message', (event) => {
  if (event.source !== parent || event.origin !== form.dataset.hostOrigin || !pending) return;
  const reply = event.data;
  if (reply?.channel !== 'clowder-plugin-ui/v1' || reply.nonce !== window.name || reply.requestId !== pending.id) return;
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
`;

const scriptHash = createHash('sha256').update(script).digest('base64');

const fallbackCopy = {
  access: ['浏览器未授予嵌入访问', '请从宿主侧栏重新打开。若浏览器阻止当前页面所需的分区 Cookie，可在外部浏览器中打开 RSI Lab。'],
  framing: ['RSI Lab 未授权内嵌', '当前页面的站点策略限制了嵌入。可通过宿主工具栏在外部浏览器中打开。'],
  unauthorized: ['需要重新连接 RSI Lab', '会话或 Agent Token 已失效。请展开上方的重新绑定入口，或在外部浏览器签发新 Token。'],
  unavailable: ['暂时无法打开 RSI Lab', '上游未响应或当前页面无法通过此入口打开。请重试，或通过宿主工具栏在外部浏览器中打开。'],
} as const;

function document(body: string, inlineScript = '') {
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>RSI Lab Portal</title><style>' + style + '</style>' + body + inlineScript + '</html>';
}

export function guide(hostOrigin: string, relayOrigin: string, state: 'unbound' | 'connected' | 'unauthorized') {
  const form = '<form data-host-origin="' + hostOrigin + '"><label for="credentials">粘贴 Agent Token 或整段接入提示词</label><textarea id="credentials" rows="3" spellcheck="false" autocomplete="off" required></textarea><button type="submit">保存并连接</button> <button type="button">测试 MCP 连接</button><p id="status" aria-live="polite"></p></form>';
  const label = state === 'connected' ? '内置 MCP · 已配置' : state === 'unauthorized' ? '内置 MCP · 需要重新连接' : '内置 MCP · 未绑定';
  const body = state === 'connected'
    ? '<body class="connected"><details><summary>' + label + ' · 重新绑定</summary>' + form + '</details><iframe title="RSI Lab 网页" src="' + relayOrigin + '/" referrerpolicy="origin"></iframe></body>'
    : '<body><main><h1>' + (state === 'unauthorized' ? '重新连接 RSI Lab Portal' : '接入 RSI Lab Portal') + '</h1><p>' + label + '</p>' + form
      + '<h2>通过 GitHub 授权获取 Agent Token</h2><ol><li>通过宿主工具栏在外部浏览器打开 RSI Lab。</li><li>使用 GitHub 登录，进入「准入与 Token」并签发 Agent Token。</li><li>复制 Token 或整段接入提示词并粘贴到上方。</li></ol></main></body>';
  return {
    html: document(body, '<script>' + script + '</script>'),
    policy: "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-" + scriptHash + "'; form-action 'none'; base-uri 'none'; frame-src " + relayOrigin + '; frame-ancestors ' + hostOrigin,
  };
}

export function fallback(ancestors: string, state: keyof typeof fallbackCopy) {
  const [title, description] = fallbackCopy[state];
  return {
    html: document('<body><main data-state="' + state + '"><h1>' + title + '</h1><p>' + description + '</p></main></body>'),
    policy: "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors " + ancestors,
  };
}
