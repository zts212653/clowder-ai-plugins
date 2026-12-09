import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  type MemoryApprovalPublication,
  type MemoryApprovalReadInput,
  type MemoryApprovalRecord,
  type MemoryApprovalSourcePort,
  TASTE_DECISION_FIELDS,
  memoryApprovalDecisionResultSchema,
  memoryApprovalPendingResultSchema,
  memoryApprovalSettledPageResultSchema,
  memoryApprovalSettledResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import Database from 'better-sqlite3';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';
import { createMemoryApprovalRead } from '../src/operations/approval-read.js';

function anchored(
  sourceFeatureId: MemoryApprovalReadInput['featureId'],
  canonicalProposalId: string,
): MemoryApprovalPublication {
  return {
    state: 'anchored',
    envelope: {
      canonicalProposalId,
      sourceFeatureId,
      ownerUserId: 'owner',
      requesterCatId: 'cat',
      createdAt: 100,
      originRef: { kind: 'message', threadId: 'birth', messageId: 'source' },
      approvalCardRef: { threadId: 'review', messageId: 'card' },
    },
  };
}

function harness(
  t: { after: (callback: () => void) => void },
  port: MemoryApprovalSourcePort,
  tasteRecords?: MemoryApprovalRecord[],
) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  let current = true;
  const run = createMemoryApprovalRead(
    { db },
    {
      async caller() {
        return { userId: 'owner', viewer: { type: 'user' }, invocationId: 'approval-list', threadId: '' };
      },
      async assertCurrent() {
        if (!current) throw new Error('activation withdrawn');
      },
    },
    port,
    tasteRecords ? {
      F221: {
        async readApprovalRecords(input, owner) {
          assert.equal(input.featureId, 'F221');
          assert.equal(owner, 'owner');
          return { records: tasteRecords, hasMore: false, frontier: null };
        },
      },
    } : undefined,
  );
  return {
    db,
    invoke: (input: MemoryApprovalReadInput) => run({ operation: 'approvals.read', input }, {
      userId: 'owner', catId: 'user', invocationId: 'approval-list', threadId: 'default', async assertCurrent() {},
    }),
    withdraw: () => {
      current = false;
    },
  };
}

test('F221 and F231 preserve owner-only pending navigation, mode, and approval digest', async (t) => {
  const snapshotFields = {
    id: 'taste-1',
    userId: 'owner',
    catId: 'cat',
    threadId: 'birth',
    sourceMessageId: 'source',
    scene: 'review',
    quote: 'An exact quote',
    resolvedQuotes: '',
    takeaway: '',
    tags: '["review"]',
    dimension: 'creative-craft',
    privacy: 'sensitive',
    createdAt: '100',
    approvalOriginRef: '',
    correctionTarget: '',
    publication: JSON.stringify(anchored('F221', 'taste-1')),
  };
  const taste = {
    featureId: 'F221',
    snapshotFields,
    proposal: {
      id: 'taste-1',
      userId: 'owner',
      catId: 'cat',
      threadId: 'birth',
      sourceMessageId: 'source',
      scene: 'review',
      quote: 'An exact quote',
      tags: ['review'],
      dimension: 'creative-craft',
      privacy: 'sensitive',
      status: 'approving',
      createdAt: 100,
      publication: anchored('F221', 'taste-1'),
    },
  } satisfies MemoryApprovalRecord;
  const profile = {
    featureId: 'F231',
    proposal: {
      proposalId: 'profile-1',
      createdBy: 'owner',
      sourceCatId: 'cat',
      sourceThreadId: 'old-thread',
      targetLayer: 'corpus',
      targetPath: 'owner/facts.md',
      rationale: 'Update owner context.',
      signalProvenance: { kind: 'cat-declared' },
      status: 'pending',
      createdAt: 100,
    },
  } satisfies MemoryApprovalRecord;
  const { invoke } = harness(t, {
    async readApprovalRecords(input) {
      assert.deepEqual(input, { kind: 'pending', featureId: 'F231' });
      return {
        records: [profile, { ...profile, proposal: { ...profile.proposal, createdBy: 'foreign' } }],
        hasMore: false,
        frontier: null,
      };
    },
  }, [
    taste,
    { ...taste, proposal: { ...taste.proposal, publication: { state: 'tombstoned', failedAt: 110, reason: 'closed' } } },
  ]);
  const tastes = memoryApprovalPendingResultSchema.parse(await invoke({ kind: 'pending', featureId: 'F221' }));
  assert.ok('records' in tastes);
  assert.equal(tastes.records.length, 1);
  assert.equal(tastes.records[0]?.status, 'approving');
  assert.equal(tastes.records[0]?.decisionMode, 'resume-only');
  assert.equal(tastes.records[0]?.navigation.state, 'anchored');
  assert.equal(
    tastes.records[0]?.detail.decisionDigest,
    createHash('sha256')
      .update(JSON.stringify(TASTE_DECISION_FIELDS.map((field) => [field, snapshotFields[field]])))
      .digest('hex'),
  );

  const profiles = memoryApprovalPendingResultSchema.parse(await invoke({ kind: 'pending', featureId: 'F231' }));
  assert.ok('records' in profiles);
  assert.equal(profiles.records.length, 1);
  assert.equal(profiles.records[0]?.inlineApprovable, false);
  assert.deepEqual(profiles.records[0]?.navigation, { state: 'legacy_unanchored', legacyThreadId: 'old-thread' });
});

