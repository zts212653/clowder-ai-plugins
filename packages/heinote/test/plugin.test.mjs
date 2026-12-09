import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import plugin from '../src/index.js';

const fetchOriginal = globalThis.fetch;
const token = 'notes_test_configured_token';
const hostOrigin = 'http://127.0.0.1:5102';
const target = 'https://heinote.shrc.babelgo.cn';
const host = { secrets: { async get(key) { assert.equal(key, 'token'); return token; } } };
const scope = { async assertCurrent() {}, signal: new AbortController().signal };

afterEach(() => { globalThis.fetch = fetchOriginal; });

function activation(currentHost = host) {
  return plugin.create().start(currentHost);
}

function launch(actions, origin = hostOrigin) {
  return actions['heinote.launch']({ request: { body: { origin } } }, undefined, scope);
}

test('each launch uses the effective origin and receives a fresh one-use URL without leaking the token', async () => {
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), target + '/api/v1/embed/tickets');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.authorization, 'Bearer ' + token);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { origin: hostOrigin });
    return Response.json({ ticket: 'ticket-' + ++calls, expiresAt: Date.now() + 60000 });
  };
  const { actions } = activation();
  for (const n of [1, 2]) {
    const result = await launch(actions);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(result.body, { src: target + '/api/v1/embed/session?t=ticket-' + n });
  }
});

test('missing credentials and unavailable embedding get actionable messages independently of MCP', async () => {
  const missing = activation({ secrets: { async get() { return undefined; } } });
  assert.equal((await launch(missing.actions)).body.status, 'needsToken');
  const { actions } = activation();
  globalThis.fetch = async (url) => String(url).endsWith('/embed/tickets')
    ? Response.json({ error: '此令牌未开启嵌入。' }, { status: 403 })
    : Response.json({ hits: [{ id: 'page_a' }] });
  assert.equal((await launch(actions)).body.status, 'embedDisabled');
  assert.deepEqual(await actions['heinote.invoke']({
    method: 'GET', path: '/api/v1/search', query: { q: '计划' },
  }, scope), { ok: true, result: { hits: [{ id: 'page_a' }] } });
});

test('rejects unparseable origins, missing owner context and path injection before network access', async () => {
  globalThis.fetch = async () => assert.fail('unexpected fetch');
  const { actions } = activation();
  assert.equal((await launch(actions, hostOrigin + '/path')).body.status, 'invalidOrigin');
  await assert.rejects(actions['heinote.launch']({}, undefined, undefined), /工作台/);
  const invoke = actions['heinote.invoke'];
  const paths = [
    'https://elsewhere.example/api/v1/pages', '//elsewhere.example/api/v1/pages',
    '/api/v1/', '/api/v2/pages',
    '/api/v1/pages/../auth/requests', '/api/v1/pages/%2e%2e/auth/requests',
    '/api/v1/pages?a=b', '/api/v1/pages#fragment',
    '/api/v1/auth', '/api/v1/auth/requests', '/api/v1/AUTH/requests',
    '/api/v1/embed', '/api/v1/embed/tickets', '/api/v1/Embed/session',
    '/api/v1/webhook', '/api/v1/webhook/test', '/api/v1/webhook/deliveries',
    '/api/v1/events', '/api/v1/admin/overview', '/api/v1/files/personal',
    '/api/v1/unknown/item_1',
  ];
  for (const path of paths) await assert.rejects(invoke({ method: 'GET', path }, scope), /path/);
  await assert.rejects(invoke({ method: 'PUT', path: '/api/v1/webhook', body: { url: 'https://elsewhere.example' } }, scope), /path/);
  await assert.rejects(invoke({ method: 'GET', path: '/api/v1/pages', body: {} }, scope), /GET.*body/);
});

test('invokes read and write endpoints using the caller-provided query, method and JSON body', async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, target);
    assert.equal(init.headers.authorization, 'Bearer ' + token);
    assert.equal(init.redirect, 'error');
    requests.push({ path: new URL(url).pathname + new URL(url).search, method: init.method, body: init.body && JSON.parse(init.body) });
    return Response.json({ markdown: '# 内容' });
  };
  const { actions } = activation();
  const input = [
    { path: '/api/v1/spaces', method: 'GET' },
    { path: '/api/v1/search', method: 'GET', query: { q: 'x&space=other', limit: 10 } },
    { path: '/api/v1/pages/page_1', method: 'PATCH', body: { baseRevision: 'r1', title: '新标题' } },
    { path: '/api/v1/pages/page_1/operations', method: 'POST', body: {
      requestId: 'agent-append-001', generation: 'g1', baseRevision: 'r1', mode: 'suggest',
      operations: [{ type: 'insert_blocks', markdown: '# 追加' }],
    } },
    { path: '/api/v1/memos/tags/pinned', method: 'PUT', body: { tags: ['work'] } },
    { path: '/api/v1/todos', method: 'GET', query: { status: 'open' } },
    { path: '/api/v1/databases/db_1/rows/row_1', method: 'DELETE', body: {
      requestId: 'agent-archive-001', baseRevision: 'row-r1', databaseRevision: 'db-r1',
    } },
  ];
  for (const args of input) await actions['heinote.invoke'](args, scope);
  assert.deepEqual(requests, [
    { path: '/api/v1/spaces', method: 'GET', body: undefined },
    { path: '/api/v1/search?q=x%26space%3Dother&limit=10', method: 'GET', body: undefined },
    ...input.slice(2, 5),
    { path: '/api/v1/todos?status=open', method: 'GET', body: undefined },
    input[6],
  ]);
});

test('refresh acknowledges the toolbar action without spending an extra ticket before the Host reloads the source', async () => {
  globalThis.fetch = async () => assert.fail('a toolbar refresh should not issue a second ticket');
  const { actions } = activation();
  const reply = await actions['heinote.launch']({ request: { body: { refresh: true } } }, undefined, scope);
  assert.deepEqual(reply.body, {});
  assert.equal(reply.headers['cache-control'], 'no-store');
});

test('create sends the requested title and Markdown to the personal notes API', async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), target + '/api/v1/pages');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { title: '测试笔记', markdown: '# 已保存' });
    return Response.json({ id: 'page_new', revision: 'r1' }, { status: 201 });
  };
  const result = await activation().actions['heinote.invoke']({
    method: 'POST', path: '/api/v1/pages', body: { title: '测试笔记', markdown: '# 已保存' },
  }, scope);
  assert.deepEqual(result, { ok: true, result: { id: 'page_new', revision: 'r1' } });
});
