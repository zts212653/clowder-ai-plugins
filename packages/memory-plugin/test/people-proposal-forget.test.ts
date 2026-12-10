import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  type MemoryPeopleProposalForgetReadStore,
  type PeopleProposalForgetKey,
  buildHumanDispositionLedgerReceipt,
  humanDispositionLedgerEntrySchema,
  peopleProposalForgetPreviewSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleProposalForgetInspect } from '../src/operations/people-proposal-forget.js';
import { PersonMemoryKeys } from '../src/people/person-memory-keys.js';

const owner = 'fixture-owner';
const root = 'person_candidate_fixture_root';
const leaf = 'person_candidate_fixture_leaf';
const subject = 'fixture-subject';
const handle = (kind: string, byte: number) => 'f281_' + kind + '_' + Buffer.alloc(32, byte).toString('base64url');

function fixture() {
  const records = new Map<string, string>([
    ['candidate:' + root, JSON.stringify({
      candidateId: root, ownerUserId: owner, state: 'withdrawn', replacedByProposalId: leaf,
    }, null, 2)],
    ['candidate:' + leaf, JSON.stringify({
      candidateId: leaf, ownerUserId: owner, state: 'rejected', replacesProposalId: root, publication: { state: 'anchored' },
    })],
    ['candidateOwner:' + root, owner],
    ['candidateOwner:' + leaf, owner],
  ]);
  const reads: PeopleProposalForgetKey[] = [];
  let ledger = { receiptRaw: null as string | null, ownerScore: null as string | null, subjectScore: null as string | null };
  let allowed = true;
  let current = true;
  const read: MemoryPeopleProposalForgetReadStore = {
    async admitProposalForgetInspect({ proposalId }) {
      assert.equal(proposalId === root || proposalId === leaf, true);
      return allowed;
    },
    async readProposalForgetValue(key) {
      assert.equal(allowed, true);
      reads.push(key);
      return records.get(key.family + ':' + key.id) ?? null;
    },
    async readProposalForgetDisposition({ receiptRef, subjectRef }) {
      assert.equal(receiptRef, handle('receipt', 4));
      assert.equal(subjectRef, subject);
      return ledger;
    },
  };
  const dispatch = (proposalId = leaf, viewer: 'cat' | 'user' = 'user') => dispatchPeopleProposalForgetInspect({
    async caller() {
      return {
        viewer: viewer === 'user' ? { type: 'user' } : { type: 'cat', catId: 'fixture-cat' },
        userId: owner, threadId: 'thread', invocationId: 'owner-preview',
      };
    },
    async assertCurrent() { assert.equal(current, true); },
  }, read, { operation: 'people.forget', input: { proposalId, inspect: true } }).then((value) =>
    peopleProposalForgetPreviewSchema.parse(value));
  return {
    read, records, reads, dispatch,
    deny() { allowed = false; },
    invalidate() { current = false; },
    setLedger(next: typeof ledger) { ledger = next; },
    revision: () => 'sha256:' + createHash('sha256').update(JSON.stringify([
      [root, records.get('candidate:' + root)],
      [leaf, records.get('candidate:' + leaf)],
    ])).digest('hex'),
  };
}

test('F276 forget preview returns the legacy byte-exact root-to-leaf revision from either end', async () => {
  const f = fixture();
  const expected = { outcome: 'eligible', count: 2, revision: f.revision(), proposalIds: [root, leaf] };
  assert.deepEqual(await f.dispatch(), expected);
  assert.deepEqual(await f.dispatch(root), expected);
  const prior = f.records.get('candidate:' + leaf)!;
  f.records.set('candidate:' + leaf, prior + '\n');
  assert.deepEqual(await f.dispatch(), { ...expected, revision: f.revision() });
  assert.notEqual(f.revision(), expected.revision);
});

