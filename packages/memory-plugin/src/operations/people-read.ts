import {
  captureCandidateIdSchema,
  candidateClaimDraftIdSchema,
  peopleCallbackAuthoritySchema,
  peopleDecisionReceiptSchema,
  peopleDrillInputSchema,
  peopleProposalStatusInputSchema,
  peopleRecallInputSchema,
  peopleUndoReceiptSchema,
  PERSON_MEMORY_CANDIDATE_STATES,
  type MemoryPeopleLegacyReadPort,
  type PeopleReadObservation,
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { DIRECT_MEMORY_READ_SCHEMA } from '../people/direct-read-schema.js';
import { LegacyPersonRead } from '../people/legacy-person-read.js';
import { MemoryDirectReadConflict, memoryReadConsumerScope, recordMemoryDirectRead } from '../people/MemoryDirectReadEvidence.js';
import { personMemoryCardRevision } from '../people/person-memory-card-revision.js';
import { PersonMemoryRecallService } from '../people/PersonMemoryRecallService.js';
import { createWorkspacePersonResolver } from '../people/WorkspacePersonResolver.js';

const storedStatusSchema = z.object({
  ownerUserId: z.string(),
  candidateId: captureCandidateIdSchema,
  state: z.enum(['staged', ...PERSON_MEMORY_CANDIDATE_STATES]),
  remainingDraftIds: candidateClaimDraftIdSchema.array(),
  publication: z.discriminatedUnion('state', [
    z.object({ state: z.literal('anchored'), envelope: z.object({ approvalCardRef: z.object({ messageId: z.string() }) }) }),
    z.object({ state: z.literal('staged') }),
    z.object({ state: z.literal('tombstoned') }),
    z.object({ state: z.literal('legacy_unanchored') }),
  ]),
  approval: z.object({ approvedDraftIds: z.string().array() }).optional(),
  replacesProposalId: captureCandidateIdSchema.optional(),
  replacedByProposalId: captureCandidateIdSchema.optional(),
  latestDecisionReceipt: peopleDecisionReceiptSchema.optional(),
  latestUndoReceipt: peopleUndoReceiptSchema.optional(),
});

export async function createPeopleReads(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent'>,
  port: MemoryPeopleLegacyReadPort,
) {
  await storage.runWrite(() => storage.db.exec(DIRECT_MEMORY_READ_SCHEMA));
  const store = new LegacyPersonRead(port);
  const reader = new PersonMemoryRecallService(store, createWorkspacePersonResolver(new EntityRegistryStore(storage.db)));

  return async (operation: 'people.recall' | 'people.drill' | 'people.proposal.status', value: unknown) => {
    const principal = peopleCallbackAuthoritySchema.parse(await port.caller());
    await source.assertCurrent();

    if (operation === 'people.proposal.status') {
      const { proposalId } = peopleProposalStatusInputSchema.parse(value);
      const raw = await store.getCandidate(proposalId);
      await source.assertCurrent();
      if (!raw) return { error: 'not_available' as const };
      const candidate = storedStatusSchema.parse(JSON.parse(raw));
      if (candidate.ownerUserId !== principal.userId || candidate.candidateId !== proposalId) return { error: 'not_available' as const };
      const { latestDecisionReceipt: decision, latestUndoReceipt: undo } = candidate;
      const retained = (candidate.approval?.approvedDraftIds.length ?? 0) > 0;
      const receiptCoversRetained = decision?.candidateId === candidate.candidateId &&
        candidate.approval?.approvedDraftIds.every((id) => decision.selectedDraftIds.some((selected) => selected === id));
      return {
        proposalId,
        status: candidate.state,
        remainingDraftIds: candidate.remainingDraftIds,
        publicationState: candidate.publication.state,
        ...(retained ? { hasRetainedWrites: true as const } : {}),
        ...(retained && receiptCoversRetained ? { materialized: {
          claims: decision.materializedClaimIds.length,
          relationships: decision.materializedRelationshipIds.length,
          events: decision.materializedEventIds.length,
        } } : {}),
        ...(candidate.state === 'withdrawn' && !candidate.replacedByProposalId && undo?.candidateId === proposalId &&
          undo.candidateState === 'withdrawn' && undo.verdict === 'undone' ? { undoApplied: true as const } : {}),
        ...(candidate.replacesProposalId ? { replacesProposalId: candidate.replacesProposalId } : {}),
        ...(candidate.replacedByProposalId ? { replacedByProposalId: candidate.replacedByProposalId } : {}),
        ...(candidate.publication.state === 'anchored'
          ? { approvalCardMessageId: candidate.publication.envelope.approvalCardRef.messageId } : {}),
        ...(decision ? { decisionReceipt: decision } : {}),
        ...(undo ? { undoReceipt: undo } : {}),
      };
    }

    const input = operation === 'people.recall'
      ? { operation, ...peopleRecallInputSchema.parse(value) }
      : { operation, ...peopleDrillInputSchema.parse(value) };
    const { readRequestId } = input;
    return storage.runWrite(async () => {
      await source.assertCurrent();
      let observed = false;
      let usageRecorded = false;
      const observe = async (items: readonly PeopleReadObservation[]) => {
        observed = true;
        await source.assertCurrent();
        if (!readRequestId) return;
        const digest = await port.readRequestDigest(items);
        await source.assertCurrent();
        if (!digest) return;
        try {
          recordMemoryDirectRead(storage.db, principal, readRequestId, items, digest);
          usageRecorded = true;
        } catch (error) {
          if (error instanceof MemoryDirectReadConflict) throw error;
          console.warn('[memory] F276 read observation unavailable');
        }
      };

      try {
        const result = input.operation === 'people.recall' ? await reader.recallByAlias(principal.userId, input.alias)
          : await reader.drill({ ...input, ownerUserId: principal.userId, turnId: memoryReadConsumerScope(principal) },
            (read) => observe([{ family: 'person_entity', anchor: `person-memory:${input.personId}`,
              sourceRevision: read.sourceRevision, memoryRevision: read.personRevision }]));
        if (!observed) await observe(result.status === 'resolved' ? [{
          family: 'person_entity', anchor: `person-memory:${result.card.personId}`,
          sourceRevision: personMemoryCardRevision(result.card), memoryRevision: result.personRevision,
        }] : []);
        return { ...result, ...(readRequestId ? { readRequestId } : {}), usageRecorded };
      } catch (error) {
        if (error instanceof MemoryDirectReadConflict) return { status: 409 as const, error: 'memory_read_request_changed' as const, readRequestId };
        throw error;
      }
    });
  };
}
