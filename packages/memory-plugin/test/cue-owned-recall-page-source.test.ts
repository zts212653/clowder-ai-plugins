import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  type CueRecallPageResult,
  cueRecallPageResponseSchema,
  cueRecallPageStatsResponseSchema,
  cueRecallThreadEventsResponseSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { StoredEventMemoryLifecycle } from '@clowder-ai/plugin-memory-contract/event';
import type { PluginMessage, PluginPublishedMessage, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { eventMemoryRevision } from '../src/events/EventMemoryStore.js';
import {
  dispatchCueRecallPage,
  dispatchCueRecallPageStats,
  dispatchCueRecallThreadEvents,
} from '../src/operations/cue-recall-page.js';
import { createOwnedRecallPageSource } from '../src/operations/owned-recall-page-source.js';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import { ProfileMemoryLifecycleStore } from '../src/profile/ProfileMemoryLifecycleStore.js';
import { TasteMemoryLifecycleStore } from '../src/taste/TasteMemoryLifecycleStore.js';
import { TasteMemoryReader } from '../src/taste/TasteMemoryReader.js';
import { tasteMemoryId } from '../src/taste/taste-memory-identity.js';

test('owned Recall joins legacy coordinates and plugin provenance without exposing foreign or shared rows', async (t) => {
  const now = Date.now();
  const owner = 'owner';
  const threadId = 'owner-thread';
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'owned-recall-page-'));
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => {
    db.close();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });
  const insert = db.prepare(`INSERT INTO recall_events(recall_id,invocation_id,cat_id,tool_name,query,thread_id,
    candidates_json,consumed_json,result_count,timestamp,source,inspected)
    VALUES (?, ?, 'cat', 'search_evidence', ?, ?, ?, '[]', 1, ?, 'pull', 0)`);
  for (const [id, thread, query] of [
    ['legacy-2', threadId, 'owner query'],
    ['legacy-1', threadId, 'other owner query'],
    ['legacy-default', 'default', 'unverified default history'],
    ['legacy-system', 'system-thread', 'unverified indexed history'],
    ['legacy-foreign', 'foreign-thread', 'foreign query'],
    ['legacy-blank', '', 'old missing thread'],
  ] as const)
    insert.run(id, id, query, thread, '[{"anchor":"decision-fixture"}]', now - 200);
  db.exec(
    "INSERT INTO evidence_docs (anchor,kind,status,title,updated_at) VALUES ('decision-fixture','decision','active','Legacy document','2026-12-09')",
  );

  const profileFiles = new FileProfileRepository({ dataDir: fixtureRoot });
  const capsuleFile = profileFiles.legacyCapsulePath(owner);
  mkdirSync(dirname(capsuleFile), { recursive: true });
  writeFileSync(capsuleFile, '# Capsule\nPrivate capsule body.');
  const profile = new ProfileMemoryLifecycleStore({ db, repository: profileFiles });
  const capsule = profile.get(owner, 'capsule');
  assert.ok(capsule);
  const event: StoredEventMemoryLifecycle = {
    eventId: 'event',
    ownerUserId: owner,
    status: 'active',
    updatedAt: now - 300,
    type: 'self_brake',
    trigger: 'human_brake',
    cat: 'cat',
    threadId,
    messageId: 'source',
    timestamp: now - 300,
    summary: 'Canonical event',
    cognitiveTransition: null,
    relatedHarness: null,
    confidence: 'high',
  };
  const tastePath = 'private/taste/fixture.md';
  const vignetteFile = join(fixtureRoot, tastePath);
  mkdirSync(dirname(vignetteFile), { recursive: true });
  writeFileSync(
    vignetteFile,
    '---\nwhen: 2026-12-09\nquotes: ["Canonical Taste"]\nscene: "fixture"\ntags: ["history"]\nprivacy: sensitive\ncatId: cat\nproposalId: taste-proposal\n---\n',
  );
  const repository = {
    canonicalRoot: () => fixtureRoot,
    privateRoot: () => fixtureRoot,
    approvalLockKey: () => fixtureRoot,
  };
  const lifecycle = new TasteMemoryLifecycleStore(db);
  const taste = await new TasteMemoryReader(repository, owner, { lifecycle }).read({
    ownerUserId: owner,
    sourcePath: tastePath,
  });
  assert.ok(taste);

  const ledger = new MemoryCueEpisodeStore(db);
  for (const [id, family, anchor, revision, at] of [
    ['profile-turn', 'profile', 'profile:opening-capsule', capsule.revision, now - 400],
    ['taste-turn', 'taste', 'taste-vignette:' + tastePath, taste.revision, now - 500],
    ['event-turn', 'event', 'event-memory:event', eventMemoryRevision(event), now - 600],
    ['unverified', 'profile', 'profile:opening-capsule', capsule.revision, now - 700],
  ] as const) {
    ledger.append({
      eventId: id,
      idempotencyKey: id,
      cueId: id,
      opportunityId: id,
      scope: { ownerUserId: owner, threadId, invocationId: id },
      consumerCatId: 'cat',
      resolverFamily: family,
      sourceAnchor: anchor,
      sourceRevision: revision,
      axis: 'consumption',
      consumptionOutcome: 'presented',
      catalogVersion: 9,
      resolverVersion: 1,
      occurredAt: at,
    });
  }

  function thread(id: string, createdBy: string): PluginThreadSummary {
    return {
      id,
      createdBy,
      title: id,
      deepLinkUrl: '/thread/' + id,
      createdAt: 0,
      lastActiveAt: 0,
      preferredCats: [],
      featureRefs: [],
    };
  }
  const conversations = [
    thread(threadId, owner),
    thread('default', 'system'),
    thread('system-thread', 'system'),
    thread('foreign-thread', 'foreign'),
  ];
  const sharedBindings = new Map<string, string>();
  let actor = owner;
  let privateOwnerAccess = true;
  let originalVisible = true;
  let revoked = false;
  let matterReads = 0;
  const matterDetails = {
    matterId: 'matter',
    pageRevision: 3,
    entries: [{ entryId: 'entry', entryRevision: 'revision' }],
  };
  const source = {
    async caller() {
      return {
        userId: actor,
        viewer: { type: 'user' as const },
        threadId,
        invocationId: 'http',
        privateOwnerAccess,
        publicReply: true,
      };
    },
    async assertCurrent() {
      if (revoked) throw new Error('activation revoked');
    },
    async canReadThread() {
      return true;
    },
    async readMessage() {
      return null;
    },
    async currentTrigger() {
      return { status: 'ordinary' as const };
    },
   };
  const original: PluginMessage = {
    id: 'source',
    threadId,
    userId: owner,
    catId: null,
    from: { kind: 'user', userId: owner },
    content: 'Private original body',
    timestamp: 20,
    mentions: [],
    sourceRevision: 'source-revision',
  };
  const finder = createOwnedRecallPageSource({
    db,
    owner,
    source,
    profile,
    events: { getEvent: (id) => (id === event.eventId ? event : null) },
    matter: {
      async readReceipt(actual, cat, details, publicReply) {
        assert.deepEqual([actual, cat, details, publicReply], [owner, 'cat', matterDetails, true]);
        matterReads++;
        return {
          status: 'current',
          page: {
            matter: {
              matterId: 'matter',
              title: 'Current matter',
              description: 'Private body',
              revision: 3,
              status: 'active',
              createdAt: 1,
              updatedAt: 1,
            },
            entries: [],
          },
        };
      },
    },
    taste: { owner, repository, lifecycle },
    tasteProposals: {
      approved(actual, coordinate) {
        assert.deepEqual([actual, coordinate.proposalId, coordinate.sourcePath], [owner, 'taste-proposal', tastePath]);
        return { threadId, sourceMessageId: original.id };
      },
    },
    threads: {
      async list(input) {
        return conversations.filter((row) => input?.threadIds?.includes(row.id));
      },
      async get(id) {
        return conversations.find((row) => row.id === id) ?? null;
      },
      async invocationBinding(id) {
        if (id === 'unverified') return { kind: 'unverified' };
        if (id === 'foreign' || id.startsWith('shared-intruder-')) return { kind: 'foreign' };
        return { kind: 'owned', threadId: sharedBindings.get(id) ?? threadId };
      },
      async readMessages(id, { limit }) {
        assert.equal(limit, 500);
        if (id === 'system-thread') return [];
        assert.equal(id, threadId);
        return [
          ...Array.from({ length: 497 }, (_, index) => ({
            id: 'owner-' + index,
            sender: { kind: 'owner' as const },
            timestamp: index + 100,
            content: 'Never emitted',
          })),
          ...['reply', 'explicit-post', 'unverified-reply'].map((id, index) => ({
            id,
            sender: { kind: 'cat' as const, catId: 'cat' },
            timestamp: 800 + index,
            content: 'Never emitted',
          })),
        ];
      },
    },
    messaging: {
      async get(id) {
        return originalVisible && id === original.id ? original : null;
      },
      async readPublished(ref): Promise<PluginPublishedMessage | null> {
        if (!('messageId' in ref) || ref.messageId === 'unverified-reply') return null;
        return {
          ...original,
          id: ref.messageId,
          catId: 'cat',
          from: { kind: 'agent', catId: 'cat' },
          timestamp: 710,
          extra: { stream: { invocationId: 'parent', turnInvocationId: 'profile-turn' } },
          publication: {
            explicitPost: ref.messageId === 'explicit-post',
            timelineOrderAt: 850,
            threadTitle: threadId,
            sourceDigest: 'unused',
            attribution: { speaker: 'cat' },
          },
        };
      },
    },
  });
  assert.deepEqual(await finder.port.listRecallThreads(), [{ id: threadId, title: threadId }]);
  assert.deepEqual(await finder.admitCueInvocation({ threadId, invocationId: 'unverified' }), {
    status: 404,
    error: 'Invocation not found in thread',
  });
  assert.deepEqual(await finder.admitCueInvocation({ threadId, invocationId: 'foreign' }), {
    status: 403,
    error: 'Forbidden',
  });
  assert.equal(await finder.port.readRecallMessage?.({ threadId: 'foreign-thread', messageId: 'source' }), false);
  const page = (limit: number, cursor?: { to: number; at: number; key: string }, onlyThread?: string) =>
    dispatchCueRecallPage(
      db,
      { ...source, admitCueInvocation: finder.admitCueInvocation },
      owner,
      finder.port,
      undefined,
      { operation: 'cue.recall_page', input: { days: '7', source: 'all', limit, cursor, threadId: onlyThread } },
      finder.createOwnerView(owner),
      now,
    ).then(cueRecallPageResponseSchema.parse);
  const first = await page(1);
  assert.ok('records' in first && first.next);
  assert.equal(first.records[0]?.event.id, 'legacy-2');
  const second = await page(10, first.next);
  assert.ok('records' in second);
  assert.equal(second.to, first.to);
  assert.equal(second.records[0]?.event.id, 'legacy-1');
  assert.equal(second.readStatus, 'partial');
  assert.deepEqual(
    second.records.flatMap(({ event: record }) => record.results.map(({ title }) => title)),
    ['Legacy document', '关于你', 'Canonical Taste', 'Canonical event'],
  );
  for (const family of ['taste', 'event']) {
    const result: CueRecallPageResult['records'][number]['event']['results'][number] | undefined = second.records.find(
      ({ event }) => event.resolverFamily === family,
    )?.event.results[0];
    assert.equal(result?.messageHref, '/thread/' + threadId + '?message=source');
  }
  assert.deepEqual(second.replies, [
    {
      threadId,
      messageId: 'reply',
      catId: 'cat',
      invocationId: 'profile-turn',
      parentInvocationId: 'parent',
      timestamp: 710,
    },
  ]);
  assert.deepEqual(second.replyCursors, { [threadId]: { timestamp: 100, messageId: 'owner-0' } });
  assert.doesNotMatch(
    JSON.stringify(second),
    /Never emitted|Private original body|Private capsule body|foreign query|shared history/,
  );
  const stats = cueRecallPageStatsResponseSchema.parse(
    await dispatchCueRecallPageStats(
      db,
      source,
      owner,
      finder.port,
      { operation: 'cue.recall_page_stats', input: { days: '7' } },
      () => now,
    ),
  );
  assert.ok('rows' in stats);
  assert.equal(stats.rows[0]?.presented, 2);

  const tasteMetadata = {
    threadId,
    invocationId: 'taste-turn',
    cueId: 'taste-turn',
    resolverFamily: 'taste' as const,
    sourceAnchor: 'taste-vignette:' + tastePath,
    sourceRevision: taste.revision,
    consumerCatId: 'cat',
  };
  assert.equal(
    (await finder.port.readRecallCueMetadata({ ...tasteMetadata, consumerCatId: 'wrong' }))?.titleStatus,
    'unavailable',
  );
  assert.equal(
    (await finder.port.readRecallCueMetadata({ ...tasteMetadata, sourceRevision: 'wrong' }))?.titleStatus,
    'unavailable',
  );
  assert.equal(
    (await finder.port.readRecallCueMetadata({ ...tasteMetadata, invocationId: 'unverified' }))?.titleStatus,
    'unavailable',
  );
  const tasteSource = await finder.port.readRecallCueMetadata(tasteMetadata);
  assert.equal(tasteSource?.title, 'Canonical Taste');
  assert.equal(tasteSource?.messageHref, '/thread/' + threadId + '?message=source');
  assert.ok(tasteSource?.memoryHref?.includes('family=taste'));
  const approvedVignette = readFileSync(vignetteFile, 'utf8');
  writeFileSync(vignetteFile, approvedVignette.replace('Canonical Taste', 'Corrected Taste'));
  assert.equal((await finder.port.readRecallCueMetadata(tasteMetadata))?.sourceUnavailableReason, 'source_corrected');
  writeFileSync(vignetteFile, approvedVignette);

  const threadEvents = () =>
    dispatchCueRecallThreadEvents(
      db,
      source,
      finder.port,
      undefined,
      { operation: 'cue.recall_thread_events', input: { threadId, limit: 100 } },
      finder.createOwnerView,
    ).then(cueRecallThreadEventsResponseSchema.parse);
  const events = await threadEvents();
  assert.ok('events' in events);
  assert.equal(events.sourceViews.find(({ cueId }) => cueId === 'taste-turn')?.title, 'Canonical Taste');
  assert.doesNotMatch(JSON.stringify(events), /Private original body/);
  originalVisible = false;
  const restricted = await finder.port.readRecallCueMetadata(tasteMetadata);
  assert.equal(restricted?.messageHref, null);
  assert.equal(restricted?.memoryHref, tasteSource?.memoryHref);
  originalVisible = true;

  const [witness] = ledger.appendMatterRead({
    scope: { ownerUserId: owner, threadId, invocationId: 'matter-turn' },
    consumerCatId: 'cat',
    details: matterDetails,
  });
  assert.ok(witness);
  const metadata = {
    threadId,
    invocationId: 'matter-turn',
    cueId: witness.cueId,
    resolverFamily: 'matter' as const,
    sourceAnchor: witness.sourceAnchor,
    sourceRevision: witness.sourceRevision,
    consumerCatId: witness.consumerCatId,
  };
  assert.equal(
    (await finder.port.readRecallCueMetadata({ ...metadata, sourceRevision: 'bad' }))?.titleStatus,
    'unavailable',
  );
  assert.equal(matterReads, 0);
  assert.deepEqual(await finder.port.readRecallCueMetadata(metadata), {
    kind: 'matter',
    title: 'Current matter',
    href: '/memory?matter=matter',
  });
  assert.equal(matterReads, 1);
  privateOwnerAccess = false;
  assert.equal((await finder.port.readRecallCueMetadata(tasteMetadata))?.sourceUnavailableReason, 'scope_revoked');
  assert.equal((await finder.port.readRecallCueMetadata(metadata))?.sourceUnavailableReason, 'scope_revoked');
  assert.equal(matterReads, 1);
  const noPrivate = await page(10);
  assert.ok('records' in noPrivate);
  assert.equal(
    noPrivate.records.find(({ event }) => event.resolverFamily === 'profile')?.event.results[0]
      ?.sourceUnavailableReason,
    'scope_revoked',
  );
  privateOwnerAccess = true;
  db.prepare(
    "INSERT INTO taste_memory_lifecycle (owner_user_id,source_path,memory_id,status,updated_at) VALUES (?,?,?,'forgotten',?)",
  ).run(owner, tastePath, tasteMemoryId(tastePath), new Date(now).toISOString());
  assert.deepEqual(await finder.port.readRecallCueMetadata(tasteMetadata), {
    kind: 'taste',
    href: null,
    titleStatus: 'unavailable',
    sourceUnavailableReason: 'source_forgotten',
  });

  // A long run of newer foreign rows must not occupy either of the caller's page slots.
  for (let index = 0; index < 105; index++) {
    const id = 'shared-intruder-' + index;
    insert.run(id, id, 'Foreign shared query', 'system-thread', '[]', now - 10);
  }
  insert.run('shared-wrong-binding', 'legacy-default', 'Wrong-thread shared query', 'system-thread', '[]', now - 10);
  for (const id of ['shared-owned-a', 'shared-owned-b']) {
    sharedBindings.set(id, 'system-thread');
    insert.run(id, id, 'Owned shared query', 'system-thread', '[]', now - 20);
  }
  const sharedFirst = await page(1, undefined, 'system-thread');
  assert.ok('records' in sharedFirst && sharedFirst.next);
  assert.equal(sharedFirst.records[0]?.event.id, 'shared-owned-b');
  const sharedSecond = await page(1, sharedFirst.next, 'system-thread');
  assert.ok('records' in sharedSecond);
  assert.equal(sharedSecond.records[0]?.event.id, 'shared-owned-a');
  assert.equal(sharedSecond.next, null);
  assert.doesNotMatch(
    JSON.stringify([sharedFirst, sharedSecond]),
    /Foreign shared query|Wrong-thread|unverified indexed/,
  );

  for (let index = 105; index < 520; index++) {
    const id = 'shared-intruder-' + index;
    insert.run(id, id, 'Foreign shared query', 'system-thread', '[]', now - 10);
  }
  for (const [index, id] of [
    ...Array.from({ length: 105 }, (_value, index) => 'shared-intruder-' + index),
    'shared-owned-a',
    'shared-owned-b',
  ].entries()) {
    ledger.append({
      eventId: 'cue-' + id,
      idempotencyKey: 'cue-' + id,
      cueId: 'cue-' + id,
      opportunityId: id,
      scope: { ownerUserId: owner, threadId: 'system-thread', invocationId: id },
      consumerCatId: 'cat',
      resolverFamily: 'cat_owned_seed',
      sourceAnchor: 'seed:' + id,
      sourceRevision: 'revision',
      axis: 'consumption',
      consumptionOutcome: 'presented',
      catalogVersion: 9,
      resolverVersion: 1,
      occurredAt: now - (index < 105 ? 10 : 20),
    });
  }
  const sharedEvents = cueRecallThreadEventsResponseSchema.parse(
    await dispatchCueRecallThreadEvents(
      db,
      { ...source, admitCueInvocation: finder.admitCueInvocation },
      finder.port,
      undefined,
      { operation: 'cue.recall_thread_events', input: { threadId: 'system-thread', limit: 500 } },
      finder.createOwnerView,
    ),
  );
  assert.ok('events' in sharedEvents);
  assert.deepEqual(
    sharedEvents.events.map(({ id }) => id),
    ['shared-owned-b', 'shared-owned-a'],
  );
  assert.deepEqual(sharedEvents.cueInvocationIds, ['shared-owned-b', 'shared-owned-a']);
  assert.deepEqual(
    sharedEvents.sourceViews.map(({ invocationId }) => invocationId),
    ['shared-owned-b', 'shared-owned-a'],
  );
  assert.doesNotMatch(JSON.stringify(sharedEvents), /Foreign shared query|shared-intruder|Wrong-thread/);

  actor = 'intruder';
  assert.equal(await finder.port.readRecallThread({ threadId }), null);
  assert.equal(await finder.port.readRecallMessage?.({ threadId, messageId: 'source' }), false);
  actor = owner;
  revoked = true;
  assert.deepEqual(await page(10), { status: 503, error: 'Recall reader unavailable' });
});
