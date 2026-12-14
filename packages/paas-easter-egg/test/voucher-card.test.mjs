import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';
import entrypoint from '../dist/index.js';
import { fixture } from './fixture.mjs';

const passkey = '/PaaS-clowder-ai';
const post = 'paasEasterEgg.api';

async function activate(f, options = { rollGold: () => false }) {
  return entrypoint.create(options).start(f.host);
}

function api(plugin, f, body, owner = f.owner('write')) {
  return plugin.actions[post]({
    request: { method: 'POST', path: 'api', body: { threadId: f.threadId, ...body } },
  }, undefined, owner);
}

function payload(response) {
  return JSON.parse(response.body);
}

test('a real issued sign sends one durable text plus rich_block card and duplicate signs are idempotent', async () => {
  const f = fixture(['solo']);
  const plugin = await activate(f);
  const started = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(f.sent.size, 0);

  const issued = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: started.myRole, blessing: '绝不外发的真实寄语',
  }, f.caller());
  assert.equal(issued.status, 'issued');
  assert.equal(issued.delivery, 'sent');
  assert.equal(f.sent.size, 1);

  const [delivered] = [...f.sent.values()];
  const { input } = delivered;
  assert.equal(input.threadId, f.threadId);
  assert.equal(input.wake, undefined);
  assert.match(input.idempotencyKey, /^paas-easter-egg:issued:v1:paas-[a-f0-9]{32}$/);
  assert.equal(input.payload.provenance.epistemicStatus, 'inference');
  assert.equal(input.payload.elements.length, 2);
  assert.equal(input.payload.elements[0].kind, 'text');
  const card = input.payload.elements[1].payload;
  assert.equal(input.payload.elements[1].kind, 'rich_block');
  assert.equal(card.kind, 'card');
  assert.equal(card.meta.kind, 'paas_voucher');
  assert.equal(card.meta.voucherId, started.id);
  assert.match(card.bodyMarkdown, /\/api\/plugins\/official\.paas-easter-egg\/credential\/paas-[a-f0-9]{32}\?threadId=campaign-thread/);
  assert.match(card.bodyMarkdown, /\[HTML 凭证\]/);
  assert.match(card.bodyMarkdown, /点击 \[HTML 凭证\]\(.*\) 可在右侧「页面预览」查看未署名预览版/);
  assert.match(card.bodyMarkdown, /填写名字后即可在右侧「PaaS 彩蛋」工作台下载正式 HTML 凭证/);
  assert.match(input.payload.elements[0].payload.text, /尚未填写署名：点击「HTML 凭证」可查看未署名预览版/);
  assert.doesNotMatch(JSON.stringify(input), /绝不外发的真实寄语|blessing|C:\\\\|fingerprint|vouchers:/);

  const duplicate = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: started.myRole, blessing: '重复签发不得新增卡片',
  }, f.caller());
  assert.equal(duplicate.status, 'issued');
  assert.equal(duplicate.delivery, 'already-sent');
  assert.equal(f.sent.size, 1);
});

test('pending, query and unauthorized paths never deliver a card', async () => {
  const f = fixture(['first', 'second']);
  const plugin = await activate(f);
  const started = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  const pending = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'architect', blessing: '第一签',
  }, f.caller('first'));
  assert.equal(pending.status, 'pending');
  assert.equal(pending.delivery, undefined);
  assert.equal(f.sent.size, 0);

  await plugin.actions['paasEasterEgg.getCredential']({ voucherId: started.id }, f.caller('first'));
  assert.equal(f.sent.size, 0);
  await assert.rejects(plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'reviewer', blessing: '越权代签',
  }, f.caller('other')), { status: 403 });
  assert.equal(f.sent.size, 0);
});

