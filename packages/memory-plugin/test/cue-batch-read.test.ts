import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import { cueBatchReadResultSchema, cueMatterReadResultSchema, type CueInvocationAdmission } from '@clowder-ai/plugin-memory-contract/cue';
import type { MemoryHostPorts } from '../src/host-port.js';
import { MemoryCueEpisodeStore } from '../dist/cue/MemoryCueEpisodeStore.js';
import { projectInvocationCues } from '../dist/cue/project-invocation-cues.js';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import { dispatchCueBatchRead, dispatchCueMatterRead } from '../dist/operations/cue-read.js';

test('cue.batch_read preserves old delivery states, isolates owner access, and revalidates Matter before publication', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cue-batch-'));
  const file = join(directory, 'evidence.sqlite');
  const historical = new Database(file, { nativeBinding: memorySqliteBinding() });
  historical.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  historical.exec("INSERT INTO schema_version VALUES (84, '2026-11-30')");
  historical.close();
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: file, storageFormat: 1 },
    memoryData: { dataDir: directory, eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(async () => {
    await storage.close();
    unlinkSync(file);
    rmdirSync(directory);
  });
  const store = new MemoryCueEpisodeStore(storage.db);
  const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'own-turn' };
  store.append({
    cueId: 'observed-cue', eventId: 'presentation', idempotencyKey: 'presentation',
    opportunityId: 'signal', scope, consumerCatId: 'reviewer', resolverFamily: 'taste',
    sourceAnchor: 'taste:public', sourceRevision: 'revision:1', catalogVersion: 9, resolverVersion: 1,
    axis: 'consumption', consumptionOutcome: 'presented', occurredAt: 1,
  });
  const [matterCue] = store.appendMatterRead({
    scope, consumerCatId: 'reviewer',
    details: { matterId: 'matter-id', pageRevision: 3, entries: [{ entryId: 'entry', entryRevision: 'rev-2' }] },
  });
  const denied = { status: 403, error: 'Forbidden' } as const;
  let privateOwnerAccess = false;
  let revoked = false;
  let readCount = 0;
  let allowedCats = ['reviewer'];
  const source = {
    async caller() {
      return { userId: 'owner', viewer: { type: 'user' as const }, threadId: 'thread', invocationId: 'http', privateOwnerAccess };
    },
    async assertCurrent() {},
    async admitCueInvocation({ threadId, invocationId }: { threadId: string; invocationId: string }): Promise<CueInvocationAdmission> {
      if (threadId !== 'thread' || invocationId === 'foreign-turn' || revoked) return denied;
      return { status: 200, consumerCatIds: allowedCats };
    },
  };
  const matter = { async readReceipt(owner: string, cat: string, details: { matterId: string }, publicReply?: boolean) {
    assert.deepEqual([owner, cat, details.matterId, publicReply], ['owner', 'reviewer', 'matter-id', true]);
    readCount++;
    if (readCount === 4) revoked = true;
    return readCount === 2 ? { status: 'not_available' as const } : { status: 'changed' as const };
  } };
  const request = { operation: 'cue.batch_read', input: { threadId: 'thread', invocationIds: ['own-turn', 'foreign-turn', 'own-turn'], includeMatter: true } };
  const run = async () => cueBatchReadResultSchema.parse(await dispatchCueBatchRead(storage.db, source, matter, request));
  const metadata = await run();
  assert.deepEqual(metadata.invocations.map((row) => row.status), [200, 403]);
  const first = metadata.invocations[0]!;
  assert.equal(first.status, 200);
  assert.deepEqual(first.cues.map((cue) => [cue.resolverFamily, cue.status]), [['taste', 'presented_unreported']]);
  assert.equal(readCount, 0);

  privateOwnerAccess = true;
  const withMatter = (await run()).invocations[0]!;
  assert.equal(withMatter.status, 200);
  assert.equal(readCount, 2);
  const receipt = withMatter.cues.find((cue) => cue.resolverFamily === 'matter');
  assert.deepEqual(receipt?.matterRead, { status: 'not_available' });
  assert.equal(receipt?.sourceAnchor, '');
  assert.equal('readDetails' in receipt!, false);

  allowedCats = [];
  const withoutConsumer = (await run()).invocations[0]!;
  assert.equal(withoutConsumer.status, 200);
  assert.equal(withoutConsumer.cues.some((cue) => cue.resolverFamily === 'matter'), false);
  assert.equal(readCount, 2);

  allowedCats = ['reviewer'];
  assert.deepEqual((await run()).invocations[0], { invocationId: 'own-turn', ...denied });
  assert.equal(readCount, 4);
  await assert.rejects(dispatchCueBatchRead(storage.db, source, matter,
    { ...request, input: { ...request.input, ownerUserId: 'spoof' } }), /ownerUserId/);
  await assert.rejects(dispatchCueBatchRead(storage.db, source, matter, request, AbortSignal.abort()), { name: 'AbortError' });

  revoked = false;
  const detailRequest = { operation: 'cue.matter_read', input: {
    threadId: 'thread', invocationId: 'own-turn', cueId: matterCue!.cueId, consumerCatId: 'reviewer',
  } };
  const detail = async () => cueMatterReadResultSchema.parse(await dispatchCueMatterRead(storage.db, source, matter, detailRequest));
  privateOwnerAccess = false;
  assert.deepEqual(await detail(), { status: 404, error: 'not_available' });
  privateOwnerAccess = true;
  allowedCats = ['foreign-cat'];
  assert.deepEqual(await detail(), { status: 404, error: 'not_available' });
  allowedCats = ['reviewer'];
  assert.deepEqual(await detail(), { status: 'changed' });
  revoked = true;
  assert.deepEqual(await detail(), denied);
  assert.equal(readCount, 5);
});

