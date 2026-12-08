import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FeatureContext, PluginActionContext, PluginStorageLexPage } from '@clowder-ai/plugin-sdk';
import { memoryStorage } from '../test/memory-storage.js';
import type { TaskItem } from './business/model/index.js';
import { trackingSubjectPrefix } from './tracking-scope-index.js';
import { TypedWaitRuntime } from './typed-wait-runtime.js';
import { waitKey } from './typed-wait-record.js';

const owner = { userId: 'owner', catId: 'fixture-cat', threadId: 'fixture-thread' };
const task: TaskItem = { id: 'arbitrary-import', kind: 'pr_tracking', subjectKey: 'pr:example/project#1',
  userId: owner.userId, ownerCatId: owner.catId, threadId: owner.threadId, title: 'Fixture', why: '',
  createdBy: owner.catId, createdAt: 1, updatedAt: 1, status: 'done' };

async function fixture(indexed = true) {
  const storage = memoryStorage();
  await storage.set(waitKey(task.id), { schemaVersion: 1, task });
  let scans = 0, queries = 0, providerReads = 0;
  assert.ok(storage.scan);
  const scan = storage.scan.bind(storage);
  storage.scan = async input => { scans++; return scan(input); };
  const page = async (): Promise<PluginStorageLexPage> => ({ status: 'ready', version: 'fixture-version', total: 1,
    nextCursor: null, entries: { [waitKey(task.id)]: (await storage.get(waitKey(task.id)))! } });
  let query = page;
  if (indexed) {
    storage.queryByLexPrefix = async input => {
      queries++; assert.equal(input.prefix, trackingSubjectPrefix(task.subjectKey!, owner)); return query();
    };
    storage.rebuildLexIndex = async () => ({ status: 'ready', version: 'fixture-version' });
  }
  const context = { storage, secrets: { get: async () => undefined }, log: () => {} } as unknown as FeatureContext;
  const runtime = new TypedWaitRuntime({ context, provider: { read: async () => {
    providerReads++; throw new Error('Provider read forbidden in storage lookup');
  } }, coverage: async () => ({ covered: false }) });
  return { runtime, storage, page, scans: () => scans, queries: () => queries, providerReads: () => providerReads,
    defer: (next: typeof page) => { query = next; } };
}

test('guarded subject lookup uses the available ownership index without scanning', async t => {
  const f = await fixture(); t.after(() => f.runtime.stop());
  assert.equal((await f.runtime.store.getBySubject(task.subjectKey!, owner))?.id, task.id);
  assert.equal(f.queries(), 1);
  assert.equal(f.scans(), 0);
  assert.equal(f.providerReads(), 0);
});

test('a ready legacy census is reprojected through the actual guarded runtime store', async t => {
  const f = await fixture(); t.after(() => f.runtime.stop());
  const census = 'github.typed-wait.recovery-census.v2';
  await f.storage.set(census, { v: 1, status: 'ready', cursor: '0' });
  await f.runtime.store.recovery.initialize(false, true);
  assert.equal(((await f.storage.get(census))?.value as { lexSchema?: string }).lexSchema, 'github-tracking-scope-v1');
  assert.equal(f.scans(), 1);
  assert.deepEqual(((await f.storage.get(waitKey(task.id)))?.value as { task: TaskItem }).task, task);
});

test('an old Host without optional lex methods retains the existing subject lookup', async t => {
  const f = await fixture(false); t.after(() => f.runtime.stop());
  assert.equal((await f.runtime.store.getBySubject(task.subjectKey!, owner))?.id, task.id);
  assert.equal(f.queries(), 0);
  assert.equal(f.scans(), 1);
});

test('stopping the runtime denies a new guarded lex query', async () => {
  const f = await fixture(); await f.runtime.stop();
  await assert.rejects(f.runtime.store.getBySubject(task.subjectKey!, owner), /stopped/);
  assert.equal(f.queries(), 0);
});

test('stopping during a guarded lex query withholds its late result', { timeout: 3000 }, async () => {
  const f = await fixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  f.defer(async () => { entered(); await finish; return f.page(); });
  const pending = assert.rejects(f.runtime.store.getBySubject(task.subjectKey!, owner), /stopped/);
  await started; await f.runtime.stop(); release(); await pending;
  assert.equal(f.scans(), 0);
});

test('caller revocation during indexed registration lookup prevents provider and subscription writes',
  { timeout: 3000 }, async t => {
    const f = await fixture(); t.after(() => f.runtime.stop());
    const before = await f.storage.get(waitKey(task.id));
    let current = true, entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const finish = new Promise<void>(resolve => { release = resolve; });
    f.defer(async () => { entered(); await finish; return f.page(); });
    const caller: PluginActionContext = { ...owner, invocationId: 'fixture-invocation',
      assertCurrent: async () => { if (!current) throw new Error('caller revoked'); } };
    const pending = assert.rejects(f.runtime.registerPr({ registrationId: 'fixture-registration',
      repoFullName: 'example/project', prNumber: 1 }, caller), /caller revoked/);
    await started; current = false; release(); await pending;
    assert.equal(f.providerReads(), 0);
    assert.deepEqual(await f.storage.get(waitKey(task.id)), before);
  });
