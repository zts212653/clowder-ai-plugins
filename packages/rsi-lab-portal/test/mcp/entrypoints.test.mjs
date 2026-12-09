import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createRsiMcpServer } from '../../src/mcp/shared.ts';

const fixtureInitialize = {
  protocolVersion: LATEST_PROTOCOL_VERSION,
  capabilities: { tools: {} },
  serverInfo: { name: 'fixture-upstream', version: '2' },
  instructions: 'Use the fixture objective.',
};

test('shared factory initializes from the action response, then discovers and calls tools dynamically', async (t) => {
  const seen = [];
  const actionClient = {
    async invoke(method, input, options) {
      assert.equal(method, 'rsiLab.mcp.relay');
      assert.ok(options.signal instanceof AbortSignal);
      seen.push({ input, meta: options._meta });
      if (input.method === 'initialize') return { ok: true, result: fixtureInitialize };
      if (input.method === 'tools/list') return { ok: true, result: { tools: [
        { name: 'read_fixture', inputSchema: { type: 'object' } },
      ] } };
      return { ok: true, result: { content: [{ type: 'text', text: 'fixture result' }] } };
    },
  };
  const client = new Client({ name: 'test-shared', version: '1' });
  const server = createRsiMcpServer(actionClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(() => Promise.all([client.close(), server.close()]));
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  assert.deepEqual(client.getServerVersion(), fixtureInitialize.serverInfo);
  assert.equal(client.getInstructions(), fixtureInitialize.instructions);
  assert.equal((await client.listTools()).tools[0].name, 'read_fixture');
  const call = await client.callTool({
    name: 'read_fixture',
    arguments: { title: 'demo' },
    _meta: { threadId: 'host-only-id' },
  });
  assert.equal(call.content[0].text, 'fixture result');
  assert.deepEqual(seen.map(({ input }) => input.method), ['initialize', 'tools/list', 'tools/call']);
  assert.deepEqual(seen[2].input.params, { name: 'read_fixture', arguments: { title: 'demo' } });
  assert.equal(seen[2].meta.threadId, 'host-only-id');
});

test('stdio entrypoint uses Host invocation authority for initialize, list and call', async (t) => {
  const received = [];
  const host = createServer(async (req, res) => {
    const body = JSON.parse(await new Response(req).text());
    received.push({ method: body.method, input: body.input, path: req.url, auth: req.headers['x-clowder-plugin-action-token'] });
    if (req.headers['x-invocation-id'] !== 'test-turn' || req.headers['x-callback-token'] !== 'test-callback') {
      return void res.writeHead(401).end();
    }
    const result = body.input.method === 'initialize' ? fixtureInitialize
      : body.input.method === 'tools/list'
        ? { tools: [{ name: 'read_fixture', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'fixture output' }] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { ok: true, result } }));
  });
  t.after(() => { host.close(); host.closeAllConnections(); });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('../../src/mcp/entrypoint.ts', import.meta.url))],
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    stderr: 'pipe',
    env: {
      CAT_CAFE_API_URL: 'http://127.0.0.1:' + host.address().port,
      CAT_CAFE_INVOCATION_ID: 'test-turn',
      CAT_CAFE_CALLBACK_TOKEN: 'test-callback',
      CLOWDER_PLUGIN_ACTION_TOKEN: 'test-activation',
      CLOWDER_PLUGIN_ACTION_PATH: '/api/plugin-runtime/action',
    },
  });
  const client = new Client({ name: 'test-stdio', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  assert.deepEqual(client.getServerVersion(), fixtureInitialize.serverInfo);
  assert.equal((await client.listTools()).tools[0].name, 'read_fixture');
  assert.equal((await client.callTool({ name: 'read_fixture' })).content[0].text, 'fixture output');
  assert.ok(received.every(({ method, path, auth }) =>
    method === 'rsiLab.mcp.relay' && path === '/api/plugin-runtime/action' && auth === 'test-activation'));
  assert.deepEqual(received.map(({ input }) => input.method), ['initialize', 'tools/list', 'tools/call']);
  const pid = transport.pid;
  assert.ok(pid);
  await client.close();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