test('private invocation projection preserves terminal outcomes and scopes all event reads', async (t) => {
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const store = new MemoryCueEpisodeStore(db);
  const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'turn' };
  let time = 1000;
  const append = (cueId: string, outcome: 'presented' | 'drilled' | 'applied' | 'dismissed',
    overridden = scope) => {
    const eventId = 'cue-test-' + ++time;
    store.append({ cueId, eventId, idempotencyKey: eventId, opportunityId: 'opp-' + cueId,
      scope: overridden, consumerCatId: 'reviewer', resolverFamily: 'person_entity', sourceAnchor: 'person:' + cueId,
      sourceRevision: 'rev1', catalogVersion: 1, resolverVersion: 1, occurredAt: time,
      axis: 'consumption', consumptionOutcome: outcome });
  };
  append('terminal', 'presented');
  append('terminal', 'applied');
  append('terminal', 'drilled');
  append('terminal', 'presented');
  append('metadata', 'presented');
  append('other-owner', 'presented', { ...scope, ownerUserId: 'other' });
  append('other-thread', 'presented', { ...scope, threadId: 'other' });
  const read = () => projectInvocationCues(store.listByInvocation(scope.ownerUserId, scope.threadId, scope.invocationId));
  assert.deepEqual(read().map(({ cueId, status }) => [cueId, status]),
    [['terminal', 'applied'], ['metadata', 'presented_unreported']]);
  append('terminal', 'dismissed');
  append('terminal', 'drilled');
  const eventId = 'invalidation';
  store.append({
    cueId: 'metadata', eventId, idempotencyKey: eventId, opportunityId: 'opp-metadata',
    scope, consumerCatId: 'reviewer', resolverFamily: 'person_entity', sourceAnchor: 'person:metadata',
    sourceRevision: 'rev1', catalogVersion: 1, resolverVersion: 1, occurredAt: ++time,
    axis: 'invalidation', invalidationReason: 'source_forgotten',
  });
  const rows = read();
  assert.deepEqual(rows.map(({ cueId, status, invalidationReason }) => [cueId, status, invalidationReason]),
    [['terminal', 'dismissed', null], ['metadata', 'invalidated', 'source_forgotten']]);
  assert.equal(JSON.stringify(rows).includes('private body'), false);
});
