import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  type MemoryThreadOverviewPort,
  memoryThreadOverviewReadResultSchema,
  memoryThreadOverviewResolveResultSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';
import type { TurnInitPayload, TurnProviderSettlePayload } from '@clowder-ai/plugin-contract';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import { createThreadOverviewRepository } from '../src/curation/thread-overview-repository.js';
import { createPreparedCueTools } from '../src/operations/cue-tools.js';
import { createThreadOverviewOpening } from '../src/operations/thread-overview-opening.js';
import { createOwnedThreadOverviewRead, createThreadOverviewCueRead, dispatchThreadOverview } from '../src/operations/thread-overview.js';

const overview = 'A staged rollout has an owner checkpoint. （来源：old#proof）';
const revision = createHash('sha256').update(overview).digest('hex');

function fixture(t: { after: (callback: () => void) => void }) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  db.prepare(
    "INSERT INTO evidence_docs(anchor,kind,title,status,summary,updated_at) VALUES ('thread-old','thread','Old thread','active',?,'today')",
  ).run(overview);
  db.prepare(
    "INSERT INTO thread_curation_state(owner_user_id,thread_id,provider_identity,summary_revision,directory_line) VALUES ('owner','old','curator',?,'Owner rollout')",
  ).run(revision);

  let opening = 'What is the rollout plan?';
  let sourcesReadable = true;
  let changed = () => {};
  const prompts: string[] = [];
  const native: MemoryThreadOverviewPort = {
    async readOpening() {
      return { id: 'trigger', heading: '[message trigger]', parts: [{ heading: '[Body author user]', text: opening }] };
    },
    async listReadableThreads() {
      return [
        { threadId: 'active', title: 'Active' },
        { threadId: 'old', title: 'Old' },
        { threadId: 'other', title: 'Other' },
      ];
    },
    async readThread({ threadId }) {
      return ['old', 'other'].includes(threadId) ? { threadId, title: threadId === 'old' ? 'Old' : 'Other' } : null;
    },
    async readRecentMessages({ threadId }) {
      assert.equal(threadId, 'other');
      return {
        allCurationReadable: true,
        rows: [{ messageId: 'fallback', speaker: 'user', text: 'Regenerable source.', consumerReadable: true }],
      };
    },
    async hasReadableSources(input) {
      assert.deepEqual(input, { threadId: 'old', messageIds: ['proof'] });
      return sourcesReadable;
    },
    async invokeNative({ prompt }) {
      prompts.push(prompt);
      if (prompts.length === 2) changed();
      return {
        success: true,
        modelId: 'fixture',
        elapsedMs: 0,
        text:
          prompts.length === 1
            ? JSON.stringify({
                related: [
                  { threadId: 'old', reason: 'same rollout' },
                  { threadId: 'unauthorized', reason: 'must ignore' },
                ],
              })
            : JSON.stringify({
                backgrounds: [{ threadId: 'old', background: 'Check the owner checkpoint.', sourceIds: ['old#proof'] }],
              }),
      };
    },
  };
  const source = {
    async caller() {
      return {
        userId: 'owner',
        viewer: { type: 'cat' as const, catId: 'cat' },
        threadId: 'active',
        triggerMessageId: 'trigger',
        invocationId: 'active-invocation',
      };
    },
    async assertCurrent() {},
  };
  const dispatch = (request: unknown) => dispatchThreadOverview(db, source, native, request);
  return {
    prompts,
    db,
    native,
    resolve: () =>
      dispatch({ operation: 'cue.thread_overview.resolve', input: {} }).then(
        memoryThreadOverviewResolveResultSchema.parse,
      ),
    read: (threadId: string, expectedRevision: string) =>
      dispatch({ operation: 'cue.thread_overview.read', input: { threadId, expectedRevision } }).then(
        memoryThreadOverviewReadResultSchema.parse,
      ),
    change: (callback: () => void) => {
      changed = callback;
    },
    amendOpening: () => {
      opening = 'Different source after native latency.';
    },
    revoke: () => {
      sourcesReadable = false;
    },
  };
}

