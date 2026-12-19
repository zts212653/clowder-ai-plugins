import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { COGNITIVE_TRANSITIONS, EVENT_CONFIDENCES, PROFILE_UPDATE_TARGET_LAYERS, entityProvenanceSchema, type ProfileUpdateTargetLayer } from '@cat-cafe/shared';
import { callbackGet, callbackPost, agentKeyOptions, agentKeyCatIdSchema } from './callback-tools.js';
import type { ToolResult } from './file-tools.js';
import { createMemoryCueTools } from './memory-cue-tools.js';
import { createPersonMemoryLifecycleTools } from './person-memory-lifecycle-tools.js';
import { createDeferredPersonMemoryTool } from './proactive-memory-opportunity-tool.js';
import { withProfileReadRecovery } from './profile-read-recovery.js';
// ============ F231 Phase C: Propose Profile Update ============

export const readProfileInputSchema = {
  requestId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Stable ID for this read. Reuse on retry to avoid counting twice; omit to generate one. A successful response includes readRequestId. Use a new ID for a new read or a changed profile.',
    ),
  agentKeyCatId: agentKeyCatIdSchema,
  expectedRevision: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional()
    .describe(
      'Optional revision from a prior profile snapshot. A changed revision returns no content; reread without it to obtain the current approved profile.',
    ),
  layer: z
    .enum(PROFILE_UPDATE_TARGET_LAYERS)
    .optional()
    .describe(
      "Which profile layer to read: 'primer' (default) for this persona's relationship, 'corpus' for owner-wide shared facts, or 'capsule' for the owner's current opening portrait. All reads are scoped to the authenticated owner.",
    ),
};

export async function handleReadProfile(input: {
  requestId?: string | undefined;
  expectedRevision?: string | undefined;
  layer?: ProfileUpdateTargetLayer | undefined;
  agentKeyCatId?: string | undefined;
}): Promise<ToolResult> {
  const requestId = input.requestId ?? randomUUID();
  const params: Record<string, string> = { requestId };
  if (input.layer) params.layer = input.layer;
  if (input.expectedRevision) params.expectedRevision = input.expectedRevision;
  const result = await callbackGet('/api/callbacks/profile', params, agentKeyOptions(input));
  return withProfileReadRecovery(result, requestId);
}

export const proposeProfileUpdateInputSchema = {
  afterContent: z
    .string()
    .min(1)
    .max(20000)
    .describe(
      'The COMPLETE new content (whole-file replacement, not a patch). Capsule: 1–300 non-whitespace Unicode characters in capsule.md; primer: relationship/{relationshipKey}-primer.md; corpus: corpus/shared-facts.md. Private owner data only; include everything to keep. Nothing is written until owner confirmation. To select primer opening history, preserve the body and add YAML frontmatter opening: {asOf: "YYYY-MM-DD", excerpts: [{kind: "relationship" or "model_capability", text, source: {threadId, messageId}, model: "exact model, required only for model_capability"}]}. Use 1–2 sourced excerpts totaling at most 300 non-whitespace Unicode characters; missing or invalid selection remains on-demand.',
    ),
  rationale: z
    .string()
    .min(1)
    .max(1000)
    .describe(
      'Why this update — shown to the operator on the confirmation card (e.g. "{{coCreator.nickname}}说更喜欢先给结论再展开，固化沟通偏好"). Be specific so the operator can judge the change at a glance.',
    ),
  signalKind: z
    .enum(['cat-declared', 'cvo-instructed'])
    .describe(
      "Where the relationship signal came from (provenance). 'cat-declared' = you observed/inferred it from the interaction; 'cvo-instructed' = the operator explicitly asked you to remember it. AC-C1 is manual-entry only (no auto-classifier).",
    ),
  targetLayer: z
    .enum(PROFILE_UPDATE_TARGET_LAYERS)
    .optional()
    .describe(
      "Which profile layer to target: 'primer' (default) for this persona's relationship, 'corpus' for shared personal facts, or 'capsule' for a short owner-approved portrait carried into new conversations. Read the same layer before replacing it; every layer requires owner confirmation.",
    ),
  sourceMessageId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional exact source assertion. A new request must match the authenticated invocation origin. On a retry, keep the original sourceMessageId or omit it; a supplied ID must match the saved proposal source, not replace it with a later trigger.',
    ),
  expectedRevision: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional()
    .describe(
      'Revision returned by reading the same profile layer (or emptyRevision from its no_primer/no_corpus/no_capsule response). Rejects a stale whole-file draft before submission. Keep it unchanged when retrying the same request.',
    ),
  clientRequestId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Optional stable retry key. The same request recovers its original proposal; changed content, target, or revision returns a conflict. Use a new key for a revised draft.',
    ),
};

