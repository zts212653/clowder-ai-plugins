import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { call, events, until } from './https-client.ts';
import { boot, MAIN, state } from './integration-world.ts';

const portrait = 'asset:sha256:' + 'a'.repeat(64);

test('a desktop portrait change invalidates paired phones even when the Home ranking is unchanged', async (t) => {
  const fixture = state();
  const otherPortrait = 'asset:sha256:' + 'b'.repeat(64);
  const preferences = { primaryCats: { [MAIN]: 'opus55' }, primaryAvatarRefs: { [MAIN]: portrait } };
  fixture.threadAttention = preferences;
  const gateway = await boot(fixture);
  t.after(gateway.close);
  const { code } = await new DeviceRegistry(gateway.storage).createPairCode();
  const paired = await call(gateway.port, 'POST', '/v1/pair', { body: { code, deviceName: 'Example Phone', platform: 'ios' } });
  const key = paired.body.deviceKey;
  const stream = events(gateway.port, key, '1');
  try {
    await stream.waitFor((event) => event.event === 'reset');
    await until(() => gateway.upstream.connections() > 0);
    const read = async () => {
      const result = await call(gateway.port, 'GET', '/v1/config/thread-attention', { key });
      assert.equal(result.status, 200);
      return { primaryCats: result.body.primaryCats, primaryAvatarRefs: result.body.primaryAvatarRefs };
    };
    assert.deepEqual(await read(), preferences);

    let lastEventId: string | undefined;
    for (const ref of [otherPortrait, null]) {
      fixture.threadAttention = { ...preferences, primaryAvatarRefs: ref ? { [MAIN]: ref } : {} };
      gateway.upstream.io.emit('thread_attention_changed', {});
      const event = await stream.waitFor((entry) => entry.event === 'thread_attention_changed' && entry.id !== lastEventId);
      assert.deepEqual(event.data, {});
      lastEventId = event.id;
      assert.deepEqual(await read(), fixture.threadAttention);
    }
  } finally {
    stream.close();
  }
});

test('Home settings forward the desktop writes and their receipts with paired-device authority', async () => {
  const fixture = state();
  const faceReceipt = { primaryCats: { [MAIN]: 'cat-a' }, primaryAvatarRefs: { [MAIN]: portrait }, addedInFuture: true };
  let faceBody: unknown;
  fixture.todoRoute = ({ method, path, body }) => {
    if (method === 'PUT' && path === '/api/config/thread-attention') {
      faceBody = body;
      return { status: 200, body: faceReceipt };
    }
    return undefined;
  };
  const gateway = await boot(fixture);
  try {
    const { code } = await new DeviceRegistry(gateway.storage).createPairCode();
    const paired = await call(gateway.port, 'POST', '/v1/pair', { body: { code, deviceName: 'Example Phone', platform: 'ios' } });
    const key = paired.body.deviceKey;
    const path = `/v1/conversations/${MAIN}/home`;

    assert.equal((await call(gateway.port, 'PATCH', path, { body: { homeExcluded: true } })).status, 401);
    assert.equal((await call(gateway.port, 'PATCH', path, { key, body: { title: 'Wrong field' } })).status, 400);
    assert.equal((await call(gateway.port, 'PATCH', path, { key, body: { homeName: 'Example alias', homeExcluded: true } })).status, 400);

    const named = await call(gateway.port, 'PATCH', path, { key, body: { homeName: 'Example alias' } });
    assert.equal(named.status, 200);
    assert.equal(named.body.homeName, 'Example alias');
    assert.equal(named.body.title, fixture.threads.find((thread) => thread.id === MAIN)?.title);

    for (const homeExcluded of [true, false]) {
      const result = await call(gateway.port, 'PATCH', path, { key, body: { homeExcluded } });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { id: MAIN, homeExcluded });
    }
    assert.deepEqual(gateway.upstream.threadPatches.slice(-3).map((entry) => entry.body), [
      { homeName: 'Example alias' }, { homeExcluded: true }, { homeExcluded: false },
    ]);
    assert.ok(gateway.upstream.threadPatches.at(-1)?.csrf);

    const facePath = `/v1/conversations/${MAIN}/home-face`;
    assert.equal((await call(gateway.port, 'PUT', facePath, { key, body: { anchor: 'example' } })).status, 400);
    const face = await call(gateway.port, 'PUT', facePath, { key, body: { primaryCatId: 'cat-a', primaryAvatarRef: portrait } });
    assert.equal(face.status, 200);
    assert.deepEqual(face.body, faceReceipt);
    assert.deepEqual(faceBody, { threadId: MAIN, primaryCatId: 'cat-a', primaryAvatarRef: portrait });
    assert.ok(gateway.upstream.todoCalls.find((entry) => entry.method === 'PUT')?.csrf);
  } finally {
    await gateway.close();
  }
});