test('F321 builds the complete admitted directory, performs two native rounds, and filters unknown sources', async (t) => {
  const f = fixture(t);
  const result = await f.resolve();
  assert.equal(result.status, 'ready');
  assert.equal(result.records.length, 1);
  assert.deepEqual(result.records[0]?.sourceIds, ['proof']);
  assert.equal(result.records[0]?.overview.revision, revision);
  assert.equal(result.records[0]?.overview.legacy, false);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[0] ?? '', /old\tOwner rollout/);
  assert.match(f.prompts[0] ?? '', /other\tOther/);
  assert.ok(!f.prompts[0]?.includes('active\tActive'));
  assert.match(f.prompts[1] ?? '', /owner checkpoint/);
  assert.deepEqual(await f.read('old', '0'.repeat(64)), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
});

test('F321 rejects an amended exact opening and revocation after the native read', async (t) => {
  const opening = fixture(t);
  opening.change(opening.amendOpening);
  assert.deepEqual(await opening.resolve(), { status: 'not_available', records: [] });

  const source = fixture(t);
  source.change(source.revoke);
  assert.deepEqual(await source.resolve(), { status: 'ready', records: [] });
  assert.deepEqual(await source.read('old', revision), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });
});

test('F321 bounded owner opening produces a drillable historical clue only after provider delivery', async (t) => {
  const f = fixture(t);
  f.db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES ('rebuild')");
  const repository = createThreadOverviewRepository(f.db, 'owner', f.native);
  const storage = { db: f.db, runWrite: async <T>(operation: () => T | Promise<T>) => operation() };
  const cueTools = await createPreparedCueTools(storage, undefined, {
    readOverviewCue: createThreadOverviewCueRead(repository, 'owner'),
  });
  assert.ok(cueTools.overviewHandles);
  const owner = {
    userId: 'owner', threadId: 'active', catId: 'cat', invocationId: 'active-invocation',
    ownerAuthProvenance: 'strict', originTriggerMessageId: 'trigger', async assertCurrent() {},
  } satisfies PluginActionContext;
  const turn = {
    ownerUserId: owner.userId, threadId: owner.threadId, catId: owner.catId, invocationId: owner.invocationId,
    sessionEpoch: 0, triggerMessage: { id: 'trigger', text: 'rollout', origin: 'human' },
    recentMessageRefs: [], turnSignals: { ownerInput: 'interactive' },
    presentationBudget: { maxChars: 12_000, maxFragments: 6 },
    presentation: { phase: 'prepare_presentation', attemptRef: 'attempt-one' },
  } satisfies TurnInitPayload;
  let priorQueuedOwner = true;
  let openingRevision = 'revision-1';
  const threads: Pick<PluginThreadHost, 'get' | 'history'> = {
    async get(threadId) {
      return { id: threadId, createdBy: 'owner', title: 'Active', deepLinkUrl: '/thread/active', createdAt: 1, lastActiveAt: 3, preferredCats: [], featureRefs: [] };
    },
    async history(_threadId, query) {
      if (query.kind === 'inspect') {
        assert.equal(query.messageId, 'trigger');
        return {
          kind: 'inspect', published: true,
          message: {
            id: 'trigger', threadId: 'active', userId: 'owner', catId: null, content: 'rollout', mentions: [],
            timestamp: 3, sourceRevision: openingRevision, from: { kind: 'user', userId: 'owner' },
          },
        };
      }
      assert.equal(query.kind, 'forward');
      assert.equal(query.includeQueuedUserMessages, true);
      return {
        kind: 'forward', scanIncomplete: false, scanned: [
          ...(priorQueuedOwner ? [{ id: 'queued', cursor: 'queued', timestamp: 2, textLength: 0, ownerAuthored: true as const, message: null }] : []),
          { id: 'trigger', cursor: 'trigger', timestamp: 3, textLength: 7, ownerAuthored: true, message: null },
        ],
      };
    },
  };
  const opening = createThreadOverviewOpening(storage, 'owner', threads, repository, cueTools.overviewHandles, () => true);
  t.after(() => opening.close());
  assert.deepEqual(await opening.init(turn, owner), { fragments: [] });
  priorQueuedOwner = false;
  assert.deepEqual(await opening.init({ ...turn, turnSignals: {} }, owner), { fragments: [] });
  assert.deepEqual(await opening.init(turn, { ...owner, ownerAuthProvenance: 'compatibility_fallback' }), { fragments: [] });
  const queued = { ...turn, turnSignals: { ownerInput: 'queued' as const } };
  const prepared = await opening.init(queued, owner);
  const offer = prepared.presentationPlan?.offers[0];
  assert.ok(offer);
  const clue = offer.envelope.segments.clue;
  assert.match(clue ?? '', /Historical thread clue \(T2\): Old thread/);
  assert.match(clue ?? '', /old#proof/);
  const handle = clue?.match(/"handle":"([^"]+)"/)?.[1];
  assert.ok(handle);
  const drill = { operation: 'cue.drill', input: { handle, requestId: 'read-f321' } };
  assert.deepEqual(await cueTools.dispatch(drill, undefined, owner), { status: 409, error: 'presentation_required' });
  const invalidation = {
    ...queued, presentation: undefined,
    turnSignals: { ...queued.turnSignals, lifecycleValidation: {
      fragments: [{ id: offer.opaqueRef, presentationKey: offer.opaqueRef, opaqueRefs: [offer.opaqueRef] }],
    } },
  };
  assert.equal((await opening.init(invalidation, owner)).fragments.length, 1);
  openingRevision = 'revision-2';
  assert.deepEqual(await opening.init(invalidation, owner), { fragments: [] });
  openingRevision = 'revision-1';

  const retry = { ...queued, presentation: { ...queued.presentation, attemptRef: 'attempt-two' } };
  const replayed = await opening.init(retry, owner);
  assert.deepEqual(replayed.presentationPlan?.offers, [offer]);
  const settlement = {
    ownerUserId: owner.userId, threadId: owner.threadId, catId: owner.catId, invocationId: owner.invocationId,
    sessionEpoch: turn.sessionEpoch, phase: 'settle_presentation', attemptRef: retry.presentation.attemptRef,
    deliveredRefs: [offer.opaqueRef], delivery: { generationId: 'actual-provider-generation', occurredAt: offer.validFrom },
  } satisfies TurnProviderSettlePayload;
  assert.deepEqual(await opening.settle(settlement, { ...owner, ownerAuthProvenance: 'unknown' }), { settledRefs: [] });
  assert.deepEqual(await opening.settle({ ...settlement, attemptRef: turn.presentation.attemptRef }, owner), { settledRefs: [] });
  assert.deepEqual(await opening.settle(settlement, owner), { settledRefs: [offer.opaqueRef] });
  assert.deepEqual(await opening.init(retry, owner), { fragments: [] });
  assert.deepEqual(await opening.settle(settlement, owner), { settledRefs: [] });

  const read = await cueTools.dispatch(drill, undefined, owner);
  assert.equal(read.status, 'ok');
  assert.deepEqual(await cueTools.dispatch(drill, undefined, { ...owner, userId: 'foreign' }), { status: 404, error: 'not_available' });
  const direct = createOwnedThreadOverviewRead(repository, 'owner');
  const coordinates = { operation: 'cue.thread_overview.read', input: { threadId: 'old', expectedRevision: revision } };
  assert.equal((await direct(coordinates, owner)).status, 'ok');
  assert.deepEqual(await direct(coordinates, { ...owner, userId: 'foreign' }), { status: 'not_available', invalidationReason: 'scope_revoked' });
  f.revoke();
  assert.deepEqual(await cueTools.dispatch(drill, undefined, owner), { status: 404, error: 'not_available' });
});

test('F321 preserves legacy fallback citations and recall suppression fences', async (t) => {
  const f = fixture(t);
  const fallbackSummary = 'Regenerable source. （来源：other#fallback）';
  const fallback = await f.read('other', createHash('sha256').update(fallbackSummary).digest('hex'));
  assert.equal(fallback.status, 'ok');
  if (fallback.status === 'ok') {
    assert.equal(fallback.payload.legacy, true);
    assert.deepEqual(fallback.payload.sources, [{ threadId: 'other', messageId: 'fallback' }]);
    assert.equal(fallback.payload.summary, fallbackSummary);
  }
  f.db
    .prepare(
      "INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at) VALUES ('thread-old','msg-proof','recall','prepared','today')",
    )
    .run();
  assert.deepEqual(await f.read('old', revision), { status: 'not_available', invalidationReason: 'source_forgotten' });
});
