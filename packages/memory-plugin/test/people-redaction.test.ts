import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type MemoryPeopleRedactionStore,
  type PeopleRedactionCommit,
  interactionEventSchema,
  peopleRedactionCommitSchema,
  personClaimVersionSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleRedaction } from '../src/operations/people-owner-action.js';
import { personClaimOwnerRevision, personInteractionOwnerRevision } from '../src/people/person-memory-owner-revision.js';

const personId = 'person_fixture';
const claimId = 'person_claim_fixture';
const eventId = 'person_event_fixture';
const relationshipId = 'relationship_fixture';
const ownerUserId = 'fixture-owner';
const source = { kind: 'message', threadId: 'fixture-thread', messageId: 'original' };
const materializedBy = { kind: 'anchored_correction', sourceMessageRef: source, existingTruthRef: claimId, authorizedAt: 100 };
const claim = personClaimVersionSchema.parse({
  personId, ownerUserId, claimId, materializedBy, recordedAt: 100, status: 'current',
  payload: { kind: 'reported_fact', predicate: 'organization_unit', value: 'private detail', assertedBy: 'owner' },
  sourceRefs: [source],
});
const event = interactionEventSchema.parse({
  eventId, ownerUserId, relationshipId, materializedBy, recordedAt: 100, status: 'active',
  eventKind: 'meeting', headline: 'private headline', importanceOrTopic: 'private topic', uncertaintyNotes: ['private note'],
  sourceRefs: [source],
});
const relationship = {
  personId, ownerUserId, relationshipId, materializedBy, createdAt: 100, status: 'current', sourceRefs: [source],
  transitions: [{ status: 'current', recordedAt: 100, materializedBy, sourceRefs: [source] }],
};

function fixture(viewer: 'user' | 'cat' = 'user') {
  const records = new Map<string, string>([
    [claimId, JSON.stringify(claim)],
    [eventId, JSON.stringify(event)],
    [relationshipId, JSON.stringify(relationship, null, 2)],
  ]);
  const commits: PeopleRedactionCommit[] = [];
  let admitted = true;
  const store: MemoryPeopleRedactionStore = {
    async admitOwnerRedaction() { return admitted ? { at: 200 } : null; },
    async readOwnerRedactionValue({ id }) {
      assert.equal(admitted, true);
      return records.get(id) ?? null;
    },
    async commitOwnerRedaction(request) {
      const commit = peopleRedactionCommitSchema.parse(request);
      commits.push(commit);
      const { item, requestId } = commit.scope.input;
      const receipt = JSON.stringify(item);
      records.set(item.id, JSON.stringify(commit.target.redacted));
      records.set(requestId, receipt);
      return 'APPLIED:' + receipt;
    },
  };
  const run = (value: unknown) => dispatchPeopleRedaction({
    async caller() {
      return {
        viewer: viewer === 'user' ? { type: 'user' } : { type: 'cat', catId: 'fixture-cat' },
        userId: ownerUserId, threadId: 'fixture-thread', invocationId: 'fixture-call',
      };
    },
    async assertCurrent() {},
  }, store, value);
  return { run, commits, deny() { admitted = false; } };
}

const ownerRequestId = 'fixture_owner_redaction_request_123456';
const reference = { kind: 'claim', id: claimId };

test('owner redaction enforces revision and confirmation, then replays before comparing the redacted revision', async () => {
  const f = fixture();
  const browser = {
    operation: 'people.owner.action',
    input: {
      action: 'redact_item', personId, item: reference, requestId: ownerRequestId,
      expectedRevision: personClaimOwnerRevision(claim), confirmed: true,
    },
  };
  assert.deepEqual(await f.run({
    ...browser, input: { ...browser.input, expectedRevision: 'sha256:' + 'a'.repeat(64) },
  }), { error: 'stale_revision' });
  await assert.rejects(f.run({ ...browser, input: { ...browser.input, confirmed: false } }));
  assert.equal(f.commits.length, 0);
  assert.deepEqual(await f.run(browser), { action: 'redact_item', outcome: 'applied', item: reference });
  assert.deepEqual(await f.run(browser), { action: 'redact_item', outcome: 'replayed', item: reference });
  const { target } = f.commits[0];
  assert.equal(f.commits.length, 1);
  assert.equal(target.kind, 'claim');
  if (target.kind !== 'claim') assert.fail('unexpected target kind');
  assert.equal(target.expectedRaw, JSON.stringify(claim));
  assert.equal(target.predicate, 'organization_unit');
  assert.deepEqual(target.redacted.payload, { kind: 'redacted' });
  assert.deepEqual(target.redacted.sourceRefs, []);
  assert.equal(target.redacted.validTo, 200);
  assert.equal(JSON.stringify(target.redacted).includes('private detail'), false);
  assert.deepEqual(await f.run({
    ...browser,
    input: { ...browser.input, item: { kind: 'event', id: eventId }, expectedRevision: personInteractionOwnerRevision(event) },
  }), { error: 'conflict' });
});

test('callback event redaction uses exact relationship CAS and erases private event fields', async () => {
  const f = fixture('cat');
  const item = { kind: 'event', id: eventId };
  const callback = { operation: 'people.redact', input: { personId, item, requestId: 'legacy_request' } };
  assert.deepEqual(await f.run(callback), { outcome: 'applied', item });
  const { target } = f.commits[0];
  if (target.kind !== 'event') assert.fail('unexpected target kind');
  assert.equal(target.expectedRaw, JSON.stringify(event));
  assert.equal(target.expectedRelationshipRaw, JSON.stringify(relationship, null, 2));
  assert.equal(target.redacted.headline, '[redacted]');
  assert.equal(JSON.stringify(target.redacted).includes('private'), false);
  assert.deepEqual(target.redacted.sourceRefs, []);
  assert.deepEqual(await f.run(callback), { outcome: 'replayed', item });
  assert.equal(f.commits.length, 1);
});

test('redaction denied at the authenticated boundary performs no read or commit', async () => {
  const f = fixture('cat');
  f.deny();
  assert.deepEqual(await f.run({
    operation: 'people.redact', input: { personId, item: reference, requestId: 'denied_request' },
  }), { outcome: 'not_available' });
  assert.equal(f.commits.length, 0);
});
