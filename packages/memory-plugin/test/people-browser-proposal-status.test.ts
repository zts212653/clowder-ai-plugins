import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import {
  type MemoryPeopleLegacyReadPort,
  memoryPeopleOwnerProposalStatusRequestSchema,
  peopleOwnerProposalStatusResultSchema,
  peopleProposalStatusResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import { createPeopleReads } from '../src/operations/people-read.js';

const proposalId = 'person_candidate_owned';
const owner = 'browser-owner';
const selected = 'person_draft_retained';
const earlier = 'person_draft_earlier';
const pending = 'person_draft_remaining';
const decision = {
  candidateId: proposalId,
  personId: 'person_fixture',
  decisionId: 'decision-1',
  state: 'partially_materialized',
  selectedDraftIds: [selected],
  materializedClaimIds: ['person_claim_fixture'],
  materializedRelationshipIds: [],
  materializedEventIds: [],
  remainingDraftIds: [pending],
  decidedAt: 1_700_000_000_000,
};
const undo = {
  requestId: 'undo-retry-1',
  candidateId: proposalId,
  personId: 'person_fixture',
  decisionId: decision.decisionId,
  candidateState: 'withdrawn',
  removed: { claims: 1, relationships: 0, events: 0, person: 0 },
  verdict: 'undone',
  undoneAt: 1_700_000_000_001,
};
const candidate = {
  candidateId: proposalId,
  ownerUserId: owner,
  state: 'partially_materialized',
  remainingDraftIds: [pending],
  sourceMessageRef: { kind: 'message', threadId: 'source-thread-private', messageId: 'source-message-private' },
  publication: {
    state: 'anchored',
    envelope: { approvalCardRef: { messageId: 'stable-card', threadId: 'card-thread-private' } },
  },
  approval: { approvedDraftIds: [selected] },
  latestDecisionReceipt: decision,
  personDraft: { displayName: 'private-person-draft' },
  claimDrafts: [{ body: 'private-claim-draft' }],
  arbitraryExtra: { provider: 'private-unprojected-field' },
};

async function fixture(t: TestContext) {
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => db.close());
  const calls: string[] = [];
  let raw: unknown = candidate;
  const settings = {
    identity: owner,
    browser: true,
    callbackAuthorized: true,
    nativeAccepted: true,
    revokeAfterRead: false,
    active: true,
  };
  const port: MemoryPeopleLegacyReadPort = {
    async readOwnerProposalStatus(value) {
      const input = memoryPeopleOwnerProposalStatusRequestSchema.parse(value);
      calls.push('browser:' + input.proposalId);
      if (settings.revokeAfterRead) settings.active = false;
      return settings.nativeAccepted && raw ? JSON.stringify(raw) : null;
    },
    async get({ family, id }) {
      calls.push('callback:' + family + ':' + id);
      return raw ? JSON.stringify(raw) : null;
    },
    async members() {
      throw new Error('Unexpected proposal list read');
    },
    async caller() {
      calls.push('callback-auth');
      if (!settings.callbackAuthorized) throw new Error('callback proof required');
      return {
        kind: 'invocation',
        userId: owner,
        catId: 'codex',
        threadId: 'call-thread',
        invocationId: 'call-invocation',
      };
    },
    async readRequestDigest() {
      throw new Error('Unexpected status read receipt');
    },
  };
  const read = await createPeopleReads(
    {
      db,
      async runWrite<T>(effect: () => T | Promise<T>) {
        return effect();
      },
    },
    {
      async caller() {
        return {
          userId: settings.identity,
          threadId: 'host-internal',
          invocationId: 'request-context',
          viewer: settings.browser ? { type: 'user' } : { type: 'cat', catId: 'codex' },
        };
      },
      async assertCurrent() {
        if (!settings.active) throw new Error('proposal status grant revoked');
      },
    },
    port,
    'a-different-configured-owner',
  );
  return {
    calls,
    settings,
    port,
    browser: (id = proposalId) =>
      read('people.proposal.status', { proposalId: id, audience: 'browser_owner' }).then(
        peopleOwnerProposalStatusResultSchema.parse,
      ),
    callback: () => read('people.proposal.status', { proposalId }).then(peopleProposalStatusResultSchema.parse),
    setCandidate(value: unknown) {
      raw = value;
    },
  };
}

