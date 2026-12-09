import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { peopleOutputSchemas, type MemoryPeopleLegacyReadPort, type PeopleCallbackAuthority } from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';

import type { MemoryHostPorts } from '../src/host-port.js';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import { createPeopleReads } from '../dist/operations/people-read.js';

test('legacy F276 records keep owner visibility, stable read usage, parent budget and proposal data', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'f276-read-'));
  const file = join(directory, 'evidence.sqlite');
  const old = new Database(file, { nativeBinding: memorySqliteBinding() });
  old.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  old.exec("INSERT INTO schema_version VALUES (82, '2026-11-23'), (84, '2026-11-30')");
  old.close();
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: file, storageFormat: 1 },
    memoryData: { dataDir: directory, eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(async () => {
    await storage.close();
    unlinkSync(file);
    rmdirSync(directory);
  });

  const owner = 'owner-1';
  const provenance = [{ kind: 'message', threadId: 'thread-provenance', messageId: 'message-private-original' }];
  const approval = { kind: 'card_approval', candidateId: 'person_candidate_fixture', draftId: 'person_draft_fixture', authorizedAt: 100 };
  const person = {
    ownerUserId: owner, personId: 'person_fixture', displayName: 'Atlas Reviewer', privateAliases: ['Atlas Reviewer'],
    createdAt: 100, status: 'active', materializedBy: approval, sourceRefs: provenance,
  };
  const claim = {
    ownerUserId: owner, personId: person.personId, claimId: 'person_claim_fixture', status: 'current', recordedAt: 150,
    payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' },
    materializedBy: approval, sourceRefs: provenance,
  };
  const relationship = {
    ownerUserId: owner, personId: person.personId, relationshipId: 'relationship_fixture', status: 'current', createdAt: 100,
    materializedBy: approval, sourceRefs: provenance,
    transitions: [{ status: 'current', recordedAt: 100, materializedBy: approval, sourceRefs: provenance }],
  };
  const records: Record<string, unknown> = {
    person, claim, relationship,
    candidate: {
      ownerUserId: owner, candidateId: approval.candidateId, state: 'pending_approval', remainingDraftIds: [approval.draftId],
      targetPersonId: person.personId, requesterCatId: 'reviewer', sourceMessageRef: provenance[0], createdAt: 100,
      publication: { state: 'anchored', envelope: { approvalCardRef: { messageId: 'card-receipt', threadId: 'thread-approvals' } } },
      claimDrafts: [{ body: 'internal-never-in-status' }],
    },
  };
  const members: Record<string, string[]> = {
    alias: [person.personId], personClaims: [claim.claimId], personRelationships: [relationship.relationshipId], personEvents: [], personCandidates: [approval.candidateId], targetCandidates: [approval.candidateId],
  };

  let principal: PeopleCallbackAuthority = { kind: 'invocation', userId: owner, catId: 'reviewer', threadId: 'thread-current',
    invocationId: 'child1', parentInvocationId: 'parent' };
  let semantics = 'same';
  let authorized = true;
  let privateOwnerAccess = false;
  let sourceVisible = true;
  const port: MemoryPeopleLegacyReadPort = {
    async caller() { return principal; },
    async get({ family }) {
      // Simulate obsolete or foreign payloads even if the authoritative namespace itself were corrupted.
      const record = records[family];
      return record ? JSON.stringify(record) : null;
    },
    async members({ family }) { return members[family] ?? []; },
    async scanPeople({ cursor }) {
      return cursor === '0'
        ? { nextCursor: '22', records: [JSON.stringify(person)] }
        : { nextCursor: null, records: [JSON.stringify(person),
          JSON.stringify({ ...person, ownerUserId: 'other-owner', personId: 'person_foreign' })] };
    },
    async readOwnerMessage({ threadId, messageId }) {
      assert.deepEqual([threadId, messageId], [provenance[0]!.threadId, provenance[0]!.messageId]);
      return sourceVisible ? {
        status: 'ready', threadId, messageId, title: ' Owner source ', occurredAt: 150,
        content: 'private body not returned', quoteComments: [],
      } : { status: 'unavailable', reason: 'message_deleted' };
    },
    async readRequestDigest(items) {
      return createHash('sha256').update(JSON.stringify([principal.userId, principal.catId, semantics, items])).digest('hex');
    },
  };
  const dispatch = await createPeopleReads(storage, {
    async assertCurrent() { if (!authorized) throw new Error('revoked'); },
    async caller() { return { userId: principal.userId, viewer: { type: 'user' }, threadId: '', invocationId: 'browser', privateOwnerAccess }; },
  }, port, owner);
  const recall = (readRequestId?: string) => dispatch('people.recall', { alias: 'Atlas Reviewer', readRequestId })
    .then(peopleOutputSchemas['people.recall'].parse);
  const proposal = () => dispatch('people.proposal.status', { proposalId: approval.candidateId })
    .then(peopleOutputSchemas['people.proposal.status'].parse);
  const drill = (readRequestId: string) => dispatch('people.drill', { personId: person.personId, readRequestId,
    item: { kind: 'claim', id: claim.claimId }, timeWindow: { from: 0, to: 500 } }).then(peopleOutputSchemas['people.drill'].parse);

  assert.deepEqual(await proposal(), {
    proposalId: approval.candidateId, status: 'pending_approval', remainingDraftIds: [approval.draftId], publicationState: 'anchored',
    approvalCardMessageId: 'card-receipt',
  });
  const recalled = await recall('recall');
  assert.ok('status' in recalled && recalled.status === 'resolved');
  assert.equal(recalled.usageRecorded, true);
  assert.equal(recalled.card.storable, false);
  assert.equal(recalled.card.facts[0]?.text, 'team: Reliability');
  assert.deepEqual(await recall('recall'), recalled);
  semantics = 'different';
  assert.deepEqual(await recall('recall'), { status: 409, error: 'memory_read_request_changed', readRequestId: 'recall' });
  semantics = 'same';

  const first = await drill('drill');
  assert.ok('status' in first && first.status === 'ok');
  assert.deepEqual(first.projection.sourceRef, provenance[0]);
  principal = { ...principal, invocationId: 'child2' };
  assert.deepEqual(await drill('drill'), first);
  assert.equal(storage.db.prepare("SELECT COUNT(*) FROM memory_direct_read_requests WHERE invocation_id='parent'").pluck().get(), 2);
  assert.equal(storage.db.prepare('SELECT COUNT(*) FROM memory_direct_read_events').pluck().get(), 2);

  assert.deepEqual(await dispatch('people.owner.get', { personId: person.personId }), { error: 'Owner required' });
  privateOwnerAccess = true;
  const listed = peopleOutputSchemas['people.owner.list'].parse(await dispatch('people.owner.list', {}));
  assert.equal(listed.readStatus, 'ready');
  assert.deepEqual(listed.entries.map((item) => item.personId), [person.personId]);
  const personDetail = peopleOutputSchemas['people.owner.get'].parse(await dispatch('people.owner.get', { personId: person.personId }));
  assert.ok('personRevision' in personDetail);
  assert.equal(personDetail.claims[0]?.claimId, claim.claimId);
  assert.deepEqual(personDetail.proposals.map((item) => item.proposalId), [approval.candidateId]);
  const claimSource = () => dispatch('people.owner.source', { personId: person.personId, kind: 'claim', itemId: claim.claimId })
    .then(peopleOutputSchemas['people.owner.source'].parse);
  assert.deepEqual(await claimSource(), { status: 'ready', sources: [
    { ...provenance[0], title: 'Owner source', occurredAt: 150, speaker: '你', canOpen: true },
  ] });
  sourceVisible = false;
  assert.deepEqual(await claimSource(), { status: 'unavailable', sources: [] });
  const usage = peopleOutputSchemas['people.owner.usage'].parse(await dispatch('people.owner.usage',
    { personId: person.personId, revision: personDetail.personRevision }));
  assert.ok('currentVersion' in usage);
  assert.equal(usage.currentVersion.directRead, 2);
  assert.equal(usage.directReadRecordedSince, Date.parse('2026-11-23'));
  assert.deepEqual(await dispatch('people.owner.usage', { personId: person.personId, revision: 'sha256:' + '0'.repeat(64) }),
    { error: 'Revision changed' });

  principal = { kind: 'agent_key', userId: 'other-owner', catId: 'reviewer', agentKeyId: 'fixture' };
  assert.deepEqual(await recall(), { status: 'not_available', usageRecorded: false });
  assert.deepEqual(await proposal(), { error: 'not_available' });
  authorized = false;
  await assert.rejects(recall(), /revoked/);
});