test('a failed delivery is truthful, hides its cause, and a retry reuses the stable key', async () => {
  const f = fixture(['solo']);
  const plugin = await activate(f);
  const started = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  f.failSendOnce();
  const issued = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: started.myRole, blessing: '失败后仍须真实签发',
  }, f.caller());
  assert.equal(issued.status, 'issued');
  assert.equal(issued.delivery, 'failed');
  assert.match(issued.deliveryNotice, /凭证已签发.*凭证卡投递失败.*可重试/);
  assert.doesNotMatch(issued.deliveryNotice, /synthetic|C:\\\\|private/);
  assert.equal(f.sent.size, 0);

  const retried = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: started.myRole, blessing: '失败后重试',
  }, f.caller());
  assert.equal(retried.status, 'issued');
  assert.equal(retried.delivery, 'sent');
  assert.equal(f.sent.size, 1);
  assert.equal([...f.sent.values()][0].input.idempotencyKey, 'paas-easter-egg:issued:v1:' + started.id);
});

test('only a signed seat may retry an issued card, and a stale caller never delivers', async () => {
  const f = fixture(['first', 'second']);
  const plugin = await activate(f);
  const started = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  const first = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'architect', blessing: '第一签',
  }, f.caller('first'));
  assert.equal(first.status, 'pending');

  // The final signature commits issuedAt, but its actual delivery fails.
  f.failSendOnce();
  const issued = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'reviewer', blessing: '第二签',
  }, f.caller('second'));
  assert.equal(issued.status, 'issued');
  assert.equal(issued.delivery, 'failed');
  assert.equal(f.sent.size, 0);

  // Neither a non-seat nor a signed seat naming the wrong role may trigger the retry.
  await assert.rejects(plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'architect', blessing: '局外人借重试发卡',
  }, f.caller('outsider')), { status: 403 });
  await assert.rejects(plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'reviewer', blessing: '错角色借重试发卡',
  }, f.caller('first')), { status: 403 });
  assert.equal(f.sent.size, 0);

  // The real signed seat retries under the same stable key exactly once.
  const retried = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'architect', blessing: '原席位真实重试',
  }, f.caller('first'));
  assert.equal(retried.delivery, 'sent');
  assert.equal(f.sent.size, 1);
  const duplicate = await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: 'reviewer', blessing: '另一已签席位重放',
  }, f.caller('second'));
  assert.equal(duplicate.delivery, 'already-sent');
  assert.equal(f.sent.size, 1);
});

test('delivery is withheld when the caller expires after issuance commits', async () => {
  const f = fixture(['solo']);
  const plugin = await activate(f);
  let active = true;
  const caller = f.caller();
  caller.assertCurrent = async () => {
    if (!active) throw Object.assign(new Error('caller expired'), { status: 403 });
  };
  const started = await plugin.actions['paasEasterEgg.start']({ passkey }, caller);
  const compareAndSet = f.host.storage.compareAndSet.bind(f.host.storage);
  f.host.storage.compareAndSet = async (key, revision, value) => {
    const result = await compareAndSet(key, revision, value);
    if (result.applied && value.issuedAt !== undefined) active = false;
    return result;
  };
  await assert.rejects(plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: started.myRole, blessing: '签发后调用者失效',
  }, caller), { status: 403 });
  assert.equal(f.sent.size, 0);
  const [key] = f.storage.keys();
  assert.equal(typeof f.storage.get(key).value.issuedAt, 'number');
});

test('the card draft re-reads the owner thread KV and only returns an issued credential link', async () => {
  const f = fixture(['solo']);
  const plugin = await activate(f);
  const started = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  const pending = await api(plugin, f, { op: 'card', voucherId: started.id, origin: 'http://localhost:3003' });
  assert.equal(pending.status, 409);
  assert.doesNotMatch(pending.body, /credential\/|copyLink/);

  await plugin.actions['paasEasterEgg.sign']({
    voucherId: started.id, roleKey: started.myRole, blessing: '卡片只显示公开数据',
  }, f.caller());
  const response = await api(plugin, f, { op: 'card', voucherId: started.id, origin: 'http://localhost:3003' });
  assert.equal(response.status, 200);
  const { result } = payload(response);
  assert.equal(result.voucherId, started.id);
  assert.equal(result.threadId, f.threadId);
  assert.equal(result.number, started.number);
  assert.equal(result.copyLink, 'http://localhost:3003' + result.relativeLink);
  assert.match(result.relativeLink, /^\/api\/plugins\/official\.paas-easter-egg\/credential\/paas-[a-f0-9]{32}\?threadId=campaign-thread$/);
  assert.deepEqual(result.fields.map(field => field.label), ['凭证编号', '联签席位', '签发时间']);
  assert.match(result.downloadName, /^PW-\d{4}-[A-F0-9]{8}\.html$/);
  assert.doesNotMatch(JSON.stringify(result), /卡片只显示公开数据|fingerprint|vouchers:|catId/i);

  // Only the origin is accepted; a full URL or a path-bearing origin cannot become the link.
  for (const origin of ['http://localhost:3003/evil?x=1', 'javascript:alert(1)', 'https://user:pw@example.com']) {
    const sanitized = payload(await api(plugin, f, { op: 'card', voucherId: started.id, origin })).result;
    assert.equal(sanitized.copyLink, '');
  }
  assert.equal((await api(plugin, f, { op: 'card', voucherId: started.id }, { ...f.owner('write'), userId: 'other' })).status, 404);
  assert.equal((await api(plugin, f, { op: 'card', threadId: 'foreign', voucherId: started.id })).status, 404);
});