test('Happening now preserves the host projection and authorizes only exact control routes', async () => {
  const fixture = state();
  const projection = {
    v: 1, generatedAt: 123, model: { needsLook: [{ kind: 'job', hostField: 'kept' }] },
    sources: { executions: { status: 'partial', data: { unavailableProjectPaths: ['example-project'] } } },
  };
  const receipt = { ok: true, cancelled: false, stopIntentPersistence: 'unconfirmed' };
  const child = 'example-child';
  const live = 'example-turn';
  fixture.cancel = (threadId, executionId, body) => {
    assert.equal(threadId, MAIN);
    assert.equal(executionId, live);
    assert.deepEqual(body, { catId: 'cat-a', expectedInvocationId: child });
    return { status: 202, body: receipt };
  };
  fixture.todoRoute = ({ method, path, query }) => {
    if (method === 'GET' && path === '/api/home/happening-now') return { status: 200, body: projection };
    if (path === '/api/callbacks/hold-ball/example-hold/status' && method === 'GET') {
      assert.equal(query.get('tailBytes'), '16384');
      return { status: 200, body: { taskId: 'example-hold', job: { preserved: true } } };
    }
    if (path === '/api/callbacks/hold-ball/example-hold' && method === 'DELETE') {
      return { status: 404, body: { code: 'example-already-ended' } };
    }
    return undefined;
  };
  const gateway = await boot(fixture);
  try {
    const { code } = await new DeviceRegistry(gateway.storage).createPairCode();
    const paired = await call(gateway.port, 'POST', '/v1/pair', { body: { code, deviceName: 'Example Phone', platform: 'ios' } });
    const key = paired.body.deviceKey;
    const livePath = `/v1/conversations/${MAIN}/executions/${live}/cancel`;
    assert.equal((await call(gateway.port, 'GET', '/v1/home/happening-now')).status, 401);
    assert.deepEqual((await call(gateway.port, 'GET', '/v1/home/happening-now', { key })).body, projection);
    assert.equal((await call(gateway.port, 'GET', '/v1/home/happening-now?scope=arbitrary', { key })).status, 400);
    assert.equal((await call(gateway.port, 'POST', livePath, { key, body: { catId: 'cat-a' } })).status, 400);
    const stopped = await call(gateway.port, 'POST', livePath, { key, body: { catId: 'cat-a', expectedInvocationId: child } });
    assert.equal(stopped.status, 202);
    assert.deepEqual(stopped.body, receipt);
    assert.equal(gateway.upstream.cancels.length, 1);
    const holdPath = '/v1/home/holds/example-hold';
    assert.deepEqual((await call(gateway.port, 'GET', holdPath, { key })).body, { taskId: 'example-hold', job: { preserved: true } });
    assert.equal((await call(gateway.port, 'DELETE', holdPath)).status, 401);
    assert.equal((await call(gateway.port, 'DELETE', holdPath, { key })).status, 404);
  } finally {
    await gateway.close();
  }
});
