import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import entrypoint from '../dist/index.js';
import { fixture } from './fixture.mjs';

const passkey = '/PaaS-clowder-ai';
const panelSource = await readFile(new URL('../ui/panel.js', import.meta.url), 'utf8');
const panelMarkup = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');

async function workbench() {
  const f = fixture(['dsh']);
  const plugin = await entrypoint.create({ rollGold: () => false }).start(f.host);
  const post = (body, owner = f.owner('write')) => plugin.actions['paasEasterEgg.api'](
    { request: { method: 'POST', path: 'api', body: { threadId: f.threadId, ...body } } }, undefined, owner);
  const panel = (owner = f.owner('read')) => plugin.actions['paasEasterEgg.panel'](
    { request: { method: 'GET', path: 'panel', query: { threadId: f.threadId } } }, undefined, owner);
  return { f, plugin, post, panel };
}

const payload = response => JSON.parse(response.body).result;

test('an empty workbench reports a truthful unsigned state without exposing a credential', async () => {
  const { f, plugin, post, panel } = await workbench();
  const frame = await panel();
  assert.equal(frame.status, 200);
  assert.match(frame.body, /data-thread="campaign-thread"/);
  assert.match(frame.body, /id="unsigned"[\s\S]*id="unsigned-refresh"/);

  const empty = await post({ op: 'snapshot' });
  assert.equal(empty.status, 200);
  const state = payload(empty);
  assert.deepEqual(state.items, []);
  assert.equal(state.item, null);
  assert.equal(state.preview, null);
  assert.equal(state.unsigned.code, 'awaiting');
  assert.equal(state.unsigned.reason, '尚未收到签发结果。');
  assert.match(state.unsigned.retry, /重新检查/);
  assert.match(state.unsigned.retry, /重新发送.*PaaS-clowder-ai/);

  const credential = await plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/paas-' + 'a'.repeat(32), query: { threadId: f.threadId } },
  }, undefined, f.owner('read'));
  assert.equal(credential.status, 404);
  assert.match(credential.headers['content-type'], /^text\/html/);
  assert.match(credential.body, /data-credential-error="404"/);
  assert.match(credential.body, /当前会话没有这张凭证。/);
  assert.match(credential.body, /default-src 'none'/);
  assert.doesNotMatch(credential.body, /<script|class="voucher voucher-card"/);

  assert.equal((await post({ op: 'select', voucherId: 'PW-2026-DEADBEEF' })).status, 400);
  assert.equal((await post({ op: 'snapshot', threadId: 'foreign' })).status, 404);
  assert.equal((await post({ op: 'snapshot' }, { ...f.owner('write'), operation: 'read' })).status, 403);
});

test('a started but unsigned voucher previews its real pending seats and keeps download closed', async () => {
  const { f, plugin, post } = await workbench();
  const started = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  const state = payload(await post({ op: 'snapshot' }));
  assert.equal(state.item.issuedAt, undefined);
  assert.equal(state.unsigned.code, 'pending');
  assert.equal(state.unsigned.pendingCount, 1);
  assert.match(state.unsigned.reason, /仍有 1 位成员待联签/);
  assert.match(state.preview, /待签 · PENDING/);
  assert.doesNotMatch(state.preview, /核验指纹/);

  const credential = await plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/' + started.id, query: { threadId: f.threadId } },
  }, undefined, f.owner('read'));
  assert.equal(credential.status, 409);
  assert.match(credential.body, /未签发 · NOT ISSUED/);
  assert.match(credential.body, /这张凭证还没有完成签发/);
  assert.match(credential.body, /仍有 1 位成员待联签/);
  assert(credential.body.includes(started.number));
  assert.match(credential.body, /当前不是有效凭证/);
  assert.doesNotMatch(credential.body, /核验指纹|data-fingerprint|download=|class="voucher voucher-card"/);

  const direct = extras => plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/' + started.id, query: { threadId: f.threadId, ...extras } },
  }, undefined, f.owner('read'));
  assert.equal((await plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/' + started.id, query: { threadId: f.threadId } },
  }, undefined, { ...f.owner('read'), userId: 'other' })).status, 404);
  assert.equal((await direct({ threadId: 'foreign' })).status, 404);
  assert.equal((await plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/PW-2026-DEADBEEF', query: { threadId: f.threadId } },
  }, undefined, f.owner('read'))).status, 400);

  await plugin.actions['paasEasterEgg.sign']({ voucherId: started.id, roleKey: 'architect', blessing: '真实签发' }, f.caller());
  const issued = payload(await post({ op: 'snapshot' }));
  assert.equal(issued.unsigned, undefined);
  assert.equal(typeof issued.item.issuedAt, 'number');
  assert.equal(issued.item.recipientHandle, '');
  assert.match(issued.preview, /待署名（请填写你的名字）/);
  assert.doesNotMatch(issued.preview, /PaaS 活动参与者/);

  // Issued but unnamed: the plain link is a real preview page with a calm notice,
  // never bare JSON, while the formal export keeps its name gate.
  const preview = await plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/' + started.id, query: { threadId: f.threadId } },
  }, undefined, f.owner('read'));
  assert.equal(preview.status, 200);
  assert.match(preview.headers['content-type'], /^text\/html/);
  assert.match(preview.body, /data-unnamed-preview="true"/);
  assert.match(preview.body, /当前为未署名预览版/);
  assert.match(preview.body, /class="voucher voucher-card"/);
  assert.match(preview.body, /待署名（请填写你的名字）/);
  assert.doesNotMatch(preview.body, /<script/);
  assert.match(preview.body, /default-src 'none'/);

  const blocked = await plugin.actions['paasEasterEgg.credentialHtml']({
    request: {
      method: 'GET', path: 'credential/' + started.id, query: { threadId: f.threadId, download: '1' },
    },
  }, undefined, f.owner('read'));
  assert.equal(blocked.status, 400);
  assert.match(blocked.headers['content-type'], /^text\/html/);
  assert.match(blocked.body, /导出凭证前请先填写您的名字。/);
  assert.match(blocked.body, /data-credential-error="400"/);
  assert.doesNotMatch(blocked.body, /<script|class="voucher voucher-card"/);

  const saved = payload(await post({ op: 'save', voucherId: started.id, recipientHandle: '真实用户署名' }));
  assert.equal(saved.item.recipientHandle, '真实用户署名');
  const download = await plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/' + started.id, query: { threadId: f.threadId, download: '1' } },
  }, undefined, f.owner('read'));
  assert.equal(download.status, 200);
  assert.match(download.body, /data-seats="1"/);
  assert.match(download.body, /<title>Clowder AI 入席凭证 · 真实用户署名<\/title>/);
  assert.match(download.body, /class="recipient">真实用户署名<\/span>/);
  assert.doesNotMatch(download.body, /data-unnamed-preview/);
});

