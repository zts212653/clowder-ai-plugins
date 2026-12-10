import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  deferredPersonMemoryReceiptSchema,
  peoplePersonForgetResultSchema,
  personClaimVersionSchema,
  personIdentitySchema,
  personRelationshipSchema,
  interactionEventSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import type { MemoryHostPorts } from '../src/host-port.js';
import { createPrivatePeoplePersonForget } from '../src/operations/people-person-forget.js';
import { encodePeopleStorageCoordinate } from '../src/people/people-private-coordinate.js';
import { createPrivatePeopleStore, type PrivatePeopleKey } from '../src/people/people-private-store.js';
import { PersonMemoryKeys } from '../src/people/person-memory-keys.js';
import { personAggregateOwnerRevision } from '../src/people/person-memory-owner-revision.js';
import { createPrivatePeopleCallbackRedaction } from '../src/people/person-memory-redaction.js';
import { createPrivateWriteOpportunities } from '../src/people/private-write-opportunities.js';

const owner = 'fixture-owner';
const personId = 'person_fixture';
const candidateId = 'person_candidate_fixture';
const deferredId = 'deferred_person_' + 'd'.repeat(32);
const claimId = 'person_claim_fixture';
const relationshipId = 'relationship_fixture';
const eventId = 'person_event_fixture';
const requestId = 'person_forget_' + 'f'.repeat(40);
const actor = { userId: owner, catId: 'user', browserAuthority: 'confirmed' } as const;
const callbackActor = { userId: owner, catId: 'cat', producerKind: 'invocation', invocationId: 'callback', threadId: 'thread' } as const;
const callbackForget = { operation: 'people.forget', input: { kind: 'callback_person', personId, requestId } } as const;
const sourceRef = { kind: 'message', threadId: 'thread', messageId: 'original' };
const attribution = { kind: 'card_approval', candidateId, draftId: 'person_draft_fixture', authorizedAt: 100 };
const shared = { ownerUserId: owner, personId, materializedBy: attribution, sourceRefs: [sourceRef] };
const person = personIdentitySchema.parse({
  ...shared, displayName: 'Shared alias', privateAliases: ['Shared alias'], createdAt: 100, status: 'active',
  workspaceEntityLink: { entityRef: 'entity-fixture', state: 'linked', checkedAt: 100 },
});
const claim = personClaimVersionSchema.parse({
  ...shared, claimId, status: 'current', recordedAt: 100,
  payload: { kind: 'reported_fact', predicate: 'team', value: 'Private fact', assertedBy: 'owner' },
});
const relationship = personRelationshipSchema.parse({
  ...shared, relationshipId, status: 'current', createdAt: 100,
  transitions: [{ status: 'current', recordedAt: 100, materializedBy: attribution, sourceRefs: [sourceRef] }],
});
const event = interactionEventSchema.parse({
  relationshipId, ownerUserId: owner, eventId, status: 'active', recordedAt: 100,
  eventKind: 'meeting', headline: 'Private event', materializedBy: attribution, sourceRefs: [sourceRef],
});
const expectedRevision = personAggregateOwnerRevision({ person, claims: [claim], relationships: [relationship], events: [event] });
const command = {
  operation: 'people.forget',
  input: { kind: 'browser_person', confirmed: true, personId, requestId, expectedPersonRevision: expectedRevision },
} as const;
const lineage = {
  reflexId: 'asr-person-memory', reflexVersion: 1, generation: 1,
  dedupeLineage: 'write_lineage_' + 'a'.repeat(32), opportunityId: 'write_opp_' + 'b'.repeat(32),
};
const lineageHandle = 'f281_lineage_' + 'x'.repeat(43);
const receiptRef = 'f281_receipt_' + 'y'.repeat(43);
const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, candidateId);
const episode = {
  subjectRef: lineageHandle, sourceRef: receiptRef, ownerUserId: owner, interactionKind: 'person_memory_capture',
  decision: 'rejected', producerCatId: 'cat', decidedAt: 150,
};
const binding = {
  version: 1, ownerUserId: owner, rootCandidateId: candidateId, currentCandidateId: candidateId,
  opaqueLineageHandle: lineageHandle, latestDecisionReceiptHandle: receiptRef,
  currentOpaqueProposalHandle: 'f281_proposal_' + 'p'.repeat(43), currentOpaqueSupersessionHandle: 'f281_supersession_' + 's'.repeat(43),
};

