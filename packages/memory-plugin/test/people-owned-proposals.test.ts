import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { deferredPersonMemoryReceiptSchema, peopleProposeResultSchema } from '@clowder-ai/plugin-memory-contract/people';
import { createPrivatePeoplePersonForget } from '../src/operations/people-person-forget.js';
import { createPrivatePeopleProposalForget } from '../src/operations/people-private-proposal-forget.js';
import { dispatchPeopleProposal } from '../src/operations/people-propose.js';
import { dispatchPeopleProposalTransition } from '../src/operations/people-write.js';
import { parseStoredCandidate } from '../src/people/person-memory-decision-types.js';
import { parseDispositionLineageBinding } from '../src/people/person-memory-disposition-records.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { createPrivateWriteOpportunities } from '../src/people/private-write-opportunities.js';

test('F276 private SQLite preserves candidate review and approval receipt after restoring a staged card', async t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  let tail = Promise.resolve();
  const runWrite = <T>(write: () => T | Promise<T>) => {
    const result = tail.then(write);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  const store = createPrivatePeopleStore(db, runWrite);
  const userId = 'synthetic-owner', catId = 'codex', threadId = 'thread', messageId = 'message';
  const assertCurrent = async () => {};
  const scope = store.forOwner(userId, assertCurrent);
  const statement = 'Atlas works on reliability.';
  const read = { async get(key: Parameters<typeof scope.get>[0]) { return scope.get(key); } };
  let deliveryFails = true;
  let refuseDelivery = false;
  const input = {
    person: { displayName: 'Atlas', privateAliases: ['Atlas'] },
    claims: [{
      normalizedDraft: statement, evidenceExcerpt: statement, sourceRole: 'owner_explicit',
      payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' },
    }],
    clientRequestId: 'test-capture',
  };
  const capture = (request: typeof input & { targetPersonId?: string; replacesProposalId?: string } = input) => dispatchPeopleProposal({
    db, source: { assertCurrent, async caller() {
      return { viewer: { type: 'cat', catId }, userId, threadId, invocationId: 'fixture', triggerMessageId: messageId };
    } },
    read: { ...read, async readProposalMessage() { return {
      status: 'ready', threadId, messageId, occurredAt: 10, title: null, content: statement, quoteComments: [],
    }; } },
    changePublication: scope.write.changePublication,
    ingress: {
      checkDispositionCandidate: scope.write.checkDispositionCandidate,
      readDispositionBinding: scope.write.readDispositionBinding,
      readDispositionLocator: scope.write.readDispositionLocator,
      async ownerDisplayName() { return 'Fixture Owner'; },
      async prepareApprovalWitness({ proposalId, originRef, createdAt, cardBlock }) {
        assert.match(cardBlock.bodyMarkdown, /Fixture Owner 明确陈述/);
        if (deliveryFails) throw new Error('lost acknowledgment');
        if (refuseDelivery) return { status: 'rejected_before_card', error: 'origin_not_eligible' };
        return { status: 'prepared', envelope: {
          canonicalProposalId: proposalId, sourceFeatureId: 'F276', ownerUserId: userId, requesterCatId: catId,
          originRef, createdAt, approvalCardRef: { threadId, messageId: 'card' },
        } };
      },
      async finishApprovalWitness() {},
    },
  }, request).then(peopleProposeResultSchema.parse);
  await assert.rejects(capture(), /lost acknowledgment/);
  assert.deepEqual(scope.ordered({ family: 'pending' }), []);
  deliveryFails = false;
  const proposal = await capture();
  assert.ok('candidateId' in proposal);
  assert.equal(proposal.deduped, true);
  const { candidateId: proposalId } = proposal;
  const raw = scope.get({ family: 'candidate', id: proposalId });
  assert.ok(raw);
  assert.equal(store.forOwner('foreign', assertCurrent).get({ family: 'candidate', id: proposalId }), null);
  const selectedDraftIds: unknown = JSON.parse(raw).remainingDraftIds;
  const approve = () => dispatchPeopleProposalTransition({
    assertCurrent,
    async caller() { return { userId, viewer: { type: 'user' }, threadId, invocationId: 'fixture-owner' }; },
  }, read, scope.write, { action: 'approve', proposalId, decisionId: 'owner-choice', selectedDraftIds }, 100);
  const result = await approve();
  assert.ok('status' in result && result.status === 'materialized');
  assert.deepEqual(await approve(), { ...result, deduped: true });
  assert.deepEqual(scope.ordered({ family: 'pending' }), []);
  assert.deepEqual(scope.ordered({ family: 'settled' }), [{ member: proposalId, score: 100 }]);

  await t.test('targeted proposals replace the exact private lineage and reject atomically', async () => {
    const { personId } = JSON.parse(scope.listPersonRecords()[0]) as { personId: string };
    const target = { ...input, targetPersonId: personId };
    const targets = { family: 'targetCandidates', id: personId } as const;
    refuseDelivery = true;
    assert.ok('error' in await capture({ ...target, clientRequestId: 'aborted' }));
    assert.deepEqual(scope.ordered(targets), []);
    refuseDelivery = false;

    const root = await capture({ ...target, clientRequestId: 'targeted' });
    assert.ok('candidateId' in root && root.status === 'pending_approval');
    assert.deepEqual(scope.ordered(targets), [{ member: root.candidateId, score: null }]);
    const bindingKey = { family: 'dispositionBinding', id: root.candidateId } as const;
    const binding = parseDispositionLineageBinding(scope.get(bindingKey));
    assert.ok(binding);
    const replacement = await capture({ ...target, clientRequestId: 'replacement', replacesProposalId: root.candidateId });
    assert.ok('candidateId' in replacement && replacement.replacesProposalId === root.candidateId);
    const withdrawn = parseStoredCandidate(scope.get({ family: 'candidate', id: root.candidateId }));
    assert.equal(withdrawn?.state, 'withdrawn');
    assert.equal(withdrawn.replacedByProposalId, replacement.candidateId);
    const updated = parseDispositionLineageBinding(scope.get(bindingKey));
    assert.equal(updated?.currentCandidateId, replacement.candidateId);
    assert.equal(updated.opaqueLineageHandle, binding.opaqueLineageHandle);
    assert.notEqual(updated.currentOpaqueProposalHandle, binding.currentOpaqueProposalHandle);

    const decide = (decisionId: string) => dispatchPeopleProposalTransition({
      assertCurrent,
      async caller() { return { userId, viewer: { type: 'user' }, threadId, invocationId: 'fixture-owner' }; },
    }, read, scope.write, { action: 'reject', proposalId: replacement.candidateId, decisionId, feedback: { reasonCode: 'wrong' } }, 200);
    const ownerIndex = { family: 'dispositionEpisodes' } as const;
    const subjectIndex = { family: 'dispositionSubject', id: binding.opaqueLineageHandle } as const;
    const beforeReject = scope.get(bindingKey);
    const custody = { family: 'dispositionCustody', id: root.candidateId } as const;
    scope.removeValue(custody);
    assert.deepEqual(await decide('owner-reject'), { error: 'disposition_invariant_failure' });
    scope.writeValue(custody, binding.opaqueLineageHandle);
    db.exec(`
      CREATE TRIGGER block_f281_subject BEFORE INSERT ON people_private_member
      WHEN json_extract(NEW.coordinate, '$[0]') = 'dispositionSubject'
      BEGIN SELECT RAISE(ABORT, 'F281 subject interrupted'); END
    `);
    await assert.rejects(decide('owner-reject'), /F281 subject interrupted/);
    db.exec('DROP TRIGGER block_f281_subject');
    assert.equal(scope.get(bindingKey), beforeReject);
    assert.deepEqual(scope.ordered(ownerIndex), []);
    assert.equal(scope.get({ family: 'suppression', id: replacement.candidateId }), null);

    const result = await decide('owner-reject');
    assert.deepEqual(result, { proposalId: replacement.candidateId, status: 'rejected' });
    assert.deepEqual(await decide('owner-reject'), { ...result, deduped: true });
    assert.deepEqual(await decide('different'), { error: 'decision_conflict' });
    const rejected = parseStoredCandidate(scope.get({ family: 'candidate', id: replacement.candidateId }));
    const sourceRef = rejected?.humanDispositionLedgerEntry?.episode.sourceRef;
    assert.ok(sourceRef);
    assert.equal(scope.ordered(ownerIndex)[0]?.member, sourceRef);
    assert.deepEqual(scope.ordered(ownerIndex), [{ member: sourceRef, score: 200 }]);
    assert.deepEqual(scope.ordered(subjectIndex), scope.ordered(ownerIndex));
    assert.ok(scope.get({ family: 'dispositionReceipt', id: sourceRef }));
    scope.removeFrom(subjectIndex, sourceRef);
    assert.deepEqual(await decide('owner-reject'), { error: 'disposition_invariant_failure' });
    scope.addMember(subjectIndex, sourceRef, 200);

    const waiting = await capture({ ...target, clientRequestId: 'still-pending' });
    assert.ok('candidateId' in waiting && waiting.status === 'pending_approval');
    const forget = createPrivatePeoplePersonForget(store, createPrivateWriteOpportunities(db, runWrite), {
      assertCurrent,
      async caller() { return { userId, viewer: { type: 'cat', catId }, threadId, invocationId: 'fixture' }; },
    });
    const forgotten = await forget({
      operation: 'people.forget', input: { kind: 'callback_person', personId, requestId: 'person_forget_' + 'a'.repeat(40) },
    }, { userId, catId, threadId, invocationId: 'fixture', producerKind: 'invocation' });
    assert.ok('receipt' in forgotten && forgotten.receipt.verdict === 'purged');
    assert.equal(scope.get(bindingKey), null);
    assert.equal(scope.get({ family: 'dispositionBinding', id: waiting.candidateId }), null);
    assert.deepEqual(scope.ordered(ownerIndex), []);
    assert.deepEqual(scope.ordered(subjectIndex), []);
    assert.deepEqual(scope.ordered(targets), []);
  });

  await t.test('proposal preview and forget use private F281, deferred and opportunity state', async () => {
    const proposal = await capture({ ...input, clientRequestId: 'forget-proposal' });
    assert.ok('candidateId' in proposal);
    const id = proposal.candidateId;
    const candidate = { family: 'candidate', id } as const;
    const rejected = await dispatchPeopleProposalTransition({
      assertCurrent,
      async caller() { return { userId, viewer: { type: 'user' }, threadId, invocationId: 'fixture-owner' }; },
    }, read, scope.write, { action: 'reject', proposalId: id, decisionId: 'forget-original' }, 300);
    assert.deepEqual(rejected, { proposalId: id, status: 'rejected' });
    const terminal = parseStoredCandidate(scope.get(candidate));
    const episode = terminal?.humanDispositionLedgerEntry?.episode;
    assert.ok(episode);
    const ownerIndex = { family: 'dispositionEpisodes' } as const;
    const subjectIndex = { family: 'dispositionSubject', id: episode.subjectRef } as const;
    assert.equal(scope.score(ownerIndex, episode.sourceRef), 300);
    assert.equal(scope.score(subjectIndex, episode.sourceRef), 300);

    const opportunities = createPrivateWriteOpportunities(db, runWrite);
    const lineage = {
      reflexId: 'asr-person-memory', reflexVersion: 1, generation: 1,
      dedupeLineage: 'write_lineage_' + 'b'.repeat(32), opportunityId: 'write_opp_' + 'c'.repeat(32),
    };
    const deferred = deferredPersonMemoryReceiptSchema.parse({
      receiptId: 'deferred_person_' + 'a'.repeat(32), ownerUserId: userId, requesterCatId: catId,
      proposalId: id, dedupeHash: 'd'.repeat(64), state: 'proposed', retention: 'owner_controlled_no_ttl',
      writeOpportunityLineage: lineage, createdAt: 100, updatedAt: 200,
    });
    db.prepare('INSERT INTO people_deferred_receipt VALUES (?, ?, ?, NULL, NULL, NULL, ?)')
      .run(deferred.receiptId, userId, JSON.stringify(deferred), id);
    db.prepare('INSERT INTO people_deferred_reentry VALUES (?, ?, ?, ?)').run(userId, 'reentry', deferred.receiptId, '{}');
    scope.writeValue({ family: 'deferredDedupe', id: deferred.dedupeHash }, deferred.receiptId);
    db.prepare('INSERT INTO write_opportunity_delivered VALUES (?, ?, ?, ?)').run(userId, lineage.opportunityId, 'turn', JSON.stringify(lineage));
    db.prepare('INSERT INTO write_opportunity_terminal_facts VALUES (?, ?, 1, ?, ?)').run(userId, lineage.dedupeLineage, 'propose', 100);
    db.prepare('INSERT INTO write_opportunity_proposal_reservations VALUES (?, ?, ?, ?)').run(userId, lineage.opportunityId, id, 200);
    let callback = false;
    const run = createPrivatePeopleProposalForget(store, opportunities, {
      assertCurrent,
      async caller() {
        return {
          userId, threadId, invocationId: 'fixture', privateOwnerAccess: !callback,
          viewer: callback ? { type: 'cat', catId } : { type: 'user' },
        };
      },
    }, userId);
    const browser = {
      userId, catId: 'user', browserAuthority: 'session', threadId, invocationId: 'fixture',
    } as const;
    const browserInspect = { operation: 'people.forget', input: { proposalId: id, inspect: true } };
    assert.deepEqual(await run.inspect(browserInspect, { ...browser, userId: 'another-owner' }), { outcome: 'absent' });
    assert.deepEqual(await run.inspect({ ...browserInspect, input: { ...browserInspect.input, proposalId } }, browser),
      { outcome: 'absent' });
    const preview = await run.inspect(browserInspect, browser);
    assert.ok(preview.outcome === 'eligible' && preview.count === 1 && preview.proposalIds[0] === id);
    const command = {
      operation: 'people.forget',
      input: { kind: 'browser_proposal', confirmed: true, proposalId: id, requestId: 'person_forget_' + 'b'.repeat(40), expectedRevision: preview.revision },
    };
    assert.deepEqual(await run.forget(command, browser), { outcome: 'conflict' });
    const confirmed = { ...browser, browserAuthority: 'confirmed' } as const;
    assert.deepEqual(await run.forget({ ...command, input: { ...command.input, expectedRevision: 'sha256:' + 'f'.repeat(64) } }, confirmed),
      { outcome: 'stale_revision' });
    scope.removeFrom(subjectIndex, episode.sourceRef);
    await assert.rejects(run.forget(command, confirmed), /F281 receipt\/index invariant/);
    scope.addMember(subjectIndex, episode.sourceRef, 300);
    db.exec(`
      CREATE TRIGGER block_proposal_forget BEFORE INSERT ON people_private_value
      WHEN json_extract(NEW.coordinate, '$[0]') = 'proposalForgetReceipt'
      BEGIN SELECT RAISE(ABORT, 'retained receipt interrupted'); END
    `);
    await assert.rejects(run.forget(command, confirmed), /retained receipt interrupted/);
    assert.ok(store.deferred.get(userId, deferred.receiptId));
    assert.ok(scope.get(candidate));
    assert.equal(scope.score(subjectIndex, episode.sourceRef), 300);
    db.exec('DROP TRIGGER block_proposal_forget');
    const [first, replay] = await Promise.all([run.forget(command, confirmed), run.forget(command, confirmed)]);
    assert.ok('receipt' in first && first.outcome === 'purged');
    assert.deepEqual(first.receipt.purgedSurfaceCounts, { candidates: 1, deferredReceipts: 1, dispositionEntries: 1 });
    assert.deepEqual(replay, first);
    assert.equal(scope.get(candidate), null);
    assert.equal(scope.get({ family: 'suppression', id }), null);
    assert.equal(scope.get({ family: 'deferredDedupe', id: deferred.dedupeHash }), null);
    assert.deepEqual(scope.ordered(ownerIndex), []);
    assert.deepEqual(scope.ordered(subjectIndex), []);
    for (const table of ['people_deferred_receipt', 'people_deferred_reentry', 'write_opportunity_delivered',
      'write_opportunity_terminal_facts', 'write_opportunity_proposal_reservations']) {
      assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), 0, table);
    }
    assert.equal((await run.inspect(browserInspect, browser)).outcome, 'absent');
    callback = true;
    const actor = { userId, catId, threadId, invocationId: 'fixture', producerKind: 'invocation' } as const;
    const absent = {
      ...command, input: { kind: 'callback_proposal', proposalId: id, requestId: 'person_forget_' + 'c'.repeat(40) },
    };
    assert.deepEqual(await run.forget(absent, { ...actor, invocationId: 'forged' }), { outcome: 'conflict' });
    const absentResult = await run.forget(absent, actor);
    assert.ok('receipt' in absentResult && absentResult.outcome === 'already_absent');
    assert.deepEqual(absentResult.receipt.purgedSurfaceCounts, {});
    assert.deepEqual(await run.forget(absent, actor), absentResult);
    const next = await capture({ ...input, clientRequestId: 'callback-forget' });
    assert.ok('candidateId' in next);
    const nextResult = await dispatchPeopleProposalTransition({
      assertCurrent,
      async caller() { return { userId, viewer: { type: 'user' }, threadId, invocationId: 'fixture-owner' }; },
    }, read, scope.write, { action: 'reject', proposalId: next.candidateId, decisionId: 'forget-next' }, 400);
    assert.deepEqual(nextResult, { proposalId: next.candidateId, status: 'rejected' });
    const callbackCommand = { ...absent, input: { ...absent.input, proposalId: next.candidateId } };
    const callbackResult = await run.forget(callbackCommand, actor);
    assert.ok('receipt' in callbackResult && callbackResult.outcome === 'purged');
    assert.deepEqual(await run.forget(callbackCommand, actor), callbackResult);
    assert.equal(scope.get({ family: 'candidate', id: next.candidateId }), null);
  });
});
