import { createHash } from 'node:crypto';

const style = `
:root{color-scheme:light;font:14px/1.55 "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", sans-serif}
:root{--canvas:#fcfbfa;--card:#fff;--surface:#f7f4f0;--border:#e8e2da;--edge:#d9d1c7;--ink:#282622;--muted:#625c54;--primary:#b05f45;--button:#9f513b;--on-primary:#fff;--ok:#2e713f;--ok-bg:#edf6ee;--warn:#8c5b17;--warn-bg:#fbf2df;--crit:#a43737;--crit-bg:#fceeed;--hs-progress:#b05f45;--hs-ok:#167d68;--hs-crit:#c0443e;--hs-track:#e8e2da;--shadow:0 4px 18px #38270e0d}
html[data-theme=dark]{color-scheme:dark;--canvas:#1f1e1b;--card:#141413;--surface:#252320;--border:#38352f;--edge:#49453e;--ink:#faf9f5;--muted:#b8b1a6;--primary:#cc785c;--button:#cc785c;--on-primary:#141413;--ok:#85c794;--ok-bg:#202d22;--warn:#e6b866;--warn-bg:#352a19;--crit:#f39595;--crit-bg:#382221;--hs-progress:#cc785c;--hs-ok:#2ec496;--hs-crit:#e06b6b;--hs-track:#49453e;--shadow:0 4px 18px #0006}
@media(prefers-color-scheme:dark){html:not([data-theme]){color-scheme:dark;--canvas:#1f1e1b;--card:#141413;--surface:#252320;--border:#38352f;--edge:#49453e;--ink:#faf9f5;--muted:#b8b1a6;--primary:#cc785c;--button:#cc785c;--on-primary:#141413;--ok:#85c794;--ok-bg:#202d22;--warn:#e6b866;--warn-bg:#352a19;--crit:#f39595;--crit-bg:#382221;--hs-progress:#cc785c;--hs-ok:#2ec496;--hs-crit:#e06b6b;--hs-track:#49453e;--shadow:0 4px 18px #0006}}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;color:var(--ink);background:var(--canvas)}
.center-stage{min-height:100vh;display:grid;place-items:center;padding:clamp(12px,4vw,36px) clamp(12px,4vw,24px)}
.auth-card{width:100%;max-width:500px;padding:clamp(17px,4.5vw,26px);display:grid;gap:18px;background:var(--card);border:1px solid var(--border);border-radius:14px;box-shadow:var(--shadow)}
.auth-head{display:flex;align-items:flex-start;gap:12px}
.auth-logo-box{width:40px;height:40px;flex:none;display:grid;place-items:center;border-radius:10px;background:#122534;color:#fff}
h1,h2,p{margin:0}h1{font-size:16px;font-weight:650}h2{font-size:13px;font-weight:600}
.auth-desc,.muted,.oauth-step-card p,.handshake-step-row p{color:var(--muted);font-size:12.5px}
.status-pill{width:fit-content;flex:none;border-radius:100px;padding:3px 9px;color:var(--warn);background:var(--warn-bg);font-size:12px;font-weight:600}
.status-pill.critical{color:var(--crit);background:var(--crit-bg)}
.status-pill[data-tone=connecting]{color:var(--hs-progress);background:color-mix(in srgb,var(--hs-progress) 14%,transparent)}
.status-pill[data-tone=ok]{color:var(--hs-ok);background:color-mix(in srgb,var(--hs-ok) 14%,transparent)}
.status-pill[data-tone=critical]{color:var(--hs-crit);background:color-mix(in srgb,var(--hs-crit) 13%,transparent)}
form,.guidance,.handshake-box,.oauth-step-list{display:grid;gap:10px}
.auth-head>.status-pill{margin-inline-start:auto;white-space:nowrap}
form .buttons .btn-primary{flex:1}
#status:empty{display:none}
.field-label,.buttons,.portal-address{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.field-label{justify-content:space-between;font-weight:600;font-size:12.5px}
textarea{min-width:0;width:100%;min-height:72px;resize:vertical;border:1px solid var(--edge);border-radius:8px;padding:9px 10px;background:var(--card);color:var(--ink);font:inherit;font-size:13px}
textarea[data-masked=true]{-webkit-text-security:disc}
textarea:focus,button:focus-visible,a:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
button,a.btn-primary{appearance:none;min-height:34px;padding:0 12px;border:1px solid transparent;border-radius:8px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;text-align:center}
button:disabled{cursor:wait;opacity:.64}
.btn-primary{background:var(--button);color:var(--on-primary)}
.btn-secondary,.btn-quiet{background:var(--card);color:var(--ink);border-color:var(--edge)}
.btn-secondary:hover,.btn-quiet:hover{background:var(--surface)}
.btn-quiet{min-height:27px;font-size:12px}
.divider-or{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:12px}
.divider-or::before,.divider-or::after{content:"";height:1px;flex:1;background:var(--border)}
.portal-address code{flex:1 1 180px;min-width:0;overflow-wrap:anywhere;font-size:11.5px;color:var(--muted)}
.oauth-step-card,.handshake-step-row{display:flex;gap:10px;align-items:flex-start;padding:9px 10px;border:1px solid var(--border);border-radius:9px;background:var(--surface)}
.step-num,.hs-badge{width:20px;height:20px;flex:none;display:grid;place-items:center;border-radius:50%;background:var(--card);font-size:11px;font-weight:650}
.handshake-box{padding:12px;border:1px solid var(--border);border-radius:10px;background:var(--surface)}
.handshake-progress{height:4px;width:100%;appearance:none;border:0;border-radius:20px;overflow:hidden;background:var(--hs-track)}
.handshake-progress::-webkit-progress-bar{background:var(--hs-track)}
.handshake-progress::-webkit-progress-value{background:var(--hs-progress);border-radius:20px;transition:background .2s ease}
.handshake-progress::-moz-progress-bar{background:var(--hs-progress);border-radius:20px;transition:background .2s ease}
.handshake-progress[data-tone=ok]::-webkit-progress-value{background:var(--hs-ok)}
.handshake-progress[data-tone=ok]::-moz-progress-bar{background:var(--hs-ok)}
.handshake-progress[data-tone=critical]::-webkit-progress-value{background:var(--hs-crit)}
.handshake-progress[data-tone=critical]::-moz-progress-bar{background:var(--hs-crit)}
.handshake-step-row{background:var(--card)}
.handshake-step-row[data-state=done]{background:var(--ok-bg);color:var(--ok)}
.handshake-step-row[data-state=error]{background:var(--crit-bg);color:var(--crit)}
.handshake-step-row[data-state=active]{border-color:var(--primary)}
.handshake-step-row[data-state=active] .hs-badge{font-size:0;background:none;width:16px;height:16px;margin:2px;border:2px solid var(--border);border-top-color:var(--primary);animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.handshake-step-row[data-state=active] .hs-badge{animation:none}}
`;

