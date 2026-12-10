import {
  type CandidateClaimDraftId,
  type CandidateInteractionDraft,
  type OwnerMessageSourceResult,
  type PeopleProposeInput,
  type PeopleProposalMessageCoordinate,
  type PersonMemoryResolvedSourceBundle,
  type PersonMemorySourceBundleInput,
  type PersonMemorySourceInput,
  type ResolvedPersonMemorySource,
  personMemoryResolvedSourceBundleSchema,
  personMemorySourceBundleInputSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PersonMemoryOwnerSourceReaderDeps } from './PersonMemoryOwnerSourceReader.js';
import {
  digestPersonMemorySourceMaterial,
  explicitlyConfirmsAccuracy,
  normalizeOwnerMessageText,
  ownerAttachmentTranscript,
  ownerMessageTextProof,
  resolveOwnerMessageExcerptSegment,
} from './person-memory-owner-source-provenance.js';

export interface PersonMemoryProposalSourceResolverDeps extends Pick<PersonMemoryOwnerSourceReaderDeps, 'readOwnerArtifact'> {
  /** Invocation-only projection. Host derives the exact thread and current owner ACL from the canonical message. */
  readProposalMessage(input: PeopleProposalMessageCoordinate): Promise<OwnerMessageSourceResult>;
}

export interface PersonMemoryAssertionTargetResolution {
  claimDraftIds: CandidateClaimDraftId[];
  relationshipDraftId?: CandidateClaimDraftId;
  interactionDraftId?: CandidateClaimDraftId;
}

export type PersonMemorySourceResolution =
  | { status: 'resolved'; bundle: PersonMemoryResolvedSourceBundle; bundleDigest: string }
  | { status: 'invalid'; error: string };

function invalid(error: string) {
  return { status: 'invalid' as const, error };
}

export function digestPersonMemoryResolvedBundle(bundle: PersonMemoryResolvedSourceBundle): string {
  return digestPersonMemorySourceMaterial({
    sources: bundle.sources.map(({ sourceId, kind, resolvedDigest }) => ({ sourceId, kind, resolvedDigest })),
    assertionBindings: bundle.assertionBindings,
  });
}

/** Bind new proposal evidence to freshly authorized message and attachment coordinates. */
export class PersonMemoryProposalSourceResolver {
  constructor(private readonly deps: PersonMemoryProposalSourceResolverDeps) {}

  async resolve(
    input: PersonMemorySourceBundleInput,
    auth: { ownerUserId: string },
    targets: PersonMemoryAssertionTargetResolution,
  ): Promise<PersonMemorySourceResolution> {
    const sources: ResolvedPersonMemorySource[] = [];
    for (const inputSource of input.sources) {
      const resolved = await this.resolveSource(inputSource, auth.ownerUserId);
      if (resolved.status === 'invalid') return resolved;
      sources.push(resolved.source);
    }
    const assertionBindings = input.assertionBindings.map((binding) => {
      const target = binding.target;
      if (target.kind === 'claim') {
        const draftId = targets.claimDraftIds[target.index];
        if (!draftId) throw new Error(`claim target index ${target.index} is not present`);
        return { ...binding, target: { kind: target.kind, draftId } };
      }
      const draftId = target.kind === 'relationship' ? targets.relationshipDraftId : targets.interactionDraftId;
      if (!draftId) throw new Error(`${target.kind} target is not present`);
      return { ...binding, target: { ...target, draftId } };
    });
    const bundle = personMemoryResolvedSourceBundleSchema.parse({ sources, assertionBindings });
    return { status: 'resolved', bundle, bundleDigest: digestPersonMemoryResolvedBundle(bundle) };
  }

  async revalidate(
    input: PersonMemorySourceBundleInput,
    auth: { ownerUserId: string },
    targets: PersonMemoryAssertionTargetResolution,
    expectedBundleDigest: string,
    expectedBundle?: PersonMemoryResolvedSourceBundle,
  ): Promise<PersonMemorySourceResolution> {
    const current = await this.resolve(input, auth, targets);
    if (current.status === 'invalid') return current;
    if (current.bundleDigest !== expectedBundleDigest) return invalid('source_drift');
    // The legacy aggregate digest binds assertions and source content; compare the original coordinates too.
    if (expectedBundle && digestPersonMemorySourceMaterial(current.bundle) !== digestPersonMemorySourceMaterial(expectedBundle)) {
      return invalid('source_drift');
    }
    return current;
  }

