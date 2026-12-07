import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModuleActionClient } from '@clowder-ai/plugin-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import plugin from '../src/index.js';
import { createHeiNoteMcpServer } from '../src/mcp-server.js';

test('native MCP lists the HeiNote tools and invokes the owned Host action', async () => {
  const calls = [];
  const server = createHeiNoteMcpServer({
    async invoke(method, input) {
      calls.push({ method, input });
      return { ok: true, result: { markdown: '# Hello' } };
    },
  });
  const client = new Client({ name: 'heinote-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['heinote_invoke']);
    assert.equal(tools[0].annotations.destructiveHint, true);
    const input = { method: 'GET', path: '/api/v1/pages/page_1/markdown' };
    const result = await client.callTool({ name: 'heinote_invoke', arguments: input });
    assert.deepEqual(JSON.parse(result.content[0].text), { markdown: '# Hello' });
    assert.deepEqual(calls, [{ method: 'heinote.invoke', input }]);
  } finally {
    await client.close();
    await server.close();
  }
});

test('native MCP preserves documented error codes and keeps upstream error text private', async (t) => {
  const privateText = 'notes_test_private_body';
  const responses = [
    Response.json({ code: 'pinned_limit_reached', error: privateText }, { status: 409 }),
    Response.json({ code: 'conflict', error: privateText }, { status: 409 }),
    Response.json({ code: 'not_pinned', error: privateText }, { status: 400 }),
    Response.json({ code: privateText, error: privateText }, { status: 409 }),
    new Response(privateText, { status: 409 }),
    Response.json({ code: 'pinned_limit_reached', error: privateText }, { status: 503 }),
  ];
  const upstream = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const { actions } = plugin.create().start({ secrets: { async get() { return 'notes_test_token'; } } });
  const scope = { async assertCurrent() {}, signal: new AbortController().signal };
  const actionClient = createModuleActionClient({
    env: {
      CAT_CAFE_API_URL: 'http://localhost:5102',
      CAT_CAFE_INVOCATION_ID: 'invocation-test',
      CAT_CAFE_CALLBACK_TOKEN: 'callback-test',
      CLOWDER_PLUGIN_ACTION_TOKEN: 'action-test',
      CLOWDER_PLUGIN_ACTION_PATH: '/api/plugin-runtime/action',
    },
    async fetch(_url, init) {
      const { method, input } = JSON.parse(init.body);
      try {
        return Response.json({ result: await actions[method](input, scope) });
      } catch {
        return Response.json({ error: 'Plugin action failed' }, { status: 502 });
      }
    },
  });
  const server = createHeiNoteMcpServer(actionClient);
  const client = new Client({ name: 'heinote-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const cases = [
      ['POST', 'checkpoint', 409, 'pinned_limit_reached', /删除.*固定版本/],
      ['POST', 'restore', 409, 'conflict', /重新读取/],
      ['DELETE', 'versions/version_1', 400, 'not_pinned', /只能删除.*固定版本/],
      ['POST', 'checkpoint', 409, undefined, /状态冲突/],
      ['POST', 'checkpoint', 409, undefined, /状态冲突/],
    ];
    for (const [method, route, status, code, guidance] of cases) {
      const result = await client.callTool({
        name: 'heinote_invoke',
        arguments: { method, path: '/api/v1/pages/page_1/' + route },
      });
      assert.equal(result.isError, true);
      const { text } = result.content[0];
      assert.doesNotMatch(text, new RegExp(privateText));
      assert.match(text, guidance);
      const error = JSON.parse(text);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
    }
    const unavailable = await client.callTool({
      name: 'heinote_invoke',
      arguments: { method: 'POST', path: '/api/v1/pages/page_1/checkpoint', body: { pinned: true } },
    });
    assert.equal(unavailable.isError, true);
    assert.match(unavailable.content[0].text, /result may be unknown/);
    assert.doesNotMatch(unavailable.content[0].text, /pinned_limit_reached|notes_test_private_body/);
    assert.equal(upstream.mock.callCount(), cases.length + 1);
  } finally {
    await client.close();
    await server.close();
  }
});