test('open and download act on the exact voucher, and a later open cannot fall back to the newest voucher', async () => {
  const f = fixture(['solo']);
  const plugin = await activate(f);
  const first = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller(undefined, 'trigger-first'));
  await plugin.actions['paasEasterEgg.sign']({ voucherId: first.id, roleKey: first.myRole, blessing: '第一张' }, f.caller());
  f.message.timestamp += 60_000;
  const second = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller(undefined, 'trigger-second'));
  await plugin.actions['paasEasterEgg.sign']({ voucherId: second.id, roleKey: second.myRole, blessing: '第二张' }, f.caller());
  assert.equal(f.sent.size, 2);

  const opened = payload(await api(plugin, f, { op: 'open', voucherId: first.id }));
  assert.equal(opened.result.voucherId, first.id);
  assert.deepEqual(opened.acts, [
    { act: 'plugSet', args: { plugin: 'official.paas-easter-egg', k: 'voucherId', v: first.id, also: { intent: 'open' } } },
    { act: 'open', args: { node: 'paasEasterEgg.workbench', anchor: 'panel', as: 'beside' } },
  ]);

  const downloaded = payload(await api(plugin, f, { op: 'download', voucherId: first.id }));
  assert.equal(downloaded.result.voucherId, first.id);
  assert.match(downloaded.acts[0].args.also.intent, /^download:[a-f0-9-]{36}$/);
  assert.equal(downloaded.acts[1].args.node, 'paasEasterEgg.workbench');

  const panel = await plugin.actions['paasEasterEgg.panel']({
    request: { method: 'GET', path: 'panel', query: { threadId: f.threadId, voucherId: first.id, intent: 'download:test' } },
  }, undefined, f.owner('read'));
  assert.equal(panel.status, 200);
  assert.match(panel.body, /data-voucher="paas-[a-f0-9]{32}"/);
  assert(panel.body.includes('data-voucher="' + first.id + '"'));
  assert.match(panel.body, /data-intent="download:test"/);

  const explicit = payload(await api(plugin, f, { op: 'snapshot', voucherId: first.id })).result;
  assert.equal(explicit.item.id, first.id);
  const newest = payload(await api(plugin, f, { op: 'snapshot' })).result;
  assert.equal(newest.item.id, second.id);

  const third = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller(undefined, 'trigger-third'));
  const unissued = await api(plugin, f, { op: 'open', voucherId: third.id });
  assert.equal(unissued.status, 409);
  assert.equal(payload(unissued).acts, undefined);
});

const panelSource = await readFile(new URL('../ui/panel.js', import.meta.url), 'utf8');
const voucherId = 'paas-' + 'c'.repeat(32);

