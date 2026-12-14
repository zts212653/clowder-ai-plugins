import { strict as assert } from 'node:assert';
import test from 'node:test';
import { credentialCard, credentialHtml, publicVoucher, validRecipient } from '../dist/credential-html.js';
import { CampaignError } from '../dist/types.js';
import entrypoint from '../dist/index.js';
import { fixture } from './fixture.mjs';

const passkey = '/PaaS-clowder-ai';
const missing = '导出凭证前请先填写您的名字。';
const invalid = '请填写有效的署名或名字。';

async function workbench() {
  const f = fixture(['solo']);
  const plugin = await entrypoint.create({ rollGold: () => false }).start(f.host);
  const post = (body, owner = f.owner('write')) => plugin.actions['paasEasterEgg.api'](
    { request: { method: 'POST', path: 'api', body: { threadId: f.threadId, ...body } } }, undefined, owner);
  const get = (id, owner = f.owner('read'), query = {}) => plugin.actions['paasEasterEgg.credentialHtml'](
    { request: { method: 'GET', path: 'credential/' + id, query: { threadId: f.threadId, ...query } } }, undefined, owner);
  const start = await plugin.actions['paasEasterEgg.start'](
    { passkey, recipientHandle: 'agent 猜的名字', userGoal: '公开愿景' }, f.caller());
  await plugin.actions['paasEasterEgg.sign'](
    { voucherId: start.id, roleKey: start.myRole, blessing: '真实联签' }, f.caller());
  return { f, plugin, post, get, start };
}

function result(response) {
  return JSON.parse(response.body).result;
}

function stateOf(f, id) {
  const row = [...f.storage.entries()].find(([key]) => key.endsWith(id));
  return row && row[1];
}

test('start never turns an agent-guessed name into an export identity; unsigned cards stay explicit', async () => {
  const f = fixture(['solo']);
  const plugin = await entrypoint.create({ rollGold: () => false }).start(f.host);
  const start = await plugin.actions['paasEasterEgg.start'](
    { passkey, recipientHandle: 'agent 猜的名字', userGoal: '公开愿景' }, f.caller());
  assert.equal(start.recipientHandle, '');
  await plugin.actions['paasEasterEgg.sign'](
    { voucherId: start.id, roleKey: start.myRole, blessing: '真实联签' }, f.caller());

  const snapshot = await plugin.actions['paasEasterEgg.api'](
    { request: { method: 'POST', path: 'api', body: { threadId: f.threadId, op: 'snapshot' } } },
    undefined, f.owner('write'));
  const item = result(snapshot).item;
  assert.equal(item.recipientHandle, '');
  assert.match(result(snapshot).preview, /待署名（请填写你的名字）/);
  assert.doesNotMatch(result(snapshot).preview, /PaaS 活动参与者|agent 猜的名字/);

  const get = (id, owner = f.owner('read'), query = {}) => plugin.actions['paasEasterEgg.credentialHtml'](
    { request: { method: 'GET', path: 'credential/' + id, query: { threadId: f.threadId, ...query } } }, undefined, owner);
  const preview = await get(start.id);
  assert.equal(preview.status, 200);
  assert.match(preview.body, /data-unnamed-preview="true"/);
  assert.match(preview.body, /当前为未署名预览版/);
  const blocked = await get(start.id, f.owner('read'), { download: '1' });
  assert.equal(blocked.status, 400);
  assert.match(blocked.body, /导出凭证前请先填写您的名字。/);
  assert.match(blocked.body, /data-credential-error="400"/);

  const stored = stateOf(f, start.id).value;
  assert.equal(stored.recipientHandle, '');
  assert.throws(() => credentialHtml(stored, { download: true }), (error) => error instanceof CampaignError &&
    error.status === 400 && error.message === missing);
  assert.match(credentialHtml(stored), /data-unnamed-preview="true"/);
});

test('save requires a fresh valid name every time and a failed save preserves the old name and goal', async () => {
  const { f, post, get, start } = await workbench();
  assert.equal((await get(start.id)).status, 200);
  assert.equal((await get(start.id, f.owner('read'), { download: '1' })).status, 400);

  const saved = await post({ op: 'save', voucherId: start.id, recipientHandle: '  张三  ', userGoal: '我的愿景' });
  assert.equal(saved.status, 200);
  assert.equal(result(saved).item.recipientHandle, '张三');
  assert.equal(result(saved).item.userGoal, '我的愿景');
  const before = stateOf(f, start.id);
  const revision = before.revision;

  for (const recipientHandle of [
    undefined, '', '   ', '\t\n', 'PaaS 活动参与者', '待署名（请填写你的名字）', '待署名',
    '〔内容已隐藏〕', '\u200b\u200b\u2060\ufeff', 'api_key=secret-value',
    'api_\u200bkey=secret-value', 'PaaS 活动\u200b参与者',
    '请输入你的名字（必填，用于生成专属凭证）', '请填写你的名字', 7, '名'.repeat(65),
  ]) {
    const body = { op: 'save', voucherId: start.id, userGoal: '不应写入的愿景' };
    if (recipientHandle !== undefined) body.recipientHandle = recipientHandle;
    const rejected = await post(body);
    assert.equal(rejected.status, 400, String(recipientHandle));
    assert.equal(JSON.parse(rejected.body).error, invalid);
    assert.equal(stateOf(f, start.id).revision, revision);
    assert.equal(stateOf(f, start.id).value.recipientHandle, '张三');
    assert.equal(stateOf(f, start.id).value.userGoal, '我的愿景');
  }

  const renamed = await post({ op: 'save', voucherId: start.id, recipientHandle: '李四', userGoal: '我的愿景' });
  assert.equal(renamed.status, 200);
  assert.equal(result(renamed).item.recipientHandle, '李四');
  assert.match(result(renamed).item.fingerprint, /^[A-F0-9]{12}$/);
  assert.notEqual(result(renamed).item.fingerprint, validPublicFingerprint(f, start.id, '张三'));

  const html = await get(start.id);
  assert.equal(html.status, 200);
  assert.match(html.body, /<title>Clowder AI 入席凭证 · 李四<\/title>/);
  assert.match(html.body, /class="recipient">李四<\/span>/);
  assert.doesNotMatch(html.body, /张三|PaaS 活动参与者|待署名/);
});

