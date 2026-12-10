import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { type TestContext, test } from 'node:test';
import type { ProfileReadUsageRequest } from '@clowder-ai/plugin-memory-contract/profile';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../dist/evidence-schema-v84.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import type { MemoryHostPorts } from '../src/host-port.js';
import { dispatchProfile } from '../src/operations/profile.js';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import { ProfileMemoryLifecycleStore } from '../src/profile/ProfileMemoryLifecycleStore.js';

const userId = 'owner-1';
const catId = 'codex';
const now = 1_800_000_000_000;
const revision = `sha256:${'a'.repeat(64)}`;
const invocation = {
  userId,
  viewer: { type: 'cat', catId },
  threadId: 'invocation-thread',
  invocationId: 'child-invocation',
} satisfies Awaited<ReturnType<MemoryHostPorts['memorySource']['caller']>>;
const invocationRead = {
  operation: 'profile.read_usage',
  input: { principalKind: 'invocation', memoryId: 'primer:codex', revision, requestId: 'same-read' },
} satisfies ProfileReadUsageRequest;

function expectedId(owner: string, cat: string, requestId: string) {
  return (
    'profile-read-' +
    createHash('sha256')
      .update(JSON.stringify([owner, cat, requestId]))
      .digest('hex')
  );
}

function fixture(t: TestContext) {
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => db.close());
  db.exec(EVIDENCE_SCHEMA_V84);
  const store = new ProfileMemoryLifecycleStore({ db, repository: new FileProfileRepository({ dataDir: tmpdir() }) });
  t.mock.method(store, 'get', () => {
    throw new Error('A read receipt must reference only the returned snapshot');
  });
  const storage = {
    db,
    async runWrite<T>(work: () => T | Promise<T>) {
      return work();
    },
  };
  const admit = async () => {};
  const rows = () => db.prepare('SELECT * FROM profile_read_events ORDER BY event_id').all();
  const clock = t.mock.method(Date, 'now', () => now);
  const run = (input: unknown, caller: Awaited<ReturnType<MemoryHostPorts['memorySource']['caller']>> = invocation) =>
    dispatchProfile(store, storage, { caller: async () => caller, assertCurrent: admit }, input);
  return { db, store, storage, rows, clock, run };
}

test('invocation acknowledgment keeps the previous receipt identifier, parent attribution and timestamp', async (t) => {
  const f = fixture(t);
  const input = { ...invocationRead.input, parentInvocationId: 'parent-invocation' };
  assert.equal(await f.run({ ...invocationRead, input }), 'recorded');
  assert.deepEqual(f.rows(), [
    {
      event_id: expectedId(userId, catId, input.requestId),
      owner_user_id: userId,
      consumer_cat_id: catId,
      memory_id: input.memoryId,
      source_revision: revision,
      principal_kind: 'invocation',
      thread_id: invocation.threadId,
      invocation_id: 'parent-invocation',
      occurred_at: now,
    },
  ]);
  const before = f.rows();
  f.clock.mock.mockImplementation(() => now + 300);
  assert.equal(
    await f.run(
      {
        ...invocationRead,
        input: {
          ...invocationRead.input,
          principalKind: 'agent_key',
        },
      },
      { ...invocation, threadId: 'later-thread', invocationId: 'later-invocation' },
    ),
    'recorded',
  );
  assert.equal(await f.run({ ...invocationRead, input: { ...input, memoryId: 'corpus' } }), 'conflict');
  assert.equal(
    await f.run({
      ...invocationRead,
      input: { ...input, revision: `sha256:${'b'.repeat(64)}` },
    }),
    'conflict',
  );
  assert.deepEqual(f.rows(), before);
});

test('old Agent Key rows replay and fresh Agent Key rows have null origin coordinates', async (t) => {
  const f = fixture(t);
  const input = { ...invocationRead.input, principalKind: 'agent_key' } as const;
  f.db
    .prepare(`
    INSERT INTO profile_read_events
      (event_id, owner_user_id, consumer_cat_id, memory_id, source_revision, principal_kind, thread_id, invocation_id, occurred_at)
    VALUES (?, ?, ?, ?, ?, 'agent_key', NULL, NULL, ?)
  `)
    .run(expectedId(userId, catId, input.requestId), userId, catId, input.memoryId, revision, now - 100);
  const before = f.rows();
  assert.equal(await f.run(invocationRead), 'recorded');
  assert.deepEqual(f.rows(), before);
  assert.equal(await f.run({ ...invocationRead, input: { ...input, requestId: 'other-read' } }), 'recorded');
  assert.deepEqual(
    f.db
      .prepare(
        'SELECT principal_kind, thread_id, invocation_id, occurred_at FROM profile_read_events WHERE event_id = ?',
      )
      .get(expectedId(userId, catId, 'other-read')),
    {
      principal_kind: 'agent_key',
      thread_id: null,
      invocation_id: null,
      occurred_at: now,
    },
  );
});

test('the carrier separates cats and owners and supplies an invocation fallback when there is no parent', async (t) => {
  const f = fixture(t);
  assert.equal(await f.run(invocationRead), 'recorded');
  assert.equal(await f.run(invocationRead, { ...invocation, userId: 'another-owner' }), 'recorded');
  assert.equal(
    await f.run(invocationRead, { ...invocation, viewer: { type: 'cat', catId: 'another-cat' } }),
    'recorded',
  );
  const rows = f.db.prepare('SELECT event_id, invocation_id FROM profile_read_events ORDER BY event_id').all();
  assert.deepEqual(
    rows,
    [
      expectedId(userId, catId, 'same-read'),
      expectedId('another-owner', catId, 'same-read'),
      expectedId(userId, 'another-cat', 'same-read'),
    ]
      .sort()
      .map((event_id) => ({ event_id, invocation_id: invocation.invocationId })),
  );
});

test('unexpected wire authority fields and browser Owner callers are refused before write', async (t) => {
  const f = fixture(t);
  const queued = t.mock.method(f.storage, 'runWrite');
  await assert.rejects(
    f.run({
      ...invocationRead,
      input: { ...invocationRead.input, principalKind: 'agent_key', parentInvocationId: 'forged-parent' },
    }),
    /parentInvocationId/,
  );
  await assert.rejects(
    f.run({
      ...invocationRead,
      input: { ...invocationRead.input, ownerUserId: 'foreign', catId: 'forged', threadId: 'forged' },
    }),
    /ownerUserId|catId|threadId/,
  );
  await assert.rejects(
    f.run(invocationRead, { ...invocation, viewer: { type: 'user' } }),
    /profile_callback_scope_required/,
  );
  assert.equal(queued.mock.callCount(), 0);
  assert.deepEqual(f.rows(), []);
});

test('an admitted caller revoked while queued leaves no Profile acknowledgment', async (t) => {
  const f = fixture(t);
  let admit = true;
  let markQueued!: () => void;
  let releaseWrite!: () => void;
  const queued = new Promise<void>((done) => {
    markQueued = done;
  });
  const continueWrite = new Promise<void>((done) => {
    releaseWrite = done;
  });
  const storage = {
    db: f.db,
    async runWrite<T>(work: () => T | Promise<T>) {
      markQueued();
      await continueWrite;
      return work();
    },
  };
  const response = dispatchProfile(
    f.store,
    storage,
    {
      caller: async () => invocation,
      async assertCurrent() {
        if (!admit) throw new Error('Profile read authorization revoked');
      },
    },
    invocationRead,
  );
  await queued;
  admit = false;
  releaseWrite();
  await assert.rejects(response, /authorization revoked/);
  assert.deepEqual(f.rows(), []);
});
