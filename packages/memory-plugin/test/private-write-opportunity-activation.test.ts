import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deferredPersonMemoryReceiptSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { ModulePluginHostShape, PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { parse } from 'yaml';
import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import type { MemoryHostPorts } from '../src/host-port.js';
import { deferredOwnerRevision } from '../src/operations/people-deferred-read.js';
import { createPrivateDeferredReceipts } from '../src/people/people-private-deferred-store.js';
import { createPrivateWriteOpportunities } from '../src/people/private-write-opportunities.js';

const manifest = parse(readFileSync(new URL('../plugin.yaml', import.meta.url), 'utf8'));
const owner = 'owner-c2';
const catId = 'cat-c2';
const threadId = 'thread-c2';
const invocationId = 'invocation-c2';
const now = Date.now();
const ref = (id: string, generation: number) => ({
  opportunityId: `write_opp_${id.repeat(32)}`,
  dedupeLineage: `write_lineage_${id.repeat(32)}`,
  generation,
});
const available = ref('a', 1);
const deferred = ref('b', 2);
const invalid = ref('c', 4);

function delivery(item: ReturnType<typeof ref>) {
  return {
    ...item,
    v: 1,
    ownerUserId: owner,
    consumerCatId: catId,
    threadId,
    invocationId,
    reflexId: 'asr-person-memory' as const,
    reflexVersion: 1 as const,
    presentedAt: now - 100,
    eligibleAt: now - 500,
    expiresAt: now + 60_000,
    rearmPredicate: 'next_eligible_owner_context_after_defer',
    destinationProposalContract: 'F276.CaptureCandidate.v1',
    sourceRefs: [
      {
        artifactId: 'fixture-artifact',
        sourceRevision: `sha256:${'c'.repeat(64)}`,
        attributionRevision: `sha256:${'d'.repeat(64)}`,
        segmentStart: 4,
        segmentEnd: 20,
      },
    ],
    generationId: `sha256:${'e'.repeat(64)}`,
    evidenceRef: 'context-delivery:fixture',
    continuityDispositionRef: 'presented:fixture',
  };
}
const readKey = (kind: 'delivered' | 'terminal', id: string) =>
  `person-memory:write-opportunity-${kind}:${owner}:${id}`;
const snapshot = JSON.stringify({
  v: 1,
  owners: [
    {
      ownerUserId: owner,
      delivered: Object.fromEntries(
        [available, deferred, invalid].map((item) => [
          readKey('delivered', item.opportunityId),
          JSON.stringify(delivery(item)),
        ]),
      ),
      terminal: {
        [readKey('terminal', deferred.dedupeLineage)]: { 'g:2': 'defer', 'g:2:at': String(now - 20) },
        [readKey('terminal', invalid.dedupeLineage)]: {
          invalidated: 'source_forgotten',
          'invalidated:at': String(now - 10),
        },
      },
    },
  ],
});

function host(dataPath: string) {
  return {
    pluginInstanceId: 'write-opportunity-installation',
    dataPath,
    log() {},
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
    threads: { async get() { assert.fail('abstention needs no thread read'); } },
    messaging: {
      async get() { assert.fail('abstention needs no message read'); },
      async send() { assert.fail('abstention cannot send a message'); },
    },
    memoryData: { dataDir: dataPath, eventDbPath: ':memory:' },
    memoryThreadKv: {
      async get() {
        return null;
      },
      async list() {
        return {};
      },
      async compareAndSet() {
        return false;
      },
      async delete() {
        return false;
      },
    },
    memorySource: {
      async assertCurrent() {
        assert.fail('private action called a Host business source');
      },
      async caller() {
        assert.fail('private action called a Host business source');
      },
      async canReadThread() {
        return false;
      },
      async readMessage() {
        return null;
      },
      async currentTrigger() {
        return { status: 'ordinary' };
      },
    },
  } as unknown as ModulePluginHostShape & MemoryHostPorts;
}
const caller = {
  userId: owner,
  catId,
  invocationId,
  threadId,
  ownerAuthProvenance: 'strict',
  async assertCurrent() {},
} satisfies PluginActionContext;
type CurrentCaller = PluginActionContext & { signal?: AbortSignal };

test('activated Worker abstains with private C2 migrator and generic caller, preserving exact historical terminal state', async (t) => {
  const dataPath = mkdtempSync(join(tmpdir(), 'write-opportunity-private-'));
  const migration = join(dataPath, 'legacy-write-opportunities.json');
  writeFileSync(migration, snapshot);
  const plugin = createMemoryPluginModule();
  const start = () => plugin.create(manifest).start(host(dataPath));
  let active = await start();
  t.after(() => active.stop({ reason: 'fixture complete' }));
  const invoke = (writeOpportunityRef = available, current: CurrentCaller = caller) =>
    active.actions['memory.dispatch']?.(
      {
        operation: 'people.abstain',
        input: { reasonCode: 'insufficient_owner_evidence', writeOpportunityRef },
      },
      current,
    );
  const describe = (await active.actions['memory.describe']?.({})) as { operations: string[] };
  assert.ok(describe.operations.includes('people.abstain'));
  assert.deepEqual(await invoke(available, { ...caller, userId: 'other' }), {
    error: 'write_opportunity_ref_rejected',
    reason: 'unknown_opportunity',
  });
  assert.deepEqual(await invoke(available, { ...caller, invocationId: 'second' }), {
    error: 'write_opportunity_ref_rejected',
    reason: 'invocation_mismatch',
  });
  assert.deepEqual(await invoke(available, { ...caller, catId: 'other-cat' }), {
    error: 'write_opportunity_ref_rejected',
    reason: 'lineage_mismatch',
  });
  assert.deepEqual(await invoke(available, { ...caller, threadId: 'other-thread' }), {
    error: 'write_opportunity_ref_rejected',
    reason: 'lineage_mismatch',
  });
  assert.deepEqual(await invoke({ ...available, generation: 2 }), {
    error: 'write_opportunity_ref_rejected',
    reason: 'generation_mismatch',
  });
  assert.deepEqual(await invoke(available, { ...caller, ownerAuthProvenance: 'compatibility_fallback' }), {
    error: 'not_available',
  });
  await assert.rejects(() => Promise.resolve(invoke(available, { ...caller, signal: AbortSignal.abort() })), {
    name: 'AbortError',
  });
  assert.deepEqual(
    await active.actions['memory.dispatch']?.(
      {
        operation: 'people.abstain',
        input: { reasonCode: 'bad_timing' },
      },
      caller,
    ),
    { error: 'write_opportunity_ref_rejected', reason: 'write_opportunity_ref_required' },
  );
  assert.deepEqual(await invoke(invalid), {
    error: 'write_opportunity_ref_rejected',
    reason: 'write_opportunity_lineage_invalidated',
  });
  assert.deepEqual(await invoke(deferred), { error: 'write_opportunity_generation_conflict' });
  assert.deepEqual(await invoke(), { status: 'recorded' });
  const sqlitePath = join(dataPath, 'people-proposals.sqlite');
  const projection = () => {
    const db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    try {
      return db
        .prepare('SELECT generation, value, recorded_at FROM write_opportunity_terminal_facts ORDER BY generation')
        .all();
    } finally {
      db.close();
    }
  };
  const written = projection();
  assert.equal(written.length, 3);
  assert.deepEqual(await invoke(), { status: 'recorded' });
  assert.deepEqual(projection(), written);
  await active.stop({ reason: 'restart' });
  active = await start();
  assert.deepEqual(await invoke(), { status: 'recorded' });
  assert.deepEqual(await invoke(deferred), { error: 'write_opportunity_generation_conflict' });
  assert.deepEqual(projection(), written);
  assert.equal(readFileSync(migration, 'utf8'), snapshot);
});

test('linked clerk disposition writes its exact generation in the same transaction as the deferred receipt', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'write-opportunity-clerk-'));
  const db = new Database(':memory:');
  t.after(() => db.close());
  const runWrite = async <T>(work: () => T | Promise<T>): Promise<T> => work();
  const opportunities = createPrivateWriteOpportunities(db, runWrite);
  const queue = createPrivateDeferredReceipts(db, runWrite);
  const priorRef = { ...ref('f', 1), opportunityId: 'write_opp_' + 'f'.repeat(24) + '00000001' };
  const nextRef = { ...priorRef, opportunityId: 'write_opp_' + 'f'.repeat(24) + '00000002', generation: 2 };
  const oldDelivery = delivery(priorRef);
  const nextDelivery = delivery(nextRef);
  const lineage = { ...priorRef, reflexId: oldDelivery.reflexId, reflexVersion: oldDelivery.reflexVersion };
  const exportBytes = JSON.stringify({
    v: 1, owners: [{
      ownerUserId: owner,
      delivered: { [readKey('delivered', nextRef.opportunityId)]: JSON.stringify(nextDelivery) },
      terminal: { [readKey('terminal', priorRef.dedupeLineage)]: { 'g:1': 'defer' } },
    }],
  });
  const source = join(folder, 'legacy-write-opportunities.json');
  writeFileSync(source, exportBytes);
  await opportunities.importHistorical(folder);
  const receipt = deferredPersonMemoryReceiptSchema.parse({
    receiptId: 'deferred_person_' + 'b'.repeat(32), ownerUserId: owner, requesterCatId: catId,
    invocationId: 'origin-invocation', originMessageRef: { kind: 'message', threadId: 'origin', messageId: 'original' },
    subject: 'Known person', normalizedSubject: 'known person',
    registryBinding: { kind: 'registered_person', ref: 'known' },
    sourceCoordinates: [{
      kind: 'message', sourceRef: { kind: 'message', threadId: 'origin', messageId: 'original' },
      resolvedDigest: '1'.repeat(64),
    }],
    sourceBundleDigest: '2'.repeat(64), dedupeHash: '3'.repeat(64),
    state: 'deferred', retention: 'owner_controlled_no_ttl', createdAt: now, updatedAt: now,
    writeOpportunityLineage: lineage,
    writeOpportunityReceipt: {
      ...lineage, v: 1, receiptId: 'deferred_person_' + 'b'.repeat(32), state: 'deferred',
      sourceRefs: oldDelivery.sourceRefs, eligibleAt: oldDelivery.eligibleAt, expiresAt: oldDelivery.expiresAt,
      rearmPredicate: oldDelivery.rearmPredicate, destinationProposalContract: oldDelivery.destinationProposalContract,
    },
  });
  const claimed = {
    ownerUserId: owner, receiptId: receipt.receiptId, claimId: 'clerk-claim',
    processorCatId: catId, processingThreadId: threadId, leaseMs: 30_000, now: now + 1,
  };
  const processing = { ...claimed, processingMessageId: 'clerk-message' };
  const binding = { ...processing, processorInvocationId: invocationId };
  const command = { ...binding, disposition: 'insufficient_evidence' as const };
  const staged = await queue.stage(receipt);
  assert.ok('outcome' in staged && staged.outcome === 'created');
  assert.equal((await queue.claim(claimed)).outcome, 'claimed');
  assert.equal((await queue.bindProcessingMessage(processing)).outcome, 'bound');
  assert.equal((await queue.bindProcessorInvocation(binding)).outcome, 'bound');
  const terminal = db.prepare('SELECT value FROM write_opportunity_terminal_facts WHERE generation=2').pluck();
  assert.deepEqual(await queue.dispose(command, undefined, () =>
    opportunities.recordDeferredAbstention({ ...caller, invocationId: 'foreign-invocation' }, lineage, nextRef, now + 1)),
  { error: 'write_opportunity_ref_rejected', reason: 'invocation_mismatch' });
  assert.equal(terminal.get(), undefined);
  db.exec("CREATE TRIGGER simulated_failure BEFORE UPDATE ON people_deferred_receipt BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END");
  const record = () => opportunities.recordDeferredAbstention(caller, lineage, nextRef, now + 1);
  await assert.rejects(queue.dispose(command, undefined, record), /receipt write failed/);
  assert.equal(terminal.get(), undefined);
  assert.equal(queue.get(owner, receipt.receiptId)?.state, 'claimed');
  db.exec('DROP TRIGGER simulated_failure');
  const committed = await queue.dispose(command, undefined, record);
  assert.ok('outcome' in committed && committed.outcome === 'not_actionable');
  assert.equal(terminal.get(), 'abstain');
  assert.equal(queue.get(owner, receipt.receiptId)?.writeOpportunityReceipt, undefined);
  assert.deepEqual(await queue.dispose(command, undefined, record), { outcome: 'conflict' });
  await opportunities.importHistorical(folder);
  assert.equal(terminal.get(), 'abstain');
  assert.equal(readFileSync(source, 'utf8'), exportBytes);

  const forgetId = 'deferred_person_' + '4'.repeat(32);
  const toForget = deferredPersonMemoryReceiptSchema.parse({
    ...receipt, receiptId: forgetId, dedupeHash: 'f'.repeat(64),
    writeOpportunityReceipt: { ...receipt.writeOpportunityReceipt, receiptId: forgetId },
  });
  const stagedForget = await queue.stage(toForget);
  assert.ok('outcome' in stagedForget && stagedForget.outcome === 'created');
  const invalidation = db.prepare('SELECT value FROM write_opportunity_terminal_facts WHERE generation=0').pluck();
  const forget = { ownerUserId: owner, receiptId: forgetId, now: now + 2,
    requestId: 'confirmed-forget-request-123456789', expectedRevision: deferredOwnerRevision(toForget) };
  const invalidate = () => opportunities.invalidateDeferred(owner, lineage.dedupeLineage, 'source_forgotten', forget.now);
  db.exec("CREATE TRIGGER simulated_failure BEFORE UPDATE ON people_deferred_receipt BEGIN SELECT RAISE(ABORT, 'forget write failed'); END");
  await assert.rejects(queue.prepareOwnerForget(forget, undefined, invalidate), /forget write failed/);
  assert.equal(invalidation.get(), undefined);
  assert.equal(queue.get(owner, forgetId)?.state, 'deferred');
  db.exec('DROP TRIGGER simulated_failure');
  const prepared = await queue.prepareOwnerForget(forget, undefined, invalidate);
  assert.ok('receipt' in prepared && prepared.outcome === 'prepared');
  assert.equal(invalidation.get(), 'source_forgotten');
  assert.equal((await queue.hardForget({ ...forget, expectedRevision: deferredOwnerRevision(prepared.receipt),
    ownerForgetRequestId: forget.requestId })).outcome, 'purged');
  assert.deepEqual(await opportunities.abstain({ reasonCode: 'bad_timing', writeOpportunityRef: nextRef }, caller),
    { error: 'write_opportunity_ref_rejected', reason: 'write_opportunity_lineage_invalidated' });
});