  async resolveProposalSourceMessageId(body: PeopleProposeInput, invocationOriginMessageId: string) {
    const messageId = body.sourceMessageId ?? invocationOriginMessageId;
    if (messageId === invocationOriginMessageId) return invocationOriginMessageId;
    const message = await this.readMessage(messageId);
    if (!message) return null;
    const excerpts = body.sourceBundle ? [] : [
      ...body.claims.map((draft) => draft.evidenceExcerpt),
      ...(body.relationship ? [body.relationship.evidenceExcerpt] : []),
    ];
    const { segments } = ownerMessageTextProof(message);
    return excerpts.every((excerpt) => resolveOwnerMessageExcerptSegment(segments, excerpt)) ? messageId : null;
  }

  async resolveInteractionSourceEvidence(
    interaction: PeopleProposeInput['interaction'],
  ): Promise<CandidateInteractionDraft['sourceEvidence'] | null> {
    const evidence: CandidateInteractionDraft['sourceEvidence'] = [];
    for (const source of interaction?.sources ?? []) {
      const message = await this.readMessage(source.messageId);
      if (!message || !resolveOwnerMessageExcerptSegment(ownerMessageTextProof(message).segments, source.evidenceExcerpt)) {
        return null;
      }
      evidence.push({
        sourceRef: { kind: 'message', threadId: message.threadId, messageId: message.messageId },
        evidenceExcerpt: source.evidenceExcerpt,
        supports: source.supports,
      });
    }
    return evidence;
  }

  async resolvedBindingsAreMaterializable(bundle: PersonMemoryResolvedSourceBundle): Promise<boolean> {
    const sources = new Map(bundle.sources.map((source) => [source.sourceId, source]));
    for (const binding of bundle.assertionBindings) {
      if (
        binding.role !== 'reported_fact' ||
        binding.target.kind !== 'interaction' ||
        binding.target.field === 'importanceOrTopic' ||
        binding.target.field === 'uncertaintyNotes'
      ) continue;
      const source = sources.get(binding.sourceId);
      if (source?.kind !== 'message_text') return false;
      const message = await this.readMessage(source.sourceRef.messageId);
      if (!message || message.threadId !== source.sourceRef.threadId) return false;
      const excerpt = resolveOwnerMessageExcerptSegment(ownerMessageTextProof(message).segments, source.excerpt);
      if (!excerpt || /(?:告诉我|跟我说|对我说|向我说|听说|据说|别人说|说(?:他|她|自己|ta)\b|表示(?:他|她)|提到(?:他|她)|[\p{Script=Han}A-Za-z0-9·._-]{2,32}(?:说的|讲过))/iu.test(excerpt)) {
        return false;
      }
    }
    return true;
  }

  private async readMessage(messageId: string, attachmentLocator?: PeopleProposalMessageCoordinate['attachmentLocator']) {
    const result = await this.deps.readProposalMessage({ messageId, ...(attachmentLocator ? { attachmentLocator } : {}) });
    return result.status === 'ready' && result.messageId === messageId ? result : null;
  }

