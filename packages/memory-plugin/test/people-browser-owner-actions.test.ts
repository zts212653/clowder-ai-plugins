import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type BrowserOwnerActionCommand,
  type MemoryPeopleBrowserOwnerActionStore,
  type PeopleBrowserOwnerActionCommit,
  type PeopleBrowserOwnerActionReceipt,
  type PeopleBrowserOwnerActionTarget,
  interactionEventSchema,
  ownerMemoryActionEvidenceSchema,
  personClaimVersionSchema,
  personRelationshipSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { createPeopleBrowserOwnerAction } from '../src/operations/people-browser-owner-actions.js';
import {
  ownerMemoryDigest,
  personClaimOwnerRevision,
  personInteractionOwnerRevision,
} from '../src/people/person-memory-owner-revision.js';

const ownerUserId = 'browser-owner';
const at = 1_700_000_000_100;
const ref = { kind: 'message', threadId: 'source-thread', messageId: 'source-message' } as const;
const materializedBy = {
  kind: 'anchored_correction',
  sourceMessageRef: ref,
  existingTruthRef: 'person_claim_previous',
  authorizedAt: at - 200,
} as const;
const claim = personClaimVersionSchema.parse({
  ownerUserId,
  personId: 'person_fixture',
  claimId: 'person_claim_fixture',
  payload: { kind: 'reported_fact', predicate: 'prefers', assertedBy: 'owner', value: 'quiet' },
  status: 'current',
  validFrom: at - 300,
  recordedAt: at - 200,
  sourceRefs: [ref],
  materializedBy,
});
const event = interactionEventSchema.parse({
  ownerUserId,
  eventId: 'person_event_fixture',
  relationshipId: 'relationship_fixture',
  eventKind: 'conversation',
  headline: 'Initial notes',
  recordedAt: at - 200,
  sourceRefs: [ref],
  materializedBy: { ...materializedBy, existingTruthRef: 'person_event_previous' },
  status: 'active',
});
const relationship = personRelationshipSchema.parse({
  ownerUserId,
  personId: claim.personId,
  relationshipId: event.relationshipId,
  status: 'current',
  createdAt: at - 300,
  materializedBy,
  sourceRefs: [ref],
  transitions: [{ status: 'current', recordedAt: at - 300, sourceRefs: [ref], materializedBy }],
});
const claimTarget = { kind: 'claim', raw: JSON.stringify(claim, null, 2) } as const;
const eventTarget = {
  kind: 'event',
  raw: JSON.stringify(event, null, 2),
  relationshipRaw: JSON.stringify(relationship),
} as const;
const requestId = 'browser-owner-action-abcd-0123456789';
const correct = {
  action: 'correct_claim',
  personId: claim.personId,
  requestId,
  claimId: claim.claimId,
  expectedRevision: personClaimOwnerRevision(claim),
  payload: { kind: 'reported_fact', predicate: 'prefers', assertedBy: 'owner', value: 'balanced' },
} satisfies BrowserOwnerActionCommand;
const retire = {
  action: 'retire_claim',
  personId: claim.personId,
  requestId,
  claimId: claim.claimId,
  expectedRevision: personClaimOwnerRevision(claim),
} satisfies BrowserOwnerActionCommand;
const amend = {
  action: 'amend_event',
  personId: claim.personId,
  requestId,
  eventId: event.eventId,
  expectedRevision: personInteractionOwnerRevision(event),
  payload: { eventKind: 'meeting', headline: 'Corrected notes', importanceOrTopic: 'Fixture', uncertaintyNotes: [] },
} satisfies BrowserOwnerActionCommand;

