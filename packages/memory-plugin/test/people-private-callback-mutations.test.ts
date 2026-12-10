import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { peopleOutputSchemas } from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import { createPrivatePeopleCallbackMutations } from '../src/operations/people-owner-mutations.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { createPrivateWriteOpportunities } from '../src/people/private-write-opportunities.js';

const owner = 'fixture-owner';
const personId = 'person_fixture';
const claimId = 'person_claim_fixture';
const eventId = 'person_event_fixture';
const relationshipId = 'relationship_fixture';
const candidateId = 'person_candidate_fixture';
const ownerMessage = { kind: 'message', threadId: 'earlier', messageId: 'earlier-message' };
const approval = { kind: 'card_approval', candidateId, draftId: 'person_draft_fixture', authorizedAt: 100 };
const base = { ownerUserId: owner, personId, materializedBy: approval, sourceRefs: [ownerMessage] };
const payload = { kind: 'reported_fact', predicate: 'team', value: 'Original unit', assertedBy: 'owner' };
const original = { ...base, claimId, status: 'current', recordedAt: 100, validFrom: 90, payload };
const event = {
  ownerUserId: owner, eventId, relationshipId, status: 'active', recordedAt: 100,
  eventKind: 'meeting', headline: 'Original meeting', materializedBy: approval, sourceRefs: [ownerMessage],
};
const lineage = {
  reflexId: 'asr-person-memory', reflexVersion: 1, generation: 1,
  opportunityId: 'write_opp_' + 'a'.repeat(32), dedupeLineage: 'write_lineage_' + 'a'.repeat(32),
};
const correct = {
  operation: 'people.claim.correct', input: {
    personId, requestId: 'correct:fixture', expectedCurrentClaimId: claimId, payload: { ...payload, value: 'Corrected unit' },
  },
} as const;
const amend = {
  operation: 'people.event.amend', input: {
    personId, requestId: 'amend:fixture', expectedEventId: eventId,
    payload: { eventKind: 'meeting', headline: 'Amended meeting', importanceOrTopic: 'Decisions', uncertaintyNotes: [] },
  },
};

function fixture(t: TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let tail = Promise.resolve();
  const write = <T>(work: () => T | Promise<T>) => {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  let active = true;
  const assertCurrent = async () => { if (!active) throw new Error('activation revoked'); };
  const store = createPrivatePeopleStore(db, write);
  const opportunities = createPrivateWriteOpportunities(db, write);
  const access = store.forOwner(owner, assertCurrent);
  access.writeValue({ family: 'claim', id: claimId }, JSON.stringify(original));
  access.writeValue({ family: 'currentClaim', id: personId, part: 'team' }, claimId);
  access.addMember({ family: 'personClaims', id: personId }, claimId, 100);
  access.writeValue({ family: 'relationship', id: relationshipId }, JSON.stringify({
    ...base, relationshipId, status: 'current', createdAt: 100,
    transitions: [{ status: 'current', recordedAt: 100, materializedBy: approval, sourceRefs: [ownerMessage] }],
  }));
  access.writeValue({ family: 'event', id: eventId }, JSON.stringify(event));
  access.addMember({ family: 'personEvents', id: personId }, eventId, 100);
  access.addMember({ family: 'relationshipEvents', id: relationshipId }, eventId, 100);
  access.writeValue({ family: 'candidate', id: candidateId }, JSON.stringify({
    candidateId, ownerUserId: owner, requesterCatId: 'cat', state: 'pending_approval', publication: { state: 'anchored' },
    sourceMessageRef: ownerMessage, claimDrafts: [], remainingDraftIds: [], createdAt: 100,
    targetPersonId: personId, writeOpportunityLineage: lineage,
  }));
  db.prepare('INSERT INTO write_opportunity_delivered VALUES (?, ?, ?, ?)').run(owner, lineage.opportunityId, 'turn', JSON.stringify(lineage));
  db.prepare('INSERT INTO write_opportunity_proposal_reservations VALUES (?, ?, ?, ?)').run(owner, lineage.opportunityId, candidateId, 200);
  const actor = {
    userId: owner, catId: 'cat', producerKind: 'invocation', threadId: 'thread', invocationId: 'child',
    originTriggerMessageId: 'verified-origin', assertCurrent,
  } as const;
  const dispatch = createPrivatePeopleCallbackMutations(store, opportunities);
  return { db, access, dispatch, actor, revoke() { active = false; } };
}

test('callback correct and retire preserve anchored provenance, exact replay and the legacy claim pointer', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.dispatch(correct, { ...f.actor, producerKind: 'agent-key' }), { outcome: 'not_available' });
  assert.deepEqual(await f.dispatch(correct, { ...f.actor, originTriggerMessageId: undefined }), { error: 'exact_source_required' });
  assert.deepEqual(await f.dispatch({ ...correct, input: { ...correct.input, sourceMessageId: 'substituted' } }, f.actor),
    { error: 'sourceMessageId must match the authenticated invocation origin' });
  const [first, replay] = await Promise.all([f.dispatch(correct, f.actor), f.dispatch(correct, f.actor)]);
  const result = peopleOutputSchemas['people.claim.correct'].parse(first);
  assert.ok('claim' in result && result.outcome === 'applied');
  assert.equal(result.claim.claimId, 'person_claim_fixture:correction:correct:fixture');
  assert.equal(result.claim.materializedBy.kind, 'anchored_correction');
  assert.deepEqual(result.claim.sourceRefs, [{ kind: 'message', threadId: 'thread', messageId: 'verified-origin' }]);
  assert.deepEqual(replay, { ...result, outcome: 'replayed' });
  assert.deepEqual(await f.dispatch({ ...correct, input: { ...correct.input, payload: { ...payload, value: 'Other' } } }, f.actor), { outcome: 'conflict' });
  assert.deepEqual(await f.dispatch(correct, { ...f.actor, originTriggerMessageId: 'another-origin' }), { outcome: 'conflict' });
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'team' }), result.claim.claimId);
  assert.equal(f.db.prepare('SELECT value FROM write_opportunity_terminal_facts WHERE generation=0').pluck().get(), 'source_corrected');
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM write_opportunity_delivered').pluck().get(), 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM write_opportunity_proposal_reservations').pluck().get(), 0);

  const retirement = {
    operation: 'people.claim.retire', input: { personId, expectedCurrentClaimId: result.claim.claimId, requestId: 'retire-fixture' },
  };
  const retired = peopleOutputSchemas['people.claim.retire'].parse(await f.dispatch(retirement, f.actor));
  assert.ok('claim' in retired && retired.claim.status === 'retired');
  assert.deepEqual(retired.claim.payload, result.claim.payload);
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'team' }), null);
  assert.deepEqual(await f.dispatch(retirement, f.actor), { ...retired, outcome: 'replayed' });
});