function panelHarness({ recipientHandle = '', intent = 'download:test', saveError, saveKeepsName } = {}) {
  const nodes = new Map();
  const make = id => ({
    id, textContent: '', innerHTML: '', hidden: id === 'unsigned' || id === 'personalize' || id === 'recipient-field',
    disabled: false, value: '', options: [], dataset: {}, open: false, focused: 0, listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; },
    replaceChildren(...children) { this.options = children; },
    append(child) { this.options.push(child); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    focus() { this.focused++; },
  });
  for (const id of ['preview', 'history', 'recipient', 'recipient-field', 'goal', 'theme', 'save', 'copy', 'download',
    'refresh', 'status', 'empty', 'personalize', 'unsigned', 'unsigned-reason', 'unsigned-retry', 'unsigned-refresh']) {
    nodes.set(id, make(id));
  }
  const item = {
    id: voucherId, number: 'PW-2026-CCCCCCCC', createdAt: 100, issuedAt: 200, recipientHandle,
    userGoal: '', theme: 'white', seats: [{ role: 'architect', blessing: '已签' }],
  };
  const calls = [];
  const downloads = [];
  const current = body => ({
    ...item, recipientHandle: body.recipientHandle, userGoal: body.userGoal ?? item.userGoal,
    theme: body.theme ?? item.theme,
  });
  runInNewContext(panelSource, {
    document: {
      body: { dataset: { thread: 'campaign-thread', vision: '共同愿景', voucher: voucherId, intent } },
      getElementById: id => nodes.get(id),
    },
    window: { addEventListener() {} },
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } },
    campaignBridge: {
      async call(body) {
        calls.push({ call: body });
        if (body.op === 'snapshot') {
          return { items: [{ ...item, issued: true }], item, preview: '', unsigned: null };
        }
        if (body.op === 'save') {
          if (saveError) throw saveError;
          const saved = current(body);
          const item = saveKeepsName === undefined ? saved : { ...saved, recipientHandle: saveKeepsName };
          return { items: [{ ...item, issued: true }], item, preview: '', unsigned: null };
        }
        if (body.op === 'consumed') return { cleared: true };
        return {};
      },
      async send(type, value) {
        calls.push({ send: type, ...value });
        return { status: 200, body: '<!doctype html><p>signed</p>' };
      },
      async downloadHtml(filename, text) { downloads.push({ filename, text }); return true; },
    },
    Intl,
  });
  return {
    nodes, calls, downloads,
    async settle() { await new Promise(resolve => setTimeout(resolve, 20)); },
  };
}

test('a card download with no saved name is intercepted, focuses the field, and still consumes intent', async () => {
  const h = panelHarness({ recipientHandle: '' });
  await h.settle();
  assert.equal(h.nodes.get('recipient-field').hidden, false);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [
    { call: { op: 'snapshot', threadId: 'campaign-thread', voucherId } },
    { call: { op: 'consumed', threadId: 'campaign-thread' } },
  ]);
  assert.equal(h.nodes.get('recipient').focused, 1);
  assert.match(h.nodes.get('status').textContent, /请先填写你的名字/);
  assert.equal(h.calls.some(entry => entry.send), false);
  assert.deepEqual(h.downloads, []);
});

test('a card download with a saved real name still gets the exact voucher HTML', async () => {
  const h = panelHarness({ recipientHandle: '张三' });
  await h.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [
    { call: { op: 'snapshot', threadId: 'campaign-thread', voucherId } },
    { send: 'http', method: 'GET', path: 'credential/' + voucherId + '?threadId=campaign-thread&download=1' },
    { call: { op: 'consumed', threadId: 'campaign-thread' } },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.downloads)), [
    { filename: 'PW-2026-CCCCCCCC.html', text: '<!doctype html><p>signed</p>' },
  ]);
});

test('typing a name and pressing download saves first, then GETs the just-saved name', async () => {
  const h = panelHarness({ recipientHandle: '', intent: '' });
  await h.settle();
  h.nodes.get('recipient').value = '李四';
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.deepEqual(h.calls.map(entry => entry.call?.op ?? entry.send), ['snapshot', 'save', 'http']);
  assert.equal(h.calls[1].call.recipientHandle, '李四');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[2])), {
    send: 'http', method: 'GET', path: 'credential/' + voucherId + '?threadId=campaign-thread&download=1',
  });
  assert.equal(h.downloads.length, 1);
});

