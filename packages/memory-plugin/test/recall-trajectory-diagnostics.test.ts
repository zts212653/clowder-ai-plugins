import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { MemoryRecallTrajectoryRequest } from '@clowder-ai/plugin-memory-contract/recall';
import type { PluginMessage } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../dist/evidence-schema-v84.js';
import { createOwnedRecallTrajectorySource, dispatchRecallTrajectory } from '../dist/operations/recall-trajectories.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';

const now = 1_800_000_000_000;
const list = { operation: 'recall.trajectories.list', input: { days: 30, limit: 50 } } as const;
const pending = { operation: 'recall.trajectories.verify_pending', input: { days: 30 } } as const;
const explicit = (trajectoryId: string) => ({
  operation: 'recall.trajectories.signals',
  input: { trajectoryId, signals: ['ci_passed', 'pr_merged', 'ci_passed'] },
});
const authorized = (threadIds: string[], ownedDefaultInvocations: string[] = []) => ({
  assertCurrent: async () => {},
  admitRecallTrajectory: async (_request: MemoryRecallTrajectoryRequest) => ({
    threadIds: threadIds.filter((threadId) => threadId !== 'default'),
    allowSharedDefault: threadIds.includes('default'),
  }),
  isOwnedRecallTrajectoryInvocation: async ({ invocationId }: { invocationId: string }) =>
    ownedDefaultInvocations.includes(invocationId),
  readRecallTrajectoryDecisionFacts: async (_input: {
    threadId: string;
  }): Promise<{
    cvoAccepted: boolean;
    reviewerApproved: boolean;
  } | null> => null,
});

function fixture(t: TestContext) {
  t.mock.method(Date, 'now', () => now);
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => db.close());
  db.exec(EVIDENCE_SCHEMA_V84);
  const insert = db.prepare(`
    INSERT INTO task_trajectories (
      trajectory_id, invocation_id, thread_id, cat_id, task_context, search_event_ids_json,
      files_read_json, files_modified_json, total_token_cost, duration, created_at, updated_at
    ) VALUES (?, ?, ?, 'codex', ?, '["search"]', '["read.txt"]', '["write.txt"]', 13, 200, ?, ?)
  `);
  const add = (id: string, thread: string, age: number) => {
    insert.run(id, 'inv-' + id, thread, id + '-context', now - age, now - age);
  };
  const record = db.prepare(`
    INSERT INTO recall_events (
      recall_id, cat_id, invocation_id, tool_name, query, candidates_json, consumed_json, timestamp, thread_id
    ) VALUES (?, 'codex', ?, 'search_evidence', 'query', '[]', '[]', ?, ?)
  `);
  const storage = {
    db,
    async runWrite<T>(effect: () => T | Promise<T>) {
      return effect();
    },
  };
  return {
    db,
    storage,
    add,
    recall(id: string, trajectoryId: string, threadId: string) {
      record.run(id, 'inv-' + trajectoryId, now - 1, threadId);
    },
  };
}

test('lists preserve renderer fields and filters for owned/shared trajectories only', async (t) => {
  const f = fixture(t);
  f.add('own', 'owned', 500);
  f.add('shared', 'default', 300);
  f.add('private-other', 'foreign', 20);
  const visible = authorized(['owned', 'default'], ['inv-shared']);
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, visible, list), {
    trajectories: ['shared', 'own'].map((id, index) => ({
      trajectoryId: id,
      invocationId: 'inv-' + id,
      threadId: index === 0 ? 'default' : 'owned',
      catId: 'codex',
      taskContext: id + '-context',
      searchEventIds: ['search'],
      filesRead: ['read.txt'],
      filesModified: ['write.txt'],
      outputVerified: false,
      outputVerifiedSignals: [],
      totalTokenCost: 13,
      duration: 200,
      createdAt: now - (index === 0 ? 300 : 500),
      updatedAt: now - (index === 0 ? 300 : 500),
    })),
  });
  assert.deepEqual(
    await dispatchRecallTrajectory(f.storage, visible, {
      ...list,
      input: { ...list.input, invocationId: 'inv-private-other', catId: 'codex', verified: false, limit: 1 },
    }),
    { trajectories: [] },
  );
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, authorized([]), list), { trajectories: [] });
  await assert.rejects(
    dispatchRecallTrajectory(f.storage, visible, {
      ...list,
      input: { ...list.input, threadIds: ['foreign'] },
    }),
    /threadIds/,
  );
});

test('explicit signals check the live write grant and preserve duplicates and ordering', async (t) => {
  const f = fixture(t);
  f.add('own', 'owned', 500);
  f.add('other', 'foreign', 300);
  const visible = authorized(['owned']);
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, visible, explicit('own')), {
    status: 'ok',
    trajectoryId: 'own',
    signals: ['ci_passed', 'pr_merged', 'ci_passed'],
  });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, visible, explicit('other')), { status: 'missing' });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, visible, explicit('absent')), { status: 'missing' });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, authorized([]), explicit('own')), { status: 'missing' });
  const records = f.db
    .prepare(`
    SELECT trajectory_id, output_verified, output_verified_signals_json, updated_at
    FROM task_trajectories ORDER BY trajectory_id
  `)
    .all();
  assert.deepEqual(records, [
    {
      trajectory_id: 'other',
      output_verified: 0,
      output_verified_signals_json: '[]',
      updated_at: now - 300,
    },
    {
      trajectory_id: 'own',
      output_verified: 1,
      output_verified_signals_json: '["ci_passed","pr_merged","ci_passed"]',
      updated_at: now,
    },
  ]);
});

