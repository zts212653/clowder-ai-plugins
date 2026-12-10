import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  eventCorrectionRecordSchema,
  memoryApprovalPublicationSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { z } from 'zod';

const time = z.number().int().nonnegative();
const id = eventCorrectionRecordSchema.shape.proposalId;
const origin = memoryApprovalPublicationSchema.options[0].shape.envelope.shape.originRef;
const record = eventCorrectionRecordSchema.omit({ publicationState: true }).extend({
  sourceInvocationId: id,
  approvalOriginRef: origin.optional(),
  publication: memoryApprovalPublicationSchema,
  approvedAt: time.optional(),
  rejectedAt: time.optional(),
  rejectedBy: id.optional(),
});
export type StoredEventCorrectionProposal = z.infer<typeof record>;

const snapshot = z
  .object({
    v: z.literal(1),
    owners: z.array(
      z
        .object({
          ownerUserId: id,
          proposals: z.record(z.string(), z.record(z.string(), z.string())),
          dedup: z.record(z.string(), z.string()).optional(),
        })
        .strict(),
    ),
  })
  .strict();

export function decodeC2EventCorrectionExport(value: unknown) {
  const { owners } = snapshot.parse(value);
  const ownerKeys = new Set<string>();
  const proposalIds = new Set<string>();
  return owners.flatMap(({ ownerUserId, proposals, dedup }) => {
    if (ownerKeys.has(ownerUserId)) throw new Error('duplicate_legacy_event_owner');
    ownerKeys.add(ownerUserId);
    return Object.entries(proposals).map(([key, raw]) => {
      if (
        key !== 'event-memory-correction:' + raw.proposalId ||
        raw.ownerUserId !== ownerUserId ||
        proposalIds.has(raw.proposalId)
      )
        throw new Error('legacy_event_proposal_owner_or_key_mismatch');
      proposalIds.add(raw.proposalId);
      const clientRequestId = id.parse(raw.clientRequestId);
      const requestHash = createHash('sha256')
        .update(ownerUserId + '\0' + clientRequestId)
        .digest('hex');
      const receipt = dedup?.['event-memory-correction:dedup:' + requestHash];
      if (receipt !== undefined && receipt !== raw.proposalId)
        throw new Error('legacy_event_proposal_request_mismatch');
      const createdAt = time.parse(Number(raw.createdAt));
      const { clientRequestId: _request, cardMessageId: _card, ...recordFields } = raw;
      const proposal = record.parse({
        ...recordFields,
        createdAt,
        suggestedPatch: JSON.parse(raw.suggestedPatch),
        source: JSON.parse(raw.source),
        approvalOriginRef: raw.approvalOriginRef ? JSON.parse(raw.approvalOriginRef) : undefined,
        publication: raw.publication
          ? JSON.parse(raw.publication)
          : {
              state: 'legacy_unanchored',
              classifiedAt: createdAt,
              legacyThreadId: raw.sourceThreadId,
              ...(raw.cardMessageId ? { legacyMessageId: raw.cardMessageId } : {}),
            },
        approvedAt: raw.approvedAt ? Number(raw.approvedAt) : undefined,
        rejectedAt: raw.rejectedAt ? Number(raw.rejectedAt) : undefined,
      });
      if (proposal.publication.state === 'anchored') {
        const { envelope } = proposal.publication;
        if (
          envelope.sourceFeatureId !== 'F321' ||
          envelope.canonicalProposalId !== proposal.proposalId ||
          envelope.ownerUserId !== ownerUserId ||
          envelope.requesterCatId !== proposal.sourceCatId ||
          envelope.createdAt !== createdAt ||
          envelope.approvalCardRef.threadId !== proposal.sourceThreadId ||
          (raw.cardMessageId && raw.cardMessageId !== envelope.approvalCardRef.messageId) ||
          (proposal.approvalOriginRef &&
            JSON.stringify(proposal.approvalOriginRef) !== JSON.stringify(envelope.originRef))
        ) {
          throw new Error('legacy_event_publication_identity_mismatch');
        }
        proposal.approvalOriginRef ??= envelope.originRef;
      }
      if (proposal.approvalOriginRef?.threadId && proposal.approvalOriginRef.threadId !== proposal.sourceThreadId)
        throw new Error('legacy_event_proposal_origin_thread_mismatch');
      return { proposal, clientRequestId };
    });
  });
}

export async function readC2EventCorrectionExport(dataPath: string) {
  const path = join(dataPath, 'legacy-event-corrections.json');
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (!stat.isFile()) throw new Error('legacy_event_proposals_not_regular_file');
  return decodeC2EventCorrectionExport(JSON.parse(await readFile(path, 'utf8')));
}
