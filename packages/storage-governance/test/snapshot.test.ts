import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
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
  let publication = 'success';
  let readUnavailable = false;
  let casAttempts = 0;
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
      async get(key: string) {
        if (key.startsWith('snapshot:v1:') && readUnavailable) throw new Error('fixture snapshot read failed');
        return entries.get(key);
      },
      async compareAndSet(key: string, expected: number | null, value: unknown) {
        if (key.startsWith('snapshot:v1:')) {
          casAttempts++;
          if (publication === 'conflict') return { applied: false };
          if (publication.startsWith('unknown')) readUnavailable = true;
          if (publication === 'exception' || publication === 'unknown-uncommitted')
            throw new Error('fixture snapshot storage failed');
          if ((entries.get(key)?.revision ?? null) !== expected) return { applied: false };
        }
        entries.set(key, { revision: (expected ?? 0) + 1, value });
        if (key.startsWith('snapshot:v1:') && ['committed-exception', 'unknown-committed'].includes(publication))
          throw new Error('fixture lost acknowledgement');
        return { applied: true };
      },
    },
    conversationStorage: { async startRead() { return { ...empty, roots: [{ path: source, category: 'log' }] }; } },
  };
  const start = (pluginInstanceId = 'instance') => plugin.create().start({ ...host, pluginInstanceId });
  let active = start();
  t.after(() => active.stop());
  const action = async (method: 'GET' | 'POST', path: string, body?: object, userId = 'owner', pluginInstanceId = 'instance', assertCurrent: () => Promise<void> = async () => {}) => {
    const response = await active.actions['storage-governance.scan'](
      { request: { method, path, body } },
      undefined,
      {
        kind: 'owner-http-request', userId, pluginInstanceId,
        operation: method === 'GET' ? 'read' : 'write', assertCurrent,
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
  const indexFiles = async () => Promise.all((await readdir(index)).filter((name) => name.endsWith('.sqlite'))
    .sort().map(async (name) => ({ name, bytes: (await stat(join(index, name))).size })));
  const baselineDisk = await indexFiles();
  const refresh = async (userId = 'owner', pluginInstanceId = 'instance') => {
    await delay(5);
    await action('POST', 'scan', undefined, userId, pluginInstanceId);
    let result = await action('GET', 'overview', undefined, userId, pluginInstanceId);
    for (let attempt = 0; result.job.state === 'running' && attempt < 100; attempt++) {
      await delay(10);
      result = await action('GET', 'overview', undefined, userId, pluginInstanceId);
    }
    return result;
  };
  assert.equal((await refresh('another-owner')).job.state, 'ready');
  active.stop();
  active = start('another-instance');
  assert.equal((await refresh('owner', 'another-instance')).job.state, 'ready');
  active.stop();
  active = start();
  const foreignFiles = (await indexFiles()).filter((file) => file.name !== baselineDisk[0].name);
  assert.equal(foreignFiles.length, 2);
  const foreignBytes = await Promise.all(foreignFiles.map(({ name }) => readFile(join(index, name))));
  const ownerFiles = async () => (await indexFiles()).filter(({ name }) => !foreignFiles.some((file) => file.name === name));
  const checkpoints: { stage: string; files: number; bytes: number }[] = [];
  const record = async (stage: string) => {
    const files = await ownerFiles();
    checkpoints.push({ stage, files: files.length, bytes: files.reduce((bytes, file) => bytes + file.bytes, 0) });
    return files;
  };
  const hostBaseline = new Map(entries);
  await record('baseline');
  const failureDisks = [];
  for (const [attempt, failure] of ['conflict', 'exception', 'exception'].entries()) {
    await writeFile(join(source, 'failure-' + attempt + '.log'), 'new bytes');
    publication = failure;
    const result = await refresh();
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
    failureDisks.push(await record(failure + ' after restart'));
  }
  assert.deepEqual(failureDisks, Array(3).fill(baselineDisk));
  assert.deepEqual(entries, hostBaseline);

  publication = 'unknown-uncommitted';
  const unknown = await refresh();
  assert.equal(unknown.job.error, 'snapshot-commit-failed');
  const uncertain = await record('authority unavailable');
  assert.equal(uncertain.length, 2);
  const attemptsAtFailure = casAttempts;
  for (let attempt = 0; attempt < 2; attempt++) {
    active.stop();
    active = start();
    assert.equal((await refresh()).job.error, 'snapshot-commit-failed');
    assert.equal(casAttempts, attemptsAtFailure);
    assert.deepEqual(await record('unavailable retry after restart'), uncertain);
  }
  readUnavailable = false;
  assert.deepEqual(await action('POST', 'scan', unfiltered), baselinePage);
  publication = 'conflict';
  assert.equal((await refresh()).job.error, 'snapshot-commit-failed');
  assert.deepEqual(await record('confirmed uncommitted after restart'), baselineDisk);
  assert.deepEqual(entries, hostBaseline);

  publication = 'committed-exception';
  const verified = await refresh();
  assert.equal(verified.job.state, 'ready');
  assert.notEqual(verified.scannedAt, baseline.scannedAt);
  for (let i = 0; (await ownerFiles()).length > 1 && i < 100; i++) await delay(10);
  const committed = await record('committed despite lost acknowledgement');
  assert.equal(committed.length, 1);
  assert.ok(committed[0].name.endsWith('-' + verified.scannedAt.replace(/[^0-9]/g, '') + '.sqlite'));
  active.stop();
  active = start();
  assert.equal((await action('GET', 'overview')).scannedAt, verified.scannedAt);
  assert.equal((await action('POST', 'scan', unfiltered)).total, 4);

  let previousScannedAt = verified.scannedAt;
  const duringOutageCounts = [];
  const afterRecoveryCounts = [];
  for (let round = 1; round <= 3; round++) {
    publication = 'unknown-committed';
    await writeFile(join(source, 'ambiguous-' + round + '.log'), 'new bytes');
    assert.equal((await refresh()).job.error, 'snapshot-commit-failed');
    duringOutageCounts.push((await record('commit with response and authority unavailable ' + round)).length);
    active.stop();
    active = start();
    readUnavailable = false;
    // Both cold entry points must converge before serving the recovered generation.
    if (round === 2) assert.equal((await action('POST', 'scan', unfiltered)).total, 4 + round);
    const recovered = round === 2 ? undefined : await action('GET', 'overview');
    afterRecoveryCounts.push((await record('cold authority recovered ' + round)).length);
    const current = recovered ?? await action('GET', 'overview');
    assert.notEqual(current.scannedAt, previousScannedAt);
    assert.equal(current.detailsAvailable, true);
    const recoveredPage = await action('POST', 'scan', unfiltered);
    assert.equal(recoveredPage.total, 4 + round);
    assert.ok(recoveredPage.files.some((file: { path: string }) => file.path === join(source, 'ambiguous-' + round + '.log')));
    previousScannedAt = current.scannedAt;
  }
  publication = 'conflict';
  assert.equal((await refresh()).job.error, 'snapshot-commit-failed');
  const afterConflict = await record('definitive rejection after three recovered commits');
  assert.equal((await action('GET', 'overview')).scannedAt, previousScannedAt);
  assert.equal((await action('POST', 'scan', unfiltered)).total, 7);
  if ([...afterRecoveryCounts, afterConflict.length].some((count) => count !== 1))
    t.diagnostic(JSON.stringify({ checkpoints }));
  assert.deepEqual([...afterRecoveryCounts, afterConflict.length], [1, 1, 1, 1]);
  assert.deepEqual(duringOutageCounts, [2, 2, 2]);

  // A cold read must not discard a marked candidate even if it sorts before the current pointer.
  const currentFile = afterConflict[0].name;
  const olderToken = '20200101000000000';
  const olderFile = currentFile.replace(/\d{17}\.sqlite$/, olderToken + '.sqlite');
  const marker = olderFile.replace(olderToken + '.sqlite', 'pending-' + olderToken);
  await copyFile(join(index, currentFile), join(index, olderFile));
  await mkdir(join(index, marker));
  active.stop();
  active = start();
  assert.equal((await action('POST', 'scan', unfiltered)).total, 7);
  assert.deepEqual(await readFile(join(index, olderFile)), await readFile(join(index, currentFile)));
  assert.equal((await record('older marked candidate preserved by cold read')).length, 2);

  publication = 'success';
  const retried = await refresh();
  assert.equal(retried.job.state, 'ready');
  assert.notEqual(retried.scannedAt, previousScannedAt);
  assert.equal((await action('POST', 'scan', unfiltered)).total, 7);
  for (let i = 0; (await ownerFiles()).length > 1 && i < 100; i++) await delay(10);
  active.stop();
  active = start();
  assert.equal((await action('GET', 'overview')).scannedAt, retried.scannedAt);
  assert.equal((await action('POST', 'scan', unfiltered)).total, 7);
  assert.equal((await record('successful retry after restart')).length, 1);
  publication = 'success';
  let confirmed = await refresh();
  assert.equal(confirmed.job.state, 'ready');
  const readbacks = [];
  for (const entry of ['overview', 'page']) {
    const old = await action('POST', 'scan', unfiltered);
    const attemptsBefore = casAttempts;
    const added = join(source, 'warm-' + entry + '.log');
    await writeFile(added, 'new warm inventory file');
    publication = 'unknown-committed';
    const outage = await refresh();
    const offline = await action('POST', 'scan', unfiltered);
    assert.equal(outage.job.error, 'snapshot-commit-failed');
    assert.equal(outage.job.confirming, true);
    assert.equal((await record('warm ' + entry + ' during authority outage')).length, 2);
    readUnavailable = false;
    const observed = entry === 'overview' ? await action('GET', 'overview') : await action('POST', 'scan', unfiltered);
    assert.notEqual(observed.scannedAt, confirmed.scannedAt);
    const newPage = await action('POST', 'scan', unfiltered);
    assert.equal(newPage.total, old.total + 1);
    assert.ok(newPage.files.some((file: { path: string }) => file.path === added));
    assert.equal((await record('warm ' + entry + ' after authority recovery')).length, 1);
    readbacks.push({ entry, offlineOverview: outage.scannedAt === confirmed.scannedAt, offlineRows: offline.total ?? null,
      expectedRows: old.total, settledJob: (await action('GET', 'overview')).job.state });
    confirmed = await action('GET', 'overview');
    assert.deepEqual(confirmed.job, { state: 'ready', confirmed: true });
    readUnavailable = true;
    assert.equal((await action('GET', 'overview')).scannedAt, confirmed.scannedAt);
    assert.deepEqual(await action('POST', 'scan', unfiltered), newPage);
    readUnavailable = false;
    assert.equal(casAttempts, attemptsBefore + 1, 'recovery only reads the published snapshot');
  }
  publication = 'conflict';
  const rejected = await refresh();
  assert.equal(rejected.scannedAt, confirmed.scannedAt);
  assert.equal(rejected.job.state, 'error');
  assert.equal(rejected.job.error, 'snapshot-commit-failed');
  assert.equal(rejected.job.confirming, undefined);
  assert.equal((await action('POST', 'scan', unfiltered)).total, 9);
  t.diagnostic(JSON.stringify({ readbacks }));
  assert.deepEqual(readbacks, [
    { entry: 'overview', offlineOverview: true, offlineRows: 7, expectedRows: 7, settledJob: 'ready' },
    { entry: 'page', offlineOverview: true, offlineRows: 8, expectedRows: 8, settledJob: 'ready' },
  ]);
  publication = 'unknown-committed';
  await writeFile(join(source, 'concurrent-readback.log'), 'new bytes');
  assert.equal((await refresh()).job.confirming, true);
  let checks = 0;
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const detail = action('POST', 'scan', unfiltered, 'owner', 'instance', async () => {
    if (++checks === 2) {
      paused.resolve();
      await resume.promise;
    }
  });
  await paused.promise;
  readUnavailable = false;
  const concurrentOverview = await action('GET', 'overview').finally(() => resume.resolve());
  assert.equal(concurrentOverview.job.state, 'ready');
  const concurrentDetail = await detail;
  assert.equal(concurrentDetail.scannedAt, concurrentOverview.scannedAt);
  assert.equal(concurrentDetail.total, 10);
  publication = 'conflict';
  assert.equal((await refresh()).job.state, 'error');
  assert.deepEqual(await Promise.all(foreignFiles.map(({ name }) => readFile(join(index, name)))), foreignBytes);
  assert.equal((await readdir(index)).filter((name) => name.includes('-pending-')).length, 0);
  t.diagnostic(JSON.stringify({ checkpoints, foreignFiles }));
});
