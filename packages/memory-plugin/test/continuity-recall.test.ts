import assert from 'node:assert/strict';
import test from 'node:test';
import { isTurnInitResult, type TurnInitPayload, type TurnProviderSettlePayload } from '@clowder-ai/plugin-contract';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createContinuityRecall } from '../src/operations/continuity-recall.js';
import { recordInvocationRecall } from '../src/operations/recall-observation.js';
import { provisionEvidence } from '../src/provision-evidence.js';

const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'invocation', catId: 'codex', sessionEpoch: 2 };
const caller: PluginActionContext = {
  userId: scope.ownerUserId, threadId: scope.threadId, invocationId: scope.invocationId, catId: scope.catId,
  ownerAuthProvenance: 'strict', assertCurrent: async () => {},
};
const input: TurnInitPayload = {
  ...scope,
  triggerMessage: { id: 'message', text: 'current owner request', origin: 'human' },
  recentMessageRefs: [],
  presentationBudget: { maxChars: 500, maxFragments: 1 },
  turnSignals: { continuityOptionalTokenBudget: 140 },
  presentation: { phase: 'prepare_presentation', attemptRef: 'prepare-ref' },
};

test('continuity title retrieval emits a pointer and records F200 only after actual provider delivery', async () => {
  const lookups: string[] = [];
  const readThread = {
    get: async () => ({
      id: scope.threadId, title: 'Prior architecture title', createdBy: scope.ownerUserId,
      deepLinkUrl: 'thread', createdAt: 1, lastActiveAt: 2, preferredCats: [], featureRefs: [],
    }),
  };
  const service = createContinuityRecall('owner', readThread, async (query) => {
    lookups.push(query);
    return [
      { anchor: 'F2216', rank: 0, docKind: 'feature', sourcePath: 'docs/F2216.md' },
      { anchor: 'F102', rank: 1, docKind: 'feature', sourcePath: 'docs/F102.md' },
    ];
  });
  const db = new Database(':memory:');
  try {
    provisionEvidence(db);
    const storage = { db, runWrite: async <T>(work: () => T | Promise<T>) => work() };
    const observed = { ...scope, events: [] };
    assert.deepEqual(await service.handle({ ...input, turnSignals: {} }, caller), { fragments: [] });
    assert.deepEqual(await service.handle({ ...input, turnSignals: { continuityOptionalTokenBudget: 1 } }, caller),
      { fragments: [] });
    assert.deepEqual(await service.handle(input, { ...caller, userId: 'other' }), { fragments: [] });
    assert.deepEqual(lookups, []);
    const built = await service.handle(input, caller);
    assert.ok(isTurnInitResult(built));
    const offer = built.presentationPlan?.offers[0];
    assert.ok(offer);
    assert.match(offer.envelope.segments.pointer ?? '', /Project Knowledge Recall/);
    assert.match(offer.envelope.segments.pointer ?? '', /2 条启发式候选/);
    assert.match(offer.envelope.segments.pointer ?? '', /cat_cafe_search_evidence/);
    assert.equal(JSON.stringify(offer).includes('F2216'), false);
    assert.equal(JSON.stringify(offer).includes('Prior architecture title'), false);
    assert.deepEqual(lookups, ['Prior architecture title']);
    await recordInvocationRecall(storage, observed, caller, service.observed(scope));
    assert.equal(db.prepare('SELECT COUNT(*) FROM recall_events').pluck().get(), 0);
    const receipt: TurnProviderSettlePayload = {
      ...scope, phase: 'settle_presentation', attemptRef: 'prepare-ref', deliveredRefs: ['unconfirmed'],
      delivery: { generationId: `sha256:${'a'.repeat(64)}`, occurredAt: offer.validFrom },
    };
    assert.deepEqual(await service.handle(receipt, caller), { settledRefs: [] });
    assert.deepEqual(service.observed(scope), []);
    const confirmed = { ...receipt, deliveredRefs: [offer.opaqueRef] };
    assert.deepEqual(await service.handle(confirmed, caller), { settledRefs: [offer.opaqueRef] });
    assert.deepEqual(await service.handle(confirmed, caller), { settledRefs: [] });
    assert.equal(service.observed(scope).length, 1);
    await recordInvocationRecall(storage, observed, caller, service.observed(scope));
    await recordInvocationRecall(storage, observed, caller, service.observed(scope));
    assert.deepEqual(db.prepare('SELECT source, push_surface, presented, result_count, query FROM recall_events').all(), [
      { source: 'push', push_surface: 'session_bootstrap', presented: 0, result_count: 2, query: 'Prior architecture title' },
    ]);
    service.finish(scope);
    assert.deepEqual(service.observed(scope), []);
  } finally {
    service.close();
    db.close();
  }
});