  private async resolveSource(
    input: PersonMemorySourceInput,
    ownerUserId: string,
  ): Promise<{ status: 'resolved'; source: ResolvedPersonMemorySource } | ReturnType<typeof invalid>> {
    const { sourceId, kind } = input;
    if (kind === 'owner_confirmed_transcript' && digestPersonMemorySourceMaterial(input.transcript) !== input.transcriptDigest) {
      return invalid('source_digest_mismatch');
    }
    const messageId = 'messageId' in input ? input.messageId : input.confirmationMessageId;
    const message = await this.readMessage(messageId, kind === 'message_attachment' ? input.attachmentLocator : undefined);
    if (!message) {
      switch (kind) {
        case 'message_text': return invalid('invalid_message_source');
        case 'message_attachment': return invalid('invalid_attachment_source');
        case 'owner_confirmed_transcript': return invalid('invalid_transcript_confirmation');
        case 'owner_private_artifact': return invalid('invalid_artifact_confirmation');
      }
    }
    const sourceRef = { kind: 'message' as const, threadId: message.threadId, messageId };
    const base = { sourceId, ownerUserId };

    if (kind === 'message_attachment') {
      const { attachmentLocator, boundedTranscript, expectedDigest } = input;
      const block = message.selectedAttachment;
      if (!block || !normalizeOwnerMessageText(ownerAttachmentTranscript(block)).includes(normalizeOwnerMessageText(boundedTranscript))) {
        return invalid('attachment_transcript_mismatch');
      }
      const resolvedDigest = digestPersonMemorySourceMaterial(block);
      if (expectedDigest !== resolvedDigest) return invalid('source_digest_mismatch');
      return { status: 'resolved', source: { ...base, kind, sourceRef, attachmentLocator, resolvedDigest, boundedTranscript } };
    }
    const { segments, messageProof } = ownerMessageTextProof(message);
    if (kind === 'message_text') {
      if (!resolveOwnerMessageExcerptSegment(segments, input.excerpt)) return invalid('source_excerpt_mismatch');
      const resolvedDigest = digestPersonMemorySourceMaterial(messageProof);
      if (input.expectedDigest && input.expectedDigest !== resolvedDigest) return invalid('source_digest_mismatch');
      return { status: 'resolved', source: { ...base, kind, sourceRef, excerpt: input.excerpt, resolvedDigest } };
    }

    if (!explicitlyConfirmsAccuracy(segments)) {
      return invalid(kind === 'owner_private_artifact' ? 'invalid_artifact_confirmation' : 'invalid_transcript_confirmation');
    }
    const confirmationSourceRef = sourceRef;
    if (kind === 'owner_confirmed_transcript') {
      const { transcript, confirmationScope } = input;
      const resolvedDigest = digestPersonMemorySourceMaterial({
        transcript: normalizeOwnerMessageText(transcript), confirmation: messageProof,
      });
      return { status: 'resolved', source: { ...base, kind, confirmationSourceRef, transcript, confirmationScope, resolvedDigest } };
    }

    const { artifactLocator, expectedDigest, boundedExcerpt } = input;
    const artifact = await this.deps.readOwnerArtifact?.({ artifactLocator });
    if (!artifact || artifact.digest !== expectedDigest ||
      !normalizeOwnerMessageText(artifact.boundedText).includes(normalizeOwnerMessageText(boundedExcerpt))) {
      return invalid('invalid_private_artifact');
    }
    const resolvedDigest = digestPersonMemorySourceMaterial({ artifactDigest: artifact.digest, confirmation: messageProof });
    return { status: 'resolved', source: { ...base, kind, artifactLocator, confirmationSourceRef, boundedExcerpt, resolvedDigest } };
  }
}

export function legacyPersonMemoryProposalSourceBundle(
  body: PeopleProposeInput,
  proposalSourceMessageId: string,
): PersonMemorySourceBundleInput {
  const sources: PersonMemorySourceBundleInput['sources'] = [];
  const assertionBindings: PersonMemorySourceBundleInput['assertionBindings'] = [];
  for (const [index, claim] of body.claims.entries()) {
    const sourceId = `legacy-claim-${index}`;
    sources.push({ sourceId, kind: 'message_text', messageId: proposalSourceMessageId, excerpt: claim.evidenceExcerpt });
    assertionBindings.push({
      sourceId, target: { kind: 'claim', index },
      role: claim.sourceRole === 'quoted_third_party' ? 'quoted_third_party' : claim.payload.kind,
    });
  }
  if (body.relationship) {
    const sourceId = 'legacy-relationship';
    sources.push({ sourceId, kind: 'message_text', messageId: proposalSourceMessageId, excerpt: body.relationship.evidenceExcerpt });
    assertionBindings.push({
      sourceId, target: { kind: 'relationship', field: 'status' },
      role: body.relationship.sourceRole === 'quoted_third_party' ? 'quoted_third_party' : 'reported_fact',
    });
  }
  for (const [index, source] of body.interaction?.sources.entries() ?? []) {
    const sourceId = `legacy-interaction-${index}`;
    sources.push({ sourceId, kind: 'message_text', messageId: source.messageId, excerpt: source.evidenceExcerpt });
    for (const field of source.supports) {
      const role = body.interaction?.sourceRole === 'quoted_third_party' ? 'quoted_third_party'
        : field === 'importanceOrTopic' || field === 'uncertaintyNotes' ? 'user_assessment' : 'reported_fact';
      assertionBindings.push({ sourceId, target: { kind: 'interaction', field }, role });
    }
  }
  return personMemorySourceBundleInputSchema.parse({ sources, assertionBindings });
}

export function requiredPersonMemoryInteractionFields(
  interaction: PeopleProposeInput['interaction'],
): CandidateInteractionDraft['sourceEvidence'][number]['supports'] {
  if (!interaction) return [];
  return [
    'eventKind', 'headline', 'importanceOrTopic',
    ...(interaction.payload.occurredAt ? (['occurredAt'] as const) : []),
    ...(interaction.payload.duration ? (['duration'] as const) : []),
    ...(interaction.payload.uncertaintyNotes.length > 0 ? (['uncertaintyNotes'] as const) : []),
  ];
}
