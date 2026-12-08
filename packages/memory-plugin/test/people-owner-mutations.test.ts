import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type MemoryPeopleOwnerMutationStore,
  type PeopleOwnerMutationCommit,
  interactionEventIdSchema,
  peopleOwnerMutationCommitSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleOwnerMutation } from '../src/operations/people-owner-mutations.js';

const personId = 'person_fixture';
const oldClaimId = 'person_claim_fixture:original';
const oldEventId = 'person_event_fixture:original';
const ownerUserId = 'owner';
const relationshipId = 'relationship_fixture';
const originalSource = { kind: 'message', threadId: 'thread', messageId: 'original' } as const;
const correctionSource = { kind: 'message', threadId: 'thread', messageId: 'correction' } as const;
const authority = {
  kind: 'anchored_correction', sourceMessageRef: originalSource, existingTruthRef: oldClaimId, authorizedAt: 100,
} as const;
const payload = { kind: 'reported_fact', predicate: 'organization_unit', value: 'Earlier unit', assertedBy: 'owner' } as const;
const oldClaim = {
  claimId: oldClaimId, ownerUserId, personId, payload, status: 'current', recordedAt: 100, validFrom: 100,
  materializedBy: authority, sourceRefs: [originalSource],
};
const oldEvent = {
  eventId: oldEventId, relationshipId, ownerUserId, eventKind: 'conversation', headline: 'Earlier conversation',
  recordedAt: 100, materializedBy: authority, sourceRefs: [originalSource], status: 'active',
};
const relationship = {
  personId, ownerUserId, relationshipId, status: 'current', createdAt: 100, materializedBy: authority,
  sourceRefs: [originalSource], transitions: [{
    status: 'current', recordedAt: 100, materializedBy: authority, sourceRefs: [originalSource],
  }],
};

function fixture() {
  const key = (family: string, id: string) => family + ':' + id;
  const records = new Map<string, string>();
  const commits: PeopleOwnerMutationCommit[] = [];
  const index = [interactionEventIdSchema.parse(oldEventId)];
  let authorized = true;
  let callbackCurrent = true;
  let nextResult: string | undefined;
  const host = {
    async caller() {
      return { userId: ownerUserId, threadId: 'thread', invocationId: 'callback', viewer: { type: 'cat' as const, catId: 'cat' } };
    },
    async assertCurrent() {
      if (!callbackCurrent) throw new Error('callback expired');
    },
  };
  const put = (family: string, id: string, item: unknown) => records.set(key(family, id), JSON.stringify(item));
  put('claim', oldClaimId, oldClaim);
  put('event', oldEventId, oldEvent);
  // Unequal whitespace detects a reconstructed CAS value.
  records.set(key('relationship', relationshipId), JSON.stringify(relationship, null, 2));
  const port: MemoryPeopleOwnerMutationStore = {
    async admitOwnerMutation(input) {
      assert.equal(input.personId, personId);
      if (input.sourceMessageId && input.sourceMessageId !== correctionSource.messageId) return null;
      return authorized ? { sourceMessageRef: correctionSource, at: 400 } : null;
    },
    async readOwnerMutationValue({ family, id }) {
      assert.equal(authorized, true);
      return records.get(key(family, id)) ?? null;
    },
    async listOwnerMutationEvents(input) {
      assert.equal(input.personId, personId);
      return index;
    },
    async commitOwnerMutation(value) {
      const commit = peopleOwnerMutationCommitSchema.parse(value);
      commits.push(commit);
      if (nextResult) return nextResult;
      if (commit.operation === 'people.event.amend') {
        put('event', commit.expectedEventId, commit.superseded);
        put('amendment', commit.requestId, commit.successor);
        put('eventSuccessor', commit.expectedEventId, commit.successor.eventId);
      } else put('claim', commit.expectedCurrentClaimId, commit.superseded);
      return 'APPLIED:' + JSON.stringify(commit.successor);
    },
  };
  return {
    put, index, commits, port,
    deny() { authorized = false; },
    invalidate() { callbackCurrent = false; },
    next(value: string) { nextResult = value; },
    dispatch: (value: unknown) => dispatchPeopleOwnerMutation(host, port, value),
  };
}

const exact = { personId, sourceMessageId: 'correction' };