// ============ F276: People & Relationship Memory ============

const personMemoryLifecycleToolset = createPersonMemoryLifecycleTools(callbackPost, callbackGet);
const memoryCueToolset = createMemoryCueTools(callbackPost);
const deferredPersonMemoryToolset = createDeferredPersonMemoryTool(callbackPost);
export const { handleDisposeDeferredPersonMemory } = deferredPersonMemoryToolset;
export const {
  handleGetPersonMemoryProposalStatus,
  handleRecallPersonRelationship,
  handleDrillPersonMemory,
  handleRevisePersonMemory,
} = personMemoryLifecycleToolset;
export const { handlePrepareMemoryContext, handleDrillMemoryCue, handleRecordMemoryCueOutcome } = memoryCueToolset;

// ============ F260 Phase A: Propose Entity ============

export const proposeEntityInputSchema = {
  entityId: z
    .string()
    .min(1)
    .max(200)
    .describe('Entity ID in type:name format (e.g. "concept:未婚喵", "feature:F260")'),
  entityType: z
    .enum(['person', 'cat', 'feature', 'concept', 'external'])
    .describe('Entity type from registry taxonomy'),
  canonicalName: z.string().min(1).max(200).describe('Human-readable canonical name'),
  aliases: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(20)
    .describe('Aliases to register for matching (at least one required, includes the canonical name)'),
  stance: z
    .enum(['endorsed', 'rejected', 'critique_target', 'deliverable_only', 'unknown'])
    .describe(
      'Stance: endorsed (canonical positive), rejected (explicitly not wanted), ' +
        'critique_target (entity under critique), deliverable_only (output not concept), unknown (default)',
    ),
  visibilityScope: z
    .literal('workspace')
    .describe(
      'Visibility: only "workspace" accepted (KD-7 gate — private scope deferred until resolver supports visibility filtering)',
    ),
  provenance: z
    .array(entityProvenanceSchema)
    .min(1)
    .max(10)
    .describe(
      'Existing source pointers and cat-authored reading purposes. Pair note with an exact sourcePath or threadId/messageId so a later cat can read the applicable history. Approval does not grant source access.',
    ),
  rationale: z
    .string()
    .min(1)
    .max(1000)
    .describe('Why this entity should be in the registry — shown to operator in Approval Hub'),
  clientRequestId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional idempotency key. Resending with the same value returns the same proposalId.'),
};

// ============ F221: Taste Capture Loop ============