test('verify-pending uses only visible decision facts and stable signal rules', async (t) => {
  const f = fixture(t);
  f.add('strong', 'owned', 500);
  f.add('weak', 'owned-weak', 450);
  f.add('shared', 'default', 300);
  f.add('gone', 'retired', 200);
  f.add('hidden', 'foreign', 100);
  f.recall('legacy-event', 'strong', '');
  f.recall('weak-event', 'weak', 'owned-weak');
  f.recall('other-invocation-row', 'shared', 'foreign');
  const seen: string[] = [];
  const visible = {
    ...authorized(['owned', 'owned-weak', 'default', 'retired'], ['inv-shared']),
    async readRecallTrajectoryDecisionFacts({ threadId }: { threadId: string }) {
      seen.push(threadId);
      if (threadId === 'retired') return null;
      return { cvoAccepted: threadId === 'owned', reviewerApproved: threadId !== 'owned-weak' };
    },
  };
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, visible, pending), { checked: 4, verified: 2 });
  assert.deepEqual(seen, ['owned', 'owned-weak', 'default', 'retired']);
  assert.deepEqual(
    f.db
      .prepare(`
    SELECT trajectory_id, output_verified_signals_json FROM task_trajectories WHERE output_verified = 1 ORDER BY trajectory_id
  `)
      .all(),
    [
      { trajectory_id: 'shared', output_verified_signals_json: '["reviewer_approved"]' },
      {
        trajectory_id: 'strong',
        output_verified_signals_json: '["invocation_succeeded","cvo_accepted","reviewer_approved"]',
      },
    ],
  );
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, visible, pending), { checked: 2, verified: 0 });
});

test('scope is applied before the 100 oldest candidate cap', async (t) => {
  const f = fixture(t);
  f.add('foreign', 'foreign', 10_000);
  for (let index = 0; index < 102; index++) f.add('row-' + index, 'owned-' + index, 2000 - index);
  const deniedOrder: string[] = [];
  const visible = {
    ...authorized(Array.from({ length: 102 }, (_, index) => 'owned-' + index)),
    async readRecallTrajectoryDecisionFacts({ threadId }: { threadId: string }) {
      deniedOrder.push(threadId);
      return { cvoAccepted: false, reviewerApproved: false };
    },
  };
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, visible, pending), { checked: 100, verified: 0 });
  assert.deepEqual(
    deniedOrder,
    Array.from({ length: 100 }, (_, index) => 'owned-' + index),
  );
});

test('shared default requires exact invocation ownership before public limits and SQLite writes', async (t) => {
  const f = fixture(t);
  f.add('owner-on-default', 'default', 1000);
  for (let index = 0; index < 110; index++) f.add('older-foreign-' + index, 'default', 2000 + index);
  for (let index = 0; index < 25; index++) f.add('newer-foreign-' + index, 'default', 500 - index);
  f.recall('owned-source', 'owner-on-default', 'default');
  const proven = authorized(['default'], ['inv-owner-on-default']);
  const grant = {
    ...proven,
    async readRecallTrajectoryDecisionFacts(coordinate: { threadId: string; invocationId: string }) {
      assert.deepEqual(coordinate, { threadId: 'default', invocationId: 'inv-owner-on-default' });
      return { cvoAccepted: true, reviewerApproved: false };
    },
  };

  const one = await dispatchRecallTrajectory(f.storage, grant, { ...list, input: { days: 30, limit: 1 } });
  assert.ok('trajectories' in one && one.trajectories);
  assert.deepEqual(
    one.trajectories.map((row) => row.trajectoryId),
    ['owner-on-default'],
  );
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, grant, explicit('newer-foreign-0')), {
    status: 'missing',
  });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, grant, explicit('missing')), { status: 'missing' });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, grant, pending), { checked: 1, verified: 1 });
  assert.equal(
    f.db
      .prepare("SELECT output_verified_signals_json FROM task_trajectories WHERE trajectory_id = 'owner-on-default'")
      .pluck()
      .get(),
    '["invocation_succeeded","cvo_accepted"]',
  );
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM task_trajectories WHERE output_verified = 1').pluck().get(), 1);
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, grant, explicit('owner-on-default')), {
    status: 'ok',
    trajectoryId: 'owner-on-default',
    signals: ['ci_passed', 'pr_merged', 'ci_passed'],
  });
  const broadDefault = {
    ...proven,
    admitRecallTrajectory: async () => ({ threadIds: ['default'] }),
  };
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, broadDefault, list), { trajectories: [] });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, broadDefault, explicit('owner-on-default')), {
    status: 'missing',
  });
});