async function fixture(t: TestContext, disposition: 'private' | 'host') {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let tail = Promise.resolve();
  const write = <T>(work: () => T | Promise<T>) => {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  const storage = createPrivatePeopleStore(db, write);
  const opportunities = createPrivateWriteOpportunities(db, write);
  let privateOwnerAccess = true;
  let active = true;
  let caller: Awaited<ReturnType<MemoryHostPorts['memorySource']['caller']>> = {
    userId: owner, viewer: { type: 'user' }, threadId: 'thread', invocationId: 'http',
  };
  const source = {
    async caller() { return { ...caller, privateOwnerAccess }; },
    async assertCurrent() { if (!active) throw new Error('disabled'); },
  };
  const access = storage.forOwner(owner, source.assertCurrent);
  const originalEvidence = new Map([[sourceRef.messageId, 'Original conversation remains in the Host']]);
  const privateReceipt = deferredPersonMemoryReceiptSchema.parse({
    receiptId: deferredId, ownerUserId: owner, requesterCatId: 'cat', invocationId: 'capture',
    originMessageRef: sourceRef, subject: 'Shared alias', normalizedSubject: 'shared alias',
    registryBinding: { kind: 'registered_person', ref: personId },
    sourceCoordinates: [{ kind: 'message', sourceRef, resolvedDigest: 'c'.repeat(64) }],
    sourceBundleDigest: 'd'.repeat(64), dedupeHash: 'e'.repeat(64), state: 'deferred', retention: 'owner_controlled_no_ttl',
    createdAt: 100, updatedAt: 100,
  });
  const staged = await storage.deferred.stage(privateReceipt);
  assert.ok('outcome' in staged && staged.outcome === 'created');
  const values: Array<[PrivatePeopleKey, unknown]> = [
    [{ family: 'person', id: personId }, person],
    [{ family: 'person', id: 'person_unrelated' }, { ...person, personId: 'person_unrelated', workspaceEntityLink: undefined }],
    [{ family: 'claim', id: claimId }, claim],
    [{ family: 'relationship', id: relationshipId }, relationship],
    [{ family: 'event', id: eventId }, event],
    [{ family: 'decision', id: candidateId, part: 'decision' }, { audit: true }],
    [{ family: 'undo', id: candidateId, part: 'undo' }, { audit: true }],
    [{ family: 'redaction', id: 'old-redaction' }, { kind: 'claim', id: claimId }],
    [{ family: 'ownerActionReceipt', id: 'old-owner-action' }, { itemId: eventId }],
    [{ family: 'suppression', id: candidateId }, {
      tokenId: 'person_suppression_fixture', ownerUserId: owner, candidateId, createdAt: 150, subjectRefs: ['shared alias'],
    }],
    [{ family: 'candidate', id: candidateId }, {
      candidateId, ownerUserId: owner, requesterCatId: 'cat', state: 'rejected', publication: { state: 'legacy_unanchored' },
      sourceMessageRef: sourceRef, claimDrafts: [], remainingDraftIds: [], createdAt: 100,
      targetPersonId: personId, deferredReceiptId: deferredId, writeOpportunityLineage: lineage,
      dispositionLineageBindingKey: bindingKey, humanDispositionLedgerEntry: { episode },
    }],
    [{ family: 'dispositionBinding', id: candidateId }, disposition === 'private'
      ? { ...binding, purgeScope: 'exact_proposal' } : { ...binding, closurePersonId: personId }],
    [{ family: 'dispositionLocator', id: lineageHandle }, { rootCandidateId: candidateId, purgeScope: 'exact_proposal', bindingKey }],
    [{ family: 'dispositionDecisionLocator', id: receiptRef }, {
      bindingKey, rootCandidateId: candidateId, purgeScope: 'exact_proposal', candidateKey: PersonMemoryKeys.candidate(owner, candidateId),
    }],
  ];
  if (disposition === 'private') {
    values.push([{ family: 'dispositionReceipt', id: receiptRef }, {
      sourceRef: receiptRef, subjectRef: lineageHandle, interactionKind: episode.interactionKind, decidedAt: episode.decidedAt,
    }]);
  }
  for (const [key, value] of values) access.writeValue(key, JSON.stringify(value));
  access.writeValue({ family: 'candidateOwner', id: candidateId }, owner);
  access.writeValue({ family: 'candidatePerson', id: candidateId }, personId);
  access.writeValue({ family: 'workspaceEntityPerson', id: 'entity-fixture' }, personId);
  access.writeValue({ family: 'currentClaim', id: personId, part: 'team' }, claimId);
  access.addMember({ family: 'personClaims', id: personId }, claimId, 100);
  access.addMember({ family: 'personRelationships', id: personId }, relationshipId, 100);
  access.addMember({ family: 'personEvents', id: personId }, eventId, 100);
  access.addMember({ family: 'relationshipEvents', id: relationshipId }, eventId, 100);
  access.addMember({ family: 'personCandidates', id: personId }, candidateId, null);
  access.addMember({ family: 'settled' }, candidateId, 150);
  access.addMember({ family: 'settled' }, 'person_candidate_unrelated', 155);
  access.addMember({ family: 'alias', id: 'shared alias' }, personId, null);
  access.addMember({ family: 'alias', id: 'shared alias' }, 'person_unrelated', null);
  access.addMember({ family: 'suppressionSubject', id: 'shared alias' }, candidateId, null);
  access.addMember({ family: 'suppressionSubject', id: 'shared alias' }, 'person_candidate_unrelated', null);
  for (const [key] of values.filter(([key]) => !('id' in key && key.id === 'person_unrelated'))) {
    access.addMember({ family: 'personArtifacts', id: personId }, encodePeopleStorageCoordinate(key), null);
  }
  db.prepare('INSERT INTO people_deferred_reentry VALUES (?, ?, ?, ?)').run(owner, 'reentry-message', deferredId, '{}');
  db.prepare('INSERT INTO write_opportunity_delivered VALUES (?, ?, ?, ?)').run(owner, lineage.opportunityId, 'turn', JSON.stringify(lineage));
  db.prepare('INSERT INTO write_opportunity_terminal_facts VALUES (?, ?, 1, ?, ?)').run(owner, lineage.dedupeLineage, 'propose', 100);
  db.prepare('INSERT INTO write_opportunity_proposal_reservations VALUES (?, ?, ?, ?)').run(owner, lineage.opportunityId, candidateId, 200);
  const cleared: Array<[string, string]> = [];
  const run = createPrivatePeoplePersonForget(storage, opportunities, source, owner,
    (userId, target) => cleared.push([userId, target]));
  return {
    db, access, run, storage, originalEvidence, cleared, redact: createPrivatePeopleCallbackRedaction(storage, opportunities, source),
    useCallback: () => { caller = { ...callbackActor, viewer: { type: 'cat', catId: callbackActor.catId } }; },
    revoke: () => { active = false; },
    disableOwner: () => { privateOwnerAccess = false; },
  };
}

test('browser forget atomically purges an exact private person closure and replays a content-free receipt', async (t) => {
  const f = await fixture(t, 'private');
  assert.deepEqual(await f.run(command, { ...actor, browserAuthority: 'session' }), { outcome: 'not_available' });
  const stale = { ...command, input: { ...command.input, expectedPersonRevision: 'sha256:' + 'a'.repeat(64) } };
  assert.deepEqual(await f.run(stale, actor), { outcome: 'stale_revision' });
  const [first, second] = await Promise.all([f.run(command, actor), f.run(command, actor)]);
  assert.equal(peoplePersonForgetResultSchema.parse(first).outcome, 'purged');
  assert.ok('receipt' in first);
  assert.equal(first.receipt.purgedSurfaceCounts.candidates, 1);
  assert.equal(first.receipt.purgedSurfaceCounts.deferredReceipts, 1);
  assert.deepEqual(second, { outcome: 'replayed', receipt: first.receipt });
  assert.deepEqual(await f.run(stale, actor), { outcome: 'idempotency_conflict' });
  assert.equal(f.access.get({ family: 'person', id: personId }), null);
  assert.equal(f.access.get({ family: 'candidateOwner', id: candidateId }), null);
  assert.equal(f.access.get({ family: 'dispositionReceipt', id: receiptRef }), null);
  assert.deepEqual(f.access.ordered({ family: 'alias', id: 'shared alias' }).map(({ member }) => member), ['person_unrelated']);
  assert.deepEqual(f.access.ordered({ family: 'suppressionSubject', id: 'shared alias' }).map(({ member }) => member), ['person_candidate_unrelated']);
  assert.deepEqual(f.access.ordered({ family: 'settled' }).map(({ member }) => member), ['person_candidate_unrelated']);
  assert.notEqual(f.access.get({ family: 'person', id: 'person_unrelated' }), null);
  for (const table of ['people_deferred_receipt', 'people_deferred_reentry', 'write_opportunity_delivered',
    'write_opportunity_terminal_facts', 'write_opportunity_proposal_reservations']) {
    assert.equal(f.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), 0, table);
  }
  assert.equal(f.originalEvidence.get(sourceRef.messageId), 'Original conversation remains in the Host');
});

