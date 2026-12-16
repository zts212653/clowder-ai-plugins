import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import {
  entityProposalCaptureResultSchema,
  entityProposalDecisionResultSchema,
  memoryApprovalPendingResultSchema,
  memoryApprovalSettledPageResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { EntityRegistryStore } from '../dist/entity/EntityRegistry.js';
import { EVIDENCE_SCHEMA_V84 } from '../dist/evidence-schema-v84.js';
import { createMemoryApprovalRead } from '../dist/operations/approval-read.js';
import { openWorkerEntityProposals } from '../dist/operations/entity-owned-proposals.js';
import { createEntityDispatch } from '../dist/operations/entity.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';

const ownerId = 'fixture-owner';
const sourceThread = 'source-thread';

type VisibleEntity = {
  entityId: string;
  aliases: string[];
  provenance: Array<{ source: string; anchor?: string }>;
};

function openFileDatabase(t: TestContext, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const databasePath = join(root, 'evidence.sqlite');
  let db = new Database(databasePath, { nativeBinding: memorySqliteBinding() });
  t.after(() => {
    if (db.open) db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(databasePath + suffix, { force: true });
    rmSync(root, { recursive: true, force: true });
  });
  db.pragma('journal_mode = WAL');
  db.exec(EVIDENCE_SCHEMA_V84);
  db.exec('INSERT INTO memory_source_revision (id, revision) VALUES (1, 0)');
  return {
    get db() {
      return db;
    },
    close() {
      db.close();
    },
    reopen() {
      db = new Database(databasePath, { nativeBinding: memorySqliteBinding() });
      return db;
    },
  };
}

function open(db: Database.Database) {
  const storage = { db, async runWrite<T>(work: () => T | Promise<T>) { return work(); } };
  const actor: PluginActionContext = {
    userId: ownerId,
    catId: 'codex',
    threadId: sourceThread,
    invocationId: 'fixture-invocation',
    originTriggerMessageId: 'source-message',
    async assertCurrent() {},
  };
  const owner: PluginActionContext = { ...actor, catId: 'user', ownerAuthProvenance: 'strict' };
  const worker = openWorkerEntityProposals(storage, {
    async get(id: string) {
      return {
        id,
        userId: ownerId,
        from: { kind: 'system' },
        threadId: sourceThread,
        catId: null,
        content: 'source',
        mentions: [],
        timestamp: 100,
        sourceRevision: '1',
      };
    },
    async send(draft: { threadId: string }) {
      return { messageId: 'approval-card', threadId: draft.threadId };
    },
  }, () => 200);
  const read = createMemoryApprovalRead(storage, {
    async caller() {
      return { userId: ownerId, viewer: { type: 'user' as const }, invocationId: 'read', threadId: '' };
    },
    async assertCurrent() {},
  }, undefined, {
    F260: { readApprovalRecords: (input, owner) => worker.readApprovalRecords(input, owner) },
  });
  const entitiesFor = (userId: string) => createEntityDispatch(storage, {
    async caller() {
      return { userId, viewer: { type: 'user' as const }, invocationId: 'list', threadId: '' };
    },
    async assertCurrent() {},
    async canReadThread() { return true; },
  });
  const capture = (entityId: string, requestId: string) => worker.capture({
    operation: 'entity.propose',
    input: {
      entityId,
      canonicalName: 'Name ' + entityId,
      entityType: 'concept',
      aliases: ['Alias ' + entityId],
      stance: 'endorsed',
      visibilityScope: 'workspace',
      rationale: 'fixture',
      clientRequestId: requestId,
      provenance: [{ source: 'conversation', anchor: 'anchor' }],
    },
  }, actor).then(entityProposalCaptureResultSchema.parse);
  const decide = (proposalId: string, action: 'approve' | 'reject', caller = owner) => worker.decide({
    operation: 'entity.proposal.decide',
    input: { proposalId, action, decidedAt: 300 },
  }, caller).then(entityProposalDecisionResultSchema.parse);
  const pending = async (userId = ownerId) => {
    const page = memoryApprovalPendingResultSchema.parse(await read({
      operation: 'approvals.read', input: { kind: 'pending', featureId: 'F260' },
    }, { ...owner, userId }));
    assert.ok('records' in page, 'pending approval history unavailable');
    return page;
  };
  const settledPage = async (userId = ownerId, limit = 10) => {
    const page = memoryApprovalSettledPageResultSchema.parse(await read({
      operation: 'approvals.read', input: { kind: 'settled_page', featureId: 'F260', limit },
    }, { ...owner, userId }));
    assert.ok('records' in page, 'settled approval history unavailable');
    return page;
  };
  const list = async (userId = ownerId) => (await entitiesFor(userId)({
    operation: 'entity.list', input: {},
  })) as unknown as VisibleEntity[];
  return { capture, decide, pending, settledPage, list };
}

test('F260 approval survives a real close and reopen with aliases; rejection stays out', async (t) => {
  const file = openFileDatabase(t, 'f260-approval-reopen-');
  const first = open(file.db);

  const approved = await first.capture('concept:approved', 'request-approved');
  assert.ok('proposalId' in approved);
  assert.deepEqual(await first.decide(approved.proposalId, 'approve'),
    { proposalId: approved.proposalId, status: 'approved', entityId: 'concept:approved' });

  const rejected = await first.capture('concept:rejected', 'request-rejected');
  assert.ok('proposalId' in rejected);
  assert.deepEqual(await first.decide(rejected.proposalId, 'reject'),
    { proposalId: rejected.proposalId, status: 'rejected' });

  // A real close and a fresh connection; the approval must come from the file.
  file.close();
  const reopened = open(file.reopen());

  const visible = await reopened.list();
  assert.deepEqual(visible.map(({ entityId }) => entityId), ['concept:approved']);
  assert.deepEqual(visible[0]?.aliases, ['Alias concept:approved']);
  assert.ok(visible[0]?.provenance.some(
    ({ source, anchor }) => source === 'proposal' && anchor === approved.proposalId,
  ));
  assert.equal(visible.some(({ entityId }) => entityId === 'concept:rejected'), false);

  assert.deepEqual((await reopened.pending()).records, []);
  const history = await reopened.settledPage();
  assert.deepEqual(history.records.map(({ proposalId }) => proposalId).sort(),
    [approved.proposalId, rejected.proposalId].sort());
  assert.equal(history.records.find(({ proposalId }) => proposalId === approved.proposalId)?.status, 'approved');
  assert.equal(history.records.find(({ proposalId }) => proposalId === rejected.proposalId)?.status, 'rejected');
});

test('F260 settlement failure keeps the proposal pending and registers no entity', async (t) => {
  const file = openFileDatabase(t, 'f260-settlement-failure-');
  const scope = open(file.db);
  const captured = await scope.capture('concept:write-failure', 'request-write-failure');
  assert.ok('proposalId' in captured);

  file.db.exec(`
    CREATE TRIGGER fail_entity_settlement BEFORE UPDATE OF decided_at ON memory_entity_proposals
    WHEN NEW.decided_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END;
  `);
  const failed = await scope.decide(captured.proposalId, 'approve');
  assert.ok('error' in failed);
  assert.equal(failed.status, 500);
  assert.deepEqual((await scope.pending()).records.map(({ proposalId }) => proposalId), [captured.proposalId]);
  assert.equal(new EntityRegistryStore(file.db).get('concept:write-failure'), null);

  file.db.exec('DROP TRIGGER fail_entity_settlement');
  assert.deepEqual(await scope.decide(captured.proposalId, 'approve'),
    { proposalId: captured.proposalId, status: 'approved', entityId: 'concept:write-failure' });
  assert.deepEqual((await scope.pending()).records, []);
  assert.deepEqual(new EntityRegistryStore(file.db).get('concept:write-failure')?.aliases,
    ['Alias concept:write-failure']);
});
