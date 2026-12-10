import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildHumanDispositionLedgerEntry, buildHumanDispositionLedgerReceipt } from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import { createPrivatePeopleFeedbackContext } from '../src/operations/people-feedback-context.js';
import { createPrivatePeoplePersonForget } from '../src/operations/people-person-forget.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { PersonMemoryKeys as keys } from '../src/people/person-memory-keys.js';
import { createPrivateWriteOpportunities } from '../src/people/private-write-opportunities.js';

const owner = 'fixture-owner';
const personId = 'person_f281';
const candidateId = 'person_candidate_f281';
const candidateKey = keys.candidate(owner, candidateId);
const lineage = 'f281_lineage_' + 'a'.repeat(43);
const proposal = 'f281_proposal_' + 'b'.repeat(43);
const supersession = 'f281_supersession_' + 'c'.repeat(43);
const sourceRef = 'f281_receipt_' + 'd'.repeat(43);
const bindingKey = keys.dispositionLineageBinding(owner, candidateId);
const lineageKey = keys.dispositionLineageHandleLocator(owner, lineage);
const decisionKey = keys.dispositionDecisionReceiptLocator(owner, sourceRef);
const decidedAt = 150;
const entry = buildHumanDispositionLedgerEntry({ reasonCode: 'wrong' }, {
  interactionKind: 'person_memory_proposal', subjectRef: lineage, proposalId: proposal,
  decision: 'rejected', ownerUserId: owner, producerCatId: 'cat', decidedAt, sourceRef,
  scope: { kind: 'proposal_lineage', rootProposalId: lineage }, expiry: { kind: 'none' },
  invalidator: { kind: 'source_superseded', supersessionKey: supersession },
});
const raw = JSON.stringify(buildHumanDispositionLedgerReceipt(entry));
const ownerIndex = { family: 'dispositionEpisodes' } as const;
const subjectIndex = { family: 'dispositionSubject', id: lineage } as const;
const receiptKey = { family: 'dispositionReceipt', id: sourceRef } as const;

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'people-f281-test-'));
  const file = join(folder, 'legacy-people-proposals.json');
  const db = new Database(':memory:');
  t.after(() => {
    db.close();
    unlinkSync(file);
    rmdirSync(folder);
  });
  const source = {
    async caller() {
      return { userId: owner, viewer: { type: 'cat' as const, catId: 'cat' }, invocationId: 'call', threadId: 'thread' };
    },
    async assertCurrent() {},
  };
  const runWrite = async <T>(write: () => T | Promise<T>) => write();
  const store = createPrivatePeopleStore(db, runWrite);
  const access = store.forOwner(owner, source.assertCurrent);
  const forget = createPrivatePeoplePersonForget(store, createPrivateWriteOpportunities(db, runWrite), source);
  const snapshot = {
    ownerUserId: owner,
    values: {
      [candidateKey]: JSON.stringify({
        candidateId, ownerUserId: owner, requesterCatId: 'cat', state: 'rejected',
        publication: { state: 'legacy_unanchored' }, targetPersonId: personId,
        sourceMessageRef: { kind: 'message', threadId: 'thread', messageId: 'original' }, claimDrafts: [], remainingDraftIds: [],
        createdAt: 100, latestDecisionId: 'reject', latestHumanDisposition: { reasonCode: 'wrong' },
        dispositionLineageBindingKey: bindingKey, humanDispositionLedgerEntry: entry,
      }),
      [bindingKey]: JSON.stringify({
        version: 1, ownerUserId: owner, closurePersonId: personId, rootCandidateId: candidateId, currentCandidateId: candidateId,
        opaqueLineageHandle: lineage, currentOpaqueProposalHandle: proposal,
        currentOpaqueSupersessionHandle: supersession, latestDecisionReceiptHandle: sourceRef,
      }),
      [lineageKey]: JSON.stringify({ bindingKey, closurePersonId: personId }),
      [decisionKey]: JSON.stringify({ bindingKey, candidateKey, closurePersonId: personId }),
    },
    sets: {
      [keys.targetCandidates(owner, personId)]: [candidateId],
      [keys.personArtifacts(owner, personId)]: [candidateKey, bindingKey, lineageKey, decisionKey],
    },
    sorted: { [keys.settled(owner)]: [[candidateId, decidedAt]] },
    f281: { receipts: { [sourceRef]: raw }, episodes: [[sourceRef, decidedAt]], subjects: { [lineage]: [[sourceRef, decidedAt]] } },
  };
  function save(data: unknown = { v: 2, owners: [snapshot] }) {
    const bytes = JSON.stringify(data);
    writeFileSync(file, bytes);
    return bytes;
  }
  return {
    access, db, file, save, snapshot, store, load: () => store.importHistorical(folder),
    forget: () => forget({
      operation: 'people.forget', input: { kind: 'callback_person', personId, requestId: 'person_forget_' + 'f'.repeat(40) },
    }, { userId: owner, catId: 'cat', producerKind: 'invocation', invocationId: 'call', threadId: 'thread' }),
  };
}