const script = String.raw`
const hostOrigin = document.body.dataset.hostOrigin;
const form = document.querySelector('form');
const input = document.querySelector('#credentials');
const status = document.querySelector('#status');
const progress = document.querySelector('progress');
const handshake = document.querySelector('.handshake-box');
const rows = Array.from(document.querySelectorAll('.handshake-step-row'));
const actions = document.querySelector('#handshake-actions');
const enter = document.querySelector('#enter');
const issue = document.querySelector('#check-issue');
const connectionPill = document.querySelector('.status-pill[data-role=connection]');
const pillStates = {
  idle: {label:'未绑定', tone:''},
  connecting: {label:'连接中', tone:'connecting'},
  ok: {label:'握手完成', tone:'ok'},
  critical: {label:'校验失败', tone:'critical'},
};
function syncPill(state) {
  if (!connectionPill) return;
  const spec = pillStates[state];
  if (!spec) return;
  connectionPill.textContent = spec.label;
  connectionPill.dataset.tone = spec.tone;
  connectionPill.setAttribute('aria-label', '内置 MCP · ' + spec.label);
}
let pending, deadline, arrival;
let requestSequence = 0;
function send(type, extra) {
  if (!window.name) return false;
  parent.postMessage({channel:'clowder-plugin-ui/v1', nonce:window.name, type, ...extra}, hostOrigin);
  return true;
}
function finish(message) {
  clearTimeout(deadline);
  pending = undefined;
  form?.querySelectorAll('button').forEach(button => { button.disabled = false; });
  if (message) status.textContent = message;
}
function step(index, state, mark) {
  rows[index].dataset.state = state;
  rows[index].querySelector('.hs-badge').textContent = mark;
}
function failCheck(message) {
  step(1, 'error', '!');
  progress.dataset.tone = 'critical';
  syncPill('critical');
  issue.textContent = message;
  actions.hidden = false;
}
function request(path, body, flow = false) {
  if (pending) return;
  const id = String(++requestSequence);
  if (!send('http', {requestId:id, request:{method:'POST',path,body}})) return;
  pending = {id,path,flow};
  form?.querySelectorAll('button').forEach(button => { button.disabled = true; });
  if (!flow) status.textContent = path === 'test' ? '正在检测…' : '正在保存…';
  deadline = setTimeout(() => {
    finish('操作超时，请重试。');
    if (flow) failCheck('MCP 检测超时，请重试。');
  }, 12000);
}
function check() {
  step(1, 'active', '');
  step(2, 'idle', '3');
  progress.value = 1;
  progress.dataset.tone = '';
  syncPill('connecting');
  actions.hidden = true;
  issue.textContent = '正在检测 MCP 通道…';
  request('test', {}, true);
}
function navigate() {
  clearTimeout(arrival);
  location.replace('/');
}
form?.addEventListener('submit', event => {
  event.preventDefault();
  if (input.value.trim()) request('actions/connection/bind', {text:input.value});
});
document.querySelector('#test')?.addEventListener('click', () => request('test', {}));
document.querySelector('#visibility')?.addEventListener('click', event => {
  const visible = input.dataset.masked === 'true';
  input.dataset.masked = String(!visible);
  event.target.textContent = visible ? '隐藏' : '显示';
  event.target.setAttribute('aria-pressed', String(visible));
});
document.querySelector('#retry-check')?.addEventListener('click', check);
document.querySelector('#edit')?.addEventListener('click', () => {
  handshake.hidden = true;
  form.hidden = false;
  status.textContent = '';
  input.focus();
});
enter?.addEventListener('click', navigate);
document.querySelectorAll('[data-copy]').forEach(button => button.addEventListener('click', () => {
  send('clipboard.text', {requestId:String(++requestSequence), value:button.dataset.copy});
}));
window.addEventListener('message', event => {
  if (event.source !== parent || event.origin !== hostOrigin) return;
  const reply = event.data;
  if (reply?.channel !== 'clowder-plugin-ui/v1' || reply.nonce !== window.name) return;
  if (reply.type === 'theme') {
    if (reply.theme === 'light' || reply.theme === 'dark') document.documentElement.dataset.theme = reply.theme;
    return;
  }
  if (!pending || reply.requestId !== pending.id) return;
  const {path,flow} = pending;
  const body = reply.result?.body;
  const ok = reply.result?.status === 200;
  finish('');
  if (path === 'test') {
    const connected = ok && body?.ok === true;
    const message = typeof body?.message === 'string' ? body.message : 'MCP 连接未通过，请检查配置后重试。';
    if (!flow) { status.textContent = connected ? 'MCP 连接正常。' : message; return; }
    if (!connected) { failCheck(message); return; }
    step(1, 'done', '✓');
    step(2, 'active', '');
    progress.value = 3;
    progress.dataset.tone = 'ok';
    syncPill('ok');
    issue.textContent = Number.isFinite(body.details?.latencyMs) ? 'MCP 已连接 · ' + body.details.latencyMs + ' ms' : 'MCP 已连接';
    enter.hidden = false;
    arrival = setTimeout(navigate, 900);
    return;
  }
  if (!ok || body?.data?.connected !== true) {
    status.textContent = '保存失败，请检查接入提示词、Token 与 Portal 地址。';
    return;
  }
  input.value = '';
  form.hidden = true;
  handshake.hidden = false;
  check();
});
send('ready');
`;

