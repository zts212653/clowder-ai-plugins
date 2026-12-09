import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createRsiMcpBridge } from '../../src/mcp/bridge.ts';
import { parseRsiCredentials } from '../../src/credentials/parse.ts';

const fixtureToken = ['lab', 'tok', 'fixture-A_1'].join('_');

test('extracts a token and portal origin from a pasted onboarding message', () => {
  assert.deepEqual(parseRsiCredentials(fixtureToken), { agentToken: fixtureToken });
  assert.deepEqual(
    parseRsiCredentials('RSI Lab MCP: https://lab.example.test/mcp\nAuthorization: Bearer ' + fixtureToken),
    { agentToken: fixtureToken, portalUrl: 'https://lab.example.test' },
  );
  assert.equal(parseRsiCredentials('example without a credential'), undefined);
  assert.equal(parseRsiCredentials(fixtureToken + ' ' + fixtureToken + 'different'), undefined);
  assert.equal(parseRsiCredentials('https://user@lab.example.test/mcp ' + fixtureToken), undefined);
  assert.equal(parseRsiCredentials('http://lab.example.test/mcp ' + fixtureToken), undefined);
});

test('forwards current tool names, schemas and calls over one authenticated upstream session', async (t) => {
  const requests = [];
  let name = 'read_fixture';
  const mock = createServer(async (req, res) => {
    if (req.method === 'GET' || req.method === 'DELETE') return void res.writeHead(405).end();
    const body = JSON.parse(await new Response(req).text());
    requests.push({ method: body.method, authorization: req.headers.authorization, session: req.headers['mcp-session-id'], path: req.url });
    if (!('id' in body)) return void res.writeHead(202).end();
    const result = body.method === 'initialize'
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : body.method === 'tools/list'
        ? { tools: [{ name, inputSchema: { type: 'object', properties: { query: { type: 'string', maxLength: 50 } } } }] }
        : { content: [{ type: 'text', text: JSON.stringify(body.params) }] };
    const output = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
    if (body.method === 'tools/call') {
      return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('event: message\ndata: ' + output + '\n\n');
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      ...(body.method === 'initialize' ? { 'mcp-session-id': 'fixture-session' } : {}),
    });
    res.end(output);
  });
  t.after(() => { mock.close(); mock.closeAllConnections(); });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const bridge = createRsiMcpBridge({ portalUrl: 'http://127.0.0.1:' + mock.address().port, agentToken: fixtureToken });
  t.after(() => bridge.close());

  const initialized = await bridge.relay({ method: 'initialize' });
  assert.equal(initialized.ok, true);
  assert.equal(initialized.result.serverInfo.name, 'fixture');
  const first = await bridge.relay({ method: 'tools/list' });
  assert.deepEqual(first.result.tools[0].inputSchema.properties.query, { type: 'string', maxLength: 50 });
  name = 'different_fixture';
  const next = await bridge.relay({ method: 'tools/list' });
  assert.equal(next.result.tools[0].name, name);
  const call = await bridge.relay({ method: 'tools/call', params: { name, arguments: { query: 'demo' } } });
  assert.equal(call.result.content[0].text, JSON.stringify({ name, arguments: { query: 'demo' } }));
  assert.equal(requests.filter((item) => item.method === 'initialize').length, 1);
  assert.ok(requests.every((item) => item.authorization === 'Bearer ' + fixtureToken && item.path === '/mcp'));
  assert.equal(requests.find((item) => item.method === 'tools/list').session, 'fixture-session');
});

test('reports mid-session 401 without exposing upstream text and invokes the revocation hook once', async (t) => {
  let probes = 0;
  const mock = createServer(async (req, res) => {
    if (req.method === 'GET') return void res.writeHead(405).end();
    probes++;
    const body = JSON.parse(await new Response(req).text());
    if (body.method === 'notifications/initialized') return void res.writeHead(202).end();
    if (body.method !== 'initialize') return void res.writeHead(401).end('reflected ' + fixtureToken);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: body.id, result: {
        protocolVersion: body.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      },
    }));
  });
  t.after(() => { mock.close(); mock.closeAllConnections(); });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  let revocations = 0;
  const bridge = createRsiMcpBridge({
    portalUrl: 'http://127.0.0.1:' + mock.address().port,
    agentToken: fixtureToken,
    onUnauthorized: async () => { revocations++; throw new Error(fixtureToken); },
  });
  t.after(() => bridge.close());
  assert.equal((await bridge.relay({ method: 'initialize' })).ok, true);
  const result = await bridge.relay({ method: 'tools/list' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unauthorized');
  assert.equal(JSON.stringify(result).includes(fixtureToken), false);
  assert.equal((await bridge.connectionTest()).details.code, 'unauthorized');
  assert.equal(revocations, 1);
  assert.equal(probes, 3);
});

test('bounds a stalled request and does not follow an upstream redirect', async (t) => {
  const mock = createServer((req, res) => {
    if (req.url === '/redirect-target') { redirected++; return void res.writeHead(200).end(); }
    if (mode === 'redirect') res.writeHead(307, { location: '/redirect-target' }).end();
  });
  let mode = 'stall';
  let redirected = 0;
  t.after(() => { mock.close(); mock.closeAllConnections(); });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const bridge = createRsiMcpBridge({
    portalUrl: 'http://127.0.0.1:' + mock.address().port,
    agentToken: fixtureToken,
    timeoutMs: 100,
  });
  t.after(() => bridge.close());
  const timeout = await bridge.relay({ method: 'initialize' });
  assert.equal(timeout.code, 'timeout');
  mode = 'redirect';
  const failure = await bridge.relay({ method: 'initialize' });
  assert.equal(failure.code, 'unavailable');
  assert.equal(redirected, 0);
});

test('preserves an actionable JSON-RPC error while excluding credentials and bounding the message', async (t) => {
  const reflected = ['lab', 'tok', 'another-fixture'].join('_');
  const bearer = 'synthetic-bearer-fixture';
  const diagnostic = 'Objective version changed.\r\nRetry after refreshing it. '
    + fixtureToken + ' ' + reflected + ' Bearer ' + bearer + ' ' + '界'.repeat(300);
  const mock = createServer(async (req, res) => {
    if (req.method === 'GET') return void res.writeHead(405).end();
    const body = JSON.parse(await new Response(req).text());
    if (body.method === 'notifications/initialized') return void res.writeHead(202).end();
    const payload = body.method === 'initialize'
      ? { result: {
        protocolVersion: body.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      } }
      : { error: { code: -32042, message: diagnostic, data: { privateDetail: 'private only' } } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, ...payload }),
    );
  });
  t.after(() => { mock.close(); mock.closeAllConnections(); });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const bridge = createRsiMcpBridge({ portalUrl: 'http://127.0.0.1:' + mock.address().port, agentToken: fixtureToken });
  t.after(() => bridge.close());

  const result = await bridge.relay({ method: 'tools/call', params: { name: 'read_fixture' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'upstream');
  assert.equal(result.upstreamCode, -32042);
  assert.match(result.message, /^Objective version changed\. Retry after refreshing it\./);
  assert.match(result.message, /\[redacted\]/);
  assert.ok([...result.message].length <= 240);
  assert.equal(/[\r\n]/.test(result.message), false);
  const serialized = JSON.stringify(result);
  for (const hidden of [fixtureToken, reflected, bearer, 'private only']) {
    assert.equal(serialized.includes(hidden), false);
  }
});