const tasteCorrectionPatchInputSchema = z
  .object({
    takeaway: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .nullable()
      .optional()
      .describe('Replacement one-sentence takeaway; use null to remove the existing takeaway.'),
    quotes: z
      .array(z.string().trim().min(1).max(2000))
      .max(16)
      .optional()
      .describe('Replacement source-supported quotes; use [] to remove all quotes.'),
    scene: z.string().trim().min(1).max(8000).optional().describe('Replacement scene/context.'),
    tags: z
      .array(z.string().trim().min(1).max(160))
      .min(1)
      .max(24)
      .optional()
      .describe('Replacement non-empty Taste tags.'),
    dimension: z
      .enum([
        'relationship-stance',
        'cognitive-honesty',
        'architecture-aesthetics',
        'visual-quality',
        'authentic-expression',
        'system-philosophy',
        'creative-craft',
      ])
      .optional()
      .describe('Replacement Taste dimension.'),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, { message: 'suggestedPatch must not be empty' });

const tasteCorrectionTargetInputSchema = z
  .object({
    sourceAnchor: z
      .string()
      .regex(/^taste-vignette:(?:docs\/taste\/vignettes|private\/taste)\/[\p{L}\p{N}][\p{L}\p{N}._-]*\.md$/u)
      .describe('Exact taste-vignette source anchor returned by the owner Taste read surface.'),
    expectedRevision: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .describe('Exact sha256 revision read from the target Taste memory.'),
    reason: z
      .enum(['unsupported_by_source', 'outdated', 'not_applicable_here'])
      .describe('Why the current canonical memory needs owner review.'),
    suggestedPatch: tasteCorrectionPatchInputSchema.describe(
      'Bounded replacement fields proposed for the existing memory.',
    ),
  })
  .strict();

export const proposeTasteInputSchema = {
  scene: z
    .string()
    .min(1)
    .max(2000)
    .describe(
      'The situation/context where this taste signal emerged — what was happening, ' +
        'what triggered it (e.g. "operator said 太客服了 during code review feedback")',
    )
    .optional(),
  quote: z
    .string()
    .min(1)
    .max(2000)
    .describe(
      'The exact or near-exact quote/expression that carries the taste signal — ' +
        'preserve the original language and nuance',
    )
    .optional(),
  takeaway: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      '用一句话写我们以为 {{coCreator.name}} 偏好什么，这是假设。跟原话和情景一起交给 owner 审批；旧提案可省略。',
    ),
  tags: z
    .array(z.string().min(1).max(50))
    .min(1)
    .max(10)
    .describe('1-10 tags capturing the taste signal essence (e.g. ["活人感", "authentic"])')
    .optional(),
  dimension: z
    .enum([
      'relationship-stance',
      'cognitive-honesty',
      'architecture-aesthetics',
      'visual-quality',
      'authentic-expression',
      'system-philosophy',
      'creative-craft',
    ])
    .describe(
      'Which taste dimension this signal belongs to. ' +
        'relationship-stance: how we relate to each other. ' +
        'cognitive-honesty: intellectual integrity standards. ' +
        'architecture-aesthetics: code/system design preferences. ' +
        'visual-quality: UI/visual design taste. ' +
        'authentic-expression: voice/tone/personality. ' +
        'system-philosophy: engineering philosophy. ' +
        'creative-craft: writing/naming/creative standards.',
    )
    .optional(),
  privacy: z
    .enum(['public', 'sensitive'])
    .describe(
      'public: owner approval shares the vignette in the private home repository, never on the public internet. ' +
        'sensitive: vignette goes to private/taste/ (gitignored, local only)',
    )
    .optional(),
  sourceMessageId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional exact source assertion. A new request must match the authenticated invocation origin. On a retry, keep the original sourceMessageId or omit it; a supplied ID must match the saved proposal source, not replace it with a later trigger.',
    ),
  target: tasteCorrectionTargetInputSchema
    .optional()
    .describe(
      'To suggest a correction to an existing Taste memory, provide its exact sourceAnchor/revision and patch. ' +
        'When target is present, scene/quote/tags/dimension/privacy are derived from the bound source and must be omitted.',
    ),
  clientRequestId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Idempotency key — same clientRequestId returns cached proposal'),
};

// ============ F321: source-bound Event memory correction ============

const eventCorrectionPatchInputSchema = z
  .object({
    summary: z.string().trim().min(1).max(1_000_000).optional(),
    cognitiveTransition: z.enum(COGNITIVE_TRANSITIONS).nullable().optional(),
    relatedHarness: z.array(z.string().trim().min(1).max(500)).max(24).nullable().optional(),
    confidence: z.enum(EVENT_CONFIDENCES).optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, { message: 'suggestedPatch must not be empty' });

export const proposeEventMemoryCorrectionInputSchema = {
  eventId: z.string().trim().min(1).max(200).describe('Existing Event memory id from the owner read surface.'),
  expectedRevision: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .describe('Exact Event revision that was read and found questionable.'),
  reason: z
    .enum(['unsupported_by_source', 'outdated', 'not_applicable_here'])
    .describe('Why the current Event interpretation needs owner review.'),
  suggestedPatch: eventCorrectionPatchInputSchema.describe(
    'Proposed correction to interpretive Event fields. Source coordinates and identity cannot be changed.',
  ),
  clientRequestId: z
    .string()
    .trim()
    .min(32)
    .max(200)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
    .optional()
    .describe('Idempotency key; retries with the same request return the same proposal.'),
};


export const collab = [
  ...deferredPersonMemoryToolset.lifecycleTools,
  ...personMemoryLifecycleToolset.tools,
  ...memoryCueToolset.tools,
];
