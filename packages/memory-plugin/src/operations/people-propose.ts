import {
  captureCandidateSchema,
  createPeopleDispatchSchema,
  deferredPersonMemoryReceiptSchema,
  type DeferredPersonMemoryReceipt,
  memoryPeopleOwnerMessageResultSchema,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeopleLegacyWritePort,
  type MemoryPeoplePublicationPort,
  type MemoryPeopleOpportunityPort,
  personIdentitySchema,
  validatePersonMemoryAssertionMatrix,
} from '@clowder-ai/plugin-memory-contract/people';
import type Database from 'better-sqlite3';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import { countOrdinaryTokens } from '../ordinary-token-counter.js';
import { matchesDeferredProposalSources } from '../people/people-publication-deferred.js';
import { candidateRepresentsPerson } from '../people/person-memory-candidate-identity.js';
import { proposalPersonMemoryDeltaCoordinates } from '../people/person-memory-delta-lineage.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from '../people/person-memory-decision-types.js';
import { assertionTargets, candidateIdForProposal, derivePersonDraft, makeCandidateInput, previewCandidateForProposal } from '../people/person-memory-proposal-candidate.js';
import { preflightPersonMemoryProposalCard, proposalPreflightFailure, proposalSchemaPreflight } from '../people/person-memory-proposal-preflight.js';
import { admitPeopleOpportunity, recordPeopleOpportunity } from '../people/person-memory-write-opportunity.js';
import { publishStagedPersonCandidate } from '../people/person-memory-staged-publication.js';
import {
  digestPersonMemoryResolvedBundle,
  legacyPersonMemoryProposalSourceBundle,
  PersonMemoryProposalSourceResolver,
  requiredPersonMemoryInteractionFields,
} from '../people/PersonMemoryProposalSourceResolver.js';
import { createWorkspacePersonResolver, resolveWorkspacePersonAliasSet } from '../people/WorkspacePersonResolver.js';

const proposalSchema = createPeopleDispatchSchema(countOrdinaryTokens);

