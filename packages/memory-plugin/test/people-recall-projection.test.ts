import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { personIdentitySchema, personRelationshipSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { PluginMessage, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { createOwnedRecallPageSource } from '../src/operations/owned-recall-page-source.js';
import { createPrivatePeopleRecallRead } from '../src/operations/people-read.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { personDeliveryRevision } from '../src/people/person-memory-owner-delivery.js';

test('People Recall resolves the exact private receipt and live owner-authored message', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const owner = 'owner';
  const cat = 'cat';
  const threadId = 'owner-thread';
  const invocationId = 'presented-turn';
  const personId = 'person_recall_fixture';
  const relationshipId = 'relationship_fixture';
  const sourceRef = { kind: 'message', threadId, messageId: 'historical-source' };
  const evidence = { kind: 'card_approval', draftId: 'person_draft_fixture', candidateId: 'person_candidate_fixture', authorizedAt: 10 };
  const identity = personIdentitySchema.parse({
    ownerUserId: owner, personId, displayName: '历史主体', privateAliases: ['历史主体'], status: 'active',
    sourceRefs: [sourceRef], materializedBy: evidence, createdAt: 10,
  });
  const relationship = personRelationshipSchema.parse({
    ownerUserId: owner, personId, relationshipId, status: 'current', materializedBy: evidence, createdAt: 10,
    sourceRefs: [sourceRef], transitions: [{ status: 'current', recordedAt: 10, materializedBy: evidence, sourceRefs: [sourceRef] }],
  });
  const store = createPrivatePeopleStore(db, async (write) => write());
  const access = store.forOwner(owner, async () => {});
  access.writeValue({ family: 'person', id: personId }, JSON.stringify(identity));
  access.writeValue({ family: 'relationship', id: relationshipId }, JSON.stringify(relationship));
  access.addMember({ family: 'personRelationships', id: personId }, relationshipId, 10);
  const sourceRevision = personDeliveryRevision({ person: identity, claims: [], relationships: [relationship], events: [] });
  assert.ok(sourceRevision);
  const sourceAnchor = 'person-memory:' + personId;
  const ledger = new MemoryCueEpisodeStore(db);
  ledger.append({
    eventId: 'proof', idempotencyKey: 'proof', cueId: 'cue', opportunityId: 'opportunity',
    scope: { ownerUserId: owner, threadId, invocationId }, consumerCatId: cat,
    resolverFamily: 'person_entity', sourceAnchor, sourceRevision, axis: 'consumption', consumptionOutcome: 'presented',
    catalogVersion: 9, resolverVersion: 1, occurredAt: 50,
  });
  const thread: PluginThreadSummary = {
    id: threadId, createdBy: owner, title: '历史会话', deepLinkUrl: '/thread/' + threadId, createdAt: 1,
    lastActiveAt: 80, preferredCats: [], featureRefs: [],
  };
  const message: PluginMessage = {
    id: sourceRef.messageId, threadId, userId: owner, catId: null, from: { kind: 'user', userId: owner },
    content: 'Source body stays private', timestamp: 10, mentions: [], sourceRevision: 'original-source-revision',
  };
  let privateOwnerAccess = true;
  let sourceVisible = true;
  let canResolveInvocation = true;
  let sourceReads = 0;
  const source = {
    async caller() { return { userId: owner, viewer: { type: 'user' as const }, threadId, invocationId: 'http', privateOwnerAccess }; },
    async assertCurrent() {},
  };
  const finder = createOwnedRecallPageSource({
    db, owner, source,
    profile: { get: () => null }, events: { getEvent: () => null },
    people: createPrivatePeopleRecallRead(store, owner, source),
    threads: {
      async list() { return [thread]; },
      async get() { return thread; },
      async readMessages() { return []; },
      async invocationBinding() { return canResolveInvocation ? { kind: 'owned', threadId } : { kind: 'unverified' }; },
    },
    messaging: {
      async get(id) {
        sourceReads++;
        return sourceVisible && id === message.id ? message : null;
      },
    },
  });
  const read = finder.createOwnerView(owner);
  const cue = { cueId: 'cue', resolverFamily: 'person_entity' as const, sourceAnchor, sourceRevision, consumerCatId: cat };
  const view = await read(threadId, cue, invocationId);
  assert.equal(view?.title, identity.displayName);
  assert.equal(view.messageHref, '/thread/' + threadId + '?message=' + sourceRef.messageId);
  assert.doesNotMatch(JSON.stringify(view), /Source body stays private/);
  assert.equal(sourceReads, 1);
  assert.equal((await read(threadId, { ...cue, consumerCatId: 'wrong-cat' }, invocationId))?.titleStatus, 'unavailable');
  assert.equal((await read(threadId, cue, 'other-invocation'))?.titleStatus, 'unavailable');
  assert.equal(sourceReads, 1);
  sourceVisible = false;
  assert.equal((await read(threadId, cue, invocationId))?.messageHref, null);
  privateOwnerAccess = false;
  assert.equal((await read(threadId, cue, invocationId))?.sourceUnavailableReason, 'scope_revoked');
  await assert.rejects(createPrivatePeopleRecallRead(store, owner, source).get({ family: 'person', id: personId }), /owner access denied/);
  privateOwnerAccess = true;
  canResolveInvocation = false;
  assert.equal((await read(threadId, cue, invocationId))?.titleStatus, 'unavailable');
});
