import { createHash } from 'node:crypto';
import {
  type CandidateClaimDraftId, type CandidateInteractionDraft, type PersonIdentityDraft,
  type PersonMemoryResolvedSourceBundle, type PersonMemorySourceRef, type PeopleProposeInput,
  candidateClaimDraftSchema, captureCandidateIdSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PersonMemoryAssertionTargetResolution } from './PersonMemoryProposalSourceResolver.js';
import type { StoredPersonMemoryCandidate } from './person-memory-decision-types.js';
import { proposalPersonMemoryDeltaFingerprint } from './person-memory-delta-lineage.js';
import type { WorkspacePersonAliasSetResolution } from './WorkspacePersonResolver.js';

type StagePersonMemoryCandidateInput = Pick<StoredPersonMemoryCandidate,
  'candidateId' | 'ownerUserId' | 'requesterCatId' | 'sourceMessageRef' | 'targetPersonId' | 'claimDrafts' |
  'relationshipDraft' | 'interactionDraft' | 'sourceBundle' | 'remainingDraftIds' | 'createdAt'> & {
  personDraft: PersonIdentityDraft;
  deferredReceiptId?: string;
  deferredReceiptClaimId?: string;
  deltaFingerprint?: string;
  replacesProposalId?: string;
  retention: 'owner_controlled_no_ttl';
};

type ProposalAuth = {
  invocationId: string;
  userId: string;
  catId: string;
  threadId: string;
};

function stableSuffix(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24);
}

function draftId(candidateId: string, slot: string): CandidateClaimDraftId {
  return candidateClaimDraftSchema.shape.draftId.parse(
    `person_draft_${candidateId.replace(/^person_candidate_/, '')}:${slot}`,
  );
}

export function makeCandidateInput(
  parsed: PeopleProposeInput,
  auth: ProposalAuth,
  originMessageId: string,
  interactionSourceEvidence: CandidateInteractionDraft['sourceEvidence'] | undefined,
  sourceBundle: PersonMemoryResolvedSourceBundle,
  sourceMessageRef?: PersonMemorySourceRef,
): StagePersonMemoryCandidateInput {
  const candidateId = candidateIdForProposal(parsed, auth);
  const claimDrafts = parsed.claims.map((claim, index) => ({
    ...claim,
    draftId: draftId(candidateId, `claim:${index}`),
    decision: 'pending' as const,
  }));
  const relationshipDraft = parsed.relationship
    ? {
        ...parsed.relationship,
        draftId: draftId(candidateId, 'relationship'),
        decision: 'pending' as const,
      }
    : undefined;
  const interactionDraft = parsed.interaction
    ? (() => {
        const { sources: _sources, ...interaction } = parsed.interaction;
        return {
          ...interaction,
          sourceEvidence: interactionSourceEvidence ?? [],
          draftId: draftId(candidateId, 'interaction'),
          decision: 'pending' as const,
        };
      })()
    : undefined;
  const deltaFingerprint = proposalPersonMemoryDeltaFingerprint({
    targetPersonId: parsed.targetPersonId,
    person: parsed.person,
    sourceBundle,
    replacesProposalId: parsed.replacesProposalId,
  });
  return {
    candidateId,
    ownerUserId: auth.userId,
    requesterCatId: auth.catId,
    sourceMessageRef: sourceMessageRef ?? { kind: 'message', threadId: auth.threadId, messageId: originMessageId },
    personDraft: parsed.person,
    ...(parsed.targetPersonId ? { targetPersonId: parsed.targetPersonId } : {}),
    claimDrafts,
    ...(relationshipDraft ? { relationshipDraft } : {}),
    ...(interactionDraft ? { interactionDraft } : {}),
    sourceBundle,
    ...(parsed.deferredReceipt ? { deferredReceiptId: parsed.deferredReceipt.receiptId } : {}),
    ...(parsed.deferredReceipt ? { deferredReceiptClaimId: parsed.deferredReceipt.claimId } : {}),
    ...(deltaFingerprint ? { deltaFingerprint } : {}),
    ...(parsed.replacesProposalId ? { replacesProposalId: parsed.replacesProposalId } : {}),
    remainingDraftIds: [
      ...claimDrafts.map((draft) => draft.draftId),
      ...(relationshipDraft ? [relationshipDraft.draftId] : []),
      ...(interactionDraft ? [interactionDraft.draftId] : []),
    ],
    retention: 'owner_controlled_no_ttl',
    createdAt: Date.now(),
  };
}

export function previewCandidateForProposal(input: StagePersonMemoryCandidateInput): StoredPersonMemoryCandidate {
  return {
    ...input,
    state: 'staged',
    publication: { state: 'staged', stagedAt: input.createdAt },
  };
}

export function candidateIdForProposal(
  parsed: PeopleProposeInput,
  auth: Pick<ProposalAuth, 'invocationId' | 'userId' | 'catId'>,
) {
  const dedupKey = parsed.clientRequestId ?? auth.invocationId;
  return captureCandidateIdSchema.parse(`person_candidate_${stableSuffix(auth.userId, auth.catId, dedupKey)}`);
}

export function assertionTargets(
  candidateId: string,
  parsed: PeopleProposeInput,
): PersonMemoryAssertionTargetResolution {
  return {
    claimDraftIds: parsed.claims.map((_claim, index) => draftId(candidateId, `claim:${index}`)),
    ...(parsed.relationship ? { relationshipDraftId: draftId(candidateId, 'relationship') } : {}),
    ...(parsed.interaction ? { interactionDraftId: draftId(candidateId, 'interaction') } : {}),
  };
}

export type DerivedPersonDraft =
  | { status: 'ok'; person: PersonIdentityDraft }
  | { status: 'error'; statusCode: 409 | 503; error: string };

export function derivePersonDraft(
  person: PersonIdentityDraft,
  resolution: WorkspacePersonAliasSetResolution,
): DerivedPersonDraft {
  if (resolution.status === 'unavailable') {
    return { status: 'error', statusCode: 503, error: 'identity_resolution_unavailable' };
  }
  if (resolution.status === 'ambiguous') {
    return { status: 'error', statusCode: 409, error: 'identity_ambiguous' };
  }
  if (resolution.status === 'conflict') {
    return { status: 'error', statusCode: 409, error: 'identity_conflict' };
  }
  if (resolution.status === 'not_found') {
    if (person.workspaceEntityLink) {
      return { status: 'error', statusCode: 409, error: 'identity_conflict' };
    }
    return { status: 'ok', person };
  }
  if (person.workspaceEntityLink && person.workspaceEntityLink.entityRef !== resolution.entityRef) {
    return { status: 'error', statusCode: 409, error: 'identity_conflict' };
  }
  return {
    status: 'ok',
    person: {
      ...person,
      workspaceEntityLink: {
        entityRef: resolution.entityRef,
        state: 'linked',
        checkedAt: Date.now(),
      },
    },
  };
}
