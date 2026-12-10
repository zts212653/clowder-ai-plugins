import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import {
  type EntityProposalRecord,
  entityProposalDecisionResultSchema,
  type MemoryEntityProposalPort,
} from '@clowder-ai/plugin-memory-contract/proposals';
import Database from 'better-sqlite3';
import { EntityRegistryStore } from '../dist/entity/EntityRegistry.js';
import { createEntityProposalDispatch } from '../dist/operations/entity-proposal-decisions.js';

function fixture(t: TestContext) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const registry = new EntityRegistryStore(db);
  const owner = 'fixture-owner';
  const proposals = new Map<string, EntityProposalRecord>();
  const notifications: string[] = [];
  let callerId = owner;
  let rejectBeforeClaim: string | undefined;
  let writes: Promise<unknown> = Promise.resolve();
  const put = (proposalId: string, coordinates: Partial<EntityProposalRecord> = {}) => {
    const proposal: EntityProposalRecord = {
      proposalId,
      status: 'pending',
      entityId: `concept:${proposalId}`,
      entityType: 'concept',
      canonicalName: proposalId,
      aliases: [],
      stance: 'endorsed',
      visibilityScope: 'workspace',
      provenance: [],
      rationale: 'Fixture',
      ownerUserId: owner,
      sourceThreadId: 'thread',
      publicationState: 'anchored',
      ...coordinates,
    };
    proposals.set(proposalId, proposal);
    return proposal;
  };
  const native: MemoryEntityProposalPort = {
    async readEntityProposal({ proposalId }) {
      const current = proposals.get(proposalId);
      if (!current) return { status: 'missing' };
      return current.ownerUserId === callerId ? { status: 'owned', proposal: current } : { status: 'foreign' };
    },
    async changeEntityProposal(step) {
      const current = proposals.get(step.proposalId);
      assert.ok(current);
      if (step.action === 'claim') {
        if (step.proposalId === rejectBeforeClaim) current.status = 'rejected';
        if (current.status !== 'pending') return null;
        current.status = 'approved';
        current.approvalAttempt = { decidedAt: step.decidedAt, fingerprint: step.decisionFingerprint };
      } else if (step.action === 'rollback') {
        assert.equal(current.approvalAttempt?.fingerprint, step.decisionFingerprint);
        current.status = 'pending';
        delete current.approvalAttempt;
      } else if (step.action === 'announce') {
        assert.ok(registry.proposalEffectProof(current.entityId, step.proposalId, owner));
        notifications.push(step.proposalId);
        delete current.approvalAttempt;
      } else {
        if (current.status !== 'pending') return null;
        current.status = 'rejected';
      }
      return current;
    },
  };
  const dispatch = createEntityProposalDispatch(
    {
      db,
      runWrite<T>(work: () => T | Promise<T>) {
        const queued = writes.then(work);
        writes = queued.catch(() => {});
        return queued;
      },
    },
    {
      async caller() {
        return { userId: callerId, viewer: { type: 'user' }, invocationId: 'fixture', threadId: 'thread' };
      },
      async assertCurrent() {},
    },
    native,
  );
  const decide = (proposalId: string, action = 'approve', additions: Record<string, unknown> = {}) =>
    dispatch({
      operation: 'entity.proposal.decide',
      input: { proposalId, action, decidedAt: 301, ...additions },
    }).then(entityProposalDecisionResultSchema.parse);
  return {
    registry,
    owner,
    put,
    decide,
    notifications,
    setCaller: (value: string) => {
      callerId = value;
    },
    simulateRejectBeforeClaim: (proposalId: string) => {
      rejectBeforeClaim = proposalId;
    },
  };
}

