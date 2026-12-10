import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  peoplePrepareApprovalWitnessSchema,
  peopleProposeResultSchema,
  peoplePublicationMutationSchema,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeoplePublicationPort,
  type PeopleApprovalEnvelope,
  type PeoplePublicationMutation,
} from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';

import { dispatchPeopleProposal } from '../dist/operations/people-propose.js';

test('F276 stages a real claim, recovers its persisted card, and anchors before fanout', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const owner = 'owner-fixture';
  const catId = 'reviewer';
  const threadId = 'thread-original';
  const sourceId = 'source-original';
  const sourceText = 'Atlas works on reliability.';
  let candidate: string | null = null;
  let envelope: PeopleApprovalEnvelope | undefined;
  let witnessMode: 'healthy' | 'lost_after_commit' | 'reject_before_card' = 'lost_after_commit';
  let sourceDrift = false;
  const events: string[] = [];
  const read: MemoryPeopleLegacyReadPort = {
    async caller() { return { kind: 'invocation', userId: owner, catId, threadId, invocationId: 'turn-proposal' }; },
    async readRequestDigest() { return null; },
    async get() { return candidate; },
    async members() { return []; },
    async readProposalMessage({ messageId }) {
      assert.equal(messageId, sourceId);
      return {
        status: 'ready', threadId, messageId, title: 'Original', occurredAt: 1,
        content: sourceDrift && candidate ? sourceText + ' Old context was withdrawn.' : sourceText, quoteComments: [],
      };
    },
  };
  const ingress: MemoryPeoplePublicationPort = {
    async ownerDisplayName() { return '小主'; },
    async prepareApprovalWitness(request) {
      const draft = peoplePrepareApprovalWitnessSchema.parse(request);
      assert.ok(candidate);
      assert.equal(JSON.parse(candidate).state, 'staged');
      assert.match(draft.cardBlock.bodyMarkdown, /Atlas works on reliability/);
      assert.match(draft.cardBlock.bodyMarkdown, /小主 明确陈述/);
      assert.equal(draft.cardBlock.meta.candidateId, draft.proposalId);
      assert.equal(
        draft.cardContent,
        `提议将 Atlas 写入你的私人关系记忆\n人物记忆提案 ${draft.proposalId}，现状用 cat_cafe_get_person_memory_proposal_status 查。`,
      );
      assert.deepEqual(draft.originRef, { kind: 'message', threadId, messageId: sourceId });
      if (witnessMode === 'reject_before_card') return { status: 'rejected_before_card', error: 'owner message unavailable' };
      envelope ??= {
        canonicalProposalId: draft.proposalId, sourceFeatureId: 'F276', ownerUserId: owner,
        requesterCatId: catId, originRef: draft.originRef, approvalCardRef: { threadId, messageId: 'visible-card' },
        createdAt: draft.createdAt,
      };
      events.push('witness');
      if (witnessMode === 'lost_after_commit') throw new Error('lost witness acknowledgment');
      return { status: 'prepared', envelope };
    },
    async finishApprovalWitness({ envelope: committed }) {
      assert.ok(candidate);
      assert.equal(JSON.parse(candidate).publication.state, 'anchored');
      assert.equal(committed.approvalCardRef.messageId, 'visible-card');
      events.push('fanout');
    },
  };
  const deps = {
    db,
    source: { async assertCurrent() {}, async caller() {
      return { userId: owner, viewer: { type: 'cat' as const, catId }, threadId, invocationId: 'turn-proposal', triggerMessageId: sourceId };
    } },
    read,
    ingress,
    async changePublication(value: PeoplePublicationMutation) {
      const request = peoplePublicationMutationSchema.parse(value);
      events.push(request.kind);
      if (request.kind === 'stage') {
        if (candidate) return 'EXISTS' as const;
        candidate = request.candidateRaw;
        return 'STAGED' as const;
      }
      assert.equal(request.expectedCandidateRaw, candidate);
      if (request.kind === 'abort') {
        candidate = null;
        return 'ABORTED' as const;
      }
      assert.equal(request.kind, 'anchor');
      candidate = request.anchoredCandidateRaw;
      return 'ANCHORED' as const;
    },
  };
  const input = {
    person: { displayName: 'Atlas', privateAliases: ['Atlas'] },
    claims: [{
      normalizedDraft: 'Atlas works on reliability.', sourceRole: 'owner_explicit',
      evidenceExcerpt: sourceText, payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' },
    }],
    clientRequestId: 'client-proposal',
  };
  await assert.rejects(dispatchPeopleProposal(deps, input), /lost witness acknowledgment/);
  assert.deepEqual(events, ['stage', 'witness']);
  assert.ok(candidate);
  witnessMode = 'healthy';
  const recovered = peopleProposeResultSchema.parse(await dispatchPeopleProposal(deps, input));
  assert.ok('messageId' in recovered && recovered.messageId === 'visible-card');
  assert.equal(recovered.deduped, true);
  assert.deepEqual(events, ['stage', 'witness', 'witness', 'anchor', 'fanout']);
  assert.deepEqual(await dispatchPeopleProposal(deps, input), recovered);
  assert.deepEqual(events, ['stage', 'witness', 'witness', 'anchor', 'fanout', 'fanout']);

  candidate = null;
  envelope = undefined;
  events.length = 0;
  sourceDrift = true;
  assert.deepEqual(await dispatchPeopleProposal(deps, { ...input, clientRequestId: 'drift' }), { error: 'source_drift' });
  assert.deepEqual(events, ['stage', 'abort']);
  assert.equal(candidate, null);

  sourceDrift = false;
  witnessMode = 'reject_before_card';
  events.length = 0;
  assert.deepEqual(await dispatchPeopleProposal(deps, { ...input, clientRequestId: 'before-card' }), { error: 'publication_unavailable' });
  assert.deepEqual(events, ['stage', 'abort']);
  assert.equal(candidate, null);
});
