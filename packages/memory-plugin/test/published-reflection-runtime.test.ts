import assert from 'node:assert/strict';
import test from 'node:test';
import type { TurnEndedPayload } from '@clowder-ai/plugin-contract';
import type {
  PluginActionContext,
  PluginPublishedMessage,
  PluginScheduledActionContext,
  PluginThreadSummary,
} from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../src/evidence-schema-v84.js';
import { MemoryReflectionStore } from '../src/reflection/MemoryReflectionStore.js';
import {
  createPublishedReflectionRuntime,
  PUBLIC_REFLECTION_SCHEDULE,
} from '../src/reflection/published-reflection-runtime.js';

const ownerUserId = 'owner';
const catId = 'reviewer';
const threadId = 'thread';
const invocationId = 'invocation';
const firstRun = Date.parse('2026-12-02T20:15:00Z');
const ownerAt = Date.parse('2026-12-02T15:59:00Z');
const replyAt = Date.parse('2026-12-02T16:01:00Z');
const dayMs = 86_400_000;
const input: TurnEndedPayload = {
  ownerUserId,
  catId,
  threadId,
  invocationId,
  status: 'completed',
  userMessageRef: 'question',
  assistantMessageRef: 'reply',
  durationMs: 1000,
};
const caller: PluginActionContext = {
  userId: ownerUserId,
  catId,
  threadId,
  invocationId,
  async assertCurrent() {},
};

function published(role: 'user' | 'agent', text: string, at: number): PluginPublishedMessage {
  const owner = role === 'user';
  const id = owner ? 'question' : 'reply';
  return {
    id,
    threadId,
    userId: ownerUserId,
    catId: owner ? null : catId,
    content: text,
    mentions: [],
    timestamp: at,
    from: owner ? { kind: 'user', userId: ownerUserId } : { kind: 'agent', catId },
    sourceRevision: id + '-revision',
    publication: {
      explicitPost: false,
      ...(owner ? {} : { responseInvocationId: invocationId }),
      timelineOrderAt: at,
      threadTitle: 'Published fixture',
      sourceDigest: id + '-digest',
      attribution: { speaker: owner ? ownerUserId : catId },
    },
  };
}

async function fixture(t: test.TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(EVIDENCE_SCHEMA_V84);
  const messages = new Map<string, PluginPublishedMessage>([
    ['question', published('user', '我同意先部署已经审查的改动。很想看看历史段落。', ownerAt)],
    ['reply', published('agent', '我决定先安排上线回归验证。', replyAt)],
  ]);
  let thread: PluginThreadSummary = {
    id: threadId,
    createdBy: ownerUserId,
    deepLinkUrl: '/threads/thread',
    title: null,
    createdAt: ownerAt - 1,
    lastActiveAt: replyAt,
    preferredCats: [],
    featureRefs: [],
  };
  let now = firstRun;
  let onRead: (() => void) | undefined;
  const reads: string[] = [];
  const reflection = await createPublishedReflectionRuntime(
    { db, runWrite: async (work) => work() },
    {
      ownerUserId,
      now: () => now,
      threads: {
        async get(id) {
          return id === thread.id ? thread : null;
        },
      },
      async readPublished(reference) {
        assert.equal(reference.threadId, threadId);
        assert.ok('messageId' in reference);
        reads.push(reference.messageId);
        onRead?.();
        return messages.get(reference.messageId) ?? null;
      },
      async assertCurrent() {},
    },
  );
  return {
    db,
    reflection,
    messages,
    reads,
    scope(next: PluginThreadSummary) {
      thread = next;
    },
    get thread() {
      return thread;
    },
    onRead(listener?: () => void) {
      onRead = listener;
    },
    schedule(
      time = now,
      signal = new AbortController().signal,
      contributionId = PUBLIC_REFLECTION_SCHEDULE,
    ): PluginScheduledActionContext {
      now = time;
      return {
        signal,
        schedule: {
          contributionId,
          occurrenceId: String(time),
          scheduledAt: new Date(time).toISOString(),
          timeZone: 'Asia/Shanghai',
        },
      };
    },
  };
}

test('F271 validates exact published Owner/cat turn scope and reflects only completed household dates', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.reflection.capture(input, { ...caller, userId: 'foreign' }), { queued: 0 });
  assert.deepEqual(await f.reflection.capture({ ...input, status: 'failed' }, caller), { queued: 0 });
  f.scope({ ...f.thread, createdBy: 'foreign' });
  assert.deepEqual(await f.reflection.capture(input, caller), { queued: 0 });
  assert.deepEqual(f.reads, []);
  f.scope({ ...f.thread, createdBy: ownerUserId });
  const publishedReply = f.messages.get('reply');
  assert.ok(publishedReply);
  f.messages.set('reply', {
    ...publishedReply,
    publication: { ...publishedReply.publication, responseInvocationId: 'other-turn' },
  });
  assert.deepEqual(await f.reflection.capture(input, caller), { queued: 0 });
  f.messages.set('reply', publishedReply);
  assert.deepEqual(await f.reflection.capture(input, caller), { queued: 2 });
  assert.deepEqual(await f.reflection.capture(input, caller), { queued: 0 });

  const empty = { processed: 0, accepted: 0, duplicates: 0, rejected: 0, unavailable: 0 };
  assert.deepEqual(await f.reflection.runDaily(f.schedule(firstRun, undefined, 'wrong-schedule')), empty);
  assert.deepEqual(await f.reflection.runDaily(f.schedule()), { ...empty, processed: 1, accepted: 1 });
  assert.deepEqual(await f.reflection.runDaily(f.schedule()), empty);
  assert.deepEqual(await f.reflection.runDaily(f.schedule(firstRun + dayMs)), { ...empty, processed: 1, accepted: 1 });
  const candidates = f.db
    .prepare(
      "SELECT authority,activation FROM evidence_docs WHERE anchor LIKE 'reflection-candidate:%' ORDER BY anchor",
    )
    .all();
  assert.deepEqual(candidates, [
    { authority: 'candidate', activation: 'pull_only' },
    { authority: 'candidate', activation: 'pull_only' },
  ]);
  const ledger = f.db
    .prepare(
      'SELECT destination, source_ref_json AS source, normalized_claim AS claim FROM reflection_outputs ORDER BY rowid',
    )
    .all() as { destination: string; source: string; claim: string }[];
  assert.deepEqual(
    ledger.map(({ destination, source }) => [destination, JSON.parse(source).messageId]),
    [
      ['public_evidence', 'question'],
      ['public_evidence', 'reply'],
    ],
  );
  assert.ok(ledger.every(({ claim }) => !claim.includes('很想看看')));
});

