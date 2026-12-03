import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('source discovery advances without requests and cancellation preserves the published generation', async (t) => {
  let ready = true;
  let polls = 0;
  let cancelled = 0;
  const active = plugin.create().start({
    pluginInstanceId: 'fixture',
    conversationStorage: {
      startRead: async () => assert.fail('legacy read'),
      beginJob: async () => 'opaque-job',
      async getJob(id) {
        assert.equal(id, 'opaque-job');
        polls++;
        return ready ? { state: 'ready', sources: empty } : { state: 'running' };
      },
      async cancelRead() { cancelled++; },
    },
  });
  t.after(active.stop);
  const request = async (method: 'GET' | 'POST', body?: object) => JSON.parse((await active.actions['storage-governance.scan'](
    { request: { method, path: method === 'GET' ? 'overview' : 'scan', body } },
    undefined,
    {
      kind: 'owner-http-request',
      pluginInstanceId: 'fixture',
      userId: 'owner',
      operation: method === 'GET' ? 'read' : 'write',
      assertCurrent: async () => {},
    },
  )).body);
  await request('POST');
  await delay(40);
  assert.equal(polls, 1);
  const published = await request('GET');
  assert.equal(published.detailsAvailable, true);
  ready = false;
  await request('POST');
  const refreshing = await request('GET');
  assert.equal(refreshing.job.state, 'running');
  assert.equal(refreshing.scannedAt, published.scannedAt);
  assert.equal(refreshing.needsLegacyPoll, false);
  assert.equal((await request('POST', { action: 'cancel' })).state, 'idle');
  assert.equal(cancelled, 1);
  const stopped = await request('GET');
  assert.equal(stopped.job.state, 'idle');
  assert.equal(stopped.scannedAt, published.scannedAt);
});

test('pages the same scoped generation from the Host data directory after a restart', async (t) => {
  if (!process.getBuiltinModule?.('node:sqlite')) return t.skip('Host has no built-in SQLite');
  let publication: 'success' | 'conflict' | 'exception' = 'success';
  const root = await mkdtemp(join(tmpdir(), 'storage-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'src');
  const index = join(root, 'derived');
  await mkdir(source);
  await writeFile(join(source, 'witness.log'), 'known bytes');
  const entries = new Map<string, { revision: number; value: unknown }>();
  const host = {
    pluginInstanceId: 'instance',
    dataPath: index,
    storage: {
      async get(key: string) { return entries.get(key); },
      async compareAndSet(key: string, expected: number | null, value: unknown) {
        if (key.startsWith('snapshot:v1:')) {
          if (publication === 'conflict') return { applied: false };
          if (publication === 'exception') throw new Error('fixture snapshot storage failed');
        }
        entries.set(key, { revision: (expected ?? 0) + 1, value });
        return { applied: true };
      },
    },
    conversationStorage: { async startRead() { return { ...empty, roots: [{ path: source, category: 'log' }] }; } },
  };
  const start = () => plugin.create().start(host);
  let active = start();
  t.after(() => active.stop());
  const action = async (method: 'GET' | 'POST', path: string, body?: object, userId = 'owner') => {
    const response = await active.actions['storage-governance.scan'](
      { request: { method, path, body } },
      undefined,
      {
        kind: 'owner-http-request', userId, pluginInstanceId: 'instance',
        operation: method === 'GET' ? 'read' : 'write', assertCurrent: async () => {},
      },
    );
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  };
  const query = { query: { sourcePath: source, query: 'witness', summary: 'false' } };
  await action('POST', 'scan');
  let overview = await action('GET', 'overview');
  for (let i = 0; overview.job.state === 'running' && i < 100; i++) {
    await delay(10);
    overview = await action('GET', 'overview');
  }
  assert.equal(overview.state, 'ready');
  const page = await action('POST', 'scan', query);
  assert.equal(page.total, 1);
  const unfiltered = { query: { summary: 'false' } };
  const firstPage = await action('POST', 'scan', unfiltered);
  assert.equal(firstPage.total, 1);
  active.stop();
  active = start();
  assert.equal((await action('GET', 'overview')).detailsAvailable, true);
  assert.deepEqual(await action('POST', 'scan', query), page);
  assert.deepEqual(await action('POST', 'scan', unfiltered), firstPage);
  assert.equal((await action('POST', 'scan', query, 'another-owner')).state, 'idle');
  active.stop();
  const database = (await readdir(index)).find((name) => name.endsWith('.sqlite'));
  assert.ok(database);
  await writeFile(join(index, database), 'fixture damaged database');
  active = start();
  assert.equal((await action('GET', 'overview')).detailsAvailable, false);
  await action('POST', 'scan');
  let rebuilt = await action('GET', 'overview');
  for (let i = 0; rebuilt.job.state === 'running' && i < 100; i++) {
    await delay(10);
    rebuilt = await action('GET', 'overview');
  }
  active.stop();
  active = start();
  assert.equal((await action('GET', 'overview')).detailsAvailable, true);
  assert.equal((await action('POST', 'scan', query)).total, 1);
  for (let i = 0; (await readdir(index)).includes(database) && i < 100; i++) await delay(10);
  assert.ok(!(await readdir(index)).includes(database), 'retired generations reclaim their disk space');

  const baseline = await action('GET', 'overview');
  const baselinePage = await action('POST', 'scan', unfiltered);
  for (const failure of ['conflict', 'exception'] as const) {
    await writeFile(join(source, failure + '.log'), 'new bytes');
    publication = failure;
    await delay(5);
    await action('POST', 'scan');
    let result = await action('GET', 'overview');
    for (let i = 0; result.job.state === 'running' && i < 100; i++) {
      await delay(10);
      result = await action('GET', 'overview');
    }
    assert.equal(result.job.state, 'error', failure);
    assert.equal(result.job.error, 'snapshot-commit-failed');
    assert.equal(result.scannedAt, baseline.scannedAt);
    assert.deepEqual(await action('POST', 'scan', unfiltered), baselinePage);
    active.stop();
    active = start();
    const afterRestart = await action('GET', 'overview');
    assert.equal(afterRestart.scannedAt, baseline.scannedAt);
    assert.equal(afterRestart.detailsAvailable, true);
    assert.deepEqual(await action('POST', 'scan', unfiltered), baselinePage);
  }

  publication = 'success';
  await delay(5);
  await action('POST', 'scan');
  let retried = await action('GET', 'overview');
  for (let i = 0; retried.job.state === 'running' && i < 100; i++) {
    await delay(10);
    retried = await action('GET', 'overview');
  }
  assert.equal(retried.job.state, 'ready');
  assert.notEqual(retried.scannedAt, baseline.scannedAt);
  assert.equal((await action('POST', 'scan', unfiltered)).total, 3);
  active.stop();
  active = start();
  assert.equal((await action('GET', 'overview')).scannedAt, retried.scannedAt);
  assert.equal((await action('POST', 'scan', unfiltered)).total, 3);
});