test('native trajectory proves shared lineage and grades only the last 50 visible messages by canonical authorship', async (t) => {
  const f = fixture(t);
  f.add('legacy-private', 'owned', 600);
  f.add('own-shared', 'shared', 500);
  f.add('wrong-shared', 'shared', 400);
  f.add('old-shared', 'shared', 300);
  f.add('other-private', 'foreign', 200);
  f.recall('exact-recall', 'own-shared', 'shared');
  const thread = (id: string, createdBy: string) => ({
    id,
    createdBy,
    deepLinkUrl: '/threads/' + id,
    title: id,
    createdAt: 0,
    lastActiveAt: 1,
    preferredCats: [],
    featureRefs: [],
  });
  const threads = [thread('owned', 'owner'), thread('shared', 'system'), thread('foreign', 'other')];
  const messages = new Map<string, PluginMessage>();
  const record = (threadId: string, content: string, from: PluginMessage['from'], userId = 'owner') => {
    const id = 'message-' + messages.size;
    messages.set(id, {
      id,
      threadId,
      userId,
      catId: from?.kind === 'agent' ? from.catId : null,
      content,
      mentions: [],
      timestamp: messages.size,
      sourceRevision: 'revision',
      from,
    });
    return id;
  };
  const mine = { kind: 'user', userId: 'owner' } as const;
  const reviewer = { kind: 'agent', catId: 'reviewer' } as const;
  const outsideWindow = record('owned', 'please merge', mine);
  record('owned', 'LGTM', reviewer);
  for (let index = 0; index < 48; index++) record('owned', 'follow-up', mine);
  record('owned', 'not approved', reviewer);
  record('shared', 'do not merge', mine);
  record('shared', 'not approved', reviewer);
  record('shared', '看了，没问题', mine);
  record('shared', '可以合入吧', mine);
  record('shared', 'Round 3: APPROVED', reviewer);
  const hidden = record('shared', 'not approved', reviewer);
  record('shared', '别合入', { kind: 'user', userId: 'other' }, 'other');
  record('shared', 'do not merge', { kind: 'plugin' });
  let caller = 'owner';
  let revokeOnRead = false;
  let revoked = false;
  const seenThreads: string[] = [];
  const seenMessages: string[] = [];
  const native = createOwnedRecallTrajectorySource(
    'owner',
    {
      async caller() {
        return { userId: caller, viewer: { type: 'user' as const }, invocationId: 'http', threadId: 'default' };
      },
      async assertCurrent() {
        if (revoked) throw new Error('request revoked');
      },
    },
    {
      async list() {
        return threads;
      },
      async get(id) {
        return threads.find((entry) => entry.id === id) ?? null;
      },
      async invocationBinding(id) {
        if (id === 'inv-own-shared') return { kind: 'owned', threadId: 'shared' };
        if (id === 'inv-wrong-shared') return { kind: 'owned', threadId: 'owned' };
        return { kind: 'unverified' };
      },
      async readMessages(id, options) {
        assert.deepEqual(options, { limit: 50 });
        seenThreads.push(id);
        return [...messages.values()]
          .filter(({ threadId }) => threadId === id)
          .slice(-options.limit)
          .map(({ id, timestamp, content }) => ({ id, timestamp, content, sender: { kind: 'owner' as const } }));
      },
    },
    {
      async get(id) {
        seenMessages.push(id);
        if (revokeOnRead) revoked = true;
        return id === hidden ? null : (messages.get(id) ?? null);
      },
    },
  );
  assert.ok(native);
  const read = await dispatchRecallTrajectory(f.storage, native, list);
  assert.ok('trajectories' in read && read.trajectories);
  assert.deepEqual(
    read.trajectories.map(({ trajectoryId }) => trajectoryId),
    ['own-shared', 'legacy-private'],
  );
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, native, explicit('old-shared')), { status: 'missing' });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, native, explicit('wrong-shared')), { status: 'missing' });
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, native, explicit('other-private')), { status: 'missing' });

  revokeOnRead = true;
  await assert.rejects(dispatchRecallTrajectory(f.storage, native, pending), /request revoked/);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM task_trajectories WHERE output_verified = 1').pluck().get(), 0);
  revokeOnRead = revoked = false;
  seenThreads.length = seenMessages.length = 0;
  assert.deepEqual(await dispatchRecallTrajectory(f.storage, native, pending), { checked: 2, verified: 1 });
  assert.deepEqual(seenThreads, ['owned', 'shared']);
  assert.equal(seenMessages.includes(outsideWindow), false);
  assert.deepEqual(
    f.db
      .prepare('SELECT trajectory_id, output_verified_signals_json FROM task_trajectories WHERE output_verified = 1')
      .all(),
    [
      {
        trajectory_id: 'own-shared',
        output_verified_signals_json: '["invocation_succeeded","cvo_accepted","reviewer_approved"]',
      },
    ],
  );
  assert.equal(
    ((await dispatchRecallTrajectory(f.storage, native, explicit('own-shared'))) as { status: string }).status,
    'ok',
  );
  caller = 'other';
  await assert.rejects(dispatchRecallTrajectory(f.storage, native, list), /recall_owner_required/);
});