const scriptHash = createHash('sha256').update(script).digest('base64');

const fallbackCopy = {
  framing: ['RSI Lab 未授权内嵌', '当前站点策略限制了嵌入。可从「工具侧栏」在外部浏览器打开。'],
  unavailable: ['暂时无法打开 RSI Lab', '网页会话没有建立，请重试，或从「工具侧栏」在外部浏览器打开。'],
} as const;

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (part) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[part]!);
}

function document(hostOrigin: string, state: string, body: string) {
  return {
    html: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>RSI Lab Portal</title><style>${style}</style><body data-host-origin="${escapeHtml(hostOrigin)}"><main class="center-stage" data-state="${state}"><section class="auth-card">${body}</section></main><script>${script}</script></body></html>`,
    policy: `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'; form-action 'none'; base-uri 'none'; frame-ancestors ${hostOrigin}`,
  };
}

function heading(title: string, description: string, badge = '') {
  return `<header class="auth-head"><span class="auth-logo-box" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8"/><path d="m4 12 4 1 2-5 3 9 2-5h5"/></svg></span><div><h1>${title}</h1><p class="auth-desc">${description}</p></div>${badge}</header>`;
}

function address(portalUrl: string) {
  const value = escapeHtml(portalUrl);
  return value
    ? `<div class="portal-address"><code>${value}</code><button type="button" class="btn-quiet" data-copy="${value}">复制网址</button></div>`
    : '';
}

