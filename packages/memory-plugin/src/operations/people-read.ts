import {
  peopleCallbackAuthoritySchema,
  peopleDrillInputSchema,
  peopleProposalStatusInputSchema,
  peopleRecallInputSchema,
  peopleOwnerGetInputSchema,
  peopleOwnerListInputSchema,
  peopleOwnerUsageInputSchema,
  peopleOwnerSourceInputSchema,
  memoryPeopleOwnerMessageResultSchema,
  type MemoryPeopleLegacyReadPort,
  type PeopleReadObservation,
} from '@clowder-ai/plugin-memory-contract/people';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { DIRECT_MEMORY_READ_SCHEMA } from '../people/direct-read-schema.js';
import { LegacyPersonRead } from '../people/legacy-person-read.js';
import { MemoryDirectReadConflict, memoryReadConsumerScope, recordMemoryDirectRead } from '../people/MemoryDirectReadEvidence.js';
import { personMemoryCardRevision } from '../people/person-memory-card-revision.js';
import { PersonMemoryOwnerSourceReader } from '../people/PersonMemoryOwnerSourceReader.js';
import { PersonMemoryOwnerReadService } from '../people/PersonMemoryOwnerReadService.js';
import { readMemoryUsage } from '../people/MemoryReadUsageReader.js';
import { personAggregateOwnerRevision } from '../people/person-memory-owner-revision.js';
import { personDeliveryRevision } from '../people/person-memory-owner-delivery.js';
import { PersonMemoryRecallService } from '../people/PersonMemoryRecallService.js';
import { storedPersonCandidateSchema, type StoredPersonMemoryCandidate } from '../people/stored-person-candidate.js';
import { createWorkspacePersonResolver } from '../people/WorkspacePersonResolver.js';

function projectProposalStatus(candidate: StoredPersonMemoryCandidate) {
  const { candidateId: proposalId, latestDecisionReceipt: decision, latestUndoReceipt: undo } = candidate;
  const retained = (candidate.approval?.approvedDraftIds.length ?? 0) > 0;
  const receiptCoversRetained = decision?.candidateId === proposalId &&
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

export async function createPeopleReads(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent'> & Partial<Pick<MemoryHostPorts['memorySource'], 'caller'>>,
  port: MemoryPeopleLegacyReadPort,
  configuredOwner?: string,
) {
  await storage.runWrite(() => storage.db.exec(DIRECT_MEMORY_READ_SCHEMA));
  const store = new LegacyPersonRead(port);
  const reader = new PersonMemoryRecallService(store, createWorkspacePersonResolver(new EntityRegistryStore(storage.db)));

  const readOwnerMessage = port.readOwnerMessage?.bind(port);
  const sourceReader = readOwnerMessage && new PersonMemoryOwnerSourceReader({
    readOwnerMessage: async (input) => memoryPeopleOwnerMessageResultSchema.parse(await readOwnerMessage(input)),
    readOwnerArtifact: port.readOwnerArtifact?.bind(port),
  });
  const ownerReader = new PersonMemoryOwnerReadService(store, sourceReader);
  return async (operation: 'people.recall' | 'people.drill' | 'people.proposal.status' |
    'people.owner.get' | 'people.owner.list' | 'people.owner.usage' | 'people.owner.source', value: unknown) => {
    if (operation === 'people.owner.get' || operation === 'people.owner.list' || operation === 'people.owner.usage' || operation === 'people.owner.source') {
      const caller = await source.caller?.();
      if (!caller || caller.viewer.type !== 'user' || !caller.privateOwnerAccess || caller.userId !== configuredOwner)
        return { error: 'Owner required' as const };
      await source.assertCurrent();
      const owner = caller.userId;
      if (operation === 'people.owner.list') {
        const { limit = 20, offset = 0 } = peopleOwnerListInputSchema.parse(value);
        const result = await ownerReader.list(owner, { limit, offset });
        await source.assertCurrent();
        return result;
      }
      if (operation === 'people.owner.source') {
        const { personId, ...selector } = peopleOwnerSourceInputSchema.parse(value);
        if (!sourceReader) return { status: 'unavailable' as const, sources: [] as [] };
        const result = await ownerReader.readSource(owner, personId, selector);
        await source.assertCurrent();
        if (result.status === 'not_available') return { error: 'not_available' as const };
        return result.status === 'ready' ? result : { status: 'unavailable' as const, sources: [] as [] };
      }
      if (operation === 'people.owner.get') {
        const { personId, deliveryRevision } = peopleOwnerGetInputSchema.parse(value);
        const result = await ownerReader.readDetail(owner, personId, deliveryRevision);
        await source.assertCurrent();
        if (result.status !== 'ready') return { error: result.status === 'version_changed' ? 'Revision changed' : result.status };
        return result.detail;
      }
      const { personId, revision } = peopleOwnerUsageInputSchema.parse(value);
      const loaded = await ownerReader.loadOwnedPerson(owner, personId);
      await source.assertCurrent();
      if (!loaded) return { error: 'not_available' as const };
      if (personAggregateOwnerRevision(loaded) !== revision) return { error: 'Revision changed' as const };
      return readMemoryUsage(storage.db, { owner, family: 'person_entity', anchor: `person-memory:${personId}`, revision,
        cueRevision: personDeliveryRevision(loaded) });
    }
    const statusInput = operation === 'people.proposal.status' ? peopleProposalStatusInputSchema.parse(value) : null;
    if (statusInput?.audience === 'browser_owner') {
      const caller = await source.caller?.();
      if (!caller || caller.viewer.type !== 'user') return { error: 'not_available' as const };
      await source.assertCurrent();
      if (!port.readOwnerProposalStatus) return { error: 'person_memory_unavailable' as const };
      const { proposalId } = statusInput;
      const raw = await port.readOwnerProposalStatus({ proposalId });
      await source.assertCurrent();
      const candidate = raw ? storedPersonCandidateSchema.parse(JSON.parse(raw)) : null;
      if (!candidate || candidate.ownerUserId !== caller.userId || candidate.candidateId !== proposalId)
        return { error: 'not_available' as const };
      return { view: projectProposalStatus(candidate), sourceThreadId: candidate.sourceMessageRef?.threadId ?? null };
    }

    const principal = peopleCallbackAuthoritySchema.parse(await port.caller());
    await source.assertCurrent();

    if (statusInput) {
      const candidate = await store.getCandidateForOwner(principal.userId, statusInput.proposalId);
      await source.assertCurrent();
      return candidate ? projectProposalStatus(candidate) : { error: 'not_available' as const };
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
