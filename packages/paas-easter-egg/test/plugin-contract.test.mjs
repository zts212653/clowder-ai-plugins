import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import entrypoint from '../dist/index.js';
import { fixture } from './fixture.mjs';

const manifest = await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8');
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const start = 'paasEasterEgg.start';
const sign = 'paasEasterEgg.sign';
const panel = 'paasEasterEgg.panel';
const credential = 'paasEasterEgg.credentialHtml';
const api = 'paasEasterEgg.api';

test('declared resources match callable actions and the packaged skill', async () => {
  const { host } = fixture();
  const { actions } = await entrypoint.create().start(host);
  assert.deepEqual([...manifest.matchAll(/action: \{ method: (\S+) \}/g)].map(match => match[1]).sort(), Object.keys(actions).sort());
  assert.match(manifest, /^contractVersion: 0\.4\.0-candidate\.0$/m);
  assert(manifest.includes('version: ' + pkg.version));
  const skill = await readFile(new URL('../skills/paas-easter-egg/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /^triggers: \["\/PaaS-clowder-ai"\]$/m);
});

test('owner-only GET panel, GET credential and POST api route through the activation and survive re-enable', async () => {
  const f = fixture();
  f.members[0].displayName = '缅因猫 · 实际成员的模型变体';
  f.members[0].nickname = '测试私有称呼';
  const loaded = entrypoint.create();
  let active = await loaded.start(f.host);
  const get = (action, path, extras = {}, owner = f.owner('read')) =>
    active.actions[action]({ request: { method: 'GET', path, query: { threadId: f.threadId, ...extras } } }, undefined, owner);
  const post = body => active.actions[api]({ request: { method: 'POST', path: 'api', body: { threadId: f.threadId, ...body } } }, undefined, f.owner('write'));
  assert.equal((await get(panel, 'other')).status, 404);
  assert.equal((await get(panel, 'panel', {}, { ...f.owner('read'), pluginInstanceId: 'other' })).status, 403);
  assert.equal((await get(panel, 'panel', { threadId: 'foreign' })).status, 404);
  const frame = await get(panel, 'panel');
  assert.equal(frame.status, 200);
  assert.match(frame.body, /data-thread="campaign-thread"/);
  assert.equal((await get(api, 'api')).status, 403);
  assert.equal((await post({ op: 'foreign' })).status, 400);
  assert.equal(JSON.parse((await post({ op: 'scenarios', batch: 5 })).body).result.nextBatch, 1);

  const { id } = await active.actions[start]({ passkey: '/PaaS-clowder-ai' }, f.caller());
  assert.equal((await get(credential, 'credential/' + id)).status, 404);
  const issued = await active.actions[sign]({ voucherId: id, roleKey: 'architect', blessing: '测试私有称呼带来的真诚寄语' }, f.caller());
  assert.equal(issued.status, 'issued');
  const saved = await post({ op: 'save', voucherId: id, recipientHandle: '参与者', userGoal: '<愿景>', theme: 'warm' });
  assert.equal(saved.status, 200);
  const download = await get(credential, 'credential/' + id);
  assert.equal(download.status, 200);
  assert.match(download.body, /data-theme="warm"/);
  assert.match(download.body, /&lt;愿景&gt;/);
  assert.match(download.body, /缅因猫 · Maine Coon/);
  assert.doesNotMatch(download.body, /测试私有称呼|实际成员的模型变体/);
  assert.match(download.body, /PW-\d{4}-[A-F0-9]{8}/);
  const [key] = f.storage.keys();
  f.storage.set(key + '-corrupt', { revision: 1, value: { ...f.storage.get(key).value, createdAt: 1e20 } });
  const snapshot = await post({ op: 'snapshot' });
  assert.equal(snapshot.status, 200);
  assert.equal(JSON.parse(snapshot.body).result.items.length, 1);
  assert.deepEqual(f.warnings, [{ level: 'warn', message: '跳过一条格式无效的历史凭证。' }]);
  assert.equal((await get(credential, 'credential/' + id, {}, { ...f.owner('read'), userId: 'other' })).status, 404);

  active.stop();
  active = await loaded.start(f.host);
  assert.equal((await get(credential, 'credential/' + id)).body, download.body);
  assert.equal(JSON.parse((await post({ op: 'snapshot' })).body).result.item.id, id);
});