export function guide(hostOrigin: string, state: 'unbound' | 'unauthorized' | 'update', portalUrl: string) {
  const expired = state === 'unauthorized';
  const updating = state === 'update';
  return document(hostOrigin, state, `
    ${heading(
      expired ? '重新连接 RSI Lab Portal' : updating ? '更新 RSI Lab 凭据' : '接入 RSI Lab Portal',
      '配置一次 Agent Token，网页门户与主会话 MCP 共用。',
      `<span class="status-pill${expired ? ' critical' : ''}" data-role="connection" data-tone="" aria-label="内置 MCP · ${expired ? '凭据已失效' : updating ? '已绑定' : '未绑定'}">${expired ? '凭据已失效' : updating ? '已绑定' : '未绑定'}</span>`,
    )}
    <form>
      <div class="field-label"><label for="credentials">Agent Token 或接入提示词</label><button class="btn-quiet" type="button" id="visibility" aria-pressed="false">显示</button></div>
      <textarea id="credentials" rows="2" data-masked="true" autocomplete="off" spellcheck="false" placeholder="粘贴 lab_tok_... 或整段 RSI Lab 接入提示词" required></textarea>
      <div class="buttons"><button class="btn-primary" type="submit">保存并连接</button><button class="btn-secondary" type="button" id="test">测试 MCP 连接</button></div>
      <p id="status" class="muted" role="status" aria-live="polite"></p>
    </form>
    <section class="handshake-box" hidden aria-label="连接进度">
      <h2>正在连接 RSI Lab</h2><progress class="handshake-progress" max="3" value="1" aria-label="握手进度"></progress>
      <div class="handshake-step-row" data-state="done"><span class="hs-badge">✓</span><div><strong>保存 Agent Token</strong><p>凭据已保存</p></div></div>
      <div class="handshake-step-row"><span class="hs-badge">2</span><div><strong>自动检测内置 MCP 通道</strong><p id="check-issue" role="status" aria-live="polite"></p></div></div>
      <div class="handshake-step-row"><span class="hs-badge">3</span><div><strong>建立网页会话并进入 RSI Lab</strong></div></div>
      <div class="buttons" id="handshake-actions" hidden><button class="btn-primary" type="button" id="retry-check">重试检测</button><button class="btn-secondary" type="button" id="edit">返回修改 Token</button></div>
      <button class="btn-primary" type="button" id="enter" hidden>立即进入 RSI Lab</button>
    </section>
    <section class="guidance">
      <div class="divider-or">尚未获取 Token？</div><h2>通过 GitHub 授权获取 Agent Token</h2>
      <div class="oauth-step-list">
        <div class="oauth-step-card"><span class="step-num">1</span><div><strong>在外部浏览器打开 RSI Lab</strong><p>使用右上角「工具侧栏」里的外部打开入口。</p>${address(portalUrl)}</div></div>
        <div class="oauth-step-card"><span class="step-num">2</span><div><strong>使用 GitHub 登录并签发 Token</strong><p>在「准入与 Token」中签发 Agent Token。</p></div></div>
        <div class="oauth-step-card"><span class="step-num">3</span><div><strong>复制并粘贴到上方输入框</strong><p>支持裸 Token 或整段接入提示词。</p></div></div>
      </div>
    </section>`);
}

export function fallback(hostOrigin: string, state: keyof typeof fallbackCopy, portalUrl: string) {
  const [title, description] = fallbackCopy[state];
  return document(hostOrigin, state, `
    ${heading(title, description)}
    <p class="status-pill${state === 'framing' ? ' critical' : ''}">${state === 'framing' ? '站点限制内嵌' : '网页暂不可用'}</p>
    <div class="buttons"><a class="btn-primary" href="/">重试内嵌</a></div>
    ${address(portalUrl)}`);
}