function harness(target: PeopleBrowserOwnerActionTarget = claimTarget) {
  const trace: string[] = [];
  const changes: PeopleBrowserOwnerActionCommit[] = [];
  let prior: PeopleBrowserOwnerActionReceipt | undefined;
  const controls = {
    actor: ownerUserId,
    privateOwner: true,
    viewer: 'user' as 'user' | 'cat',
    live: true,
    revoked: false,
  };
  const native: MemoryPeopleBrowserOwnerActionStore = {
    async readBrowserOwnerActionReplay({ requestDigest }) {
      trace.push('replay');
      return prior
        ? prior.requestDigest === requestDigest
          ? { outcome: 'replayed', receipt: prior }
          : { outcome: 'idempotency_conflict' }
        : { outcome: 'none' };
    },
    async readBrowserOwnerActionTarget() {
      trace.push('target');
      return target;
    },
    async issueBrowserOwnerActionEvidence({ scope, requestDigest, sourceState }) {
      trace.push('evidence');
      const command = scope.input;
      const unsigned = {
        kind: 'owner_memory_action',
        actionId: 'owner_action_' + 'a'.repeat(40),
        action: command.action,
        ownerUserId,
        sessionBindingDigest: ownerMemoryDigest('session-fixture', 'session'),
        csrfVerificationDigest: ownerMemoryDigest('csrf-fixture', 'csrf'),
        target: {
          personId: command.personId,
          itemKind: command.action === 'amend_event' ? 'event' : 'claim',
          itemId: command.action === 'amend_event' ? command.eventId : command.claimId,
          expectedRevision: command.expectedRevision,
        },
        requestId: command.requestId,
        requestDigest,
        statementDigest: ownerMemoryDigest(
          'f276-owner-action-statement-v1',
          command.action === 'retire_claim' ? { intent: command.action } : command.payload,
        ),
        sourceState,
        issuedAt: at,
      };
      return ownerMemoryActionEvidenceSchema.parse({
        ...unsigned,
        evidenceDigest: ownerMemoryDigest('f276-owner-action-evidence-v1', unsigned),
      });
    },
    async commitBrowserOwnerAction(change) {
      trace.push('commit');
      changes.push(change);
      prior = change.receipt;
      return { outcome: 'applied', receipt: change.receipt };
    },
  };
  const run = createPeopleBrowserOwnerAction(
    {
      async caller() {
        return {
          userId: controls.actor,
          viewer: { type: controls.viewer, catId: 'test-cat' },
          privateOwnerAccess: controls.privateOwner,
          threadId: ref.threadId,
          invocationId: 'browser-invocation',
        };
      },
      async assertCurrent() {
        if (controls.revoked) throw new Error('browser scope revoked');
      },
    },
    native,
    ownerUserId,
    {
      async readOwnerMessage({ threadId, messageId }) {
        trace.push('source');
        assert.equal(threadId, ref.threadId);
        assert.equal(messageId, ref.messageId);
        return controls.live
          ? {
              status: 'ready',
              threadId,
              messageId,
              title: 'Fixture',
              occurredAt: at - 300,
              content: 'Owned content',
              quoteComments: [],
            }
          : { status: 'unavailable', reason: 'message_deleted' };
      },
    },
  );
  return {
    run: (input: BrowserOwnerActionCommand) => run({ operation: 'people.owner.action', input }),
    trace,
    changes,
    controls,
    native,
    clearTarget() {
      target = null;
    },
  };
}

test('browser claim correction preserves the typed owner evidence and raw target CAS', async () => {
  const f = harness();
  const result = await f.run(correct);
  const change = f.changes[0]!;
  assert.equal(change.target.kind, 'claim');
  if (change.target.kind !== 'claim') throw new Error('Expected claim change');
  const target = change.target;
  assert.equal(target.expectedRaw, claimTarget.raw);
  assert.deepEqual(target.superseded, { ...claim, status: 'superseded', validTo: at });
  assert.deepEqual(target.successor.payload, correct.payload);
  assert.equal(target.successor.supersedesClaimId, claim.claimId);
  assert.equal(target.successor.status, 'current');
  assert.equal(target.successor.recordedAt, at);
  assert.deepEqual(target.successor.sourceRefs, []);
  assert.equal(target.successor.materializedBy.kind, 'owner_memory_action');
  assert.match(change.receipt.itemId, /^person_claim_owner_action_[a-f0-9]{40}$/);
  assert.deepEqual(result, {
    action: correct.action,
    outcome: 'applied',
    itemId: target.successor.claimId,
    revision: personClaimOwnerRevision(target.successor),
  });
  assert.deepEqual(f.trace, ['replay', 'target', 'source', 'evidence', 'commit']);
});