test('callback event amendment commits the successor with both indexes and rejects forks', async (t) => {
  const f = fixture(t);
  const result = peopleOutputSchemas['people.event.amend'].parse(await f.dispatch(amend, f.actor));
  assert.ok('event' in result && result.outcome === 'applied');
  assert.equal(result.event.amendsEventId, eventId);
  assert.equal(f.access.get({ family: 'eventSuccessor', id: eventId }), result.event.eventId);
  assert.deepEqual(f.access.ordered({ family: 'personEvents', id: personId }).map(({ member }) => member), [eventId, result.event.eventId]);
  assert.deepEqual(f.access.ordered({ family: 'relationshipEvents', id: relationshipId }).map(({ member }) => member), [eventId, result.event.eventId]);
  assert.deepEqual(await f.dispatch(amend, f.actor), { ...result, outcome: 'replayed' });
  assert.deepEqual(await f.dispatch({ ...amend, input: { ...amend.input, requestId: 'different-request' } }, f.actor), { outcome: 'not_available' });
});

test('callback correction retains the original pointer coordinate for a changed predicate', async (t) => {
  const f = fixture(t);
  const result = peopleOutputSchemas['people.claim.correct'].parse(await f.dispatch({
    ...correct, input: { ...correct.input, payload: { ...correct.input.payload, predicate: 'project' } },
  }, f.actor));
  assert.ok('claim' in result && result.outcome === 'applied');
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'team' }), result.claim.claimId);
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'project' }), null);
});

test('callback revocation and a failed receipt leave claims and their write-opportunity lineage untouched', async (t) => {
  const f = fixture(t);
  f.db.exec(`
    CREATE TRIGGER fail_callback_receipt BEFORE INSERT ON people_private_value
    WHEN json_extract(NEW.coordinate, '$[0]') = 'correction'
    BEGIN SELECT RAISE(ABORT, 'receipt write interrupted'); END
  `);
  await assert.rejects(f.dispatch(correct, f.actor), /receipt write interrupted/);
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'team' }), claimId);
  assert.deepEqual(JSON.parse(f.access.get({ family: 'claim', id: claimId })!), original);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM write_opportunity_terminal_facts').pluck().get(), 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM write_opportunity_delivered').pluck().get(), 1);
  f.revoke();
  await assert.rejects(f.dispatch(correct, f.actor), /activation revoked/);
});