test('F260 canonical proof, F321 recoverable status, and exact history keyset survive projection', async (t) => {
  const entity = {
    featureId: 'F260',
    proposal: {
      proposalId: 'entity-1',
      entityId: 'concept:entity',
      entityType: 'concept',
      canonicalName: 'A known concept',
      aliases: [],
      stance: 'endorsed',
      visibilityScope: 'workspace',
      provenance: [],
      rationale: 'Observed elsewhere',
      ownerUserId: 'owner',
      sourceCatId: 'cat',
      sourceThreadId: 'birth',
      status: 'approved',
      createdAt: 100,
      approvedAt: 150,
      approvedBy: 'owner',
      publication: anchored('F260', 'entity-1'),
    },
  } satisfies MemoryApprovalRecord;
  const event = {
    featureId: 'F321',
    proposal: {
      proposalId: 'event-1',
      eventId: 'event-state',
      ownerUserId: 'owner',
      sourceCatId: 'cat',
      sourceThreadId: 'birth',
      status: 'approving',
      createdAt: 100,
      expectedRevision: 'sha256:' + 'a'.repeat(64),
      reason: 'outdated',
      source: { threadId: 'birth', messageId: 'source' },
      suggestedPatch: { summary: 'New event summary' },
      publication: anchored('F321', 'event-1'),
    },
  } satisfies MemoryApprovalRecord;
  const { db, invoke } = harness(t, {
    async readApprovalRecords(input) {
      if (input.kind === 'settled_page') {
        assert.deepEqual(input.before, { decidedAt: 170, proposalId: null });
        return {
          records: [
            entity,
            {
              ...entity,
              proposal: {
                ...entity.proposal,
                proposalId: 'entity-0',
                publication: { state: 'tombstoned', failedAt: 150, reason: 'closed' },
              },
            },
          ],
          frontier: { decidedAt: 150, proposalId: 'entity-0' },
          hasMore: true,
        };
      }
      return { records: [entity, event], frontier: null, hasMore: false };
    },
  });
  const registry = new EntityRegistryStore(db);
  registry.upsert(
    [
      {
        entityId: entity.proposal.entityId,
        type: 'concept',
        canonicalName: 'A known concept',
        aliases: [],
        stance: 'endorsed',
        visibilityScope: 'workspace',
        provenance: [],
        status: 'active',
        updatedAt: new Date(150).toISOString(),
      },
    ],
    { source: 'proposal-approval', actorId: 'owner', proposalId: 'entity-1', reason: 'selected' },
  );
  const page = memoryApprovalSettledPageResultSchema.parse(
    await invoke({
      kind: 'settled_page',
      featureId: 'F260',
      limit: 2,
      before: { decidedAt: 170, proposalId: null },
    }),
  );
  assert.ok('records' in page);
  assert.equal(page.records.length, 1);
  assert.match(String(page.records[0]?.detail.canonicalEffectProofRef), /^entity-revision:[1-9]\d*$/);
  assert.deepEqual(page.frontier, { decidedAt: 150, proposalId: 'entity-0' });
  assert.equal(page.hasMore, true);

  const pending = memoryApprovalPendingResultSchema.parse(await invoke({ kind: 'pending', featureId: 'F321' }));
  assert.ok('records' in pending);
  assert.equal(pending.records[0]?.decisionMode, 'resume-only');
  const exact = memoryApprovalDecisionResultSchema.parse(
    await invoke({ kind: 'decision', featureId: 'F260', proposalId: 'entity-1' }),
  );
  assert.ok('state' in exact && exact.state === 'decided');
  assert.equal(exact.item.decidedAt, 150);
  assert.equal(exact.item.detail.canonicalEffectProofRef, undefined);
});

test('F276 uses terminal index time, sanitizes rejected drafts, and stops after activation withdrawal', async (t) => {
  const id = 'person_candidate_approval_test';
  const candidate = {
    candidateId: id,
    ownerUserId: 'owner',
    requesterCatId: 'cat',
    sourceMessageRef: { kind: 'message', threadId: 'birth', messageId: 'source' },
    state: 'rejected',
    publication: anchored('F276', id),
    createdAt: 100,
    claimDrafts: [],
    remainingDraftIds: [],
  };
  let revoke = false;
  const { invoke, withdraw } = harness(t, {
    async readApprovalRecords() {
      if (revoke) withdraw();
      return {
        records: [{ featureId: 'F276', proposal: JSON.stringify(candidate), decisionTime: 190 }],
        hasMore: false,
        frontier: null,
      };
    },
  });
  const history = memoryApprovalSettledResultSchema.parse(await invoke({ kind: 'settled', featureId: 'F276' }));
  assert.ok('records' in history);
  assert.equal(history.records[0]?.summary, '人物提案（内容已清除）');
  assert.equal(history.records[0]?.decidedAt, 190);
  assert.deepEqual(history.records[0]?.detail, {});
  revoke = true;
  await assert.rejects(invoke({ kind: 'settled', featureId: 'F276' }), /activation withdrawn/);
});
