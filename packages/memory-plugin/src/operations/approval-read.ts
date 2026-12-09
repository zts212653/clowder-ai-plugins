import { createHash } from 'node:crypto';
import {
  type MemoryApprovalDecision,
  type MemoryApprovalNavigation,
  type MemoryApprovalPublication,
  type MemoryApprovalReadInput,
  type MemoryApprovalRecordPage,
  type MemoryApprovalSourcePort,
  type MemoryPendingApprovalItem as ApprovalItem,
  type MemorySettledApprovalItem as SettledApprovalItem,
  type ProjectableMemoryApproval,
  TASTE_DECISION_FIELDS,
  memoryApprovalDispatchSchema,
  memoryApprovalPublicationSchema,
  memoryApprovalRecordPageSchema,
  memoryApprovalSourceFailureSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { PluginActionHandler } from '@clowder-ai/plugin-sdk';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { EntityConflictContext } from '@clowder-ai/plugin-memory-contract/entity';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { projectCandidateInteractionInformedEvidence } from '../people/PersonMemoryInformedEvidence.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from '../people/person-memory-decision-types.js';

type TasteProposal = Extract<ProjectableMemoryApproval, { featureId: 'F221' }>['proposal'];
type ProfileUpdateProposal = Extract<ProjectableMemoryApproval, { featureId: 'F231' }>['proposal'];
type EntityProposal = Extract<ProjectableMemoryApproval, { featureId: 'F260' }>['proposal'];
type EventMemoryCorrectionProposal = Extract<ProjectableMemoryApproval, { featureId: 'F321' }>['proposal'];
type ApprovalRecord =
  | Exclude<ProjectableMemoryApproval, { featureId: 'F276' }>
  | {
      featureId: 'F276';
      proposal: StoredPersonMemoryCandidate;
      decisionTime?: number;
      personDisplayName?: string;
    };

function projectApprovalNavigation(
  { publication }: { publication?: MemoryApprovalPublication },
  legacy: { legacyThreadId?: string; legacyMessageId?: string },
): MemoryApprovalNavigation | null {
  if (!publication)
    return {
      state: 'legacy_unanchored',
      ...(legacy.legacyThreadId ? { legacyThreadId: legacy.legacyThreadId } : {}),
      ...(legacy.legacyMessageId ? { legacyMessageId: legacy.legacyMessageId } : {}),
    };
  if (publication.state === 'anchored')
    return {
      state: 'anchored',
      originRef: publication.envelope.originRef,
      approvalCardRef: publication.envelope.approvalCardRef,
    };
  if (publication.state === 'legacy_unanchored')
    return {
      state: 'legacy_unanchored',
      ...(publication.legacyThreadId ? { legacyThreadId: publication.legacyThreadId } : {}),
      ...(publication.legacyMessageId ? { legacyMessageId: publication.legacyMessageId } : {}),
    };
  return null;
}

function projectSettledDecisionFacts(proposal: {
  status: string;
  approvedAt?: number;
  approvedBy?: string;
  rejectedAt?: number;
  rejectedBy?: string;
}) {
  const [at, by] =
    proposal.status === 'approved'
      ? [proposal.approvedAt, proposal.approvedBy]
      : [proposal.rejectedAt, proposal.rejectedBy];
  const decidedAt = at && at > 0 ? at : 0;
  return { decidedAt, decidedBy: by ?? '', detail: decidedAt > 0 ? {} : { closureTimeUnknown: true } };
}

function ownerOf(record: ApprovalRecord) {
  if (record.featureId === 'F221') return record.proposal.userId;
  if (record.featureId === 'F231') return record.proposal.createdBy;
  return record.proposal.ownerUserId;
}

function idOf(record: ApprovalRecord) {
  if (record.featureId === 'F221') return record.proposal.id;
  if (record.featureId === 'F276') return record.proposal.candidateId;
  return record.proposal.proposalId;
}

export function createMemoryApprovalRead(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  port?: MemoryApprovalSourcePort,
  owned?: Partial<Record<MemoryApprovalReadInput['featureId'], {
    readApprovalRecords(input: MemoryApprovalReadInput, owner: string): Promise<MemoryApprovalRecordPage>;
  }>>,
) {
  const registry = new EntityRegistryStore(storage.db);
  return async (value: unknown, actor?: Parameters<PluginActionHandler>[1], ownerContext?: Parameters<PluginActionHandler>[2]) => {
    const { input } = memoryApprovalDispatchSchema.parse(value);
    const local = owned?.[input.featureId];
    const context = local && (ownerContext ?? (actor?.catId === 'user' ? actor : undefined));
    if (local && !context) throw new Error('approval_owner_access_denied');
    const viewer = context ? { userId: context.userId, viewer: { type: 'user' as const } } : await source.caller();
    if (viewer.viewer.type !== 'user') throw new Error('memory_source_access_denied');
    const assertCurrent = context ? context.assertCurrent : source.assertCurrent;
    await assertCurrent();
    const response = local
      ? await local.readApprovalRecords(input, viewer.userId)
      : await port?.readApprovalRecords(input);
    await assertCurrent();
    if (!response) return { status: 503, code: 'APPROVAL_HISTORY_UNAVAILABLE', error: 'Approval history unavailable' } as const;
    if ('status' in response) return memoryApprovalSourceFailureSchema.parse(response);
    const page = memoryApprovalRecordPageSchema.parse(response);
    const records = page.records
      .filter((record) => record.featureId === input.featureId)
      .flatMap((record): ApprovalRecord[] => {
        if (record.featureId !== 'F276') return [record];
        const proposal = parseStoredCandidate(record.proposal);
        return proposal ? [{ ...record, proposal }] : [];
      })
      .filter((record) => ownerOf(record) === viewer.userId);

    const settled = (record: ApprovalRecord): SettledApprovalItem | null => {
      if (record.featureId === 'F276')
        return peopleSettled(record.proposal, record.decisionTime ?? 0, record.personDisplayName);
      if (record.proposal.status !== 'approved' && record.proposal.status !== 'rejected') return null;
      if (record.featureId === 'F221') return tasteSettled(record.proposal);
      if (record.featureId === 'F231') return profileSettled(record.proposal);
      if (record.featureId === 'F321') return eventSettled(record.proposal);
      return entitySettled(record.proposal, null);
    };

    if (input.kind === 'decision') {
      const record = records.find((entry) => idOf(entry) === input.proposalId);
      if (!record) return { state: 'closed' } satisfies MemoryApprovalDecision;
      const status = record.featureId === 'F276' ? record.proposal.state : record.proposal.status;
      if (['pending', 'approving', 'pending_approval', 'partially_materialized'].includes(status))
        return { state: 'pending' } satisfies MemoryApprovalDecision;
      const item = settled(record);
      if (item?.navigation.state !== 'anchored' || (item.status !== 'approved' && item.status !== 'rejected'))
        return { state: 'closed' } satisfies MemoryApprovalDecision;
      const feedback = record.featureId === 'F276' ? record.proposal.latestHumanDisposition : undefined;
      const reason =
        record.featureId === 'F276'
          ? feedback?.reasonCode === 'other'
            ? feedback.detail
            : feedback?.reasonCode
          : record.proposal.rejectionReason;
      if (reason && item.status === 'rejected') item.detail = { ...item.detail, rejectionReason: reason };
      return { state: 'decided', item } satisfies MemoryApprovalDecision;
    }

    if (input.kind === 'pending') {
      const projected = records.map((record) => {
        if (record.featureId === 'F276') return peoplePending(record.proposal);
        const { proposal } = record;
        if (proposal.status !== 'pending' && proposal.status !== 'approving') return null;
        if (record.featureId === 'F221') return tastePending(record.proposal, record.snapshotFields);
        if (record.featureId === 'F231') return profilePending(record.proposal);
        if (record.featureId === 'F321') return eventPending(record.proposal);
        return entityPending(
          record.proposal,
          registry.inspectConflict(
            {
              entityId: record.proposal.entityId,
              type: record.proposal.entityType,
              canonicalName: record.proposal.canonicalName,
              aliases: record.proposal.aliases,
              stance: record.proposal.stance,
              visibilityScope: record.proposal.visibilityScope,
              provenance: record.proposal.provenance,
              status: 'active',
              updatedAt: new Date(record.proposal.createdAt).toISOString(),
            },
            viewer.userId,
          ),
        );
      });
      return { records: projected.filter((item): item is ApprovalItem => item !== null) };
    }

    const projected = await Promise.all(
      records.map(async (record) => {
        if (record.featureId !== 'F260' || record.proposal.status !== 'approved') return settled(record);
        const proposal = record.proposal;
        const proof = await Promise.resolve()
          .then(() => registry.proposalEffectProof(proposal.entityId, proposal.proposalId, viewer.userId))
          .catch(() => null);
        return entitySettled(proposal, proof);
      }),
    );
    await assertCurrent();
    const items = projected.filter((item): item is SettledApprovalItem => item !== null);
    return input.kind === 'settled_page'
      ? { records: items, frontier: page.frontier, hasMore: page.hasMore }
      : { records: items };
  };
}

function tastePending(
  p: TasteProposal,
  fields: Extract<ProjectableMemoryApproval, { featureId: 'F221' }>['snapshotFields'],
): ApprovalItem | null {
  const navigation = projectApprovalNavigation(p, {
    legacyThreadId: p.threadId,
    legacyMessageId: p.sourceMessageId,
  });
  if (!navigation) return null;
  if (p.status !== 'pending' && p.status !== 'approving') return null;
  const decision =
    fields && navigation.state === 'anchored'
      ? createHash('sha256')
          .update(JSON.stringify(TASTE_DECISION_FIELDS.map((field) => [field, fields[field]])))
          .digest('hex')
      : null;
  return {
    proposalId: p.id,
    sourceFeatureId: 'F221' as const,
    requesterCatId: p.catId,
    ownerUserId: p.userId,
    status: p.status,
    summary: `${p.correctionTarget ? 'Taste correction' : 'Taste'} [${p.dimension}]: ${(p.takeaway ?? p.quote).slice(0, 60)}`,
    detail: {
      scene: p.scene,
      quote: p.quote,
      ...(p.resolvedQuotes ? { quotes: [...p.resolvedQuotes] } : {}),
      ...(decision ? { decisionDigest: decision } : {}),
      ...(p.takeaway ? { takeaway: p.takeaway } : {}),
      dimension: p.dimension,
      tags: p.tags,
      privacy: p.privacy,
      ...(p.correctionTarget
        ? {
            correction: {
              expectedRevision: p.correctionTarget.expectedRevision,
              reason: p.correctionTarget.reason,
              suggestedPatch: structuredClone(p.correctionTarget.suggestedPatch),
            },
          }
        : {}),
    },
    navigation,
    inlineApprovable: true,
    decisionMode: p.status === 'approving' ? 'resume-only' : 'approve-reject',
    expiresAt: p.createdAt + 7 * 24 * 60 * 60 * 1000,
    createdAt: p.createdAt,
  };
}

function tasteSettled(p: TasteProposal): SettledApprovalItem | null {
  if (p.status !== 'approved' && p.status !== 'rejected') {
    throw new Error(`toSettledItem: unexpected status ${p.status} for proposal ${p.id}`);
  }
  const navigation = projectApprovalNavigation(p, {
    legacyThreadId: p.threadId,
    legacyMessageId: p.sourceMessageId,
  });
  if (!navigation) return null;
  const decision = projectSettledDecisionFacts(p);
  return {
    proposalId: p.id,
    sourceFeatureId: 'F221' as const,
    requesterCatId: p.catId,
    ownerUserId: p.userId,
    status: p.status,
    summary: `${p.correctionTarget ? 'Taste correction' : 'Taste'} [${p.dimension}]: ${(p.takeaway ?? p.quote).slice(0, 60)}`,
    detail: {
      ...decision.detail,
      ...(p.status === 'approved' && p.vignetteSlug?.trim() && p.vignettePath?.trim()
        ? { canonicalEffectProofRef: `taste-proposal:${p.id}:vignette:${p.vignetteSlug}` }
        : {}),
      scene: p.scene,
      quote: p.quote,
      ...(p.resolvedQuotes ? { quotes: [...p.resolvedQuotes] } : {}),
      ...(p.takeaway ? { takeaway: p.takeaway } : {}),
      dimension: p.dimension,
      tags: p.tags,
      privacy: p.privacy,
      ...(p.correctionTarget
        ? {
            correction: {
              expectedRevision: p.correctionTarget.expectedRevision,
              reason: p.correctionTarget.reason,
              suggestedPatch: structuredClone(p.correctionTarget.suggestedPatch),
            },
          }
        : {}),
    },
    navigation,
    decidedAt: decision.decidedAt,
    decidedBy: decision.decidedBy,
    createdAt: p.createdAt,
  };
}

function profilePending(p: ProfileUpdateProposal): ApprovalItem | null {
  const navigation = projectApprovalNavigation(p, {
    legacyThreadId: p.sourceThreadId,
    legacyMessageId: p.cardMessageId,
  });
  if (!navigation) return null;
  return {
    proposalId: p.proposalId,
    sourceFeatureId: 'F231' as const,
    requesterCatId: p.sourceCatId,
    ownerUserId: p.createdBy,
    status: 'pending' as const,
    summary: `${p.targetLayer === 'corpus' ? 'Corpus' : 'Profile'} update: ${p.rationale.slice(0, 80)}`,
    detail: {
      rationale: p.rationale,
      targetLayer: p.targetLayer,
      targetPath: p.targetPath,
      signalKind: p.signalProvenance.kind,
    },
    navigation,
    inlineApprovable: false,
    expiresAt: p.createdAt + 7 * 24 * 60 * 60 * 1000,
    createdAt: p.createdAt,
  };
}

function profileSettled(p: ProfileUpdateProposal): SettledApprovalItem | null {
  if (p.status !== 'approved' && p.status !== 'rejected') {
    throw new Error(`toSettledItem: unexpected status ${p.status} for proposal ${p.proposalId}`);
  }
  const navigation = projectApprovalNavigation(p, {
    legacyThreadId: p.sourceThreadId,
    legacyMessageId: p.cardMessageId,
  });
  if (!navigation) return null;
  const decision = projectSettledDecisionFacts(p);
  return {
    proposalId: p.proposalId,
    sourceFeatureId: 'F231' as const,
    requesterCatId: p.sourceCatId,
    ownerUserId: p.createdBy,
    status: p.status,
    summary: `${p.targetLayer === 'corpus' ? 'Corpus' : 'Profile'} update: ${p.rationale.slice(0, 80)}`,
    detail: {
      ...decision.detail,
      ...(p.status === 'approved' && p.writtenPath?.trim() && p.provenancePath?.trim()
        ? { canonicalEffectProofRef: `profile-update:${p.proposalId}:provenance:${p.provenancePath}` }
        : {}),
      rationale: p.rationale,
      targetLayer: p.targetLayer,
      targetPath: p.targetPath,
      signalKind: p.signalProvenance.kind,
    },
    navigation,
    decidedAt: decision.decidedAt,
    decidedBy: decision.decidedBy,
    createdAt: p.createdAt,
  };
}

function entityPending(p: EntityProposal, conflict?: EntityConflictContext | null): ApprovalItem | null {
  const navigation = projectApprovalNavigation(p, { legacyThreadId: p.sourceThreadId });
  if (!navigation) return null;
  return {
    proposalId: p.proposalId,
    sourceFeatureId: 'F260' as const,
    requesterCatId: p.sourceCatId,
    ownerUserId: p.ownerUserId,
    status: 'pending' as const,
    summary: `Entity proposal: ${p.canonicalName} (${p.entityType})`,
    detail: {
      entityId: p.entityId,
      entityType: p.entityType,
      canonicalName: p.canonicalName,
      aliases: p.aliases,
      stance: p.stance,
      visibilityScope: p.visibilityScope,
      rationale: p.rationale,
      provenance: structuredClone(p.provenance),
      ...(conflict ? { conflict } : {}),
    },
    navigation,
    // F260 T0: Hub frontend now routes per sourceFeatureId (approvalHubStore.ts).
    inlineApprovable: true,
    expiresAt: p.createdAt + 14 * 24 * 60 * 60 * 1000,
    createdAt: p.createdAt,
  };
}

function entitySettled(p: EntityProposal, proof?: string | null): SettledApprovalItem | null {
  if (p.status !== 'approved' && p.status !== 'rejected') {
    throw new Error(`toSettledItem: unexpected status ${p.status} for proposal ${p.proposalId}`);
  }
  const navigation = projectApprovalNavigation(p, { legacyThreadId: p.sourceThreadId });
  if (!navigation) return null;
  const decision = projectSettledDecisionFacts(p);
  return {
    proposalId: p.proposalId,
    sourceFeatureId: 'F260' as const,
    requesterCatId: p.sourceCatId,
    ownerUserId: p.ownerUserId,
    status: p.status,
    summary: `Entity proposal: ${p.canonicalName} (${p.entityType})`,
    detail: {
      ...decision.detail,
      ...(proof ? { canonicalEffectProofRef: proof } : {}),
      entityId: p.entityId,
      entityType: p.entityType,
      canonicalName: p.canonicalName,
      aliases: p.aliases,
      stance: p.stance,
      visibilityScope: p.visibilityScope,
      rationale: p.rationale,
      provenance: structuredClone(p.provenance),
    },
    navigation,
    decidedAt: decision.decidedAt,
    decidedBy: decision.decidedBy,
    createdAt: p.createdAt,
  };
}

function draftKind(
  draft:
    | StoredPersonMemoryCandidate['claimDrafts'][number]
    | NonNullable<StoredPersonMemoryCandidate['relationshipDraft']>
    | NonNullable<StoredPersonMemoryCandidate['interactionDraft']>,
): string {
  if ('eventKind' in draft.payload) return 'interaction_event';
  if ('status' in draft.payload) return 'relationship';
  return draft.payload.kind;
}

function isInteractionDraft(
  draft:
    | StoredPersonMemoryCandidate['claimDrafts'][number]
    | NonNullable<StoredPersonMemoryCandidate['relationshipDraft']>
    | NonNullable<StoredPersonMemoryCandidate['interactionDraft']>,
): draft is NonNullable<StoredPersonMemoryCandidate['interactionDraft']> {
  return 'sourceEvidence' in draft && 'eventKind' in draft.payload;
}

function typedEvidence(candidate: StoredPersonMemoryCandidate, draftId: string) {
  if (!candidate.sourceBundle) return [];
  const sources = new Map(candidate.sourceBundle.sources.map((source) => [source.sourceId, source]));
  return candidate.sourceBundle.assertionBindings
    .filter((binding) => binding.target.draftId === draftId)
    .map((binding) => {
      const source = sources.get(binding.sourceId);
      return source
        ? {
            sourceId: source.sourceId,
            sourceKind: source.kind,
            assertionRole: binding.role,
            ...(source.kind === 'owner_confirmed_transcript' ? { confirmationScope: source.confirmationScope } : {}),
          }
        : null;
    })
    .filter((entry) => entry !== null);
}

function peoplePending(candidate: StoredPersonMemoryCandidate): ApprovalItem | null {
  const navigation = projectApprovalNavigation(
    { publication: memoryApprovalPublicationSchema.parse(candidate.publication) },
    {},
  );
  if (
    !navigation ||
    !candidate.personDraft ||
    !['pending_approval', 'partially_materialized', 'not_now'].includes(candidate.state)
  )
    return null;
  const drafts = [
    ...candidate.claimDrafts,
    ...(candidate.relationshipDraft ? [candidate.relationshipDraft] : []),
    ...(candidate.interactionDraft ? [candidate.interactionDraft] : []),
  ].filter((draft) => candidate.remainingDraftIds.includes(draft.draftId));
  return {
    proposalId: candidate.candidateId,
    sourceFeatureId: 'F276',
    requesterCatId: candidate.requesterCatId,
    ownerUserId: candidate.ownerUserId,
    status: 'pending',
    summary: `记住人物：${candidate.personDraft.displayName}`,
    detail: {
      displayName: candidate.personDraft.displayName,
      drafts: drafts.map((draft) => ({
        draftId: draft.draftId,
        claimKind: draftKind(draft),
        normalizedDraft: draft.normalizedDraft,
        sourceRole: draft.sourceRole,
        evidenceExcerpt: draft.evidenceExcerpt,
        typedEvidence: typedEvidence(candidate, draft.draftId),
        ...(isInteractionDraft(draft)
          ? {
              informedEvidence: projectCandidateInteractionInformedEvidence(candidate, draft.draftId),
              event: {
                ...draft.payload,
                sourceEvidence: draft.sourceEvidence,
              },
            }
          : {}),
      })),
      remainingDraftIds: candidate.remainingDraftIds,
      candidateState: candidate.state,
      ...(candidate.replacesProposalId ? { replacesProposalId: candidate.replacesProposalId } : {}),
    },
    navigation,
    inlineApprovable: true,
    decisionMode: 'claim-select',
    createdAt: candidate.createdAt,
  };
}

function peopleSettled(
  candidate: StoredPersonMemoryCandidate,
  decidedAt: number,
  displayName?: string,
): SettledApprovalItem | null {
  const navigation = projectApprovalNavigation(
    { publication: memoryApprovalPublicationSchema.parse(candidate.publication) },
    {},
  );
  if (!navigation || !['materialized', 'rejected', 'withdrawn'].includes(candidate.state)) return null;
  const receipt = candidate.latestDecisionReceipt;
  if (candidate.state === 'materialized' && (!displayName || !receipt)) return null;
  const detail =
    candidate.state === 'materialized'
      ? {
          displayName,
          materialized: {
            claims: receipt?.materializedClaimIds.length ?? 0,
            relationships: receipt?.materializedRelationshipIds.length ?? 0,
            events: receipt?.materializedEventIds.length ?? 0,
          },
        }
      : {
          ...(candidate.personDraft ? { displayName: candidate.personDraft.displayName } : {}),
          ...(candidate.replacedByProposalId ? { replacedByProposalId: candidate.replacedByProposalId } : {}),
          ...(candidate.latestHumanDisposition
            ? { dispositionReason: candidate.latestHumanDisposition.reasonCode }
            : {}),
        };
  return {
    proposalId: candidate.candidateId,
    sourceFeatureId: 'F276',
    requesterCatId: candidate.requesterCatId,
    ownerUserId: candidate.ownerUserId,
    status:
      candidate.state === 'materialized'
        ? 'approved'
        : candidate.state === 'rejected'
          ? 'rejected'
          : candidate.replacedByProposalId
            ? 'superseded'
            : 'withdrawn',
    summary:
      candidate.state === 'materialized'
        ? `记住人物：${displayName}`
        : candidate.state === 'rejected'
          ? '人物提案（内容已清除）'
          : '人物提案',
    detail: {
      ...detail,
      ...(candidate.state === 'materialized' && receipt?.decisionId
        ? { canonicalEffectProofRef: `person-memory-decision:${receipt.decisionId}` }
        : {}),
      ...projectPersonMemoryRetainedEffects(candidate),
      ...(decidedAt === 0 ? { closureTimeUnknown: true } : {}),
    },
    navigation,
    decisionMode: 'claim-select',
    decidedAt,
    decidedBy: candidate.state === 'withdrawn' ? '' : candidate.ownerUserId,
    createdAt: candidate.createdAt,
  };
}

function eventPending(proposal: EventMemoryCorrectionProposal): ApprovalItem | null {
  if (proposal.status !== 'pending' && proposal.status !== 'approving') return null;
  const navigation = projectApprovalNavigation(proposal, { legacyThreadId: proposal.sourceThreadId });
  if (!navigation) return null;
  return {
    proposalId: proposal.proposalId,
    sourceFeatureId: 'F321',
    requesterCatId: proposal.sourceCatId,
    ownerUserId: proposal.ownerUserId,
    status: proposal.status,
    summary: `Event correction: ${proposal.eventId}`,
    detail: detailOf(proposal),
    navigation,
    inlineApprovable: true,
    decisionMode: proposal.status === 'approving' ? 'resume-only' : 'approve-reject',
    expiresAt: proposal.createdAt + 7 * 24 * 60 * 60 * 1000,
    createdAt: proposal.createdAt,
  };
}

function eventSettled(proposal: EventMemoryCorrectionProposal): SettledApprovalItem | null {
  if (proposal.status !== 'approved' && proposal.status !== 'rejected') return null;
  const navigation = projectApprovalNavigation(proposal, { legacyThreadId: proposal.sourceThreadId });
  if (!navigation) return null;
  const decision = projectSettledDecisionFacts(proposal);
  return {
    proposalId: proposal.proposalId,
    sourceFeatureId: 'F321',
    requesterCatId: proposal.sourceCatId,
    ownerUserId: proposal.ownerUserId,
    status: proposal.status,
    summary: `Event correction: ${proposal.eventId}`,
    detail: {
      ...detailOf(proposal),
      ...decision.detail,
      ...(proposal.status === 'approved' && proposal.appliedRevision?.trim()
        ? { canonicalEffectProofRef: `event-memory:${proposal.eventId}:revision:${proposal.appliedRevision}` }
        : {}),
    },
    navigation,
    decidedAt: decision.decidedAt,
    decidedBy: decision.decidedBy,
    createdAt: proposal.createdAt,
  };
}

function detailOf(proposal: EventMemoryCorrectionProposal): Record<string, unknown> {
  return {
    eventId: proposal.eventId,
    expectedRevision: proposal.expectedRevision,
    reason: proposal.reason,
    suggestedPatch: proposal.suggestedPatch,
    source: proposal.source,
    ...(proposal.appliedRevision ? { appliedRevision: proposal.appliedRevision } : {}),
    ...(proposal.rejectionReason ? { rejectionReason: proposal.rejectionReason } : {}),
  };
}

function projectPersonMemoryRetainedEffects(candidate: StoredPersonMemoryCandidate) {
  const receipt = candidate.latestDecisionReceipt;
  // A receipt names one approval batch. Earlier un-undone drafts require a separate aggregate;
  // until one exists, expose the retained effect without mislabelling the last batch as its total.
  const receiptCoversRetained =
    receipt &&
    Array.isArray(receipt.selectedDraftIds) &&
    candidate.approval?.approvedDraftIds.every((id) => receipt.selectedDraftIds.some((selected) => selected === id));
  const retained = (candidate.approval?.approvedDraftIds.length ?? 0) > 0;
  return {
    ...(retained ? { hasRetainedWrites: true } : {}),
    ...(retained && receiptCoversRetained && receipt?.candidateId === candidate.candidateId
      ? {
          materialized: {
            claims: receipt.materializedClaimIds.length,
            relationships: receipt.materializedRelationshipIds.length,
            events: receipt.materializedEventIds.length,
          },
        }
      : {}),
    ...(candidate.state === 'withdrawn' &&
    !candidate.replacedByProposalId &&
    candidate.latestUndoReceipt?.candidateId === candidate.candidateId &&
    candidate.latestUndoReceipt.candidateState === 'withdrawn' &&
    candidate.latestUndoReceipt.verdict === 'undone'
      ? { undoApplied: true }
      : {}),
  };
}
