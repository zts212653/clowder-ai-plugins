import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { profileProposalCaptureResultSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import type { PluginMessagingDraft } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createOwnedProfileProposalCapture } from '../src/operations/profile-owned-proposal-capture.js';
import { openWorkerProfileProposalStore } from '../src/profile/profile-proposal-store.js';
import { profileRevisionOf } from '../src/profile/profile-revision.js';

const thread = {
  id: 'thread', createdBy: 'owner', deepLinkUrl: '/thread/thread', title: null,
  createdAt: 0, lastActiveAt: 0, preferredCats: [], featureRefs: [],
};
const source = {
  id: 'original', threadId: thread.id, userId: thread.createdBy, catId: null, content: 'Update my profile',
  mentions: [], timestamp: 1, sourceRevision: 'source-v1', from: { kind: 'user' as const, userId: thread.createdBy },
};
const request = {
  operation: 'profile.propose',
  input: {
    targetLayer: 'primer', signalKind: 'cvo-instructed', afterContent: 'New profile\n', clientRequestId: 'request-1',
    rationale: 'The owner confirmed the change', expectedRevision: profileRevisionOf('Old profile\n'),
  },
};
const actor = {
  userId: thread.createdBy, catId: 'clerk', threadId: thread.id, invocationId: 'create',
  invocationLatest: true, originTriggerMessageId: source.id, async assertCurrent() {},
};

function fixture(t: TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const params = { db, async runWrite<T>(job: () => T | Promise<T>) { return job(); } };
  const store = openWorkerProfileProposalStore(params);
  const state = { loseAck: true, targetUnavailable: false, reads: 0, sourceVisible: true, schedulerSource: false };
  const sent = new Map<string, { messageId: string; threadId: string; content: string; routedCatIds: [] }>();
  const drafts: PluginMessagingDraft[] = [];
  const host = {
    members: {
      async get() {
        return { catId: actor.catId, displayName: 'Clerk', relationshipKey: 'persona', defaultModel: 'model', available: true };
      },
    },
    threads: {
      async get() { return thread; },
      async readMessages() { return []; },
    },
    messaging: {
      async get(id: string) {
        if (id === source.id) {
          if (!state.sourceVisible) return null;
          return state.schedulerSource ? { ...source, userId: 'scheduler', from: { kind: 'system' as const } } : source;
        }
        return [...sent.values()].some(({ messageId }) => messageId === id) ? { ...source, id } : null;
      },
      async findSent({ idempotencyKey }: { idempotencyKey: string }) { return sent.get(idempotencyKey) ?? null; },
      async send(draft: PluginMessagingDraft & { threadId: string }) {
        drafts.push(draft);
        const delivery = { messageId: 'card', threadId: draft.threadId, content: '', routedCatIds: [] as [] };
        sent.set(draft.idempotencyKey!, delivery);
        if (state.loseAck) throw new Error('Connection lost after persisted send');
        return delivery;
      },
    },
  };
  const createCapture = (reopen = false) => createOwnedProfileProposalCapture({
    get(_owner, memoryId) {
      state.reads++;
      if (state.targetUnavailable) throw new Error('Profile repository unavailable');
      return { id: memoryId, content: 'Old profile\n' };
    },
  }, reopen ? openWorkerProfileProposalStore(params) : store, host);
  return { store, state, createCapture, drafts };
}