test('a save reply for the same voucher with a stale name never overwrites the input or downloads', async () => {
  const h = panelHarness({ recipientHandle: '旧名字', intent: '', saveKeepsName: '旧名字' });
  await h.settle();
  h.nodes.get('recipient').value = '新名字';
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.deepEqual(h.calls.map(entry => entry.call?.op ?? entry.send), ['snapshot', 'save']);
  assert.equal(h.calls[1].call.recipientHandle, '新名字');
  assert.equal(h.calls.some(entry => entry.send), false);
  assert.equal(h.nodes.get('recipient').value, '新名字');
  assert.equal(h.nodes.get('status').textContent, '保存未完成，请重试。');
  assert.deepEqual(h.downloads, []);
});

test('a failed save blocks the old download and keeps the user on the name field', async () => {
  const h = panelHarness({ recipientHandle: '旧名字', intent: '', saveError: new Error('请填写有效的署名或名字。') });
  await h.settle();
  h.nodes.get('recipient').value = '新名字';
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.deepEqual(h.calls.map(entry => entry.call?.op ?? entry.send), ['snapshot', 'save']);
  assert.equal(h.calls.some(entry => entry.send), false);
  assert.deepEqual(h.downloads, []);
  assert.equal(h.nodes.get('status').textContent, '请填写有效的署名或名字。');
});

test('a direct download click without a name is intercepted before any request', async () => {
  const h = panelHarness({ recipientHandle: '', intent: '' });
  await h.settle();
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.deepEqual(h.calls.map(entry => entry.call?.op ?? entry.send), ['snapshot']);
  assert.equal(h.nodes.get('recipient').focused, 1);
  assert.equal(h.calls.some(entry => entry.send), false);
  assert.deepEqual(h.downloads, []);
});

test('the packaged PDL declares the chat.rich card, owner requests and identity contribution', async () => {
  const pdl = parse(await readFile(new URL('../console/pdl.yaml', import.meta.url), 'utf8'));
  const template = pdl.templates.find(item => item.slot === 'chat.rich');
  assert.ok(template);
  assert.equal(template.id, 'paas-voucher');
  assert.deepEqual(template.keys, ['card.paas_voucher']);
  assert.deepEqual(template.node.sources, { card: 'draft' });
  const card = template.node.blocks[0];
  const toolbar = card.blocks.find(block => block.type === 'toolbar');
  // The Host forwards the webhook body unchanged: `draft` is {result}, so every field is one level down.
  assert.equal(card.blocks.find(block => block.type === 'text').text, '$.card.result.title');
  assert.equal(card.blocks.find(block => block.type === 'markdown').text, '$.card.result.bodyMarkdown');
  assert.equal(card.blocks.find(block => block.type === 'kv').from, '$.card.result.fields');
  assert.deepEqual(toolbar.items.map(button => [button.label, button.act]), [
    ['打开 HTML 凭证', 'plugin'],
    ['复制链接', 'copy'],
  ]);
  // Download lives only in the credential workbench; the chat card must not carry a second entry.
  assert.deepEqual(toolbar.items.filter(button => button.act === 'plugin').map(button => button.args.request), ['open']);
  assert.deepEqual(toolbar.items[0].args, {
    request: 'open', threadId: '$.card.result.threadId', voucherId: '$.card.result.voucherId',
  });
  assert.equal(toolbar.items[1].args.v, '$.card.result.copyLink');
  assert.equal(pdl.requests.draft.path, 'api');
  assert.equal(pdl.requests.draft.method, 'POST');
  assert.deepEqual(pdl.requests.draft.body, {
    op: 'card', threadId: '@threadId', mid: '@mid',
    voucherId: '@block.meta.voucherId', origin: 'host.origin',
  });
  assert.equal(pdl.requests.open.body.op, 'open');
  assert.equal(pdl.requests.download.body.op, 'download');
  assert.deepEqual(pdl.requests.panel.query, {
    threadId: 'host:currentThread.id', voucherId: 'state.voucherId', intent: 'state.intent',
  });
  assert.doesNotMatch(JSON.stringify(pdl), /act: download/);

  const manifest = parse(await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '0.1.0-alpha.12');
  assert.deepEqual(manifest.contributions.find(item => item.type === 'identity'), {
    type: 'identity', id: 'paas-easter-egg', displayName: 'PaaS 彩蛋凭证',
  });
  assert(manifest.features[0].contributions.some(item => item.type === 'identity' && item.id === 'paas-easter-egg'));
});