test('F276 claim change plans append the legacy version and preserve current-pointer outcomes', async () => {
  const correct = fixture();
  const operation = {
    operation: 'people.claim.correct',
    input: { ...exact, expectedCurrentClaimId: oldClaimId, requestId: 'change_1', payload: { ...payload, value: 'Corrected unit' } },
  };
  correct.next('CONFLICT');
  assert.deepEqual(await correct.dispatch(operation), { outcome: 'conflict' });

  const applied = fixture();
  const result = await applied.dispatch(operation);
  assert.equal(result.outcome, 'applied');
  const action = applied.commits[0];
  assert.equal(action.operation, 'people.claim.correct');
  if (action.operation !== 'people.claim.correct') assert.fail('unexpected commit operation');
  assert.equal(action.predicate, 'organization_unit');
  assert.deepEqual(action.superseded, { ...oldClaim, status: 'superseded', validTo: 400 });
  assert.equal(action.successor.claimId, 'person_claim_fixture:correction:change_1');
  assert.equal(action.successor.status, 'current');
  assert.equal(action.successor.supersedesClaimId, oldClaimId);
  assert.equal(action.successor.validFrom, undefined);
  assert.deepEqual(action.successor.sourceRefs, [correctionSource]);
  assert.deepEqual(action.successor.materializedBy, {
    kind: 'anchored_correction', sourceMessageRef: correctionSource, existingTruthRef: oldClaimId, authorizedAt: 400,
  });
  assert.deepEqual(await applied.dispatch(operation), { outcome: 'not_available' });
  assert.equal(applied.commits.length, 1);

  const retire = fixture();
  await retire.dispatch({
    operation: 'people.claim.retire',
    input: { ...exact, expectedCurrentClaimId: oldClaimId, requestId: 'retire_1' },
  });
  const retirement = retire.commits[0];
  assert.equal(retirement.operation, 'people.claim.retire');
  assert.equal(retirement.successor.status, 'retired');
  assert.equal('validFrom' in retirement.successor && retirement.successor.validFrom, 100);
  assert.equal('claimId' in retirement.successor && retirement.successor.claimId, 'person_claim_fixture:retirement:retire_1');
  assert.deepEqual('payload' in retirement.successor && retirement.successor.payload, oldClaim.payload);
});

test('F276 amendment uses exact CAS snapshots, replays the journal, and rejects legacy forks', async () => {
  const operation = {
    operation: 'people.event.amend',
    input: { ...exact, expectedEventId: oldEventId, requestId: 'event_1', payload: { eventKind: 'meeting', headline: 'Corrected meeting', importanceOrTopic: 'Schedule', uncertaintyNotes: [] } },
  };
  const f = fixture();
  const applied = await f.dispatch(operation);
  assert.equal(applied.outcome, 'applied');
  assert.deepEqual(await f.dispatch(operation), { ...applied, outcome: 'replayed' });
  assert.equal(f.commits.length, 1);
  const action = f.commits[0];
  if (action.operation !== 'people.event.amend') assert.fail('unexpected commit operation');
  assert.equal(action.expectedEventRaw, JSON.stringify(oldEvent));
  assert.equal(action.expectedRelationshipRaw, JSON.stringify(relationship, null, 2));
  assert.deepEqual(action.superseded, { ...oldEvent, status: 'superseded' });
  assert.equal(action.successor.eventId, 'person_event_fixture:amendment:event_1');
  assert.equal(action.successor.amendsEventId, oldEventId);
  assert.deepEqual(action.successor.sourceRefs, [correctionSource]);

  const legacy = fixture();
  const successorId = interactionEventIdSchema.parse('person_event_fixture:legacy');
  legacy.index.push(successorId);
  legacy.put('event', successorId, { ...oldEvent, eventId: successorId, amendsEventId: oldEventId });
  assert.deepEqual(await legacy.dispatch(operation), { outcome: 'not_available' });
  assert.equal(legacy.commits.length, 0);
});

test('F276 checks the callback origin before any read and after async storage work', async () => {
  const operation = {
    operation: 'people.claim.retire',
    input: { ...exact, expectedCurrentClaimId: oldClaimId, requestId: 'retire_2' },
  };
  const denied = fixture();
  denied.deny();
  assert.deepEqual(await denied.dispatch(operation), { outcome: 'not_available' });
  assert.equal(denied.commits.length, 0);
  const spoofed = fixture();
  assert.deepEqual(await spoofed.dispatch({
    ...operation, input: { ...operation.input, sourceMessageId: 'spoofed' },
  }), { outcome: 'not_available' });
  assert.equal(spoofed.commits.length, 0);
  const stale = fixture();
  const read = stale.port.readOwnerMutationValue;
  stale.port.readOwnerMutationValue = async (input) => {
    stale.invalidate();
    return read(input);
  };
  await assert.rejects(stale.dispatch(operation), /callback expired/);
  assert.equal(stale.commits.length, 0);
});
