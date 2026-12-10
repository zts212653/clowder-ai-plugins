import assert from 'node:assert/strict';
import test from 'node:test';
import type { EventCorrectionRecord, MemoryEventCorrectionProposalPort } from '@clowder-ai/plugin-memory-contract/proposals';
import Database from 'better-sqlite3';
import { EventMemoryStore, eventMemoryRevision } from '../src/events/EventMemoryStore.js';
import { createEventCorrectionDispatcher } from '../src/operations/event-correction-proposals.js';

const owner = 'owner';
const proposalId = 'event-correction-fixture';
const run = (action: 'approve' | 'reject' = 'approve') => ({
  operation: 'event.correction.decide', input: { proposalId, action },
});

async function fixture() {
  const evidence = new Database(':memory:');
  const events = new EventMemoryStore(':memory:', (path) => new Database(path));
  await events.initialize();
  const marked = events.markEvent({
    type: 'brake',
    trigger: 'human_brake',
    cat: 'codex',
    threadId: 'original-thread',
    messageId: 'original-message',
    timestamp: 150,
    summary: 'Old summary',
    cognitiveTransition: 'user_brake',
    relatedHarness: null,
    confidence: 'mid',
  }, owner);
  assert.ok(marked.event);
  const event = marked.event;
  const expectedRevision = eventMemoryRevision(event);
  const proposal: EventCorrectionRecord = {
    proposalId, eventId: event.eventId, ownerUserId: owner, status: 'pending', expectedRevision,
    reason: 'outdated', suggestedPatch: { summary: 'Corrected summary', confidence: 'high' },
    sourceCatId: 'codex', sourceThreadId: 'suggestion-thread',
    source: { threadId: 'suggestion-thread', messageId: 'suggestion-message' },
    createdAt: 170, publicationState: 'anchored',
  };
  let active = true;
  let actingOwner = owner;
  let canRead = true;
  let stopFinish = false;
  let journal: Awaited<ReturnType<MemoryEventCorrectionProposalPort['beginEventCorrectionAction']>> | undefined;
  const calls: string[] = [];
  const host = {
    async caller() { return {
      userId: actingOwner, viewer: { type: 'user' as const }, invocationId: 'request', threadId: '',
    }; },
    async assertCurrent() { if (!active) throw new Error('request expired'); },
  };
  const port: MemoryEventCorrectionProposalPort = {
    async admitEventCorrectionDecision(args) {
      assert.equal(args.proposalId, proposalId);
      return { decidedAt: event.updatedAt + 100 };
    },
    async readEventCorrection(input) {
      assert.deepEqual(input, { proposalId });
      return actingOwner === owner ? { status: 'owned', proposal: { ...proposal } } : { status: 'foreign' };
    },
    async transitionEventCorrection(input) {
      assert.equal(input.proposalId, proposalId);
      calls.push(input.action);
      switch (input.action) {
        case 'claim':
          assert.equal(proposal.status, 'pending');
          proposal.status = 'approving';
          proposal.approvedBy = owner;
          break;
        case 'rollback':
          assert.equal(proposal.status, 'approving');
          proposal.status = 'pending';
          delete proposal.approvedBy;
          break;
        case 'finalize':
          assert.equal(proposal.status, 'approving');
          assert.equal(journal?.status, 'applied');
          proposal.status = 'approved';
          proposal.appliedRevision = input.appliedRevision;
          break;
        case 'reject':
          assert.equal(proposal.status, 'pending');
          proposal.status = 'rejected';
          proposal.rejectionReason = input.rejectionReason;
          break;
      }
      return { ...proposal };
    },
    async correctionSourceAvailable(input) {
      calls.push('source');
      assert.deepEqual(input, {
        proposalId, eventId: event.eventId, threadId: event.threadId, messageId: event.messageId,
      });
      return canRead;
    },
    async beginEventCorrectionAction(input) {
      assert.deepEqual(input, { proposalId });
      calls.push('begin');
      journal ??= { status: 'pending' };
      return journal;
    },
    async finishEventCorrectionAction(input) {
      assert.equal(input.proposalId, proposalId);
      assert.equal(journal?.status, 'pending');
      calls.push(input.status);
      if (stopFinish) throw new Error('journal unavailable');
      journal = input.status === 'clear' ? undefined : { status: 'applied', revision: input.revision };
      return true;
    },
  };
  const dispatch = createEventCorrectionDispatcher({
    db: evidence, events, async runWrite<T>(work: () => T | Promise<T>) { return work(); },
  }, host, port);
  return {
    evidence, events, event, expectedRevision, proposal, calls, dispatch,
    close() { evidence.close(); events.close(); },
    setOwner(userId: string) { actingOwner = userId; },
    canRead(value: boolean) { canRead = value; },
    stopFinish(value: boolean) { stopFinish = value; },
    expire() { active = false; },
  };
}

