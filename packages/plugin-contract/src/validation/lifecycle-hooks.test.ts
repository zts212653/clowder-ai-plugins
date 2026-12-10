import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isSessionInitResult,
  isTurnInitResult,
  isTurnProviderPreparePayload,
  isTurnProviderSettlePayload,
  isTurnProviderSettleResult,
} from '../lifecycle-hooks.js';
import type { TurnPresentationPlan, TurnProviderPreparePayload, TurnProviderSettlePayload } from '../provider-presentation.js';
import { validateManifest } from './manifest.js';

const hooks = ['session.init', 'session.sealed', 'turn.init', 'turn.ended', 'message.admitted', 'invocation.observed'] as const;
const declaration = { type: 'lifecycle-hook', id: 'example', hook: 'turn.init', method: 'collect' };

function manifest(contribution: Record<string, unknown> = declaration) {
  return {
    pluginId: 'dev.clowder.hook-example',
    version: '1.0.0',
    contractVersion: '0.4.0-candidate.3',
    name: 'Hook example',
    runtime: { transport: 'builtin' },
    contributions: [contribution],
    features: [{
      id: 'hooks',
      name: 'Hooks',
      resources: [],
      contributions: [{ type: 'lifecycle-hook', id: 'example' }],
    }],
  };
}

test('lifecycle hook contributions admit the declared phases and integer dispatch settings', () => {
  for (const hook of hooks) {
    assert.equal(validateManifest(manifest({ ...declaration, hook, timeoutMs: 250, priority: 0 })).valid, true);
  }
});

test('lifecycle hook contributions require a runtime, feature owner, and bounded declaration fields', () => {
  for (const value of [
    { ...manifest(), runtime: undefined },
    { ...manifest(), features: [{ id: 'hooks', name: 'Hooks', resources: [] }] },
    manifest({ ...declaration, hook: 'unknown' }),
    manifest({ ...declaration, method: '' }),
    manifest({ ...declaration, timeoutMs: 0 }),
    manifest({ ...declaration, priority: 0.5 }),
    manifest({ ...declaration, unexpected: true }),
  ]) {
    assert.equal(validateManifest(value).valid, false);
  }
});

test('session identity write requires an explicit true manifest declaration', () => {
  const opening = manifest({ ...declaration, hook: 'session.init' });
  const old = validateManifest(opening);
  assert.equal(old.valid, true);
  if (old.valid) assert.equal(old.manifest.sessionIdentityWrite, undefined);

  const declared = validateManifest({ ...opening, sessionIdentityWrite: true });
  assert.equal(declared.valid, true);
  if (declared.valid) assert.equal(declared.manifest.sessionIdentityWrite, true);

  for (const value of [false, 'true', 1, null]) {
    assert.equal(validateManifest({ ...opening, sessionIdentityWrite: value }).valid, false);
  }
});
test('lifecycle hook results validate typed fragments and receipts at the dispatch boundary', () => {
  assert.equal(isSessionInitResult({ fragments: [{ id: 'a', section: 'identity_context', text: 'hi', fingerprint: 'a1' }] }), true);
  assert.equal(isSessionInitResult({ fragments: [{ id: 'a', section: 'other', text: 'hi', fingerprint: 'a1' }] }), false);
  assert.equal(isTurnInitResult({
    fragments: [{ id: 'a', tier: 'hint', text: 'hi', sourceRefs: ['a'], maxChars: 10 }],
    receipts: [{ hookId: 'example', opaqueRef: 'a1' }],
  }), true);
  assert.equal(isTurnInitResult({ fragments: [], receipts: [{ hookId: 'example' }] }), false);
});

const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'turn-id', sessionEpoch: 2, catId: 'cat' };

test('provider presentation is an opt-in on turn.init only', () => {
  for (const hook of hooks) {
    assert.equal(validateManifest(manifest({ ...declaration, hook, providerPresentation: true })).valid, hook === 'turn.init');
  }
  assert.equal(validateManifest(manifest({ ...declaration, providerPresentation: false })).valid, false);
});