test('cold import reads the independent F281 rows and deletes just the authenticated person closure', async (t) => {
  const f = fixture(t);
  const saved = f.save();
  await f.load();
  assert.equal(f.access.get(receiptKey), raw);
  assert.equal(f.access.score(ownerIndex, sourceRef), decidedAt);
  assert.equal(f.access.score(subjectIndex, sourceRef), decidedAt);
  f.access.addMember(ownerIndex, 'unrelated', 123);
  f.db.exec(`
    CREATE TRIGGER block_forget_receipt BEFORE INSERT ON people_private_value
    WHEN json_extract(NEW.coordinate, '$[0]') = 'forgetReceipt'
    BEGIN SELECT RAISE(ABORT, 'forget receipt interrupted'); END;
  `);
  await assert.rejects(f.forget(), /forget receipt interrupted/);
  assert.equal(f.access.get(receiptKey), raw);
  assert.equal(f.access.score(ownerIndex, sourceRef), decidedAt);
  assert.equal(f.access.score(subjectIndex, sourceRef), decidedAt);
  f.db.exec('DROP TRIGGER block_forget_receipt');
  const result = await f.forget();
  assert.ok('receipt' in result && result.receipt.verdict === 'purged');
  assert.deepEqual(await f.forget(), { outcome: 'replayed', receipt: result.receipt });
  await f.load();
  assert.equal(f.access.get(receiptKey), null);
  assert.deepEqual(f.access.ordered(ownerIndex), [{ member: 'unrelated', score: 123 }]);
  assert.deepEqual(f.access.ordered(subjectIndex), []);
  assert.equal(f.access.get({ family: 'candidate', id: candidateId }), null);
  assert.equal(readFileSync(f.file, 'utf8'), saved);
});

test('missing or divergent F281 proof never authorizes deletion or partial migration', async (t) => {
  const f = fixture(t);
  const { f281, ...v1 } = f.snapshot;
  f.save({ v: 2, owners: [{ ...v1, f281: { ...f281, subjects: {} } }] });
  await assert.rejects(f.load(), /invalid F281 historical receipt indexes/);
  f.save({ v: 2, owners: [{ ...v1, f281: { ...f281, episodes: [[sourceRef, decidedAt + 1]] } }] });
  await assert.rejects(f.load(), /F281 historical receipt does not match/);
  f.save();
  f.access.addMember(subjectIndex, sourceRef, decidedAt + 1);
  await assert.rejects(f.load(), /historical F281 index diverges/);
  assert.equal(f.access.get({ family: 'candidate', id: candidateId }), null);
  assert.equal(f.access.get(receiptKey), null);
  f.access.removeFrom(subjectIndex, sourceRef);
  f.save({ v: 1, owners: [v1] });
  await f.load();
  assert.deepEqual(await f.forget(), { outcome: 'mutation_unavailable' });
  assert.notEqual(f.access.get({ family: 'candidate', id: candidateId }), null);
});

test('legacy proposal deletion receipts retain their owner and exact request coordinate', async (t) => {
  const f = fixture(t);
  const requestId = 'person_forget_' + 'e'.repeat(40);
  const key = keys.proposalForgetReceipt(owner, candidateId, requestId);
  const receipt = { requestId, ownerUserId: owner, completedAt: 42, verdict: 'already_absent', purgedSurfaceCounts: {} };
  f.save({ v: 1, owners: [{ ownerUserId: owner, values: { [key]: JSON.stringify({ ...receipt, ownerUserId: 'other' }) } }] });
  await assert.rejects(f.load(), /legacy people proposal forget receipt mismatch/);
  f.save({ v: 1, owners: [{ ownerUserId: owner, values: { [key]: JSON.stringify(receipt) } }] });
  await f.load();
  assert.equal(f.access.get({ family: 'proposalForgetReceipt', id: candidateId, part: requestId }), JSON.stringify(receipt));
});

test('direct-owner lifecycle uses only private F281 feedback with complete provenance', async (t) => {
  const f = fixture(t);
  const alias = '小石';
  const candidate = f.snapshot.values;
  candidate[keys.suppression(owner, candidateId)] = JSON.stringify({
    tokenId: 'person_suppression_f281', ownerUserId: owner, candidateId, subjectRefs: [alias], createdAt: decidedAt,
  });
  f.snapshot.sets[keys.suppressionSubject(owner, alias)] = [candidateId];
  f.save();
  await f.load();
  let hasEntity = false;
  const prepare = createPrivatePeopleFeedbackContext(f.store, { resolveExactAlias: () => [] }, async (_owner, state) =>
    hasEntity && state === 'rejected' ? [{
      ownerUserId: owner, proposalId: 'entity-proposal', visibilityScope: 'private:' + owner,
      canonicalName: alias, aliases: [], status: 'rejected',
    }] : [], owner, '测试 Owner');
  const caller = {
    userId: owner, catId: 'cat', threadId: 'thread', invocationId: 'turn', producerKind: 'invocation',
    originTriggerMessageId: 'original', async assertCurrent() {},
  } as const;
  const input = {
    ownerUserId: owner, catId: 'cat', threadId: 'thread', invocationId: 'turn', sessionEpoch: 1,
    triggerMessage: { id: 'original', text: '小石，今天继续。', origin: 'human' as const },
    turnSignals: { routeOrigin: 'interactive' }, recentMessageRefs: [],
    presentationBudget: { maxChars: 1000, maxFragments: 2 },
  };
  const fragments = await prepare(input, caller);
  assert.equal(fragments.length, 1);
  assert.match(fragments[0].text, /测试 Owner.*exact subject/);
  assert.match(fragments[0].text, /reason=wrong correction=correct_exact_subject/);
  assert.doesNotMatch(fragments[0].text, /f281_(receipt|lineage|proposal)_|fixture-owner/);
  assert.deepEqual(await prepare(input, { ...caller, invocationId: 'foreign-turn' }), []);
  assert.deepEqual(await prepare(input, { ...caller, originTriggerMessageId: 'wrong-message' }), []);
  assert.deepEqual(await prepare({ ...input, turnSignals: { routeOrigin: 'unknown' } }, caller), []);
  hasEntity = true;
  assert.deepEqual(await prepare(input, caller), []);
  hasEntity = false;
  f.access.removeFrom(ownerIndex, sourceRef);
  assert.deepEqual(await prepare(input, caller), []);
});