test('event proposal read stays owner-only and approval journals one effect before finalizing', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const get = () => f.dispatch({ operation: 'event.correction.get', input: { proposalId } });
  const view = await get();
  assert.ok('proposal' in view && view.proposal);
  assert.equal('ownerUserId' in view.proposal, false);
  assert.equal('eventId' in view.proposal, false);
  assert.equal(view.proposal.status, 'pending');
  assert.deepEqual(view.proposal.suggestedPatch, f.proposal.suggestedPatch);
  f.setOwner('foreign');
  assert.deepEqual(await get(), { status: 403, error: 'Proposal does not belong to the current user' });
  f.setOwner(owner);
  const applied = await f.dispatch(run());
  const event = f.events.getEvent(f.event.eventId)!;
  const updated = eventMemoryRevision(event);
  assert.equal(event.summary, 'Corrected summary');
  assert.deepEqual(applied, { proposalId, status: 'approved', appliedRevision: updated, replayed: false });
  assert.deepEqual(f.calls, ['claim', 'begin', 'source', 'applied', 'finalize']);
  assert.deepEqual(await f.dispatch(run()), { proposalId, status: 'approved', appliedRevision: updated });
  assert.equal(f.calls.length, 5);
  f.expire();
  await assert.rejects(f.dispatch(run()), /request expired/);
});

test('event pending journal recovers a durable SQLite effect without new source sends or writes', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  f.stopFinish(true);
  await assert.rejects(f.dispatch(run()), /journal unavailable/);
  assert.equal(f.proposal.status, 'approving');
  const event = f.events.getEvent(f.event.eventId)!;
  f.stopFinish(false);
  f.canRead(false);
  assert.deepEqual(await f.dispatch(run()), {
    proposalId, status: 'approved', appliedRevision: eventMemoryRevision(event), replayed: true,
  });
  assert.deepEqual(f.events.getEvent(f.event.eventId), event);
  assert.equal(f.calls.filter((call) => call === 'source').length, 1);
});

test('event staged approval is unavailable and stale canonical event CAS clears state before rollback', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  f.proposal.publicationState = 'staged';
  const denied = await f.dispatch(run());
  assert.ok('code' in denied && denied.code === 'APPROVAL_PUBLICATION_NOT_ANCHORED');
  assert.deepEqual(f.calls, []);
  f.proposal.publicationState = 'legacy_unanchored';
  f.proposal.expectedRevision = 'sha256:' + 'b'.repeat(64);
  assert.deepEqual(await f.dispatch(run()), { status: 409, error: 'stale_revision' });
  assert.deepEqual(f.calls, ['claim', 'begin', 'clear', 'rollback']);
  assert.equal(f.proposal.status, 'pending');
  assert.deepEqual(await f.dispatch(run('reject')), { proposalId, status: 'rejected' });
  assert.equal(f.proposal.rejectionReason, 'No reason provided');
  assert.deepEqual(await f.dispatch(run()), { status: 409, error: 'Proposal already rejected', proposalStatus: 'rejected' });
});

test('event read usage uses retained owner-bound counts and the exact current revision', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const revision = f.expectedRevision;
  const eventId = f.event.eventId;
  f.evidence.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT);
    INSERT INTO schema_version VALUES (82,'2026-01-01T00:00:00.000Z');
    CREATE TABLE memory_direct_read_events (event_id TEXT, request_key TEXT, source_revision TEXT, memory_revision TEXT,
      resolver_family TEXT, source_anchor TEXT);
    CREATE TABLE memory_direct_read_requests (request_key TEXT, occurred_at INTEGER, consumer_cat_id TEXT,
      thread_id TEXT, owner_user_id TEXT);
    CREATE TABLE memory_cue_events (event_id TEXT, occurred_at INTEGER, consumer_cat_id TEXT, thread_id TEXT, source_revision TEXT,
      owner_user_id TEXT, resolver_family TEXT, source_anchor TEXT, axis TEXT, consumption_outcome TEXT);
    INSERT INTO memory_direct_read_requests VALUES ('one',1,'cat','thread','owner'), ('other',2,'cat','other-thread','foreign');
  `);
  const insert = f.evidence.prepare("INSERT INTO memory_direct_read_events VALUES (?,?,?,?,'event',?)");
  insert.run('attribution', 'one', revision, revision, 'event-memory:' + eventId);
  insert.run('foreign', 'other', revision, revision, 'event-memory:' + eventId);
  const request = (atRevision: string) => ({ operation: 'event.read_usage', input: { eventId, revision: atRevision } });
  const usage = await f.dispatch(request(revision));
  assert.ok('currentVersion' in usage);
  assert.deepEqual(usage.currentVersion, { read: 1, directRead: 1, cueDrill: 0 });
  assert.deepEqual(usage.recent.map(({ eventId }) => eventId), ['attribution']);
  assert.equal(usage.historyComplete, false);
  assert.deepEqual(await f.dispatch(request('sha256:' + 'a'.repeat(64))), { status: 409, error: 'Revision changed' });
  f.setOwner('foreign');
  assert.deepEqual(await f.dispatch(request(revision)), { status: 404, error: 'not_available' });
});
