import { Ajv } from 'ajv';

import {
  turnPresentationPlanSchema,
  turnProviderPreparePayloadSchema,
  turnProviderSettlePayloadSchema,
  turnProviderSettleResultSchema,
  type TurnPresentationPlan,
  type TurnPresentationPreparation,
  type TurnProviderPreparePayload,
  type TurnProviderSettlePayload,
  type TurnProviderSettleResult,
} from './provider-presentation.js';

interface LifecycleScope {
  readonly ownerUserId: string;
  readonly catId: string;
  readonly threadId: string;
}

export interface SessionSealedPayload extends LifecycleScope {
  readonly sessionId: string;
  readonly sealReason: string;
  readonly timeZone?: string;
}

/** Committed ordinary input and its winning queue target. */
export interface MessageAdmittedPayload extends LifecycleScope {
  readonly messageId: string;
  readonly timestamp: number;
  readonly content: string;
}

export interface ObservedToolReference {
  readonly anchor: string;
  readonly rank: number;
  readonly sourcePath?: string;
  readonly docKind?: string;
  readonly threadId?: string;
  readonly sessionId?: string;
  readonly invocationId?: string;
  readonly passageId?: string;
}

/** Bounded, invocation-local diagnostic facts from finalized tool observations. */
export interface InvocationToolObservation {
  readonly toolName: string;
  readonly timestamp: number;
  readonly turnIndex: number;
  readonly status: string;
  readonly toolUseId?: string;
  readonly input?: {
    readonly query?: string;
    readonly mode?: string;
    readonly scope?: string;
    readonly filePath?: string;
    readonly path?: string;
    readonly threadId?: string;
    readonly sessionId?: string;
    readonly invocationId?: string;
  };
  readonly result?: {
    readonly count?: number;
    readonly status?: string;
    readonly merged?: true;
    readonly selectedAnchor?: string;
    readonly redacted?: true;
    readonly references?: readonly ObservedToolReference[];
    readonly relations?: readonly { from: string; to: string; relation: string }[];
    readonly expansion?: Readonly<Record<string, unknown>>;
  };
  readonly readPaths?: readonly string[];
  readonly searchCommand?: true;
}

export interface InvocationObservedPayload extends LifecycleScope {
  readonly invocationId: string;
  readonly events: readonly InvocationToolObservation[];
}

export interface SessionInitPayload extends LifecycleScope {
  readonly sessionEpoch: number;
  readonly scope: string;
  readonly workspaceRoot?: string;
  readonly existingFingerprints: Readonly<Record<string, string>>;
}

export interface SessionInitResult {
  readonly fragments: readonly {
    readonly id: string;
    readonly section: 'identity_context' | 'reference_directory';
    readonly text: string;
    readonly fingerprint: string;
    readonly maxChars?: number;
  }[];
}

export interface LifecycleFragmentValidation {
  readonly fragments: readonly {
    readonly id: string;
    readonly presentationKey?: string;
    readonly opaqueRefs: readonly string[];
  }[];
}

export interface TurnInitPayload extends LifecycleScope {
  readonly invocationId: string;
  readonly sessionEpoch: number;
  readonly triggerMessage: {
    readonly id: string;
    readonly text: string;
    readonly origin: 'human' | 'cat' | 'connector' | 'system';
  };
  readonly recentMessageRefs: readonly string[];
  readonly turnSignals?: Readonly<Record<string, unknown>> & {
    readonly lifecycleValidation?: LifecycleFragmentValidation;
    /** Authenticated causal owner input from a non-live conversation. */
    readonly ownerInput?: 'interactive' | 'queued';
    /** Shared Host routing request identity across member invocations. */
    readonly routeGroupId?: string;
  };
  readonly presentationBudget: { readonly maxChars: number; readonly maxFragments: number };
  readonly presentation?: TurnPresentationPreparation;
}

export interface LifecycleHookReceipt {
  /** The id of the fragment whose actual delivery this receipt tracks. */
  readonly hookId: string;
  readonly opaqueRef: string;
}

export interface TurnInitResult {
  readonly fragments: readonly {
    readonly id: string;
    readonly tier: 'hint' | 'context';
    readonly text: string;
    readonly maxChars?: number;
    readonly presentationKey?: string;
    readonly sourceRefs?: readonly string[];
  }[];
  readonly receipts?: readonly LifecycleHookReceipt[];
  readonly presentationPlan?: TurnPresentationPlan;
}

export interface TurnEndedPayload extends LifecycleScope {
  readonly invocationId: string;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly userMessageRef: string;
  readonly assistantMessageRef?: string;
  readonly deliveredReceipts?: readonly LifecycleHookReceipt[];
  /** Fragments from this activation observed in a provider-accepted native request. */
  readonly observedSessionFragments?: readonly {
    readonly id: string;
    readonly fingerprint: string;
    readonly requestGenerationId: string;
    readonly observedAt: number;
  }[];
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  readonly durationMs: number;
}

const requiredText = { type: 'string', minLength: 1 };
const fragmentProperties = {
  id: requiredText,
  text: { type: 'string' },
  maxChars: { type: 'integer', minimum: 1 },
};

export const sessionInitResultSchema = {
  type: 'object',
  properties: {
    fragments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ...fragmentProperties,
          section: { enum: ['identity_context', 'reference_directory'] },
          fingerprint: requiredText,
        },
        required: ['id', 'section', 'text', 'fingerprint'],
        additionalProperties: false,
      },
    },
  },
  required: ['fragments'],
  additionalProperties: false,
} as const;

export const turnInitResultSchema = {
  type: 'object',
  properties: {
    fragments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ...fragmentProperties,
          tier: { enum: ['hint', 'context'] },
          presentationKey: requiredText,
          sourceRefs: { type: 'array', items: requiredText },
        },
        required: ['id', 'tier', 'text'],
        additionalProperties: false,
      },
    },
    presentationPlan: turnPresentationPlanSchema,
    receipts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { hookId: requiredText, opaqueRef: requiredText },
        required: ['hookId', 'opaqueRef'],
        additionalProperties: false,
      },
    },
  },
  required: ['fragments'],
  additionalProperties: false,
} as const;


const ajv = new Ajv();
const validateSessionInitResult = ajv.compile(sessionInitResultSchema);
const validateTurnInitResult = ajv.compile(turnInitResultSchema);
const validateTurnProviderPreparePayload = ajv.compile(turnProviderPreparePayloadSchema);
const validateTurnProviderSettlePayload = ajv.compile(turnProviderSettlePayloadSchema);
const validateTurnProviderSettleResult = ajv.compile(turnProviderSettleResultSchema);

export function isSessionInitResult(value: unknown): value is SessionInitResult {
  return validateSessionInitResult(value);
}

export function isTurnInitResult(value: unknown): value is TurnInitResult {
  return validateTurnInitResult(value);
}

export function isTurnProviderPreparePayload(value: unknown): value is TurnProviderPreparePayload {
  return validateTurnProviderPreparePayload(value);
}

export function isTurnProviderSettlePayload(value: unknown): value is TurnProviderSettlePayload {
  return validateTurnProviderSettlePayload(value);
}

export function isTurnProviderSettleResult(value: unknown): value is TurnProviderSettleResult {
  return validateTurnProviderSettleResult(value);
}