test('external F281 state, unavailable authorization and a failed receipt leave all private rows intact', async (t) => {
  const legacy = await fixture(t, 'host');
  assert.deepEqual(await legacy.run(command, actor), { outcome: 'mutation_unavailable' });
  assert.notEqual(legacy.access.get({ family: 'person', id: personId }), null);
  assert.equal(legacy.access.get({ family: 'forgetReceipt', id: requestId }), null);
  legacy.revoke();
  await assert.rejects(legacy.run(command, actor), /disabled/);
  legacy.disableOwner();
  assert.deepEqual(await legacy.run(command, actor), { outcome: 'not_available' });

  const callbackLegacy = await fixture(t, 'host');
  callbackLegacy.useCallback();
  assert.deepEqual(await callbackLegacy.run(callbackForget, callbackActor), { outcome: 'mutation_unavailable' });
  assert.equal(callbackLegacy.access.get({ family: 'forgetReceipt', id: requestId }), null);
  assert.notEqual(callbackLegacy.storage.deferred.get(owner, deferredId), null);
  assert.deepEqual(callbackLegacy.cleared, []);

  const f = await fixture(t, 'private');
  f.db.exec(`
    CREATE TRIGGER fail_person_forget BEFORE INSERT ON people_private_value
    WHEN json_extract(NEW.coordinate, '$[0]') = 'forgetReceipt'
    BEGIN SELECT RAISE(ABORT, 'receipt write interrupted'); END
  `);
  await assert.rejects(f.run(command, actor), /receipt write interrupted/);
  assert.notEqual(f.access.get({ family: 'person', id: personId }), null);
  assert.notEqual(f.access.get({ family: 'dispositionReceipt', id: receiptRef }), null);
  assert.notEqual(f.storage.deferred.get(owner, deferredId), null);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM write_opportunity_terminal_facts').pluck().get(), 1);
  assert.equal(f.access.get({ family: 'forgetReceipt', id: requestId }), null);
});