test('private Profile retries anchor the same persisted approval card with the original invocation provenance', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.createCapture()(request, actor), /Connection lost/);
  const staged = f.store.findByRequest(actor.userId, request.input.clientRequestId);
  assert.ok(staged);
  assert.equal(staged.publication?.state, 'staged');

  f.state.targetUnavailable = true;
  const result = profileProposalCaptureResultSchema.parse(
    await f.createCapture(true)(request, { ...actor, invocationId: 'retry' }),
  );
  assert.ok('deduped' in result && result.deduped);
  assert.equal(result.messageId, 'card');
  assert.equal(result.diff.unifiedDiff, '@@ -1,1 +1,1 @@\n-Old profile\n+New profile');
  const anchored = f.store.get(staged.proposalId);
  assert.equal(anchored?.sourceInvocationId, 'create');
  assert.equal(anchored?.targetPath, 'relationship/persona-primer.md');
  assert.deepEqual(anchored?.publication, {
    state: 'anchored',
    envelope: {
      canonicalProposalId: staged.proposalId, ownerUserId: actor.userId, requesterCatId: actor.catId,
      sourceFeatureId: 'F231', createdAt: staged.createdAt,
      originRef: { kind: 'message', threadId: actor.threadId, messageId: source.id },
      approvalCardRef: { threadId: actor.threadId, messageId: 'card' },
    },
  });
  assert.equal(f.state.reads, 1);
  assert.equal(f.drafts.length, 1);
  assert.equal(f.drafts[0]?.idempotencyKey, 'approval:F231:' + staged.proposalId);
  const card = f.drafts[0]?.payload.elements[1];
  assert.equal(card?.kind, 'rich_block');
  assert.deepEqual(card?.payload, {
    id: 'profile-update-' + staged.proposalId, kind: 'card', v: 1, tone: 'info',
    title: '提议更新 clerk 的关系档案（primer）',
    bodyMarkdown: [
      request.input.rationale, '', '**改动（+1 / -1 行）：**', '~~~diff', result.diff.unifiedDiff, '~~~', '',
      '**当前内容：**', '\x60\x60\x60', 'Old profile\n', '\x60\x60\x60', '',
      '**提议改为：**', '\x60\x60\x60', 'New profile\n', '\x60\x60\x60',
    ].join('\n'),
    fields: [
      { label: '目标', value: anchored.targetPath },
      { label: '来源', value: 'cvo-instructed（主人指示）' },
    ],
    actions: [
      { label: '批准并写入', action: 'profile-update:approve', payload: { proposalId: staged.proposalId } },
      { label: '驳回', action: 'profile-update:reject', payload: { proposalId: staged.proposalId } },
    ],
    meta: { approval: { producerId: 'F231', canonicalProposalId: staged.proposalId } },
  });

  f.state.sourceVisible = false;
  assert.deepEqual(await f.createCapture()(request, actor), { statusCode: 409, error: 'origin_not_eligible' });
  assert.equal(f.drafts.length, 1);
});

test('F231 publishes and deduplicates a timer-turn proposal on its exact scheduler source', async (t) => {
  const f = fixture(t);
  f.state.loseAck = false;
  f.state.schedulerSource = true;
  const capture = f.createCapture();
  const schedulerRequest = { ...request, input: { ...request.input, signalKind: 'cat-declared' } };
  const first = profileProposalCaptureResultSchema.parse(await capture(schedulerRequest, actor));
  const retry = profileProposalCaptureResultSchema.parse(await capture(schedulerRequest, actor));
  assert.ok('proposalId' in first && 'deduped' in retry && retry.deduped);
  assert.equal(first.proposalId, retry.proposalId);
  const found = f.store.get(retry.proposalId);
  assert.ok(found?.publication?.state === 'anchored');
  assert.deepEqual(found.publication.envelope.originRef, { kind: 'message', threadId: actor.threadId, messageId: source.id });
  assert.equal(f.drafts.length, 1);
});

test('private Profile capture checks invocation recency and origin before reading or writing profile state', async (t) => {
  const f = fixture(t);
  const capture = f.createCapture();
  assert.deepEqual(await capture(request, { ...actor, invocationLatest: false }), { status: 'stale_ignored' });
  assert.deepEqual(await capture(request, { ...actor, threadId: 'other-thread' }), {
    statusCode: 409, error: 'origin_not_eligible',
  });
  assert.equal(f.state.reads, 0);
  assert.equal(f.store.findByRequest(actor.userId, request.input.clientRequestId), null);
  assert.deepEqual(f.drafts, []);
});
