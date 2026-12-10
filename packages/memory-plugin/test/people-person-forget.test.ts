import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type MemoryPeoplePersonForgetStore,
  type PersonMemoryDeletionReceipt,
  personIdentitySchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeoplePersonForget } from '../src/operations/people-person-forget.js';
import { personAggregateOwnerRevision } from '../src/people/person-memory-owner-revision.js';

type Reservation = Awaited<ReturnType<MemoryPeoplePersonForgetStore['reservePersonForget']>>;
const owner = 'owner';
const personId = 'person_fixture';
const requestId = 'person_forget_' + 'a'.repeat(40);
const aggregate = {
  person: personIdentitySchema.parse({
    personId,
    ownerUserId: owner,
    displayName: 'Alias',
    privateAliases: ['Alias'],
    status: 'active',
    createdAt: 1,
    sourceRefs: [{ kind: 'message', threadId: 'thread', messageId: 'source' }],
    materializedBy: {
      kind: 'card_approval',
      candidateId: 'person_candidate_origin',
      draftId: 'person_draft_source',
      authorizedAt: 100,
    },
  }),
  claims: [],
  relationships: [],
  events: [],
};
const revision = personAggregateOwnerRevision(aggregate);
const browser = { kind: 'browser_person', personId, requestId, confirmed: true, expectedPersonRevision: revision };
const callback = { kind: 'callback_person', personId, requestId };
const surfaceCounts = { artifacts: 13, aliases: 1, candidates: 3, deferredReceipts: 2 };

function fixture() {
  let currentReservation: Reservation = { status: 'fenced' };
  let durable: PersonMemoryDeletionReceipt | undefined;
  let allow = true;
  let snapshotRevoked = false;
  const observed: string[] = [];
  const store: MemoryPeoplePersonForgetStore = {
    async admitPersonForget() {
      observed.push('admit');
      return allow ? { requestedAt: 400 } : null;
    },
    async reservePersonForget() {
      observed.push('reserve');
      return durable ? { status: 'replayed', receipt: durable } : currentReservation;
    },
    async readPersonForgetSnapshot() {
      observed.push('snapshot');
      return snapshotRevoked
        ? { status: 'conflict' }
        : { status: 'ready', aggregate, snapshotId: 'native', surfaceCounts };
    },
    async finishPersonForget(input) {
      observed.push('finish');
      assert.equal(input.snapshotId, 'native');
      assert.deepEqual(input.receipt.purgedSurfaceCounts, surfaceCounts);
      durable = input.receipt;
      return { status: 'purged', receipt: durable };
    },
    async recordPersonForgetAbsence(input) {
      observed.push('record_absence');
      durable = input.receipt;
      return { status: 'purged', receipt: durable };
    },
    async releasePersonForget() {
      observed.push('release');
    },
  };
  const source = {
    async caller() {
      return { userId: owner, viewer: { type: 'user' as const }, threadId: '', invocationId: 'native' };
    },
    async assertCurrent() {},
  };
  return {
    dispatch: (input: unknown) => dispatchPeoplePersonForget(source, store, { operation: 'people.forget', input }),
    observed,
    reserve: (status: Reservation) => {
      currentReservation = status;
    },
    deny: () => {
      allow = false;
    },
    revoke: () => {
      snapshotRevoked = true;
    },
  };
}

test('F276 person purge compares the aggregate revision and replays the canonical whole-person receipt', async () => {
  const f = fixture();
  assert.deepEqual(await f.dispatch({ ...browser, expectedPersonRevision: 'sha256:' + '0'.repeat(64) }), {
    outcome: 'stale_revision',
  });
  assert.deepEqual(f.observed, ['admit', 'reserve', 'snapshot', 'release']);
  const result = await f.dispatch(browser);
  assert.equal(result.outcome, 'purged');
  if (!('receipt' in result)) assert.fail();
  assert.equal(result.receipt.completedAt, 400);
  assert.deepEqual(await f.dispatch(browser), { outcome: 'replayed', receipt: result.receipt });
  assert.deepEqual(f.observed.slice(4), ['admit', 'reserve', 'snapshot', 'finish', 'admit', 'reserve']);
});

test('F276 whole-person forget enforces exact authorization and the common owner action replay check', async () => {
  const f = fixture();
  f.reserve({ status: 'idempotency_conflict' });
  assert.deepEqual(await f.dispatch(browser), { outcome: 'idempotency_conflict' });
  assert.deepEqual(f.observed, ['admit', 'reserve']);
  f.deny();
  assert.deepEqual(await f.dispatch(callback), { outcome: 'not_available' });
  assert.deepEqual(f.observed, ['admit', 'reserve', 'admit']);
});

test('F276 person forget preserves callback absence and releases only an unsuccessful browser fence', async () => {
  const f = fixture();
  f.reserve({ status: 'absent' });
  assert.deepEqual(await f.dispatch(browser), { outcome: 'not_available' });
  const empty = await f.dispatch(callback);
  assert.equal(empty.outcome, 'purged');
  if (!('receipt' in empty)) assert.fail();
  assert.equal(empty.receipt.verdict, 'already_absent');
  assert.deepEqual(f.observed, ['admit', 'reserve', 'admit', 'reserve', 'record_absence']);

  const pending = fixture();
  pending.revoke();
  assert.deepEqual(await pending.dispatch(browser), { outcome: 'mutation_unavailable' });
  assert.deepEqual(pending.observed, ['admit', 'reserve', 'snapshot', 'release']);
});
