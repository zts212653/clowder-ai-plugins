import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  memoryApprovalPublicationSchema,
  profileProposalRecordSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { z } from 'zod';

const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().min(1);
const rawFile = z
  .object({
    v: z.literal(1),
    owners: z.array(
      z
        .object({
          ownerUserId: text,
          proposals: z.record(z.string(), z.record(z.string(), z.string())),
          dedup: z.record(z.string(), z.string()).optional(),
        })
        .strict(),
    ),
  })
  .strict();

export const ownedProfileProposalSchema = profileProposalRecordSchema
  .omit({ publicationState: true })
  .extend({
    sourceInvocationId: text,
    createdAt: time,
    clientRequestId: text.optional(),
    cardMessageId: text.optional(),
    publication: memoryApprovalPublicationSchema.optional(),
    approvedAt: time.optional(),
    approvedBy: text.optional(),
    claimedAt: time.optional(),
    rejectedAt: time.optional(),
    rejectedBy: text.optional(),
    rejectionReason: z.string().optional(),
  })
  .strict();
export type OwnedProfileProposal = z.infer<typeof ownedProfileProposalSchema>;

export function matchesProfilePublication(proposal: OwnedProfileProposal) {
  const publication = proposal.publication;
  if (publication?.state !== 'anchored') return true;
  const { envelope } = publication;
  return (
    envelope.sourceFeatureId === 'F231' &&
    envelope.canonicalProposalId === proposal.proposalId &&
    envelope.ownerUserId === proposal.createdBy &&
    envelope.requesterCatId === proposal.sourceCatId &&
    envelope.createdAt === proposal.createdAt &&
    envelope.approvalCardRef.threadId === proposal.sourceThreadId &&
    (!proposal.cardMessageId || envelope.approvalCardRef.messageId === proposal.cardMessageId) &&
    (envelope.originRef.kind !== 'message' ||
      (envelope.originRef.threadId === proposal.signalProvenance.sourceThreadId &&
        (!proposal.signalProvenance.sourceMessageId ||
          envelope.originRef.messageId === proposal.signalProvenance.sourceMessageId)))
  );
}

// Old Redis hashes omit this field or store partial signal metadata.
const legacySignal = ownedProfileProposalSchema.shape.signalProvenance
  .extend({
    kind: ownedProfileProposalSchema.shape.signalProvenance.shape.kind.catch('cat-declared'),
    sourceThreadId: z.string().catch(''),
    sourceMessageId: z.string().optional().catch(undefined),
  })
  .strip()
  .catch({ kind: 'cat-declared', sourceThreadId: '' });

function readLegacySignal(raw: string | undefined) {
  try {
    return legacySignal.parse(JSON.parse(raw ?? '{}'));
  } catch {
    return legacySignal.parse(undefined);
  }
}

export async function readLegacyProfileProposalExport(directory: string) {
  const path = join(directory, 'legacy-profile-proposals.json');
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!entry) return [];
  if (!entry.isFile()) throw new Error('legacy_profile_proposals_not_regular_file');
  const { owners } = rawFile.parse(JSON.parse(await readFile(path, 'utf8')));
  const ownerIds = new Set<string>();
  const proposalIds = new Set<string>();
  return owners.flatMap(({ ownerUserId, proposals, dedup = {} }) => {
    if (ownerIds.has(ownerUserId)) throw new Error('duplicate_legacy_profile_owner');
    ownerIds.add(ownerUserId);
    const prefix = 'dedup:profile-update:' + ownerUserId + ':';
    const requested = new Map<string, string>();
    for (const [key, proposalId] of Object.entries(dedup)) {
      if (!key.startsWith(prefix) || key.length === prefix.length)
        throw new Error('legacy_profile_dedup_owner_or_key_mismatch');
      if (!Object.hasOwn(proposals, 'profile-update:' + proposalId)) continue;
      if (requested.has(proposalId)) throw new Error('duplicate_legacy_profile_dedup');
      requested.set(proposalId, key.slice(prefix.length));
    }
    return Object.entries(proposals).map(([key, raw]) => {
      const id = raw.proposalId;
      if (!id || raw.createdBy !== ownerUserId || key !== 'profile-update:' + id || proposalIds.has(id))
        throw new Error('legacy_profile_proposal_owner_or_key_mismatch');
      proposalIds.add(id);
      const clientRequestId = requested.get(id);
      if (clientRequestId && raw.clientRequestId && raw.clientRequestId !== clientRequestId)
        throw new Error('legacy_profile_request_conflict');
      const proposal = ownedProfileProposalSchema.parse({
        proposalId: id,
        status: raw.status ?? 'pending',
        sourceThreadId: raw.sourceThreadId,
        sourceInvocationId: raw.sourceInvocationId,
        sourceCatId: raw.sourceCatId,
        targetLayer: raw.targetLayer || 'primer',
        targetPath: raw.targetPath,
        beforeContent: raw.beforeContent ?? '',
        afterContent: raw.afterContent ?? '',
        baseContentHash: raw.baseContentHash ?? '',
        rationale: raw.rationale ?? '',
        signalProvenance: readLegacySignal(raw.signalProvenance),
        createdBy: ownerUserId,
        createdAt: Number(raw.createdAt),
        clientRequestId: raw.clientRequestId || clientRequestId,
        cardMessageId: raw.cardMessageId || undefined,
        publication: raw.publication ? JSON.parse(raw.publication) : undefined,
        approvedBy: raw.approvedBy || undefined,
        approvedAt: raw.approvedAt ? Number(raw.approvedAt) : undefined,
        claimedAt: raw.claimedAt ? Number(raw.claimedAt) || undefined : undefined,
        writtenPath: raw.writtenPath || undefined,
        provenancePath: raw.provenancePath || undefined,
        rejectedBy: raw.rejectedBy || undefined,
        rejectedAt: raw.rejectedAt ? Number(raw.rejectedAt) : undefined,
        rejectionReason: raw.rejectionReason || undefined,
      });
      if (!matchesProfilePublication(proposal)) throw new Error('legacy_profile_publication_identity_mismatch');
      return proposal;
    });
  });
}