test('F260 typed conflicts omit foreign private identities and shared surface claims serialize', async (t) => {
  const f = fixture(t);
  const privateEntity = {
    entityId: 'concept:private-foreign',
    type: 'concept' as const,
    canonicalName: 'Private foreign name',
    aliases: ['Private overlap'],
    provenance: [],
    stance: 'endorsed' as const,
    visibilityScope: 'private:foreign',
    status: 'active' as const,
    updatedAt: '2026-01-01',
  };
  f.registry.upsert([privateEntity]);
  const hidden = f.put('hidden', { aliases: ['Private overlap'] });
  const refused = await f.decide(hidden.proposalId);
  assert.ok('error' in refused);
  assert.equal(refused.status, 409);
  assert.doesNotMatch(JSON.stringify(refused), /concept:private-foreign|Private foreign name/);
  assert.equal(hidden.status, 'pending');

  const first = f.put('first', { aliases: ['Shared term'] });
  const second = f.put('second', { aliases: ['Shared term'] });
  const results = await Promise.all([f.decide(first.proposalId), f.decide(second.proposalId)]);
  assert.equal(results.filter((reply) => reply.status === 'approved').length, 1);
  assert.equal(results.filter((reply) => reply.status === 409).length, 1);
  assert.equal(f.notifications.length, 1);
  assert.equal([first, second].filter(({ status }) => status === 'pending').length, 1);
});

test('F260 verifies the current conflict fingerprint and preserves authored pointers through merge and reject retries', async (t) => {
  const f = fixture(t);
  f.registry.upsert([
    {
      entityId: 'concept:merge',
      type: 'concept',
      canonicalName: 'Current entity',
      aliases: ['Old alias'],
      provenance: [],
      stance: 'endorsed',
      visibilityScope: 'workspace',
      status: 'active',
      updatedAt: '2026-01-01',
    },
  ]);
  const pointer = {
    source: 'cat-proposed',
    sourcePath: 'docs/stories/fixture.md',
    threadId: 'original-room',
    messageId: 'original-message',
    note: 'Read the historical scope before using this fact.',
  };
  const proposal = f.put('merge', { canonicalName: 'Current entity', aliases: ['New alias'], provenance: [pointer] });
  const conflict = await f.decide(proposal.proposalId);
  assert.ok('error' in conflict && conflict.conflict);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.conflict.reason, 'existing-entity-change');
  const stale = await f.decide(proposal.proposalId, 'resolve', {
    resolution: { action: 'merge-aliases', fingerprint: '0'.repeat(64) },
  });
  assert.ok('error' in stale);
  assert.equal(stale.error, 'entity_conflict_stale');
  assert.equal(proposal.status, 'pending');
  const invalid = await f.decide(proposal.proposalId, 'resolve', {
    resolution: { action: 'transfer', fingerprint: conflict.conflict.fingerprint },
  });
  assert.ok('error' in invalid);
  assert.equal(invalid.status, 422);
  assert.equal(proposal.status, 'pending');
  const approved = await f.decide(proposal.proposalId, 'resolve', {
    resolution: { action: 'merge-aliases', fingerprint: conflict.conflict.fingerprint },
  });
  assert.equal(approved.status, 'approved');
  const record = f.registry.get(proposal.entityId);
  assert.ok(record);
  assert.deepEqual([...record.aliases].sort(), ['New alias', 'Old alias']);
  assert.deepEqual(
    record.provenance.find((value) => value.sourcePath === pointer.sourcePath),
    pointer,
  );

  const staged = f.put('staged', { publicationState: 'staged' });
  for (const action of ['approve', 'reject']) {
    const blocked = await f.decide(staged.proposalId, action);
    assert.ok('error' in blocked);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.code, 'APPROVAL_PUBLICATION_NOT_ANCHORED');
    assert.equal(staged.status, 'pending');
  }
  const rejected = f.put('rejection');
  f.setCaller('foreign');
  assert.equal((await f.decide(rejected.proposalId, 'reject')).status, 403);
  f.setCaller(f.owner);
  assert.deepEqual(await f.decide(rejected.proposalId, 'reject', { rejectionReason: 'Owner declined' }), {
    proposalId: rejected.proposalId,
    status: 'rejected',
  });
  assert.deepEqual(await f.decide(rejected.proposalId, 'reject'), {
    proposalId: rejected.proposalId,
    status: 'rejected',
    deduped: true,
  });
  assert.equal(f.registry.get(rejected.entityId), null);

  const concurrent = f.put('concurrent');
  f.simulateRejectBeforeClaim(concurrent.proposalId);
  assert.deepEqual(await f.decide(concurrent.proposalId), {
    status: 409,
    error: 'Proposal status changed concurrently',
    proposalStatus: 'pending',
  });
  assert.equal(concurrent.status, 'rejected');
  assert.equal(f.registry.get(concurrent.entityId), null);
  assert.deepEqual(f.notifications, [proposal.proposalId]);
});