test('F276 forget preview rejects foreign, live, staged and cross-bound proposals', async () => {
  const f = fixture();
  assert.deepEqual(await f.dispatch(leaf, 'cat'), { outcome: 'absent' });
  assert.equal(f.reads.length, 0);
  f.deny();
  assert.deepEqual(await f.dispatch(), { outcome: 'absent' });
  assert.equal(f.reads.length, 0);

  const foreign = fixture();
  foreign.records.set('candidate:' + leaf, JSON.stringify({ candidateId: leaf, ownerUserId: 'other', state: 'rejected' }));
  assert.deepEqual(await foreign.dispatch(), { outcome: 'absent' });

  const bound = fixture();
  bound.records.set('candidatePerson:' + root, 'person_fixture');
  assert.deepEqual(await bound.dispatch(), { outcome: 'person_bound' });

  const changed = fixture();
  for (const [state, publication] of [['pending_approval', 'anchored'], ['rejected', 'tombstoned']]) {
    changed.records.set('candidate:' + leaf, JSON.stringify({
      candidateId: leaf, ownerUserId: owner, state, replacesProposalId: root, publication: { state: publication },
    }));
    assert.deepEqual(await changed.dispatch(root), { outcome: 'conflict' });
  }
  changed.records.set('candidate:' + leaf, JSON.stringify({
    candidateId: leaf, ownerUserId: owner, state: 'rejected', replacesProposalId: leaf,
  }));
  assert.deepEqual(await changed.dispatch(), { outcome: 'conflict' });
});

test('F276 forget preview checks F281 receipt/index consistency and the live request after reads', async () => {
  const f = fixture();
  const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, root);
  const opaqueLineageHandle = handle('lineage', 1);
  const receiptRef = handle('receipt', 4);
  const entry = humanDispositionLedgerEntrySchema.parse({
    episode: {
      interactionKind: 'person_memory_capture', decision: 'rejected', subjectRef: subject, ownerUserId: owner,
      producerCatId: 'cat', decidedAt: 150, sourceRef: receiptRef,
    },
  });
  f.records.set('candidate:' + leaf, JSON.stringify({
    candidateId: leaf, ownerUserId: owner, state: 'rejected', replacesProposalId: root,
    dispositionLineageBindingKey: bindingKey, humanDispositionLedgerEntry: entry,
  }));
  const receiptRaw = JSON.stringify(buildHumanDispositionLedgerReceipt(entry));
  f.records.set('dispositionBinding:' + root, JSON.stringify({
    version: 1, ownerUserId: owner, purgeScope: 'exact_proposal', rootCandidateId: root, currentCandidateId: leaf,
    opaqueLineageHandle, latestDecisionReceiptHandle: receiptRef,
    currentOpaqueProposalHandle: handle('proposal', 2), currentOpaqueSupersessionHandle: handle('supersession', 3),
  }));
  f.records.set('dispositionLineageLocator:' + opaqueLineageHandle, JSON.stringify({
    bindingKey, purgeScope: 'exact_proposal', rootCandidateId: root,
  }));
  f.records.set('dispositionDecisionLocator:' + receiptRef, JSON.stringify({
    bindingKey, purgeScope: 'exact_proposal', rootCandidateId: root, candidateKey: PersonMemoryKeys.candidate(owner, leaf),
  }));
  f.setLedger({ receiptRaw, ownerScore: '150', subjectScore: '151' });
  await assert.rejects(f.dispatch(), /F281 receipt\/index invariant failed/);
  f.setLedger({ receiptRaw, ownerScore: '150', subjectScore: '150' });
  assert.deepEqual(await f.dispatch(), { outcome: 'eligible', count: 2, revision: f.revision(), proposalIds: [root, leaf] });
  const get = f.read.readProposalForgetValue;
  f.read.readProposalForgetValue = async (key) => {
    if (key.family === 'suppression') f.invalidate();
    return get(key);
  };
  await assert.rejects(f.dispatch(), /Expected values to be strictly equal/);
});
