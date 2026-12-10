import type { TurnInitPayload } from './lifecycle-hooks.js';

export interface TurnPresentationPreparation {
  readonly phase: 'prepare_presentation';
  readonly attemptRef: string;
}

type TurnPresentationScope = Pick<
  TurnInitPayload,
  'ownerUserId' | 'threadId' | 'catId' | 'invocationId' | 'sessionEpoch'
>;

export interface TurnProviderPreparePayload extends TurnPresentationScope, TurnPresentationPreparation {
  /** Existing single generation result budget; no Owner transcript on the follow-up call. */
  readonly presentationBudget: TurnInitPayload['presentationBudget'];
}

export interface TurnProviderSettlePayload extends TurnPresentationScope {
  readonly phase: 'settle_presentation';
  readonly attemptRef: string;
  /** Only opaque refs for this contributor that the Host confirmed as delivered. */
  readonly deliveredRefs: readonly string[];
  readonly delivery?: { readonly generationId: string; readonly occurredAt: number };
}

export type TurnInitExecutionPayload = TurnInitPayload | TurnProviderPreparePayload | TurnProviderSettlePayload;

export type ProviderPresentationRevision =
  | { readonly kind: 'version'; readonly value: string }
  | { readonly kind: 'as_of'; readonly value: number };
export type ProviderPresentationInvalidator = { readonly owner: string; readonly ref: string };
export type ProviderPresentationStrength = 'directive' | 'state' | 'clue' | 'pointer' | 'omit';
export type ProviderPresentationCeiling = 'mechanical_observation' | 'state' | 'historical_clue' | 'pointer';

export interface SerializablePresentationEnvelope {
  readonly candidate: {
    readonly subjectKey: string;
    readonly asOf: ProviderPresentationRevision;
    readonly sourceTier: 'T0' | 'T1' | 'T2' | 'invalid';
    readonly requested: ProviderPresentationStrength;
    readonly invalidator?: ProviderPresentationInvalidator;
    readonly epistemicCeiling?: ProviderPresentationCeiling;
    readonly historicalClueAdmission?: {
      readonly entryVersion: string;
      readonly policyRef: string;
      readonly sourceAnchor: string;
      readonly sourceRevision: string;
    };
  };
  readonly admission: {
    readonly opportunityId: string;
    readonly opportunityKind: 'write' | 'recall';
    readonly producerOwner: string;
    readonly consumerScope: (
      | { readonly kind: 'invocation'; readonly invocationId: string }
      | { readonly kind: 'cat'; readonly consumerCatId: string }
    ) & {
      readonly ownerUserId: string;
      readonly threadId: string;
    };
    readonly entryVersion: string;
    readonly subjectKey: string;
    readonly asOf: ProviderPresentationRevision;
    readonly sourceRefs: readonly string[];
    readonly eligibleSurfaces: readonly ('native_l0' | 'dynamic_context' | 'pointer' | 'deferred_queue')[];
    readonly presentationPolicyRef: string;
    readonly tokenBudget: number;
    readonly dedupeKey: string;
    readonly expiresAt: number;
    readonly invalidators: readonly ProviderPresentationInvalidator[];
    readonly epistemicCeiling: ProviderPresentationCeiling;
  };
  readonly segments: Readonly<Partial<Record<Exclude<ProviderPresentationStrength, 'omit'>, string>>>;
}

export interface TurnPresentationOmission {
  readonly opaqueRef: string;
  readonly validFrom: number;
  readonly expiresAt: number;
}

export interface TurnPresentationOffer extends TurnPresentationOmission {
  readonly envelope: SerializablePresentationEnvelope;
  /** Confirm that the admitted source can still be shown immediately before submission. */
  readonly revalidate?: true;
}

export interface TurnPresentationPlan {
  readonly attemptRef: string;
  readonly offers: readonly TurnPresentationOffer[];
  readonly omitted: readonly TurnPresentationOmission[];
}

export interface TurnProviderSettleResult {
  readonly settledRefs: readonly string[];
}

const text = { type: 'string', minLength: 1 } as const;
const time = { type: 'integer', minimum: 0 } as const;
const enumOf = (...values: string[]) => ({ enum: values });
const arrayOf = (items: object) => ({ type: 'array', items });
function exact(properties: Record<string, object>, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}
const revision = {
  oneOf: [exact({ kind: { const: 'version' }, value: text }), exact({ kind: { const: 'as_of' }, value: time })],
};
const invalidator = exact({ owner: text, ref: text });
const ceiling = enumOf('mechanical_observation', 'state', 'historical_clue', 'pointer');
const scopeProperties = { ownerUserId: text, threadId: text };
const consumer = {
  oneOf: [
    exact({ ...scopeProperties, kind: { const: 'invocation' }, invocationId: text }),
    exact({ ...scopeProperties, kind: { const: 'cat' }, consumerCatId: text }),
  ],
};
const priorities = ['directive', 'state', 'clue', 'pointer'];
const envelope = exact({
  candidate: exact(
    {
      subjectKey: text,
      asOf: revision,
      sourceTier: enumOf('T0', 'T1', 'T2', 'invalid'),
      requested: enumOf(...priorities, 'omit'),
      invalidator,
      epistemicCeiling: ceiling,
      historicalClueAdmission: exact({ entryVersion: text, policyRef: text, sourceAnchor: text, sourceRevision: text }),
    },
    ['subjectKey', 'asOf', 'sourceTier', 'requested'],
  ),
  admission: exact({
    opportunityId: text,
    opportunityKind: enumOf('write', 'recall'),
    producerOwner: text,
    consumerScope: consumer,
    entryVersion: text,
    subjectKey: text,
    asOf: revision,
    sourceRefs: arrayOf(text),
    eligibleSurfaces: arrayOf(enumOf('native_l0', 'dynamic_context', 'pointer', 'deferred_queue')),
    presentationPolicyRef: text,
    tokenBudget: { type: 'integer', minimum: 1 },
    dedupeKey: text,
    expiresAt: time,
    invalidators: arrayOf(invalidator),
    epistemicCeiling: ceiling,
  }),
  segments: exact(Object.fromEntries(priorities.map((key) => [key, text])), []),
});
const slot = { opaqueRef: text, validFrom: time, expiresAt: time };

export const turnPresentationPlanSchema = exact({
  attemptRef: text,
  offers: arrayOf(exact({ ...slot, envelope, revalidate: { const: true } }, [...Object.keys(slot), 'envelope'])),
  omitted: arrayOf(exact(slot)),
});

const turnScope = {
  ...scopeProperties,
  catId: text,
  invocationId: text,
  sessionEpoch: time,
};
const receiptRefs = { ...arrayOf(text), uniqueItems: true };

export const turnProviderPreparePayloadSchema = exact({
  ...turnScope,
  phase: { const: 'prepare_presentation' },
  attemptRef: text,
  presentationBudget: exact({ maxChars: time, maxFragments: time }),
});

export const turnProviderSettlePayloadSchema = exact({
  ...turnScope,
  phase: { const: 'settle_presentation' },
  attemptRef: text,
  deliveredRefs: receiptRefs,
  delivery: exact({ generationId: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' }, occurredAt: time }),
}, [...Object.keys(turnScope), 'phase', 'attemptRef', 'deliveredRefs']);

export const turnProviderSettleResultSchema = exact({ settledRefs: receiptRefs });
