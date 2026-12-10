import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { peopleOutputSchemas, peopleOwnerActionInputSchema, peopleRecallDisplayResultSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { PluginMessage } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { openWorkerPeopleProposals } from '../dist/operations/people-owned-proposals.js';
import { memorySqliteBinding } from '../dist/sqlite-binding-path.js';

test('F276 owner list, detail, sources and usage read imported private state with current thread visibility', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'f276-private-owner-'));
  const evidence = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  const owner = 'fixture-owner', personId = 'person_fixture', claimId = 'person_claim_fixture';
  const outsider = 'other-owner', threadId = 'thread-source', messageId = 'message-source';
  const relationshipId = 'relationship_fixture', eventId = 'person_event_fixture';
  const secondMessageId = 'other-source', secondPersonId = 'person_other';
  const secondRelationshipId = 'relationship_other';
  const secondRef = { kind: 'message', threadId, messageId: secondMessageId };
  const sourceRef = { kind: 'message', threadId, messageId };
  const approval = { kind: 'card_approval', candidateId: 'person_candidate_fixture', draftId: 'person_draft_fixture', authorizedAt: 100 };
  const person = { ownerUserId: owner, personId, displayName: 'Atlas', privateAliases: ['Atlas'],
    createdAt: 100, status: 'active', materializedBy: approval, sourceRefs: [sourceRef] };
  const claim = { ownerUserId: owner, personId, claimId, status: 'current', recordedAt: 150,
    payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' },
    materializedBy: approval, sourceRefs: [sourceRef] };
  const relationship = { relationshipId, ownerUserId: owner, personId, status: 'current', createdAt: 100,
    materializedBy: approval, sourceRefs: [sourceRef],
    transitions: [{ status: 'current', recordedAt: 100, materializedBy: approval, sourceRefs: [sourceRef] }],
  };
  const event = { eventId, relationshipId, ownerUserId: owner, status: 'active', recordedAt: 150,
    eventKind: 'meeting', headline: 'Original event', materializedBy: approval, sourceRefs: [sourceRef] };
  let message: PluginMessage = {
    id: messageId, threadId, userId: owner, catId: null, from: { kind: 'user', userId: owner },
    content: 'Private original source body', mentions: [], timestamp: 100, sourceRevision: 'fixture-source-revision',
  };
  let userId = owner;
  let visible = true;
  let current = true;
  let sourceTruth: 'available' | 'missing' | 'forbidden' = 'available';
  const source = {
    async assertCurrent() { if (!current) throw new Error('disabled'); },
    async caller() { return { userId, viewer: { type: 'user' as const }, privateOwnerAccess: true, threadId, invocationId: 'browser' }; },
    async canReadThread(id: string) { return visible && id === threadId; },
    async messageAvailability(id: string, selected: string) {
      return id === threadId && ((userId === owner && selected === messageId) || (userId === outsider && selected === secondMessageId))
        ? sourceTruth : 'forbidden';
    },
    async readMessage(id: string, selected: string) {
      if (!visible || id !== threadId) return null;
      const isFirst = userId === owner && selected === messageId && message.deliveryStatus !== 'queued';
      const isSecond = userId === outsider && selected === secondMessageId;
      if (!isFirst && !isSecond) return null;
      return {
        threadId, messageId: selected, author: { kind: 'user' as const, userId },
        timestamp: 100, content: 'Authorized synthetic source',
        sourceRevision: 'fixture-source-revision', contentRevision: 'fixture-body-revision',
      };
    },
  };
  evidence.exec(await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  evidence.exec("INSERT INTO schema_version VALUES (82, '2026-11-23')");
  const people = await openWorkerPeopleProposals(directory, evidence, {
    messaging: {
      async get(id) { return id === messageId ? message : null; },
      async send() { throw new Error('Owner reads do not publish'); },
    },
    threads: {
      async get(id) {
        return id === threadId ? {
          id, title: ' Source Title ', deepLinkUrl: '/thread-source', createdAt: 0, lastActiveAt: 100, preferredCats: [], featureRefs: [],
        } : null;
      },
    },
  });
  t.after(async () => {
    await people.close();
    evidence.close();
    await rm(directory, { recursive: true });
  });
  await writeFile(join(directory, 'legacy-people-proposals.json'), JSON.stringify({ v: 1, owners: [{
    ownerUserId: owner,
    values: {
      [`person-memory:person:${owner}:${personId}`]: JSON.stringify(person),
      [`person-memory:claim:${owner}:${claimId}`]: JSON.stringify(claim),
      [`person-memory:current-claim:${owner}:${personId}:${Buffer.from('team').toString('base64url')}`]: claimId,
      [`person-memory:relationship:${owner}:${relationshipId}`]: JSON.stringify(relationship),
      [`person-memory:event:${owner}:${eventId}`]: JSON.stringify(event),
    },
    sorted: {
      [`person-memory:person-claims:${owner}:${personId}`]: [[claimId, 150]],
      [`person-memory:person-relationships:${owner}:${personId}`]: [[relationshipId, 100]],
      [`person-memory:person-events:${owner}:${personId}`]: [[eventId, 150]],
      [`person-memory:relationship-events:${owner}:${relationshipId}`]: [[eventId, 150]],
    },
  }, {
    ownerUserId: outsider,
    values: {
      ['person-memory:person:' + outsider + ':' + secondPersonId]:
        JSON.stringify({ ...person, ownerUserId: outsider, personId: secondPersonId, sourceRefs: [secondRef] }),
      ['person-memory:relationship:' + outsider + ':' + secondRelationshipId]:
        JSON.stringify({
          ...relationship, relationshipId: secondRelationshipId, ownerUserId: outsider, personId: secondPersonId,
          sourceRefs: [secondRef], transitions: [{ ...relationship.transitions[0], sourceRefs: [secondRef] }],
        }),
    },
    sorted: { ['person-memory:person-relationships:' + outsider + ':' + secondPersonId]: [[secondRelationshipId, 100]] },
  }] }));
  await people.importHistorical();

  const dispatch = await people.createOwnerReads({ db: evidence, async runWrite(write) { return write(); } }, source, owner);
  const list = peopleOutputSchemas['people.owner.list'].parse(await dispatch('people.owner.list', { limit: 1 }));
  assert.equal(list.readStatus, 'ready');
  assert.deepEqual(list.entries.map((entry) => entry.personId), [personId]);
  assert.equal(list.meta.hasMore, false);
  assert.deepEqual(await dispatch('people.owner.get', { personId: 'person_other' }), { error: 'not_available' });
  const detail = peopleOutputSchemas['people.owner.get'].parse(await dispatch('people.owner.get', { personId }));
  assert.ok('personRevision' in detail);
  assert.equal(detail.claims[0]?.claimId, claimId);

  await t.test('recall display uses imported exact owner and bounded delivery provenance', async () => {
    const readDisplay = people.createRecallDisplay(source);
    const actor = {
      userId: owner, catId: 'user', threadId, invocationId: 'browser', browserAuthority: 'session' as const,
      assertCurrent: source.assertCurrent,
    };
    assert.ok(detail.readRevision);
    const label = { kind: 'label', personId };
    const delivery = { kind: 'delivery', personId, revision: detail.readRevision };
    const availability = { ...delivery, kind: 'availability' };
    const read = (input: typeof label | typeof delivery | typeof availability, current = actor) =>
      readDisplay({ operation: 'people.recall_display', input }, current).then(peopleRecallDisplayResultSchema.parse);
    assert.deepEqual(await read(label), { status: 'ready', displayName: 'Atlas', message: null });
    assert.deepEqual(await read(delivery), { status: 'ready', displayName: 'Atlas', message: { threadId, messageId } });
    assert.deepEqual(await read({ ...delivery, revision: 'old-delivery' }), { status: 'version_changed' });
    assert.deepEqual(await read(availability), { status: 'available' });
    assert.deepEqual(await read({ ...availability, revision: 'old-delivery' }),
      { status: 'not_available', invalidationReason: 'source_corrected' });
    assert.deepEqual(await read({ ...availability, personId: 'person_other' }),
      { status: 'not_available', invalidationReason: 'source_forgotten' });
    sourceTruth = 'missing';
    assert.deepEqual(await read(availability), { status: 'not_available', invalidationReason: 'source_forgotten' });
    sourceTruth = 'forbidden';
    assert.deepEqual(await read(availability), { status: 'not_available', invalidationReason: 'scope_revoked' });
    sourceTruth = 'available';
    assert.deepEqual(await read(availability, { ...actor, invocationId: 'other-invocation' }),
      { status: 'not_available', invalidationReason: 'scope_revoked' });
    assert.deepEqual(await read({ ...label, personId: 'person_other' }), { status: 'not_available' });
    assert.deepEqual(await read(label, { ...actor, userId: outsider }), { status: 'not_available' });
    userId = outsider;
    assert.deepEqual(await read({ ...label, personId: 'person_other' }, { ...actor, userId: outsider }),
      { status: 'ready', displayName: 'Atlas', message: null });
    const secondRead = await people.createOwnerReads({ db: evidence, async runWrite(write) { return write(); } }, source, outsider);
    const secondDetail = peopleOutputSchemas['people.owner.get'].parse(await secondRead('people.owner.get', { personId: secondPersonId }));
    assert.ok('readRevision' in secondDetail && secondDetail.readRevision);
    assert.deepEqual(await read({ ...delivery, personId: secondPersonId, revision: secondDetail.readRevision }, { ...actor, userId: outsider }),
      { status: 'ready', displayName: 'Atlas', message: { threadId, messageId: secondMessageId } });
    userId = owner;
    message = { ...message, deliveryStatus: 'queued' };
    assert.deepEqual(await read(delivery), { status: 'ready', displayName: 'Atlas', message: null });
    message = { ...message, deliveryStatus: 'delivered' };
    visible = false;
    assert.deepEqual(await read(label), { status: 'not_available' });
    visible = true;
    current = false;
    await assert.rejects(read(label), /disabled/);
    current = true;
  });

  const readClaimSource = () => dispatch('people.owner.source', { personId, kind: 'claim', itemId: claimId })
    .then(peopleOutputSchemas['people.owner.source'].parse);
  assert.deepEqual(await readClaimSource(), {
    status: 'ready', sources: [{ ...sourceRef, title: 'Source Title', speaker: '你', occurredAt: 100, canOpen: true }],
  });
  message = { ...message, deliveryStatus: 'queued' };
  assert.deepEqual(await readClaimSource(), { status: 'unavailable', sources: [] });
  message = { ...message, deliveryStatus: 'delivered' };

  evidence.prepare(`INSERT INTO memory_direct_read_requests
    (request_key, owner_user_id, consumer_cat_id, principal_kind, thread_id, invocation_id, request_digest, occurred_at)
    VALUES ('req', ?, 'codex', 'invocation', ?, 'step', 'hash', 120)`).run(owner, threadId);
  evidence.prepare(`INSERT INTO memory_direct_read_events
    (event_id, request_key, resolver_family, source_anchor, source_revision, memory_revision)
    VALUES ('read', 'req', 'person_entity', ?, 'fixture-rev', ?)`).run(`person-memory:${personId}`, detail.personRevision);
  const readUsage = () => dispatch('people.owner.usage', { personId, revision: detail.personRevision })
    .then(peopleOutputSchemas['people.owner.usage'].parse);
  const usage = await readUsage();
  assert.ok('currentVersion' in usage);
  assert.equal(usage.currentVersion.directRead, 1);
  assert.equal(usage.recent[0]?.threadId, threadId);

  visible = false;
  assert.deepEqual(await readClaimSource(), { status: 'unavailable', sources: [] });
  assert.deepEqual(await readUsage(), { ...usage, recent: [{ ...usage.recent[0], threadId: null }] });
  assert.deepEqual(await dispatch('people.owner.usage', { personId, revision: `sha256:${'a'.repeat(64)}` }),
    { error: 'Revision changed' });

  await t.test('owner mutations write private rows and receipts in one transaction', async () => {
    const runAction = people.createOwnerActions(source, owner);
    const mutate = (command: unknown) => runAction(command, {
      sessionBindingDigest: `sha256:${'a'.repeat(64)}`,
      csrfVerificationDigest: `sha256:${'b'.repeat(64)}`,
    }).then(peopleOutputSchemas['people.owner.action'].parse);
    const correct = {
      action: 'correct_claim', personId, claimId, requestId: 'correction-request-1234567890123456',
      expectedRevision: detail.claims[0]?.revision, payload: { ...claim.payload, value: 'Platform' },
    };
    assert.deepEqual(await mutate(correct), { error: 'source_unavailable' });
    visible = true;
    const results = await Promise.all([mutate(correct), mutate(correct)]);
    const applied = results.find((result) => 'outcome' in result && result.outcome === 'applied');
    const replay = results.find((result) => 'outcome' in result && result.outcome === 'replayed');
    assert.ok(applied && 'outcome' in applied && applied.action === 'correct_claim');
    assert.deepEqual(replay, { ...applied, outcome: 'replayed' });
    assert.deepEqual(await mutate({ ...correct, payload: { ...correct.payload, value: 'Infra' } }), { error: 'idempotency_conflict' });
    const correctedSource = peopleOutputSchemas['people.owner.source'].parse(await dispatch('people.owner.source', {
      kind: 'claim', personId, itemId: applied.itemId,
    }));
    assert.ok('status' in correctedSource && correctedSource.status === 'ready' && correctedSource.sources[0]?.kind === 'owner_action');
    const retired = await mutate({ action: 'retire_claim', personId, claimId: applied.itemId, expectedRevision: applied.revision,
      requestId: 'retirement-request-1234567890123456' });
    assert.ok('action' in retired && retired.action === 'retire_claim' && retired.outcome === 'applied');

    const amended = await mutate({
      action: 'amend_event', personId, eventId, expectedRevision: detail.interactions[0]?.revision,
      requestId: 'amendment-request-1234567890123456',
      payload: { eventKind: 'meeting', headline: 'Amended event', importanceOrTopic: 'Reliability', uncertaintyNotes: [] },
    });
    assert.ok('action' in amended && amended.action === 'amend_event' && amended.outcome === 'applied');
    const redact = people.createOwnerRedaction(source, owner);
    assert.ok(amended.itemId && amended.revision);
    const redaction = peopleOwnerActionInputSchema.parse({
      action: 'redact_item', personId, item: { kind: 'event', id: amended.itemId },
      expectedRevision: amended.revision, requestId: 'redaction-request-1234567890123456', confirmed: true,
    });
    assert.equal(redaction.action, 'redact_item');
    const redacted = await redact(redaction);
    assert.deepEqual(redacted, { action: 'redact_item', outcome: 'applied', item: redaction.item });
    assert.deepEqual(await redact(redaction), { ...redacted, outcome: 'replayed' });
    const updated = peopleOutputSchemas['people.owner.get'].parse(await dispatch('people.owner.get', { personId }));
    assert.ok('interactions' in updated);
    assert.equal(updated.interactions.find(({ eventId }) => eventId === amended.itemId)?.headline, '[redacted]');
  });
  userId = outsider;
  assert.deepEqual(peopleOutputSchemas['people.owner.list'].parse(await dispatch('people.owner.list', {})),
    { readStatus: 'unavailable', entries: [], error: 'Owner required' });
  userId = owner;
  current = false;
  await assert.rejects(dispatch('people.owner.list', {}), /disabled/);
});
