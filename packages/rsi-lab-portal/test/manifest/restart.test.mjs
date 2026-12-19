import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import entrypoint from '../../src/index.ts';

const manifest = parse(await readFile(new URL('../../plugin.yaml', import.meta.url), 'utf8'));
const pluginInstanceId = 'isolated-rsi-instance';

function host(overrides = {}) {
  return {
    pluginInstanceId,
    config: { get: async () => undefined },
    secrets: { get: async () => undefined },
    ...overrides,
  };
}

const owner = { kind: 'owner-http-request', pluginInstanceId, assertCurrent: async () => {} };
const frameInput = { request: { query: { hostOrigin: 'http://127.0.0.1:54321' } } };

function body(response) {
  return JSON.parse(response.body);
}

test('disable then enable starts immediately and the console surface stays reachable', async (t) => {
  const first = await entrypoint.create(manifest).start(host());
  t.after(() => first.stop({ reason: 'test' }));

  const firstFrame = body(await first.actions['rsiLab.console.client'](frameInput, undefined, owner));
  assert.equal((await first.actions['rsiLab.console.status'](undefined, undefined, owner)).status, 200);
  assert.equal((await fetch(firstFrame.src, { signal: AbortSignal.timeout(2_000) })).status, 403);

  await first.stop({ reason: 'disabled' });

  const started = performance.now();
  const second = await entrypoint.create(manifest).start(host());
  const elapsed = performance.now() - started;
  t.after(() => second.stop({ reason: 'test' }));
  assert.ok(elapsed < 1_500, `second start took ${elapsed}ms`);

  assert.equal((await second.actions['rsiLab.console.status'](undefined, undefined, owner)).status, 200);
  const secondFrame = body(await second.actions['rsiLab.console.client'](frameInput, undefined, owner));
  assert.equal(new URL(secondFrame.src).hostname, '127.0.0.1');
  assert.equal(new URL(secondFrame.src).pathname, '/');
  assert.equal((await fetch(secondFrame.src, { signal: AbortSignal.timeout(2_000) })).status, 403);
});

test('a stalled settings host cannot pin start()', async (t) => {
  const never = () => new Promise(() => {});
  const activation = await entrypoint.create(manifest).start(host({
    config: { get: never },
    secrets: { get: never },
  }));
  t.after(() => activation.stop({ reason: 'test' }));
  const status = body(await activation.actions['rsiLab.console.status'](undefined, undefined, owner));
  assert.equal(status.portalUrl, 'https://rsi-lab.59-110-94-180.sslip.io');
  assert.equal(status.configurationError, 'settings_read_timeout');
  assert.equal(status.mcpStatus, 'MCP 未绑定');
});