test('phase validators accept only the scoped budget or delivered references', () => {
  const prepare = {
    ...scope,
    phase: 'prepare_presentation',
    attemptRef: 'attempt-1',
    presentationBudget: { maxChars: 200, maxFragments: 2 },
  } satisfies TurnProviderPreparePayload;
  const settle = {
    ...scope,
    phase: 'settle_presentation',
    attemptRef: prepare.attemptRef,
    deliveredRefs: ['actual-ref'],
  } satisfies TurnProviderSettlePayload;
  assert.equal(isTurnProviderPreparePayload(prepare), true);
  assert.equal(isTurnProviderPreparePayload({ ...prepare, sourceFacts: {} }), false);
  assert.equal(isTurnProviderPreparePayload({ ...prepare, presentationBudget: { maxChars: -1, maxFragments: 2 } }), false);
  assert.equal(isTurnProviderSettlePayload(prepare), false);
  assert.equal(isTurnProviderSettlePayload(settle), true);
  assert.equal(isTurnProviderSettlePayload({ ...settle, deliveredRefs: ['actual-ref', 'actual-ref'] }), false);
  assert.equal(isTurnProviderSettlePayload({ ...settle, evidenceRef: 'transport-only' }), false);
  assert.equal(isTurnProviderSettleResult({ settledRefs: ['actual-ref'] }), true);
  assert.equal(isTurnProviderSettleResult({ settledRefs: ['actual-ref', 'actual-ref'] }), false);
  assert.equal(isTurnProviderSettleResult({ fragments: [] }), false);
});

test('turn.init can return an exact historical reference and an omitted offer beside ordinary fragments', () => {
  const asOf = { kind: 'version', value: 'rev-1' } as const;
  const historicalClueAdmission = {
    entryVersion: 'catalog-v1',
    policyRef: 'historical-reference',
    sourceAnchor: 'reference-1',
    sourceRevision: asOf.value,
  };
  const candidate = {
    subjectKey: 'subject-1',
    asOf,
    sourceTier: 'T2',
    requested: 'clue',
    invalidator: { owner: 'reference-source', ref: 'reference-1@rev-1' },
    epistemicCeiling: 'historical_clue',
    historicalClueAdmission,
  } as const;
  const slot = { opaqueRef: 'actual-ref', validFrom: 100, expiresAt: 200 };
  const presentationPlan = {
    attemptRef: 'attempt-1',
    offers: [{
      ...slot,
      revalidate: true,
      envelope: {
        candidate,
        admission: {
          opportunityId: 'opportunity-1',
          opportunityKind: 'recall',
          producerOwner: 'reference-source',
          consumerScope: {
            kind: 'invocation', invocationId: scope.invocationId, ownerUserId: scope.ownerUserId, threadId: scope.threadId,
          },
          entryVersion: historicalClueAdmission.entryVersion,
          subjectKey: candidate.subjectKey,
          asOf,
          sourceRefs: [historicalClueAdmission.sourceAnchor],
          eligibleSurfaces: ['dynamic_context'],
          presentationPolicyRef: historicalClueAdmission.policyRef,
          tokenBudget: 30,
          dedupeKey: 'key-1',
          expiresAt: slot.expiresAt,
          invalidators: [candidate.invalidator],
          epistemicCeiling: 'historical_clue',
        },
        segments: { clue: 'Historical note' },
      },
    }],
    omitted: [{ ...slot, opaqueRef: 'omitted-ref' }],
  } satisfies TurnPresentationPlan;
  assert.equal(isTurnInitResult({ fragments: [], presentationPlan }), true);
  assert.equal(isTurnInitResult({ fragments: [], presentationPlan: { ...presentationPlan, offers: presentationPlan.offers.map((offer) => ({ ...offer, revalidate: false })) } }), false);
  assert.equal(isTurnInitResult({ fragments: [] }), true);
  assert.equal(isTurnInitResult({ presentationPlan }), false);

  const { offers: [offer] } = presentationPlan;
  const valid = (alternate: unknown) => isTurnInitResult({
    fragments: [],
    presentationPlan: { ...presentationPlan, offers: [{ ...offer, envelope: { ...offer.envelope, candidate: alternate } }] },
  });
  assert.equal(valid({ ...candidate, asOf: { kind: 'as_of', value: 100 } }), true);
  assert.equal(valid({ ...candidate, asOf: { kind: 'as_of', value: '100' } }), false);
  assert.equal(valid({ ...candidate, asOf: { kind: 'version', value: 100 } }), false);
  const { sourceRevision: _revision, ...withoutRevision } = historicalClueAdmission;
  assert.equal(valid({ ...candidate, historicalClueAdmission: withoutRevision }), false);
  assert.equal(isTurnInitResult({
    fragments: [],
    presentationPlan: { ...presentationPlan, offers: [{ ...offer, receipt: { evidenceRef: 'native-only' } }] },
  }), false);
});