test('callback forget purges an indexed residual closure, records absence and replays verified historical receipts', async (t) => {
  const f = await fixture(t, 'private');
  f.useCallback();
  assert.deepEqual(await f.run(callbackForget, { ...callbackActor, producerKind: 'agent-key' }), { outcome: 'not_available' });
  assert.deepEqual(await f.run(callbackForget, { ...callbackActor, userId: 'other-owner' }), { outcome: 'not_available' });
  assert.deepEqual(await f.run(callbackForget, { ...callbackActor, invocationId: 'forged' }), { outcome: 'not_available' });
  const deferred = f.storage.deferred.get(owner, deferredId)!;
  f.db.prepare('UPDATE people_deferred_receipt SET raw=?, binding_kind=?, binding_ref=? WHERE owner=? AND receipt_id=?')
    .run(JSON.stringify({ ...deferred, registryBinding: { kind: 'registered_entity', ref: 'entity-fixture' } }),
      'registered_entity', 'entity-fixture', owner, deferredId);
  f.access.removeValue({ family: 'person', id: personId });
  const result = peoplePersonForgetResultSchema.parse(await f.run(callbackForget, callbackActor));
  assert.ok('receipt' in result && result.receipt.verdict === 'purged');
  assert.deepEqual(f.cleared, [[owner, personId]]);
  assert.equal(result.receipt.purgedSurfaceCounts.deferredReceipts, 1);
  assert.equal(f.access.get({ family: 'claim', id: claimId }), null);
  assert.equal(f.access.get({ family: 'dispositionReceipt', id: receiptRef }), null);
  assert.deepEqual(await f.run(callbackForget, callbackActor), { outcome: 'replayed', receipt: result.receipt });
  assert.deepEqual(await f.run({ ...callbackForget, input: { ...callbackForget.input, personId: 'person_unrelated' } }, callbackActor),
    { outcome: 'idempotency_conflict' });
  const absent = { ...callbackForget, input: { ...callbackForget.input, requestId: 'person_forget_' + 'b'.repeat(40) } };
  const resultAbsent = peoplePersonForgetResultSchema.parse(await f.run(absent, callbackActor));
  assert.ok('receipt' in resultAbsent && resultAbsent.receipt.verdict === 'already_absent');
  assert.deepEqual(resultAbsent.receipt.purgedSurfaceCounts, {});
  assert.deepEqual(await f.run(absent, callbackActor), { outcome: 'replayed', receipt: resultAbsent.receipt });
  const legacyId = 'person_forget_' + 'c'.repeat(40);
  const legacy = { ...result.receipt, completedAt: 100, requestId: legacyId };
  f.access.writeValue({ family: 'forgetReceipt', id: legacyId }, JSON.stringify(legacy));
  assert.deepEqual(await f.run({ ...callbackForget, input: { ...callbackForget.input, requestId: legacyId } }, callbackActor),
    { outcome: 'replayed', receipt: legacy });
});

