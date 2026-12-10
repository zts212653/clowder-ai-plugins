import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { memoryApprovalPublicationSchema, memoryApprovalRecordSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import { z } from 'zod';

const snapshot = z.object({
  v: z.literal(1),
  owners: z.array(z.object({
    ownerUserId: z.string().min(1),
    proposals: z.record(z.string(), z.record(z.string(), z.string())),
    dedup: z.record(z.string(), z.string()).optional(),
  }).strict()),
}).strict();
const entityProposal = memoryApprovalRecordSchema.options[2].shape.proposal;
const originRef = memoryApprovalPublicationSchema.options[0].shape.envelope.shape.originRef;
const decisionTime = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export async function readC2EntityProposalExport(dataPath: string) {
  const file = join(dataPath, 'legacy-entity-proposals.json');
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!entry) return [];
  if (!entry.isFile()) throw new Error('legacy_entity_proposals_not_regular_file');
  const decoded = snapshot.parse(JSON.parse(await readFile(file, 'utf8')));
  const ownerIds = new Set<string>();
  const proposalIds = new Set<string>();
  return decoded.owners.flatMap(({ ownerUserId, proposals, dedup = {} }) => {
    if (ownerIds.has(ownerUserId)) throw new Error('duplicate_legacy_entity_owner');
    ownerIds.add(ownerUserId);
    const prefix = 'entity-proposal-dedup:' + ownerUserId + '::';
    const requestByProposal = new Map<string, string>();
    for (const [key, id] of Object.entries(dedup)) {
      if (!key.startsWith(prefix) || key.length === prefix.length)
        throw new Error('legacy_entity_dedup_owner_or_key_mismatch');
      if (!Object.hasOwn(proposals, 'entity-proposal:' + id)) continue;
      if (requestByProposal.has(id)) throw new Error('duplicate_legacy_entity_dedup');
      requestByProposal.set(id, key.slice(prefix.length));
    }
    return Object.entries(proposals).map(([key, raw]) => {
      if (key !== 'entity-proposal:' + raw.proposalId || raw.ownerUserId !== ownerUserId || proposalIds.has(raw.proposalId))
        throw new Error('legacy_entity_proposal_owner_or_key_mismatch');
      proposalIds.add(raw.proposalId);
      const proposal = entityProposal.parse({
        proposalId: raw.proposalId,
        status: raw.status,
        entityId: raw.entityId,
        entityType: raw.entityType,
        canonicalName: raw.canonicalName,
        aliases: raw.aliases ? JSON.parse(raw.aliases) : [],
        stance: raw.stance,
        visibilityScope: raw.visibilityScope,
        provenance: raw.provenance ? JSON.parse(raw.provenance) : [],
        rationale: raw.rationale,
        sourceThreadId: raw.sourceThreadId,
        sourceCatId: raw.sourceCatId,
        ownerUserId,
        createdAt: Number(raw.createdAt),
        approvedAt: raw.approvedAt ? decisionTime.parse(Number(raw.approvedAt)) : undefined,
        approvedBy: raw.approvedBy || undefined,
        rejectedAt: raw.rejectedAt ? decisionTime.parse(Number(raw.rejectedAt)) : undefined,
        rejectedBy: raw.rejectedBy || undefined,
        rejectionReason: raw.rejectionReason || undefined,
        publication: raw.publication ? memoryApprovalPublicationSchema.parse(JSON.parse(raw.publication)) : undefined,
      });
      const envelope = proposal.publication?.state === 'anchored' ? proposal.publication.envelope : undefined;
      if (envelope && (
        envelope.canonicalProposalId !== proposal.proposalId || envelope.sourceFeatureId !== 'F260' ||
        envelope.ownerUserId !== ownerUserId || envelope.requesterCatId !== proposal.sourceCatId ||
        envelope.createdAt !== proposal.createdAt || envelope.approvalCardRef.threadId !== proposal.sourceThreadId
      )) throw new Error('legacy_entity_publication_identity_mismatch');

      // An incomplete origin remains readable in history and cannot authorize a publication retry.
      const origin = raw.approvalOriginRef ? originRef.parse(JSON.parse(raw.approvalOriginRef)) : undefined;
      const validOrigin = origin && (origin.threadId === undefined || origin.threadId === proposal.sourceThreadId) &&
        (!envelope || isDeepStrictEqual(envelope.originRef, origin)) ? origin : undefined;
      const indexedRequest = requestByProposal.get(proposal.proposalId);
      if (indexedRequest && raw.clientRequestId && indexedRequest !== raw.clientRequestId)
        throw new Error('legacy_entity_dedup_request_mismatch');
      const decidedAt = proposal.status === 'approved' ? proposal.approvedAt ?? 0
        : proposal.status === 'rejected' ? proposal.rejectedAt ?? 0 : null;
      return { proposal, origin: validOrigin, clientRequestId: raw.clientRequestId || indexedRequest, decidedAt };
    });
  });
}