test('a retired claim can be corrected without rewriting its retired historical record', async () => {
  const retired = { ...claim, status: 'retired' as const, validTo: at - 20 };
  const f = harness({ kind: 'claim', raw: JSON.stringify(retired) });
  await f.run({ ...correct, expectedRevision: personClaimOwnerRevision(retired) });
  const committed = f.changes[0]!.target;
  assert.ok(committed.kind === 'claim');
  assert.equal(committed.superseded, null);
  assert.equal(committed.successor.status, 'current');
  assert.equal(committed.successor.supersedesClaimId, retired.claimId);
});

test('missing source supports erasure-only retirement and blocks new content', async () => {
  const f = harness();
  f.controls.live = false;
  assert.deepEqual(await f.run(correct), { error: 'source_unavailable' });
  assert.equal(f.changes.length, 0);
  const result = await f.run(retire);
  assert.ok('outcome' in result && result.outcome === 'applied');
  const committed = f.changes[0]!.target;
  assert.ok(committed.kind === 'claim');
  assert.equal(committed.successor.status, 'retired');
  assert.equal(committed.successor.validTo, at);
  assert.deepEqual(committed.successor.payload, claim.payload);
  const evidence = committed.successor.materializedBy;
  assert.ok(evidence.kind === 'owner_memory_action');
  assert.equal(evidence.sourceState, 'unavailable_erasure_only');

  const deletedEvent = harness(eventTarget);
  deletedEvent.controls.live = false;
  assert.deepEqual(await deletedEvent.run(amend), { error: 'source_unavailable' });
  assert.equal(deletedEvent.changes.length, 0);
});

test('event amendment pins the visible relationship and old event bytes', async () => {
  const f = harness(eventTarget);
  const result = await f.run(amend);
  assert.ok('outcome' in result && result.outcome === 'applied');
  const { target } = f.changes[0]!;
  assert.ok(target.kind === 'event');
  assert.equal(target.expectedRaw, eventTarget.raw);
  assert.equal(target.expectedRelationshipRaw, eventTarget.relationshipRaw);
  assert.deepEqual(target.superseded, { ...event, status: 'superseded' });
  assert.equal(target.successor.relationshipId, event.relationshipId);
  assert.equal(target.successor.amendsEventId, event.eventId);
  assert.match(target.successor.eventId, /^person_event_owner_action_[a-f0-9]{40}$/);
  assert.equal(target.successor.headline, amend.payload.headline);
});

test('replay and changed-body conflicts precede stale targets and source reads', async () => {
  const f = harness();
  const applied = await f.run(correct);
  f.clearTarget();
  f.controls.live = false;
  f.trace.length = 0;
  assert.deepEqual(await f.run(correct), { ...applied, outcome: 'replayed' });
  assert.deepEqual(await f.run({ ...correct, payload: { ...correct.payload, value: 'different' } }), {
    error: 'idempotency_conflict',
  });
  assert.deepEqual(f.trace, ['replay', 'replay']);
  assert.equal(f.changes.length, 1);
});

test('owner grant, expected revision, and live activation fence run before any write', async () => {
  const f = harness();
  f.controls.viewer = 'cat';
  assert.deepEqual(await f.run(correct), { error: 'not_available' });
  f.controls.viewer = 'user';
  f.controls.actor = 'foreign-owner';
  assert.deepEqual(await f.run(correct), { error: 'not_available' });
  f.controls.actor = ownerUserId;
  f.controls.privateOwner = false;
  assert.deepEqual(await f.run(correct), { error: 'not_available' });
  assert.deepEqual(f.trace, []);

  f.controls.privateOwner = true;
  assert.deepEqual(await f.run({ ...correct, expectedRevision: 'sha256:' + 'f'.repeat(64) }), {
    error: 'stale_revision',
  });
  assert.deepEqual(f.trace, ['replay', 'target']);
  const certify = f.native.issueBrowserOwnerActionEvidence.bind(f.native);
  f.native.issueBrowserOwnerActionEvidence = async (request) => {
    const evidence = await certify(request);
    f.controls.revoked = true;
    return evidence;
  };
  await assert.rejects(f.run(correct), /browser scope revoked/);
  assert.equal(f.changes.length, 0);
});