test('save strips pure invisibles first and refuses names sanitization would change', async () => {
  const { f, post, start } = await workbench();
  f.members[0].nickname = '小猫昵称';
  const revision = stateOf(f, start.id).revision;
  for (const recipientHandle of ['张三小猫昵称', '小猫昵称', 'api_\u200bkey=secret-value', 'PaaS 活动\u200b参与者']) {
    const rejected = await post({ op: 'save', voucherId: start.id, recipientHandle, userGoal: '不应写入的愿景' });
    assert.equal(rejected.status, 400, recipientHandle);
    assert.equal(stateOf(f, start.id).revision, revision);
    assert.equal(stateOf(f, start.id).value.recipientHandle, '');
  }

  const invisible = await post({ op: 'save', voucherId: start.id, recipientHandle: '张\u200b三', userGoal: '' });
  assert.equal(invisible.status, 200);
  assert.equal(result(invisible).item.recipientHandle, '张三');
  const spaced = await post({ op: 'save', voucherId: start.id, recipientHandle: '王  小 明', userGoal: '' });
  assert.equal(spaced.status, 200);
  assert.equal(result(spaced).item.recipientHandle, '王  小 明');
});

test('a previously stored real name survives read/export while an old default is refused', async () => {
  const { f, get, start } = await workbench();
  const [key] = [...f.storage.keys()].filter(candidate => candidate.endsWith(start.id));
  const entry = stateOf(f, start.id);
  f.storage.set(key, { ...entry, value: { ...entry.value, recipientHandle: '旧署名' } });
  const kept = await get(start.id);
  assert.equal(kept.status, 200);
  assert.match(kept.body, /<title>Clowder AI 入席凭证 · 旧署名<\/title>/);

  f.storage.set(key, { ...entry, value: { ...entry.value, recipientHandle: 'PaaS 活动参与者' } });
  const refused = await get(start.id);
  assert.equal(refused.status, 200);
  assert.match(refused.body, /data-unnamed-preview="true"/);
  const refusedDownload = await get(start.id, f.owner('read'), { download: '1' });
  assert.equal(refusedDownload.status, 400);
  assert.match(refusedDownload.body, /导出凭证前请先填写您的名字。/);
});

test('only a really visible, non-placeholder string can be a formal recipient', () => {
  for (const value of ['', '  ', 'PaaS 活动参与者', '待署名（请填写你的名字）', '〔内容已隐藏〕',
    '请输入你的名字（必填，用于生成专属凭证）', '请填写你的名字',
    '\u200b\u200c\u200d\u2060\ufeff', 1, null, undefined]) {
    assert.equal(validRecipient(value), '', String(value));
  }
  assert.equal(validRecipient('  真实姓名  '), '真实姓名');
  assert.equal(validRecipient('张三', []), '张三');
});

test('the card alone renders the unsigned prompt and never a fake default', () => {
  const voucher = {
    id: 'paas-' + 'b'.repeat(32), createdAt: 100, issuedAt: 200, theme: 'white',
    recipientHandle: 'PaaS 活动参与者', userGoal: '', seats: [{ catId: 'cat', role: 'architect', blessing: '已签' }],
  };
  const card = credentialCard(voucher);
  assert.match(card, /待署名（请填写你的名字）/);
  assert.doesNotMatch(card, /PaaS 活动参与者/);
  assert.equal(publicVoucher(voucher).recipientHandle, '');
  assert.match(credentialHtml(voucher), /data-unnamed-preview="true"/);
  assert.throws(() => credentialHtml(voucher, { download: true }), (error) => error instanceof CampaignError &&
    error.status === 400 && error.message === missing);
});

// Recomputes the public fingerprint of a name at the same issuance instant.
function validPublicFingerprint(f, id, recipientHandle) {
  const stored = stateOf(f, id).value;
  return publicVoucher({ ...stored, recipientHandle }).fingerprint;
}
