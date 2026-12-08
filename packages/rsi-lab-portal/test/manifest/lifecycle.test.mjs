import assert from 'node:assert/strict';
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
    assert.notEqual(new URL(src).pathname, '/');
    assert.equal(mcpStatus, 'MCP 未绑定');
    assert.equal(portalUrl, 'https://rsi-lab.59-110-94-180.sslip.io');
    assert.doesNotMatch(cover.body, /lab_tok_/);
    agentToken = 'lab_tok_fixture_refresh_01';
    await activation.configRefresh();
    const refreshed = JSON.parse((await client(input, undefined, owner)).body);
    assert.equal(refreshed.src, src);
    assert.equal(refreshed.mcpStatus, 'MCP 已绑定，待验证');
    await activation.stop({ reason: 'disabled' });
    await assert.rejects(fetch(src, { signal: AbortSignal.timeout(2000) }), /fetch failed/);
  } finally {
    await activation.stop({ reason: 'test' });
  }
});