test('browser proposal uses exact owner read admission and reuses the callback status projection', async (t) => {
  const f = await fixture(t);
  f.settings.callbackAuthorized = false;
  const browser = await f.browser();
  assert.ok('view' in browser);
  assert.equal(browser.sourceThreadId, 'source-thread-private');
  assert.deepEqual(browser.view, {
    proposalId,
    status: 'partially_materialized',
    remainingDraftIds: [pending],
    publicationState: 'anchored',
    approvalCardMessageId: 'stable-card',
    hasRetainedWrites: true,
    materialized: { claims: 1, relationships: 0, events: 0 },
    decisionReceipt: decision,
  });
  assert.doesNotMatch(
    JSON.stringify(browser.view),
    /source-(thread|message)-private|card-thread-private|private-(person|claim|unprojected)/,
  );
  assert.deepEqual(f.calls, ['browser:' + proposalId]);

  await assert.rejects(f.callback(), /callback proof required/);
  f.settings.callbackAuthorized = true;
  const callback = await f.callback();
  assert.deepEqual(callback, browser.view);
  assert.equal(peopleProposalStatusResultSchema.safeParse(browser).success, false);
  assert.deepEqual(f.calls, [
    'browser:' + proposalId,
    'callback-auth',
    'callback-auth',
    'callback:candidate:' + proposalId,
  ]);
});

test('browser status keeps publication states and historical receipt semantics', async (t) => {
  const f = await fixture(t);
  for (const state of ['staged', 'tombstoned', 'legacy_unanchored']) {
    f.setCandidate({
      ...candidate,
      publication: { state },
      sourceMessageRef: undefined,
      approval: { approvedDraftIds: [earlier, selected] },
    });
    const result = await f.browser();
    assert.ok('view' in result);
    assert.equal(result.sourceThreadId, null);
    assert.equal(result.view.publicationState, state);
    assert.equal(result.view.approvalCardMessageId, undefined);
    assert.equal(result.view.hasRetainedWrites, true);
    assert.equal(result.view.materialized, undefined);
    assert.deepEqual(result.view.decisionReceipt, decision);
  }

  f.setCandidate({ ...candidate, state: 'withdrawn', latestUndoReceipt: undo, approval: undefined });
  const undone = await f.browser();
  assert.ok('view' in undone);
  assert.equal(undone.view.undoApplied, true);
  assert.deepEqual(undone.view.undoReceipt, undo);
  f.setCandidate({
    ...candidate,
    state: 'withdrawn',
    latestUndoReceipt: undo,
    replacedByProposalId: 'person_candidate_replacement',
    approval: undefined,
  });
  const replaced = await f.browser();
  assert.ok('view' in replaced);
  assert.equal(replaced.view.replacedByProposalId, 'person_candidate_replacement');
  assert.equal(replaced.view.undoApplied, undefined);
});

test('cats, foreign owners, wrong ids, and a missing native grant cannot read browser status', async (t) => {
  const f = await fixture(t);
  f.settings.browser = false;
  assert.deepEqual(await f.browser(), { error: 'not_available' });
  assert.equal(f.calls.length, 0);
  f.settings.browser = true;
  f.settings.identity = 'another-owner';
  assert.deepEqual(await f.browser(), { error: 'not_available' });
  f.settings.identity = owner;
  assert.deepEqual(await f.browser('person_candidate_other'), { error: 'not_available' });
  f.settings.nativeAccepted = false;
  assert.deepEqual(await f.browser(), { error: 'not_available' });
  delete f.port.readOwnerProposalStatus;
  assert.deepEqual(await f.browser(), { error: 'person_memory_unavailable' });
  assert.ok(f.calls.every((call) => call.startsWith('browser:')));
});

test('a revoked browser scope returns no status or decision coordinates', async (t) => {
  const f = await fixture(t);
  f.settings.revokeAfterRead = true;
  await assert.rejects(f.browser(), /proposal status grant revoked/);
  assert.deepEqual(f.calls, ['browser:' + proposalId]);
});