test('a pending direct link lists same-session issued history by number and time and does not claim a new issuance', async () => {
  const { f, plugin } = await workbench();
  const first = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller(undefined, 'trigger-first'));
  const issued = await plugin.actions['paasEasterEgg.sign'](
    { voucherId: first.id, roleKey: 'architect', blessing: '历史签发' }, f.caller());
  assert.equal(issued.status, 'issued');
  const second = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller(undefined, 'trigger-second'));
  const credential = await plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/' + second.id, query: { threadId: f.threadId } },
  }, undefined, f.owner('read'));
  assert.equal(credential.status, 409);
  assert.match(credential.body, /本会话此前已签发的凭证/);
  assert(credential.body.includes(issued.number));
  assert.match(credential.body, /不是本次新签发/);
  assert.match(credential.body, /签发于/);
  assert.match(credential.body, /归属：本用户本会话/);
  const when = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(issued.issuedAt);
  assert(credential.body.includes(when));
  assert.doesNotMatch(credential.body, /核验指纹|class="voucher voucher-card"/);
});

function render(response) {
  const nodes = new Map();
  const make = id => ({
    id, textContent: '', innerHTML: '', hidden: id === 'unsigned' || id === 'personalize', disabled: false,
    value: '', options: [], dataset: {}, open: false, listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; },
    replaceChildren(...children) { this.options = children; },
    append(child) { this.options.push(child); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  });
  for (const id of ['preview', 'history', 'recipient', 'recipient-field', 'goal', 'theme', 'save', 'copy', 'download', 'refresh',
    'status', 'empty', 'personalize', 'unsigned', 'unsigned-reason', 'unsigned-retry', 'unsigned-refresh']) {
    nodes.set(id, make(id));
  }
  const calls = [];
  runInNewContext(panelSource, {
    document: { body: { dataset: { thread: 'campaign-thread', vision: '共同愿景' } }, getElementById: id => nodes.get(id) },
    window: { addEventListener() {} },
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } },
    campaignBridge: {
      async call(body) { calls.push({ call: body }); return response; },
      async send(...args) { calls.push({ send: args }); return true; },
    },
    Intl,
  });
  return { nodes, calls };
}

test('the workbench renders the unsigned reason with a retry that only rechecks', async () => {
  const unsigned = {
    code: 'awaiting', reason: '尚未收到签发结果。',
    retry: '可点击“重新检查”刷新；若仍无结果，请在当前对话重新发送 /PaaS-clowder-ai。',
  };
  const { nodes, calls } = render({ items: [], item: null, preview: null, unsigned });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(nodes.get('unsigned').hidden, false);
  assert.equal(nodes.get('unsigned-reason').textContent, unsigned.reason);
  assert.match(nodes.get('unsigned-retry').textContent, /重新检查/);
  assert.equal(nodes.get('preview').innerHTML, '');
  assert.equal(nodes.get('download').disabled, true);
  assert.equal(nodes.get('copy').disabled, true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ call: { op: 'snapshot', threadId: 'campaign-thread' } }]);
  assert.match(panelMarkup, /id="unsigned"/);

  nodes.get('unsigned-refresh').listeners.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls.map(entry => entry.call?.op), ['snapshot', 'snapshot']);
  assert.equal(calls.some(entry => entry.send), false);
});