test('legacy SMART window composes exact visible owner text, emits a count-only offer, and commits cold trace after settlement', async () => {
  const lookups: Array<{ query: string; limit: number | undefined }> = [];
  const messages = {
    async get(id: string) {
      return {
        id, threadId: scope.threadId, userId: id === 'foreign' ? 'foreign' : scope.ownerUserId, catId: null,
        from: { kind: 'user' as const, userId: id === 'foreign' ? 'foreign' : scope.ownerUserId },
        content: id === 'foreign' ? 'FOREIGN BODY' : '[导航]\nOLD NAVIGATION\n[/导航]\nprevious owner note',
        mentions: [], timestamp: 29, sourceRevision: 'fixture',
      };
    },
  };
  const service = createContinuityRecall('owner', {
    get: async () => ({
      id: scope.threadId, createdBy: scope.ownerUserId, title: 'Relevant title', deepLinkUrl: 'thread',
      createdAt: 10, lastActiveAt: 20, preferredCats: [], featureRefs: [],
    }),
  }, async (query, _caller, limit) => {
    lookups.push({ query, limit });
    return [{ anchor: 'F111', rank: 0 }, { anchor: 'F222', rank: 1 }];
  }, messages);
  const budget = {
    subjectKey: 'context-window:thread:position', tokenBudget: 200, currentMessageId: 'message',
    recentUserMessageIds: ['previous', 'foreign'], maxReferences: 3, timeoutMs: 500,
  };
  const request: TurnInitPayload = {
    ...input,
    triggerMessage: { id: 'message', text: '[对话历史]\nOLD TRANSCRIPT\n[/对话历史]\ncurrent owner request', origin: 'human' },
    turnSignals: { contextWindow: budget },
  };
  const db = new Database(':memory:');
  try {
    provisionEvidence(db);
    const result = await service.handle(request, caller);
    assert.ok(isTurnInitResult(result));
    const offer = result.presentationPlan?.offers[0];
    assert.ok(offer);
    assert.deepEqual(lookups, [{ query: 'Relevant title current owner request previous owner note', limit: 3 }]);
    assert.equal(offer.envelope.admission.subjectKey, budget.subjectKey);
    assert.equal(offer.envelope.admission.sourceRefs.length, 2);
    assert.match(offer.envelope.segments.pointer ?? '', /Related evidence/);
    assert.match(offer.envelope.segments.pointer ?? '', /2 条启发式候选/);
    assert.equal(offer.envelope.segments.pointer?.includes('F111'), false);
    assert.deepEqual(service.observed(scope), []);
    const storage = { db, runWrite: async <T>(work: () => T | Promise<T>) => work() };
    const observed = { ...scope, events: [] };
    await recordInvocationRecall(storage, observed, caller, service.observed(scope));
    assert.equal(db.prepare('SELECT COUNT(*) FROM recall_events').pluck().get(), 0);
    await service.handle({
      ...scope, phase: 'settle_presentation', attemptRef: request.presentation!.attemptRef,
      deliveredRefs: [offer.opaqueRef], delivery: { generationId: `sha256:${'b'.repeat(64)}`, occurredAt: offer.validFrom },
    }, caller);
    await recordInvocationRecall(storage, observed, caller, service.observed(scope));
    assert.deepEqual(db.prepare('SELECT push_surface, presented, result_count FROM recall_events').all(), [
      { push_surface: 'cold_context', presented: 0, result_count: 2 },
    ]);
  } finally {
    service.close();
    db.close();
  }
});
