// 「问问」 names the asking cat in the send itself (`to`): the host delivers to exactly those cats
// (`confirmedTargetCats`) and reads no @ in the text for routing. All data is made up.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call } from './https-client.ts';

const A = 'thread_demo_ask';

async function boot() {
  const upstream = await startFakeUpstream({
    cats: [{ id: 'opus55', nickname: '宪宪', mentionPatterns: ['@示例宪宪'] }],
    threads: [{ id: A, title: '示例：问问', lastActiveAt: Date.now(), participants: ['opus55'] }],
    messages: new Map(),
    executions: [],
    groups: [],
    cancel: () => ({ status: 200, body: {} }),
  });
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-send-to-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  return {
    upstream,
    send: (body: Record<string, unknown>) => call(port, 'POST', `/v1/conversations/${A}/messages`, { key, body }),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

const TEXT = '@示例宪宪\n> 示例：要不要先这样做？\n\n示例：好，就这样。';

test('a send naming its cats in `to` reaches exactly them; without `to` the host body is as before', async (t) => {
  const g = await boot();
  t.after(g.close);
  const clientId = randomUUID();
  const first = await g.send({ clientId, text: TEXT, to: ['opus55'] });
  assert.equal(first.status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).body, { content: TEXT, threadId: A, idempotencyKey: clientId, confirmedTargetCats: ['opus55'] });
  const again = await g.send({ clientId, text: TEXT, to: ['opus55'] }); // the same send again: nothing new
  assert.deepEqual([again.status, again.body.messageId, g.upstream.posts.length], [202, first.body.messageId, 1]);

  const plain = randomUUID();
  assert.equal((await g.send({ clientId: plain, text: '示例：普通的一句' })).status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).body, { content: '示例：普通的一句', threadId: A, idempotencyKey: plain });
});

test('`to` must be 1 to 10 different ids of at most 200 characters; otherwise 400 and nothing is sent', async (t) => {
  const g = await boot();
  t.after(g.close);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `cat_demo_${i}`);
  const bad = [[], ids(11), ['opus55', 'opus55'], [''], ['  '], [7], 'opus55', ['x'.repeat(201)], null, {}];
  for (const to of bad) {
    const res = await g.send({ clientId: randomUUID(), text: TEXT, to });
    assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(to).slice(0, 60));
  }
  assert.equal(g.upstream.posts.length, 0);
  assert.equal((await g.send({ clientId: randomUUID(), text: TEXT, to: ids(10) })).status, 202);
});

test('a named cat the host cannot route to answers 409 target_unavailable with the host\'s words, and nothing is sent', async (t) => {
  const g = await boot();
  t.after(g.close);
  // As the host: an id it cannot admit (400), or a known cat it cannot route to now (409, with or without a successor).
  const refusals: Record<string, { status: number; body: unknown }> = {
    cat_demo_gone: { status: 400, body: { error: 'One or more selected member identities are invalid', code: 'INVALID_EXPLICIT_TARGETS' } },
    cat_demo_resting: { status: 409, body: { error: '示例：指定角色当前不可用，且没有有效接替成员。', code: 'ROUTING_TARGET_UNAVAILABLE' } },
    cat_demo_retired: { status: 409, body: { error: '示例：指定角色当前不可用，请确认实际接收者。', code: 'ROUTING_CONFIRMATION_REQUIRED', unavailable: [], targets: [] } },
  };
  g.upstream.state.refuseSend = (body) => refusals[body.confirmedTargetCats?.[0]] ?? (body.content === '示例：@不在的猫' ? refusals.cat_demo_resting : undefined);
  const clientId = randomUUID();
  for (const [cat, refusal] of Object.entries(refusals)) {
    const res = await g.send({ clientId, text: TEXT, to: [cat] });
    assert.deepEqual([res.status, res.body], [409, { code: 'target_unavailable', message: (refusal.body as { error: string }).error }], cat);
  }
  assert.equal(g.upstream.state.messages.get(A)?.length ?? 0, 0); // the host sent nothing
  const retried = await g.send({ clientId, text: TEXT, to: ['opus55'] }); // a refused send can be sent again with the same clientId
  assert.equal(retried.status, 202);
  // A plain @ in the text to a cat the host cannot route to is the same refusal for the owner.
  const plain = await g.send({ clientId: randomUUID(), text: '示例：@不在的猫' });
  assert.deepEqual([plain.status, plain.body], [409, { code: 'target_unavailable', message: '示例：指定角色当前不可用，且没有有效接替成员。' }]);
});
