import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  TASTE_DECISION_FIELDS,
  memoryApprovalPublicationSchema,
  tasteCaptureRecordSchema,
  tasteDecisionFieldsSchema,
  tasteProposalCaptureInputSchema,
  type TasteCaptureRecord,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { z } from 'zod';

const snapshotSchema = z
  .object({
    v: z.literal(1),
    owners: z.array(
      z
        .object({
          ownerUserId: z.string().min(1),
          proposals: z.record(z.string(), z.record(z.string(), z.string())),
          dedup: z.record(z.string(), z.string()).optional(),
        })
        .strict(),
    ),
  })
  .strict();
const originSchema = memoryApprovalPublicationSchema.options[0].shape.envelope.shape.originRef;
const optionalTime = z.number().int().nonnegative().finite();

export const historicalTasteFieldsSchema = z
  .object({
    publication: memoryApprovalPublicationSchema.optional(),
    fields: tasteDecisionFieldsSchema,
    originMessageId: z.string().min(1).optional(),
    rejectedBy: z.string().min(1).optional(),
  })
  .strict();

type HistoricalTasteFields = z.infer<typeof historicalTasteFieldsSchema>;

type ImportedTasteProposal = {
  proposal: TasteCaptureRecord;
  clientRequestId?: string;
  captureJson: string;
  cardMessageId: string | null;
  decidedAt: number | null;
  rejectionReason: string | null;
  history: HistoricalTasteFields;
};

export async function readC2TasteProposalExport(dataPath: string) {
  const file = join(dataPath, 'legacy-taste-proposals.json');
  let entry;
  try {
    entry = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (!entry.isFile()) throw new Error('legacy_taste_proposals_not_regular_file');
  return decodeC2TasteProposalExport(JSON.parse(await readFile(file, 'utf8')));
}

export function decodeC2TasteProposalExport(value: unknown): ImportedTasteProposal[] {
  const snapshot = snapshotSchema.parse(value);
  const owners = new Set<string>();
  const ids = new Set<string>();
  return snapshot.owners.flatMap(({ ownerUserId, proposals, dedup = {} }) => {
    if (owners.has(ownerUserId)) throw new Error('duplicate_legacy_taste_owner');
    owners.add(ownerUserId);
    const dedupPrefix = 'taste-proposal-dedup:' + ownerUserId + '::';
    const requestById = new Map<string, string>();
    for (const [key, proposalId] of Object.entries(dedup)) {
      if (!key.startsWith(dedupPrefix) || !key.slice(dedupPrefix.length))
        throw new Error('legacy_taste_dedup_owner_or_key_mismatch');
      if (!Object.hasOwn(proposals, 'taste-proposal:' + proposalId)) continue;
      if (requestById.has(proposalId)) throw new Error('duplicate_legacy_taste_dedup');
      requestById.set(proposalId, key.slice(dedupPrefix.length));
    }
    return Object.entries(proposals).map(([key, raw]) => {
      if (key !== 'taste-proposal:' + raw.id || raw.userId !== ownerUserId || ids.has(raw.id))
        throw new Error('legacy_taste_proposal_owner_or_key_mismatch');
      ids.add(raw.id);
      const publication = raw.publication
        ? memoryApprovalPublicationSchema.parse(JSON.parse(raw.publication))
        : undefined;
      const origin = raw.approvalOriginRef ? originSchema.parse(JSON.parse(raw.approvalOriginRef)) : undefined;
      const envelope = publication?.state === 'anchored' ? publication.envelope : undefined;
      const createdAt = optionalTime.parse(Number(raw.createdAt));
      if (
        envelope &&
        (envelope.canonicalProposalId !== raw.id ||
          envelope.ownerUserId !== ownerUserId ||
          envelope.sourceFeatureId !== 'F221' ||
          envelope.requesterCatId !== raw.catId ||
          envelope.createdAt !== createdAt ||
          envelope.approvalCardRef.threadId !== raw.threadId ||
          (raw.cardMessageId && raw.cardMessageId !== envelope.approvalCardRef.messageId))
      )
        throw new Error('legacy_taste_publication_identity_mismatch');

      // Old source facts may be missing or unbound. Keep those rows visible in history
      // while retaining the existing fail-closed source check for public approvals.
      const originMessageId =
        origin?.kind === 'message' &&
        origin.threadId === raw.threadId &&
        (!raw.sourceMessageId || raw.sourceMessageId === origin.messageId) &&
        (!envelope ||
          (envelope.originRef.kind === 'message' &&
            envelope.originRef.threadId === origin.threadId &&
            envelope.originRef.messageId === origin.messageId))
          ? origin.messageId
          : undefined;
      const proposal = tasteCaptureRecordSchema.parse({
        id: raw.id,
        userId: ownerUserId,
        catId: raw.catId,
        threadId: raw.threadId,
        sourceMessageId: raw.sourceMessageId || originMessageId,
        scene: raw.scene,
        quote: raw.quote,
        tags: raw.tags ? JSON.parse(raw.tags) : [],
        takeaway: raw.takeaway || undefined,
        resolvedQuotes: raw.resolvedQuotes ? JSON.parse(raw.resolvedQuotes) : undefined,
        dimension: raw.dimension,
        privacy: raw.privacy,
        createdAt,
        status: raw.status,
        publicationState: publication?.state ?? 'legacy_unanchored',
        correctionTarget: raw.correctionTarget ? JSON.parse(raw.correctionTarget) : undefined,
        approvedBy: raw.approvedBy || undefined,
        decisionDigest: raw.decisionDigest || undefined,
        legacyPublicationRecovery: raw.legacyPublicationRecovery === '1' ? true : undefined,
        vignetteSlug: raw.vignetteSlug || undefined,
        vignettePath: raw.vignettePath || undefined,
      });
      const keyRequest = requestById.get(proposal.id);
      if (keyRequest && raw.clientRequestId && raw.clientRequestId !== keyRequest)
        throw new Error('legacy_taste_dedup_request_mismatch');
      const clientRequestId = raw.clientRequestId || keyRequest;
      let captureJson = '';
      if (clientRequestId) {
        const capture = tasteProposalCaptureInputSchema.safeParse(
          proposal.correctionTarget
            ? { target: proposal.correctionTarget, clientRequestId }
            : {
                scene: proposal.scene,
                quote: proposal.quote,
                takeaway: proposal.takeaway,
                tags: proposal.tags,
                dimension: proposal.dimension,
                privacy: proposal.privacy,
                clientRequestId,
              },
        );
        if (capture.success) {
          const input = capture.data;
          captureJson = JSON.stringify(
            'target' in input ? input : { ...input, sourceMessageId: proposal.sourceMessageId },
          );
        }
      }
      const decidedAt =
        proposal.status === 'approved'
          ? optionalTime.parse(Number(raw.approvedAt || 0))
          : proposal.status === 'rejected'
            ? optionalTime.parse(Number(raw.rejectedAt || 0))
            : null;
      const fields = tasteDecisionFieldsSchema.parse(
        Object.fromEntries(TASTE_DECISION_FIELDS.map((field) => [field, raw[field] ?? ''])),
      );
      const history = { publication, fields, originMessageId, rejectedBy: raw.rejectedBy || undefined };
      return {
        proposal,
        clientRequestId,
        captureJson,
        decidedAt,
        history,
        cardMessageId: envelope?.approvalCardRef.messageId ?? raw.cardMessageId ?? null,
        rejectionReason: raw.rejectionReason ?? null,
      };
    });
  });
}
