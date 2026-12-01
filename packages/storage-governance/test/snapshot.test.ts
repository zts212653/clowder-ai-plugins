import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import plugin from '../src/index.js';
import type { Sources } from '../src/scan.js';

const empty: Sources = { threads: [], roots: [], files: [], nativeSessions: [], omissions: [] };

test('the published overview and detail survive a refresh failure, and its summary survives restart', async () => {
  const entries = new Map<string, { revision: number; value: unknown }>();
  const storage = {
    async get(key: string) {
      return entries.get(key);
    },
    async compareAndSet(key: string, expected: number | null, value: unknown) {
      const revision = entries.get(key)?.revision ?? null;
      assert.equal(expected, revision);
      entries.set(key, { revision: (revision ?? 0) + 1, value });
      return { applied: true };
    },
  };
  let fail = false;
  const host = {
    storage,
    conversationStorage: {
      async startRead() {
        if (fail) throw new Error('source unavailable');
        return empty;
      },
    },
  };
  const create = (pluginInstanceId = 'fixture', hasSources = true) => {
    const active = plugin.create().start({
      storage,
      pluginInstanceId,
      conversationStorage: hasSources ? host.conversationStorage : undefined,
    });
    const request = async (method: 'GET' | 'POST', view?: string, userId = 'account-a') => {
      const result = await active.actions['storage-governance.scan'](
        { request: { method, query: { view } } },
        undefined,
        {
          kind: 'owner-http-request',
          userId,
          pluginInstanceId,
          operation: method === 'GET' ? 'read' : 'write',
          assertCurrent: async () => {},
        },
      );
      assert.equal(result.status, 200);
      return JSON.parse(result.body);
    };
    return { request, stop: active.stop };
  };

  const first = create();
  let scannedAt: string;
  try {
    await first.request('POST');
    let ready = await first.request('GET', 'overview');
    for (let attempt = 0; ready.job?.state === 'running' && attempt < 100; attempt++) {
      await delay(10);
      ready = await first.request('GET', 'overview');
    }
    assert.equal(ready.state, 'ready');
    assert.equal(ready.detailsAvailable, true);
    scannedAt = ready.scannedAt;
    assert.equal(typeof scannedAt, 'string');
    fail = true;
    assert.equal((await first.request('POST')).state, 'error');
    const previous = await first.request('GET', 'overview');
    assert.equal(previous.scannedAt, scannedAt);
    assert.equal(previous.job.state, 'error');
    assert.equal((await first.request('GET')).scannedAt, scannedAt);
    assert.equal((await first.request('GET', 'overview', 'account-b')).scannedAt, undefined);
  } finally {
    first.stop();
  }

  const reopened = create('fixture', false);
  const otherInstance = create('other-fixture', false);
  try {
    const previous = await reopened.request('GET', 'overview');
    assert.equal(previous.scannedAt, scannedAt);
    assert.equal(previous.detailsAvailable, false);
    assert.equal(previous.job.error, 'host-capability-unavailable');
    assert.equal((await reopened.request('GET', 'overview', 'account-b')).scannedAt, undefined);
    assert.equal((await otherInstance.request('GET', 'overview')).scannedAt, undefined);
  } finally {
    reopened.stop();
    otherInstance.stop();
  }
});
