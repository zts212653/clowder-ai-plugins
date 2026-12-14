import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import entrypoint from '../../src/index.ts';

const manifest = parse(await readFile(new URL('../../plugin.yaml', import.meta.url), 'utf8'));
const host = {
  pluginInstanceId: 'isolated-rsi-instance',
  config: { get: async () => undefined },
  secrets: { get: async () => undefined },
};

test('setup operation rejects untrusted contexts and only backfills declared values', async () => {
  const activation = await entrypoint.create(manifest).start(host);
  const bind = activation.actions['rsiLab.connection.bind'];
  const owner = {
    kind: 'owner-operation',
    pluginInstanceId: host.pluginInstanceId,
    operationKey: 'connection',
    actionId: 'bind',
    assertCurrent: async () => {},
  };
  const input = { input: { text: 'RSI Lab\nhttps://rsi.example.test\nlab_tok_fixture_binding_01' } };
  try {
    await assert.rejects(() => bind(input), /owner/i);
    const valid = await bind(input, undefined, owner);
    assert.deepEqual(valid.targetValues, {
      portalUrl: 'https://rsi.example.test',
      agentToken: 'lab_tok_fixture_binding_01',
    });
    assert.deepEqual(valid.data, { connected: true });
    assert.doesNotMatch(JSON.stringify(valid.data), /lab_tok_/);
    const bad = await bind({ input: { text: 'missing credential' } }, undefined, owner);
    assert.equal(bad.data.connected, false);
    assert.equal(bad.targetValues, undefined);
  } finally {
    await activation.stop({ reason: 'test' });
  }
});

test('owner frame lookups reuse one loopback guide and stopping releases it', async () => {
  let agentToken;
  const activation = await entrypoint.create(manifest).start({
    ...host,
    secrets: { get: async () => agentToken },
  });
  const client = activation.actions['rsiLab.console.client'];
  const status = activation.actions['rsiLab.console.status'];
  const origin = 'http://127.0.0.1:54321';
  const input = { request: { query: { hostOrigin: origin } } };
  const owner = {
    kind: 'owner-http-request',
    pluginInstanceId: host.pluginInstanceId,
    assertCurrent: async () => {},
  };
  try {
    assert.equal((await client(input)).status, 403);
    assert.equal((await client({ request: { query: { hostOrigin: origin + '/path' } } }, undefined, owner)).status, 400);
    const [cover, desk] = await Promise.all([client(input, undefined, owner), client(input, undefined, owner)]);
    const { src, portalUrl, mcpStatus } = JSON.parse(cover.body);
    assert.equal(JSON.parse(desk.body).src, src);
    assert.equal(new URL(src).hostname, '127.0.0.1');
    assert.equal(new URL(src).pathname, '/');
    assert.equal(mcpStatus, 'MCP 未绑定');
    assert.equal(portalUrl, 'https://rsi-lab.59-110-94-180.sslip.io');
    assert.doesNotMatch(cover.body, /lab_tok_/);
    agentToken = 'lab_tok_fixture_refresh_01';
    await activation.configRefresh();
    const refreshed = JSON.parse((await client(input, undefined, owner)).body);
    assert.equal(refreshed.src, src);
    assert.equal(refreshed.mcpStatus, 'MCP 已绑定，待验证');
    assert.equal((await status(undefined)).status, 403);
    const response = JSON.parse((await status(undefined, undefined, owner)).body);
    assert.equal(response.connected, false);
    assert.equal(response.lastCheckedAt, null);
    assert.equal(response.tokenMasked, '••••h_01');
    assert.ok(!JSON.stringify(response).includes(agentToken));
    const editor = await client({ request: { query: { hostOrigin: origin, setup: '1' } } }, undefined, owner);
    const editUrl = new URL(JSON.parse(editor.body).src);
    assert.equal(editUrl.origin, new URL(src).origin);
    assert.equal(editUrl.pathname, '/__clowder_rsi_setup');
    await activation.stop({ reason: 'disabled' });
    await assert.rejects(fetch(src, { signal: AbortSignal.timeout(2000) }), /fetch failed/);
  } finally {
    await activation.stop({ reason: 'test' });
  }
});

test('startup survives an unreadable settings store and surfaces a degraded configuration', async () => {
  const denied = Object.assign(new Error('settings read denied'), { code: 'ERR_ACCESS_DENIED' });
  const activation = await entrypoint.create(manifest).start({
    ...host,
    config: { get: async () => { throw denied; } },
    secrets: { get: async () => undefined },
  });
  const owner = { kind: 'owner-http-request', pluginInstanceId: host.pluginInstanceId, assertCurrent: async () => {} };
  try {
    const status = JSON.parse((await activation.actions['rsiLab.console.status'](undefined, undefined, owner)).body);
    assert.equal(status.portalUrl, 'https://rsi-lab.59-110-94-180.sslip.io');
    assert.equal(status.configurationError, 'settings read denied');
    assert.equal(status.mcpStatus, 'MCP 未绑定');
  } finally {
    await activation.stop({ reason: 'test' });
  }
});

test('a real MCP probe updates the owner status without echoing the credential', async (t) => {
  const token = 'lab_tok_status_fixture_01';
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    if (request.id === undefined) return res.writeHead(202).end();
    const result = request.method === 'initialize'
      ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : { tools: [{ name: 'read_spec', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
                  { name: token, inputSchema: { type: 'object' } }] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  let configured = token;
  const activation = await entrypoint.create(manifest).start({
    ...host,
    config: { get: async () => 'http://127.0.0.1:' + server.address().port },
    secrets: { get: async () => configured },
  });
  t.after(() => activation.stop({ reason: 'test' }));
  const owner = { kind: 'owner-http-request', pluginInstanceId: host.pluginInstanceId, assertCurrent: async () => {} };
  const status = async () => JSON.parse((await activation.actions['rsiLab.console.status'](undefined, undefined, owner)).body);
  assert.equal((await status()).connected, false);
  const testResult = await activation.actions['rsiLab.connection.test']();
  assert.equal(testResult.ok, true);
  const current = await status();
  assert.equal(current.connected, true);
  assert.equal(current.mcpStatus, 'MCP 已连接');
  assert.equal(current.toolCount, 2);
  assert.equal(typeof current.latencyMs, 'number');
  assert.ok(Date.parse(current.lastCheckedAt) > 0);
  assert.deepEqual(current.tools, [{ name: 'read_spec', readOnly: true }, { name: '[redacted]', readOnly: false }]);
  assert.ok(!JSON.stringify(current).includes(token));
  configured = undefined;
  await activation.configRefresh();
  assert.equal((await status()).lastCheckedAt, null);
  assert.equal((await status()).mcpStatus, 'MCP 未绑定');
});
