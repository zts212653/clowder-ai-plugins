import assert from 'node:assert/strict';
import test from 'node:test';
import {
  captureCandidateIdSchema,
  type MemoryPeopleProposalForgetReadStore,
  type MemoryPeopleProposalForgetWriteStore,
  type PeopleProposalForgetFinish,
  type PersonMemoryDeletionReceipt,
} from '@clowder-ai/plugin-memory-contract/people';
import {
  dispatchPeopleProposalForget,
  dispatchPeopleProposalForgetInspect,
} from '../src/operations/people-proposal-forget.js';

const root = captureCandidateIdSchema.parse('person_candidate_root');
const terminal = captureCandidateIdSchema.parse('person_candidate_terminal');
const requestId = 'person_forget_' + 'a'.repeat(40);
const owner = 'owner';

function fixture() {
  const records = new Map<string, string>([
    [
      root,
      JSON.stringify({ candidateId: root, ownerUserId: owner, state: 'withdrawn', replacedByProposalId: terminal }),
    ],
    [
      terminal,
      JSON.stringify({ candidateId: terminal, ownerUserId: owner, state: 'rejected', replacesProposalId: root }),
    ],
  ]);
  const plans: PeopleProposalForgetFinish[] = [];
  let receipt: PersonMemoryDeletionReceipt | null = null;
  let allowed = true;
  let conflict = false;
  let races = 0;
  const read: MemoryPeopleProposalForgetReadStore = {
    async admitProposalForgetInspect() {
      return allowed;
    },
    async readProposalForgetValue({ family, id }) {
      if (family === 'candidate') return records.get(id) ?? null;
      if (family === 'candidateOwner') return records.has(id) ? owner : null;
      return null;
    },
    async readProposalForgetDisposition() {
      assert.fail('unexpected disposition');
    },
  };
  const write: MemoryPeopleProposalForgetWriteStore = {
    async admitProposalForget() {
      return allowed ? { requestedAt: 500 } : null;
    },
    async readProposalForgetReceipt() {
      return receipt;
    },
    async reserveProposalForget(input) {
      assert.equal(input.rootProposalId, root);
      races++;
      return { status: conflict ? 'conflict' : 'fenced' };
    },
    async finishProposalForget(plan) {
      assert.equal(plan.rootProposalId, root);
      assert.equal(plan.proposalId, terminal);
      assert.deepEqual(
        plan.lineage.map(({ proposalId, raw }) => [proposalId, raw]),
        [...records],
      );
      assert.deepEqual(plan.deferred, []);
      assert.equal(plan.disposition, undefined);
      plans.push(plan);
      records.clear();
      receipt = plan.receipt;
      return { outcome: 'purged', receipt };
    },
    async recordProposalForgetAbsence(input) {
      assert.equal(records.has(input.proposalId), false);
      receipt = input.receipt;
      return { outcome: 'already_absent', receipt };
    },
  };
  const host = {
    async caller() {
      return { userId: owner, viewer: { type: 'user' as const }, invocationId: 'test', threadId: '' };
    },
    async assertCurrent() {},
  };
  const forget = (input: unknown) =>
    dispatchPeopleProposalForget(host, read, write, { operation: 'people.forget', input });
  return {
    records,
    plans,
    forget,
    races: () => races,
    deny: () => {
      allowed = false;
    },
    collide: () => {
      conflict = true;
    },
    preview: () =>
      dispatchPeopleProposalForgetInspect(host, read, {
        operation: 'people.forget',
        input: { inspect: true, proposalId: terminal },
      }),
  };
}

test('exact proposal purge closes the complete lineage and replays the one durable receipt', async () => {
  const { preview, forget, plans } = fixture();
  const observed = await preview();
  assert.equal(observed.outcome, 'eligible');
  if (observed.outcome !== 'eligible') assert.fail();
  assert.deepEqual(observed.proposalIds, [root, terminal]);
  const input = {
    kind: 'browser_proposal',
    confirmed: true,
    requestId,
    proposalId: terminal,
    expectedRevision: observed.revision,
  };
  const written = await forget(input);
  assert.equal(written.outcome, 'purged');
  assert.deepEqual(await forget({ ...input, expectedRevision: 'sha256:' + '0'.repeat(64) }), written);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0]?.receipt.purgedSurfaceCounts, {
    candidates: 2,
    deferredReceipts: 0,
    dispositionEntries: 0,
  });
});

test('stale confirmation, unavailable authority and an occupied fence prevent planning a purge', async () => {
  const { preview, forget, deny, collide, plans, races } = fixture();
  const observed = await preview();
  if (observed.outcome !== 'eligible') assert.fail();
  const input = {
    kind: 'browser_proposal',
    confirmed: true,
    requestId,
    proposalId: terminal,
    expectedRevision: observed.revision,
  };
  assert.deepEqual(await forget({ ...input, expectedRevision: 'sha256:' + '0'.repeat(64) }), {
    outcome: 'stale_revision',
  });
  assert.equal(races(), 0);
  collide();
  assert.deepEqual(await forget(input), { outcome: 'conflict' });
  deny();
  assert.deepEqual(await forget({ kind: 'callback_proposal', requestId, proposalId: terminal }), {
    outcome: 'conflict',
  });
  assert.equal(races(), 1);
  assert.deepEqual(plans, []);
});

test('callback request records one absence and cannot purge a person-bound proposal', async () => {
  const { records, forget, plans, races } = fixture();
  const original = records.get(terminal);
  if (!original) assert.fail();
  records.set(terminal, JSON.stringify({ ...JSON.parse(original), targetPersonId: 'person_known' }));
  const input = { kind: 'callback_proposal', requestId, proposalId: terminal };
  assert.deepEqual(await forget(input), { outcome: 'person_bound' });
  assert.equal(races(), 0);
  records.clear();
  const absent = await forget(input);
  assert.equal(absent.outcome, 'already_absent');
  assert.deepEqual(await forget(input), absent);
  assert.deepEqual(plans, []);
});