test('F271 commits projection and checkpoint together, keeping the checkpoint retryable after abort or a projection error', async (t) => {
  const f = await fixture(t);
  await f.reflection.capture(input, caller);
  const abort = new AbortController();
  f.onRead(() => abort.abort());
  await assert.rejects(f.reflection.runDaily(f.schedule(firstRun, abort.signal)), { name: 'AbortError' });
  f.onRead();
  const checkpoint = () =>
    f.db.prepare("SELECT state FROM reflection_published_checkpoints WHERE message_id = 'question'").pluck().get();
  const count = () => f.db.prepare('SELECT count(*) FROM reflection_outputs').pluck().get();
  assert.equal(checkpoint(), 'pending');
  assert.equal(count(), 0);
  f.db.exec(
    "CREATE TRIGGER fixture_projection_error BEFORE INSERT ON evidence_docs WHEN NEW.anchor LIKE 'reflection-candidate:%' " +
      "BEGIN SELECT RAISE(ABORT, 'fixture projection rejected'); END",
  );
  await assert.rejects(f.reflection.runDaily(f.schedule()), /fixture projection rejected/);
  assert.equal(checkpoint(), 'pending');
  assert.equal(count(), 0);
  f.db.exec('DROP TRIGGER fixture_projection_error');
  assert.deepEqual(await f.reflection.runDaily(f.schedule()), {
    processed: 1,
    accepted: 1,
    duplicates: 0,
    rejected: 0,
    unavailable: 0,
  });
  assert.equal(checkpoint(), 'processed');
  assert.equal(count(), 1);
});

test('F271 rechecks source revision before writing candidates and keeps owner scope in the ledger', async (t) => {
  const f = await fixture(t);
  await f.reflection.capture(input, caller);
  const question = f.messages.get('question');
  assert.ok(question);
  f.messages.set('question', { ...question, sourceRevision: 'new-revision', content: '我不同意这一条临时提案。' });
  const result = await f.reflection.runDaily(f.schedule());
  assert.deepEqual(result, { processed: 1, accepted: 0, duplicates: 0, rejected: 0, unavailable: 1 });
  assert.deepEqual(
    f.db.prepare('SELECT owner_user_id AS owner, state FROM reflection_published_checkpoints ORDER BY event_at').all(),
    [
      { owner: ownerUserId, state: 'unavailable' },
      { owner: ownerUserId, state: 'pending' },
    ],
  );
  assert.equal(f.db.prepare('SELECT count(*) FROM reflection_outputs').pluck().get(), 0);
});

test('F271 keeps repeated canonical claims free and shares the existing household budget with legacy outputs', async (t) => {
  const f = await fixture(t);
  await f.reflection.capture(input, caller);
  assert.equal((await f.reflection.runDaily(f.schedule())).accepted, 1);
  const original = f.messages.get('question');
  assert.ok(original);
  f.messages.set('question', { ...original, sourceRevision: 'metadata-revised' });
  assert.deepEqual(await f.reflection.capture(input, caller), { queued: 1 });
  assert.equal((await f.reflection.runDaily(f.schedule())).duplicates, 1);
  assert.equal(f.db.prepare('SELECT count(*) FROM reflection_outputs').pluck().get(), 1);

  const ledger = new MemoryReflectionStore(f.db);
  const seeded = ledger.acceptBatch({
    ownerUserId,
    catId: 'legacy-cat',
    householdLocalDate: '2026-12-04',
    createdAt: new Date(firstRun + dayMs).toISOString(),
    budget: 5,
    outputs: Array.from({ length: 5 }, (_, index) => ({
      kind: 'desire_cue',
      destination: 'f255_private_cue',
      targetCatId: 'legacy-cat',
      normalizedClaim: 'legacy private cue ' + String(index),
      reason: 'fixture only',
      sourceRef: { threadId: 'legacy-thread', messageId: 'legacy-' + String(index) },
    })),
  });
  assert.equal(seeded.accepted.length, 5);
  assert.deepEqual(await f.reflection.runDaily(f.schedule(firstRun + dayMs)), {
    processed: 1,
    accepted: 0,
    duplicates: 0,
    rejected: 1,
    unavailable: 0,
  });
  assert.equal(ledger.listPendingCues(ownerUserId, 'legacy-cat').length, 5);
});