export async function dispatchPeopleProposal(
  deps: {
    db: Database.Database;
    source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>;
    read: Pick<MemoryPeopleLegacyReadPort, 'get' | 'readProposalMessage' | 'readOwnerArtifact'>;
    changePublication: NonNullable<MemoryPeopleLegacyWritePort['changePublication']>;
    ingress: MemoryPeoplePublicationPort;
    opportunity?: MemoryPeopleOpportunityPort;
    bindOwnedOpportunity?(ref: Parameters<typeof admitPeopleOpportunity>[3]['ref'], deferred: boolean):
      { status: 'absent' } | { status: 'resolved'; lineage: NonNullable<StoredPersonMemoryCandidate['writeOpportunityLineage']> } |
      { error: string; reason?: string };
  },
  raw: unknown,
) {
  const parsed = proposalSchema.safeParse({ operation: 'people.propose', input: raw });
  if (!parsed.success) {
    const preflight = proposalSchemaPreflight(parsed.error.issues);
    return preflight ? { error: 'person_memory_preflight_failed', preflight }
      : { error: 'Invalid request body', details: parsed.error.issues };
  }
  const request = parsed.data;
  if (request.operation !== 'people.propose') return { error: 'Invalid request body' };
  const body = request.input;
  if (body.writeOpportunityRef && !deps.opportunity && !deps.bindOwnedOpportunity)
    return { error: 'unsupported_proposal_variant' };
  if (!body.deferredReceipt && (body.targetPersonId || body.replacesProposalId) &&
    (!deps.ingress.checkDispositionCandidate || !deps.ingress.readDispositionBinding || !deps.ingress.readDispositionLocator))
    return { error: 'Person memory unavailable' };
  const readProposalMessage = deps.read.readProposalMessage?.bind(deps.read);
  if (!readProposalMessage) return { error: 'Person memory unavailable' };

  const { viewer, userId, threadId, invocationId, triggerMessageId } = await deps.source.caller();
  if (viewer.type !== 'cat' || !triggerMessageId)
    return { error: 'Exact source message is required for an approval proposal' };
  const auth = { userId, threadId, invocationId, catId: viewer.catId };
  await deps.source.assertCurrent();
  const opportunity = deps.bindOwnedOpportunity
    ? deps.bindOwnedOpportunity(body.writeOpportunityRef, Boolean(body.deferredReceipt))
    : await admitPeopleOpportunity(deps.opportunity, deps.source, auth, { kind: 'propose', ref: body.writeOpportunityRef });
  if ('error' in opportunity) return opportunity;
  const lineage = opportunity.status === 'resolved' ? opportunity.lineage : undefined;
  const resolver = new PersonMemoryProposalSourceResolver({
    readProposalMessage: async (ref) => memoryPeopleOwnerMessageResultSchema.parse(await readProposalMessage(ref)),
    readOwnerArtifact: deps.read.readOwnerArtifact?.bind(deps.read),
  });
  const sourceMessageId = await resolver.resolveProposalSourceMessageId(body, triggerMessageId);
  if (sourceMessageId === null) return proposalPreflightFailure('invalid_proposal_source', 'source', {
    code: 'source_not_eligible', message: '提案来源不符合 owner/private-memory 证据要求。',
    action: '改用同一 owner 仍可见的精确原始消息后重新提交。', path: 'sourceMessageId',
  }).payload;

  const sourceBundle = body.sourceBundle ?? legacyPersonMemoryProposalSourceBundle(body, sourceMessageId);
  const matrixErrors = validatePersonMemoryAssertionMatrix({
    claims: body.claims.map((claim) => claim.payload),
    hasRelationship: body.relationship !== undefined, hasInteraction: body.interaction !== undefined,
    requiredInteractionFields: requiredPersonMemoryInteractionFields(body.interaction),
    bindings: sourceBundle.assertionBindings,
  });
  if (matrixErrors.some((error) => error.startsWith('agent_inference'))) {
    return proposalPreflightFailure('owner_confirmation_required', 'materializability', {
      code: 'owner_confirmation_required', message: '当前内容仍是 agent inference，不能写入 owner-private memory。',
      action: '请 owner 直接确认要记录的事实，再使用 owner-confirmed evidence 重提。',
    }, { draft: '我目前只能推断……如果你确认，请直接陈述要记录的事实。' }).payload;
  }
  if (matrixErrors.length) return proposalPreflightFailure('invalid_assertion_binding', 'materializability', {
    code: 'assertion_not_materializable', message: '至少一条 assertion role 不能支持所声明的目标字段。',
    action: '修正 source role 与 target field 的绑定后重新提交。', path: 'sourceBundle.assertionBindings',
  }, { details: matrixErrors }).payload;

  const proposalId = candidateIdForProposal(body, auth);
  const targets = assertionTargets(proposalId, body);
  const bound = await resolver.resolve(sourceBundle, { ownerUserId: userId }, targets);
  if (bound.status === 'invalid') return proposalPreflightFailure(!body.sourceBundle && body.interaction ? 'invalid_interaction_source' : bound.error, 'source', {
    code: 'source_not_eligible', message: '至少一个证据来源无法通过 owner、隐私、可见性或 digest 校验。',
    action: '改用仍可见且属于当前 owner 的精确来源后重新提交。', path: 'sourceBundle.sources',
  }).payload;
  if (proposalPersonMemoryDeltaCoordinates(bound.bundle).status === 'duplicate')
    return { error: 'duplicate_source_coordinate' };
  if (!await resolver.resolvedBindingsAreMaterializable(bound.bundle)) {
    return proposalPreflightFailure('invalid_assertion_binding', 'materializability', {
      code: 'assertion_not_materializable', message: '转述或 transcript-accuracy 证据不能证明 interaction fact。',
      action: '改绑为 owner direct observation，或只把转述保留为 quoted third-party evidence。', path: 'sourceBundle.assertionBindings',
    }).payload;
  }
  const interactionEvidence = body.sourceBundle ? [] : await resolver.resolveInteractionSourceEvidence(body.interaction);
  if (!interactionEvidence) return proposalPreflightFailure('invalid_interaction_source', 'source', {
    code: 'source_not_eligible', message: '互动证据来源不再符合 owner/visibility 要求。',
    action: '重新选择仍可见的 owner 原始消息，并逐字段绑定后提交。', path: 'interaction.sources',
  }).payload;

  const identity = createWorkspacePersonResolver(new EntityRegistryStore(deps.db));
  const resolvedPerson = await resolveWorkspacePersonAliasSet(identity, [body.person.displayName, ...body.person.privateAliases]);
  const person = derivePersonDraft(body.person, resolvedPerson);
  if (person.status !== 'ok') return { error: person.error };

  const readMessage = async ({ messageId }: { messageId: string }) =>
    memoryPeopleOwnerMessageResultSchema.parse(await readProposalMessage({ messageId }));
  let deferred: DeferredPersonMemoryReceipt | undefined;
  if (body.deferredReceipt) {
    const bind = deps.ingress.bindDeferredReceipt;
    if (!bind) return { error: 'deferred_receipt_unavailable' };
    await deps.source.assertCurrent();
    const raw = await bind(body.deferredReceipt);
    if (!raw) return { error: 'deferred_receipt_conflict' };
    deferred = deferredPersonMemoryReceiptSchema.parse(raw);
    if (deferred.ownerUserId !== userId || deferred.receiptId !== body.deferredReceipt.receiptId ||
      deferred.claimId !== body.deferredReceipt.claimId || deferred.processorInvocationId !== invocationId ||
      deferred.processorCatId !== auth.catId || deferred.processingMessageId !== triggerMessageId ||
      deferred.processingThreadId !== threadId || !deferred.originMessageRef) return { error: 'deferred_receipt_conflict' };
    if (body.replacesProposalId ||
      !await matchesDeferredProposalSources(deferred, person.person, body.targetPersonId, bound.bundle, readMessage))
      return { error: 'deferred_receipt_source_conflict' };
  }
  const input = {
    ...makeCandidateInput({ ...body, person: person.person }, auth, triggerMessageId, interactionEvidence, bound.bundle,
      deferred?.originMessageRef),
    ...(deferred?.processorInvocationId ? { deferredReceiptProcessorInvocationId: deferred.processorInvocationId } : {}),
    ...(lineage ? { writeOpportunityLineage: lineage } : {}),
  };
  if (input.targetPersonId) {
    const raw = await deps.read.get({ family: 'person', id: input.targetPersonId });
    const target = raw ? personIdentitySchema.parse(JSON.parse(raw)) : null;
    if (!target || target.ownerUserId !== userId || target.personId !== input.targetPersonId || target.status !== 'active')
      return { error: 'not_available' };
  }
  let priorRaw = await deps.read.get({ family: 'candidate', id: proposalId });
  let prior = parseStoredCandidate(priorRaw);
  if (prior) {
    if (prior.ownerUserId !== userId || prior.candidateId !== proposalId) return { error: 'not_available' };
    if (prior.replacesProposalId !== input.replacesProposalId) return { error: 'replacement_conflict' };
    if (prior.deferredReceiptId !== input.deferredReceiptId) return { error: 'deferred_receipt_conflict' };
    if (JSON.stringify(prior.writeOpportunityLineage) !== JSON.stringify(lineage))
      return { error: 'write_opportunity_lineage_conflict' };
    if (prior.deltaFingerprint !== input.deltaFingerprint) return { error: 'delta_lineage_conflict' };
    if (!prior.sourceBundle || digestPersonMemoryResolvedBundle(prior.sourceBundle) !== bound.bundleDigest)
      return { error: 'source_conflict' };
    if (!candidateRepresentsPerson(prior, person.person)) return { error: 'identity_conflict' };
    if (prior.deferredReceiptClaimId !== input.deferredReceiptClaimId) {
      const { deferredReceiptClaimId: previousClaimId, deltaFingerprint: fingerprint } = prior;
      const { deferredReceiptClaimId: nextClaimId, deferredReceiptProcessorInvocationId: processorInvocationId, deferredReceiptId: receiptId } = input;
      if (!priorRaw || prior.state !== 'staged' || prior.publication.state !== 'staged' ||
        !previousClaimId || !nextClaimId || !processorInvocationId || !receiptId || !fingerprint)
        return { error: 'deferred_receipt_claim_conflict' };
      await deps.source.assertCurrent();
      const renewed = await deps.changePublication({
        kind: 'renew_deferred', proposalId, receiptId, previousClaimId, nextClaimId, processorInvocationId, fingerprint,
        renewedAt: Date.now(), expectedCandidateRaw: priorRaw, renewedCandidateRaw: JSON.stringify({
          ...prior, deferredReceiptClaimId: nextClaimId, deferredReceiptProcessorInvocationId: processorInvocationId,
        }),
      });
      if (renewed !== 'RENEWED' && renewed !== 'REPLAYED') return { error: 'deferred_receipt_transition_conflict' };
      priorRaw = await deps.read.get({ family: 'candidate', id: proposalId });
      prior = parseStoredCandidate(priorRaw);
      if (!prior || prior.ownerUserId !== userId || prior.candidateId !== proposalId ||
        prior.deferredReceiptClaimId !== nextClaimId || prior.deferredReceiptProcessorInvocationId !== processorInvocationId)
        return { error: 'deferred_receipt_transition_conflict' };
    }
    if (prior.deferredReceiptProcessorInvocationId !== input.deferredReceiptProcessorInvocationId)
      return { error: 'deferred_receipt_invocation_conflict' };
  } else if (input.replacesProposalId) {
    if (input.replacesProposalId === proposalId) return { error: 'proposal_cannot_replace_itself' };
    const original = parseStoredCandidate(await deps.read.get({ family: 'candidate', id: input.replacesProposalId }));
    if (!original || original.ownerUserId !== userId || original.candidateId !== input.replacesProposalId)
      return { error: 'not_available' };
    if (original.publication.state !== 'anchored' || (original.state !== 'pending_approval' && original.state !== 'not_now'))
      return { error: 'proposal_not_replaceable' };
    if (!candidateRepresentsPerson(original, person.person)) return { error: 'identity_conflict' };
  }

  const { deltaFingerprint: _delta, deferredReceiptClaimId: _claimId, deferredReceiptProcessorInvocationId: _processor, ...capture } = input;
  const validated = captureCandidateSchema.parse({ ...capture, state: 'pending_approval', presentedAt: input.createdAt });
  const candidate = prior ?? previewCandidateForProposal({
    ...input, candidateId: validated.candidateId,
    claimDrafts: validated.claimDrafts, relationshipDraft: validated.relationshipDraft,
    interactionDraft: validated.interactionDraft, remainingDraftIds: validated.remainingDraftIds,
  });
  const card = preflightPersonMemoryProposalCard(candidate, await deps.ingress.ownerDisplayName());
  if (card.status === 'blocked') return { error: 'person_memory_preflight_failed', preflight: card.preflight };
  const native = deps.opportunity;
  const proofRef = opportunity.status === 'resolved' && 'proofRef' in opportunity && typeof opportunity.proofRef === 'string'
    ? opportunity.proofRef : undefined;
  const settleOpportunity = native && proofRef ? () => recordPeopleOpportunity(native, deps.source, {
    proofRef, kind: 'propose', proposalId,
  }) : undefined;
  const receipt = await publishStagedPersonCandidate(deps, {
    candidate, priorRaw, cardBlock: card.card, cardThreadId: candidate.sourceMessageRef.threadId,
    deferred, now: Date.now, settleOpportunity, ownsOpportunity: Boolean(deps.bindOwnedOpportunity),
    async revalidateSource() {
      const result = await resolver.revalidate(sourceBundle, { ownerUserId: userId }, targets, bound.bundleDigest, bound.bundle);
      return result.status === 'resolved' && (!deferred ||
        await matchesDeferredProposalSources(deferred, person.person, body.targetPersonId, bound.bundle, readMessage));
    },
  });
  if (receipt.outcome === 'opportunity_error') return receipt.failure;
  if (receipt.outcome !== 'anchored') return { error: receipt.outcome };
  return {
    candidateId: proposalId,
    status: candidate.state === 'staged' ? 'pending_approval' as const : candidate.state,
    messageId: receipt.messageId,
    ...(candidate.replacesProposalId ? { replacesProposalId: candidate.replacesProposalId } : {}),
    ...(receipt.replayed ? { deduped: true as const } : {}),
  };
}
