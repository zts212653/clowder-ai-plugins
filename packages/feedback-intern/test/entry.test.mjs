import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../dist/index.js';
import { defaultIssueCreateUrl, defaultProject } from '../dist/config.js';

class MemoryStorage {
  #rows = new Map();
  get size() { return this.#rows.size; }
  async get(key) {
    const row = this.#rows.get(key);
    return row ? { revision: row.revision, value: structuredClone(row.value) } : undefined;
  }
  async compareAndSet(key, expected, value) {
    const row = this.#rows.get(key);
    if ((row?.revision ?? null) !== expected) return { applied: false };
    const revision = (row?.revision ?? 0) + 1;
    this.#rows.set(key, { revision, value: structuredClone(value) });
    return { applied: true, revision };
  }
}

function fixture() {
  const storage = new MemoryStorage();
  const config = new Map([
    ['project', defaultProject],
    ['issueCreateUrl', defaultIssueCreateUrl],
  ]);
  const host = {
    pluginInstanceId: 'installed-instance',
    dataPath: 'tmp',
    storage,
    config: { get: async key => config.get(key) },
    secrets: { get: async () => undefined },
  };
  return {
    host, storage,
    setConfig(key, value) {
      if (value === undefined) config.delete(key); else config.set(key, value);
    },
  };
}

function owner(f, method, overrides = {}) {
  const operation = method === 'GET' ? 'read' : 'write';
  return {
    kind: 'owner-http-request', userId: 'owner-1', pluginInstanceId: f.host.pluginInstanceId,
    operation, signal: new AbortController().signal, assertCurrent: async () => {},
    ...(operation === 'write' ? { requestIdentity: { requestId: 'host-request-1' } } : {}),
    ...overrides,
  };
}

const getPanel = () => ({ request: { method: 'GET', path: 'panel' } });
const postPanel = body => ({ request: { method: 'POST', path: 'feedback-intern/panel', body } });
const framed = input => ({ input });

async function json(body) {
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('GET panel is available only to the owner read context and never writes', async () => {
  const f = fixture();
  const activation = await plugin.create().start(f.host);
  const panel = activation.actions['intern.panel'];

  const page = await panel(getPanel(), undefined, owner(f, 'GET'));
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /<!doctype html>/i);
  assert.match(page.body, /<main id="app"><\/main>/);
  assert.equal(f.storage.size, 0);

  await assert.rejects(panel(getPanel(), undefined, owner(f, 'GET', { operation: 'write' })), /权限/);
  await assert.rejects(panel(getPanel(), undefined, undefined), /左栏/);
  await assert.rejects(panel(getPanel(), undefined, owner(f, 'GET', { pluginInstanceId: 'foreign' })), /左栏/);
});

test('POST feedback-intern/panel requires write permission and a host request identity', async () => {
  const f = fixture();
  const activation = await plugin.create().start(f.host);
  const panel = activation.actions['intern.panel'];
  const save = postPanel(framed({ op: 'save', report: { kind: 'bug', title: 'bug: entry', body: 'entry body' } }));

  const response = await panel(save, undefined, owner(f, 'POST'));
  assert.equal(response.status, 200);
  const result = await json(response.body);
  assert.equal(result.result.draft.owner, 'owner-1');
  assert.equal(result.result.draft.report.body, 'entry body');
  assert.ok(f.storage.size > 0);

  await assert.rejects(panel(save, undefined, owner(f, 'POST', { operation: 'read' })), /权限/);
  await assert.rejects(panel(save, undefined, owner(f, 'POST', { requestIdentity: undefined })), /请求身份/);
  await assert.rejects(panel(save, undefined, owner(f, 'POST', { requestIdentity: { requestId: '' } })), /请求身份/);
  await assert.rejects(panel(save, undefined, owner(f, 'POST', { pluginInstanceId: 'foreign' })), /左栏/);

  const open = postPanel({ op: 'open' });
  await assert.rejects(panel(open, undefined, owner(f, 'POST', { operation: 'read' })), /权限/);
  await assert.rejects(panel(open, undefined, owner(f, 'POST', { requestIdentity: undefined })), /请求身份/);
  const opened = await panel(open, undefined, owner(f, 'POST'));
  assert.equal(opened.status, 200);
  assert.match((await json(opened.body)).html, /<!doctype html>/i);
});

test('panel reads changed config and invalid config never falls back to a default address', async () => {
  const f = fixture();
  const activation = await plugin.create().start(f.host);
  const panel = activation.actions['intern.panel'];
  const bootstrap = () => panel(postPanel(framed({ op: 'bootstrap' })), undefined, owner(f, 'POST'));

  const initial = await json((await bootstrap()).body);
  assert.equal(initial.result.settings.project, defaultProject);
  assert.equal(initial.result.settings.issueCreateUrl, defaultIssueCreateUrl);

  const changedUrl = 'https://open.codehub.huawei.com/other/repo/issues/new';
  f.setConfig('project', 'other/repo');
  f.setConfig('issueCreateUrl', changedUrl);
  const changed = await json((await bootstrap()).body);
  assert.equal(changed.result.settings.project, 'other/repo');
  assert.equal(changed.result.settings.issueCreateUrl, changedUrl);
  assert.match((await activation.actions['intern.check']()).message, /other\/repo/);

  f.setConfig('project', 'another/repo');
  f.setConfig('issueCreateUrl', undefined);
  const missing = await json((await bootstrap()).body);
  assert.equal(missing.result, undefined);
  assert.match(missing.error, /新建页地址必须与项目路径匹配/);

  f.setConfig('project', defaultProject);
  f.setConfig('issueCreateUrl', 'http://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new');
  const invalid = await json((await bootstrap()).body);
  assert.equal(invalid.result, undefined);
  assert.match(invalid.error, /HTTPS/);
  await assert.rejects(activation.actions['intern.check'](), /HTTPS/);
});
