import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHumanDispositionLedgerEntry,
  buildHumanDispositionLedgerReceipt,
  peopleDispositionEpisodesResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import { createPrivatePeopleDispositionEpisodes } from '../src/operations/people-disposition-episodes.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { PersonMemoryKeys } from '../src/people/person-memory-keys.js';

test('People episodes seek across retained cursors and preserve Redis byte-order ties without crossing owners', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = createPrivatePeopleStore(db, async (write) => write());
  const owner = 'fixture-owner';
  const actor = {
    userId: owner, catId: 'user', threadId: 'default', invocationId: 'request',
    browserAuthority: 'session' as const, async assertCurrent() {},
  };
  const source = {
    async caller() {
      return { userId: owner, viewer: { type: 'user' as const }, privateOwnerAccess: true,
        threadId: 'default', invocationId: 'request' };
    },
    async assertCurrent() {},
  };
  const dispatch = createPrivatePeopleDispositionEpisodes(store, source);
  const access = store.forOwner(owner, source.assertCurrent);
  const ownerIndex = { family: 'dispositionEpisodes' } as const;
  const seeds = ['a', 'Z', '_', '0'].map((suffix, i) => {
    const id = 'person_candidate_episodes_' + suffix;
    const sourceRef = 'f281_receipt_' + suffix.repeat(43);
    const subjectRef = 'f281_lineage_' + suffix.repeat(43);
    const opaqueProposal = 'f281_proposal_' + suffix.repeat(43);
    const supersession = 'f281_supersession_' + suffix.repeat(43);
    const decidedAt = i === 3 ? 50 : 100;
    const entry = buildHumanDispositionLedgerEntry({ reasonCode: 'wrong' }, {
      sourceRef, subjectRef, proposalId: opaqueProposal, decision: 'rejected', producerCatId: 'cat',
      ownerUserId: owner, interactionKind: 'person_memory_proposal', decidedAt,
      scope: { kind: 'proposal_lineage', rootProposalId: subjectRef }, expiry: { kind: 'none' },
      invalidator: { kind: 'source_superseded', supersessionKey: supersession },
    });
    const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, id);
    access.writeValue({ family: 'candidate', id }, JSON.stringify({
      candidateId: id, ownerUserId: owner, requesterCatId: 'cat', state: 'rejected', publication: { state: 'legacy_unanchored' },
      sourceMessageRef: { kind: 'message', threadId: 'source-thread', messageId: 'origin' },
      claimDrafts: [], remainingDraftIds: [], createdAt: 10, dispositionLineageBindingKey: bindingKey,
      humanDispositionLedgerEntry: entry,
    }));
    access.writeValue({ family: 'dispositionBinding', id }, JSON.stringify({
      version: 1, ownerUserId: owner, purgeScope: 'exact_proposal', rootCandidateId: id, currentCandidateId: id,
      opaqueLineageHandle: subjectRef, currentOpaqueProposalHandle: opaqueProposal,
      currentOpaqueSupersessionHandle: supersession, latestDecisionReceiptHandle: sourceRef,
    }));
    const loc = { bindingKey, purgeScope: 'exact_proposal', rootCandidateId: id };
    access.writeValue({ family: 'dispositionLocator', id: subjectRef }, JSON.stringify(loc));
    access.writeValue({ family: 'dispositionDecisionLocator', id: sourceRef },
      JSON.stringify({ ...loc, candidateKey: PersonMemoryKeys.candidate(owner, id) }));
    access.writeValue({ family: 'dispositionReceipt', id: sourceRef }, JSON.stringify(buildHumanDispositionLedgerReceipt(entry)));
    access.addMember(ownerIndex, sourceRef, decidedAt);
    access.addMember({ family: 'dispositionSubject', id: subjectRef }, sourceRef, decidedAt);
    return { decidedAt, sourceRef, subjectRef, entry };
  });
  const query = (input: object, caller = actor) => dispatch({ operation: 'people.disposition.episodes', input }, caller)
    .then(peopleDispositionEpisodesResultSchema.parse);
  const first = await query({ limit: 2 });
  assert.deepEqual(first, {
    status: 'ready', cursorState: 'start', hasMore: true,
    rows: [seeds[0], seeds[2]].map(({ entry }) => ({ status: 'ready', entry })),
  });
  const { sourceRef, decidedAt, subjectRef } = seeds[2];
  const next = await query({ limit: 2, after: { sourceRef, decidedAt } });
  assert.deepEqual(next, {
    status: 'ready', cursorState: 'match', hasMore: false,
    rows: [seeds[1], seeds[3]].map(({ entry }) => ({ status: 'ready', entry })),
  });

  // The retained producer's cursor sorts between '_' and 'Z' and is not a People receipt.
  const retained = await query({ limit: 2, after: { decidedAt, sourceRef: 'f281_receipt_^' } });
  assert.deepEqual(retained, { ...next, cursorState: 'absent' });
  assert.deepEqual(await query({ limit: 3, subjectRef }), {
    status: 'ready', cursorState: 'start', hasMore: false, rows: [{ status: 'ready', entry: seeds[2].entry }],
  });
  const changed = await query({ limit: 1, after: { sourceRef, decidedAt: decidedAt + 1 } });
  assert.ok(changed.status === 'ready' && changed.cursorState === 'mismatch');
  assert.deepEqual(await query({ limit: 1 }, { ...actor, userId: 'foreign-owner' }), { status: 'not_available' });
  assert.deepEqual(await query({ limit: 1 }, { ...actor, invocationId: 'forged' }), { status: 'not_available' });
  access.removeFrom({ family: 'dispositionSubject', id: subjectRef }, sourceRef);
  const invalid = await query({ limit: 2 });
  assert.ok(invalid.status === 'ready');
  assert.deepEqual(invalid.rows[1], { status: 'invariant', cursor: { sourceRef, decidedAt } });
  const invalidCursor = await query({ limit: 2, after: { sourceRef, decidedAt } });
  assert.ok(invalidCursor.status === 'ready' && invalidCursor.cursorState === 'invariant');
});
