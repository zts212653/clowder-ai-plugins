import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { matterWriteInputSchema } from '@clowder-ai/plugin-memory-contract/matter';
import { matterOpeningDirectory } from '../src/matters/matter-opening-directory.js';
import type { SourceMessage } from '../src/matters/matter-source.js';
import { openMemoryStorage } from '../dist/open-memory-storage.js';
import { createMatterService } from '../dist/operations/matter.js';

const owner = { userId: 'owner', viewer: { type: 'user' as const } };
const cat = { userId: owner.userId, viewer: { type: 'cat' as const, catId: 'writer' } };

test('Matter keeps the exact history and write receipts after reopening and purges them on forget', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'owned-matter-history-'));
  const path = join(root, 'evidence.sqlite');
  const open = () => openMemoryStorage({
    memoryDatabase: { canonicalPath: path, storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:' },
  } as Parameters<typeof openMemoryStorage>[0]);
  const source = {
    assertCurrent: async () => {},
    canReadThread: async (threadId: string) => threadId === 'first' || threadId === 'second',
    readMessage: async () => null,
    currentTrigger: async () => ({ status: 'ordinary' as const }),
  };
  let storage = await open();
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  let service = createMatterService(storage, source);
  const create = matterWriteInputSchema.parse({
    operation: 'create', requestId: 'create', title: 'Disk history', summary: '归纳', sources: [{ threadId: 'first' }],
  });
  const created = await service.write(cat, create);
  assert.equal(created.outcome, 'applied');
  const matterId = created.matter.matterId;
  const [first] = (await service.read(cat, matterId)).entries;
  assert.ok(first);
  await service.write(cat, {
    operation: 'correct', requestId: 'correct', matterId, expectedRevision: 1, entryId: first.entryId,
    source: { threadId: 'second' },
  });
  const [second] = (await service.read(cat, matterId)).entries;
  assert.ok(second);
  const correction = {
    operation: 'correct' as const, requestId: 'return', matterId, expectedRevision: 2, entryId: second.entryId,
    source: { threadId: 'first' },
  };
  const returned = await service.write(cat, correction);
  await storage.close();
  storage = await open();
  service = createMatterService(storage, source);
  const history = await service.read(cat, matterId, { history: true });
  assert.equal(history.entries.length, 3);
  assert.equal(history.entries.filter(({ status }) => status === 'active').length, 1);
  assert.deepEqual(await service.write(cat, correction), returned);
  assert.deepEqual(await service.write(cat, create), created);
  assert.ok(created.writeRef);
  assert.equal((await service.writeSnapshot(owner, matterId, created.writeRef)).entries[0]?.entryId, first.entryId);
  await service.write(owner, { operation: 'forget', requestId: 'forget', matterId, expectedRevision: 3 });
  await storage.close();
  storage = await open();
  service = createMatterService(storage, source);
  assert.equal((await service.write(cat, correction)).outcome, 'forgotten');
  assert.equal((await service.write(cat, create)).outcome, 'forgotten');
  assert.deepEqual(await service.catalog(cat), { items: [] });
  assert.equal(storage.db.prepare('SELECT count(*) FROM memory_matter_entries').pluck().get(), 0);
  assert.equal(storage.db.prepare(
    "SELECT count(*) FROM memory_matter_requests WHERE json_type(result_json, '$.snapshot') IS NOT NULL",
  ).pluck().get(), 0);
});

test('Matter opening revalidates the cached originals and records a failed fresh read', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'owned-matter-opening-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: join(root, 'evidence.sqlite'), storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:' },
  } as Parameters<typeof openMemoryStorage>[0]);
  try {
    const messages = new Map<string, SourceMessage>();
    const service = createMatterService(storage, {
      assertCurrent: async () => {},
      canReadThread: async (threadId) => threadId === 'here',
      readMessage: async (threadId, messageId) => threadId === 'here' ? messages.get(messageId) ?? null : null,
      currentTrigger: async () => ({ status: 'ordinary' as const }),
    });
    for (const [id, title] of [['visible', 'Visible original'], ['hidden', 'PRIVATE original']] as const) {
      messages.set(id, {
        threadId: 'here', messageId: id, author: { kind: 'user', userId: owner.userId },
        timestamp: 1, content: title, sourceRevision: id, contentRevision: id,
      });
      await service.write(cat, matterWriteInputSchema.parse({
        operation: 'create', requestId: id, title, summary: title, sources: [{ threadId: 'here', messageId: id }],
      }));
    }
    const warnings: unknown[] = [];
    const read = () => matterOpeningDirectory(service, owner.userId, cat.viewer.catId, 'here', {
      invocationId: 'opening', logger: { warn: (details: unknown) => { warnings.push(details); } },
    });
    assert.match(await read(), /PRIVATE original/);
    messages.delete('hidden');
    const error = new Error('directory refresh failed');
    t.mock.method(service, 'catalog', async () => { throw error; });
    const cached = await read();
    assert.match(cached, /缓存目录/);
    assert.match(cached, /Visible original/);
    assert.doesNotMatch(cached, /PRIVATE original/);
    assert.equal(warnings.length, 1);
    assert.ok(warnings.some((details) => typeof details === 'object' && details !== null
      && 'err' in details && details.err === error && 'invocationId' in details && details.invocationId === 'opening'));
  } finally {
    await storage.close();
  }
});