test('callback redaction clears exact private pointers and invalidates only the associated candidate lineage', async (t) => {
  const f = await fixture(t, 'private');
  f.useCallback();
  const input = { personId, requestId: 'callback-redact', item: { kind: 'claim', id: claimId } };
  const redact = { operation: 'people.redact', input };
  f.access.writeValue({ family: 'currentClaim', id: personId, part: 'previous-predicate' }, claimId);
  assert.deepEqual(await f.redact(redact, { ...callbackActor, threadId: 'forged' }), { outcome: 'not_available' });
  assert.deepEqual(await f.redact(redact, callbackActor), { outcome: 'applied', item: input.item });
  assert.deepEqual(await f.redact(redact, callbackActor), { outcome: 'replayed', item: input.item });
  assert.deepEqual(await f.redact({ ...redact, input: { ...input, item: { kind: 'event', id: eventId } } }, callbackActor),
    { outcome: 'conflict' });
  const redacted = personClaimVersionSchema.parse(JSON.parse(f.access.get({ family: 'claim', id: claimId })!));
  assert.equal(redacted.status, 'redacted');
  assert.deepEqual(redacted.payload, { kind: 'redacted' });
  assert.deepEqual(redacted.sourceRefs, []);
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'team' }), null);
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'previous-predicate' }), null);
  assert.equal(f.db.prepare("SELECT value FROM write_opportunity_terminal_facts WHERE generation=0").pluck().get(), 'source_forgotten');
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM write_opportunity_delivered').pluck().get(), 0);
  assert.notEqual(f.access.get({ family: 'dispositionReceipt', id: receiptRef }), null);
  assert.notEqual(f.storage.deferred.get(owner, deferredId), null);
  assert.equal(f.originalEvidence.get(sourceRef.messageId), 'Original conversation remains in the Host');
  const eventInput = { personId, requestId: 'callback-event-redact', item: { kind: 'event', id: eventId } };
  assert.deepEqual(await f.redact({ operation: 'people.redact', input: eventInput }, callbackActor),
    { outcome: 'applied', item: eventInput.item });
  const redactedEvent = interactionEventSchema.parse(JSON.parse(f.access.get({ family: 'event', id: eventId })!));
  assert.equal(redactedEvent.headline, '[redacted]');
  assert.deepEqual(redactedEvent.sourceRefs, []);
});

test('callback redaction rolls back the claim and lineage if its receipt write fails', async (t) => {
  const f = await fixture(t, 'private');
  f.useCallback();
  f.db.exec(`
    CREATE TRIGGER fail_callback_redaction BEFORE INSERT ON people_private_value
    WHEN json_extract(NEW.coordinate, '$[0]') = 'redaction'
    BEGIN SELECT RAISE(ABORT, 'redaction receipt interrupted'); END
  `);
  const input = { personId, requestId: 'callback-redact', item: { kind: 'claim', id: claimId } };
  await assert.rejects(f.redact({ operation: 'people.redact', input }, callbackActor), /redaction receipt interrupted/);
  assert.deepEqual(JSON.parse(f.access.get({ family: 'claim', id: claimId })!), claim);
  assert.equal(f.access.get({ family: 'currentClaim', id: personId, part: 'team' }), claimId);
  assert.equal(f.db.prepare("SELECT COUNT(*) FROM write_opportunity_terminal_facts WHERE generation=0").pluck().get(), 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM write_opportunity_delivered').pluck().get(), 1);
});
