import {
  peopleCallbackAuthoritySchema,
  peopleCallbackReadDispatchSchema,
  peopleDrillInputSchema,
  peopleProposalStatusInputSchema,
  peopleRecallInputSchema,
  peopleOwnerGetInputSchema,
  peopleOwnerListInputSchema,
  peopleOwnerUsageInputSchema,
  peopleOwnerSourceInputSchema,
  memoryPeopleOwnerMessageResultSchema,
  type MemoryPeopleLegacyReadPort,
  type PeopleCallbackAuthority,
  type PeopleDispatchInput,
  type PeopleReadObservation,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { DIRECT_MEMORY_READ_SCHEMA } from '../people/direct-read-schema.js';
import { LegacyPersonRead } from '../people/legacy-person-read.js';
import { MemoryDirectReadConflict, memoryReadConsumerScope, memoryReadRequestDigest, recordMemoryDirectRead } from '../people/MemoryDirectReadEvidence.js';
import { personMemoryCardRevision } from '../people/person-memory-card-revision.js';
import { normalizePrivateAlias } from '../people/person-memory-keys.js';
import { PersonMemoryOwnerSourceReader, type PersonMemoryOwnerSourceReaderDeps } from '../people/PersonMemoryOwnerSourceReader.js';
import { PersonMemoryOwnerReadService } from '../people/PersonMemoryOwnerReadService.js';
import { readMemoryUsage } from '../people/MemoryReadUsageReader.js';
import { personAggregateOwnerRevision } from '../people/person-memory-owner-revision.js';
import { personDeliveryRevision } from '../people/person-memory-owner-delivery.js';
import type { createPrivatePeopleStore } from '../people/people-private-store.js';
import { PersonMemoryRecallService } from '../people/PersonMemoryRecallService.js';
import { storedPersonCandidateSchema, type StoredPersonMemoryCandidate } from '../people/stored-person-candidate.js';
import { createWorkspacePersonResolver } from '../people/WorkspacePersonResolver.js';

export function createPrivatePeopleRecallRead(
  store: ReturnType<typeof createPrivatePeopleStore>,
  owner: string,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
): Pick<MemoryPeopleLegacyReadPort, 'get' | 'members'> {
  const access = store.forOwner(owner, source.assertCurrent.bind(source));
  const requireOwner = async () => {
    const caller = await source.caller();
    if (caller.userId !== owner || caller.viewer.type !== 'user' || !caller.privateOwnerAccess)
      throw new Error('Person recall owner access denied');
    await source.assertCurrent();
  };
  return {
    async get(key) {
      await requireOwner();
      return access.get(key);
    },
    async members(key) {
      await requireOwner();
      return access.ordered(key).map(({ member }) => member);
    },
  };
}

export function projectProposalStatus(candidate: StoredPersonMemoryCandidate) {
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

type PeopleReadStorage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
type PeopleReadSource = Pick<MemoryHostPorts['memorySource'], 'assertCurrent'> &
  Partial<Pick<MemoryHostPorts['memorySource'], 'caller' | 'canReadThread'>>;
type PeopleOwnerReadOperation = 'people.owner.get' | 'people.owner.list' | 'people.owner.usage' | 'people.owner.source';
type RecallRequest = Extract<PeopleDispatchInput, { operation: 'people.recall' | 'people.drill' }>;
type PrivatePeopleStore = Pick<ReturnType<typeof createPrivatePeopleStore>, 'forOwner'>;

export function createPrivatePeopleRead(access: ReturnType<PrivatePeopleStore['forOwner']>) {
  return new LegacyPersonRead({
    async get(input) { return access.get(input); },
    async members(input) {
      const key = input.family === 'alias' ? { ...input, id: normalizePrivateAlias(input.id) } : input;
      return access.ordered(key).map(({ member }) => member);
    },
    listPersonRecords: access.listPersonRecords,
  });
}

function createRecallReader(
  storage: PeopleReadStorage,
  source: Pick<PeopleReadSource, 'assertCurrent'>,
  store: LegacyPersonRead,
) {
  const reader = new PersonMemoryRecallService(store, createWorkspacePersonResolver(new EntityRegistryStore(storage.db)));
  const read = (request: RecallRequest, principal: PeopleCallbackAuthority,
    digestFor: (items: readonly PeopleReadObservation[]) => string | null | Promise<string | null>) => storage.runWrite(async () => {
      await source.assertCurrent();
      const { readRequestId } = request.input;
      let observed = false;
      let usageRecorded = false;
      const observe = async (items: readonly PeopleReadObservation[]) => {
        observed = true;
        await source.assertCurrent();
        if (!readRequestId) return;
        const digest = await digestFor(items);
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
        const result = request.operation === 'people.recall'
          ? await reader.recallByAlias(principal.userId, request.input.alias)
          : await reader.drill({ ...request.input, ownerUserId: principal.userId, turnId: memoryReadConsumerScope(principal) },
            (read) => observe([{ family: 'person_entity', anchor: `person-memory:${request.input.personId}`,
              sourceRevision: read.sourceRevision, memoryRevision: read.personRevision }]));
        if (!observed) await observe(result.status === 'resolved' ? [{
          family: 'person_entity', anchor: `person-memory:${result.card.personId}`,
          sourceRevision: personMemoryCardRevision(result.card), memoryRevision: result.personRevision,
        }] : []);
        return { ...result, ...(readRequestId ? { readRequestId } : {}), usageRecorded };
      } catch (error) {
        if (error instanceof MemoryDirectReadConflict)
          return { status: 409 as const, error: 'memory_read_request_changed' as const, readRequestId };
        throw error;
      }
    });
  return { read, clearPerson: reader.clearPerson.bind(reader) };
}

export async function createPeopleCallbackReads(
  storage: PeopleReadStorage,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>,
  store: PrivatePeopleStore,
) {
  await storage.runWrite(() => storage.db.exec(DIRECT_MEMORY_READ_SCHEMA));
  const byOwner = new Map<string, ReturnType<typeof createRecallReader>>();
  const dispatch = async (value: unknown, actor?: Pick<PluginActionContext, 'producerKind'>) => {
    const request = peopleCallbackReadDispatchSchema.parse(value);
    const { principal, requestSemantics } = request.acknowledgement;
    const caller = await source.caller();
    const matchedProducer = principal.kind === 'invocation'
      ? actor?.producerKind === 'invocation' &&
        principal.threadId === caller.threadId && principal.invocationId === caller.invocationId
      : actor?.producerKind === 'agent-key' && principal.agentKeyId === caller.invocationId;
    if (caller.viewer.type !== 'cat' || caller.userId !== principal.userId ||
      caller.viewer.catId !== principal.catId || !matchedProducer) throw new Error('People callback read access denied');

    await source.assertCurrent();
    let read = byOwner.get(caller.userId);
    if (!read) {
      const access = store.forOwner(caller.userId, source.assertCurrent.bind(source));
      read = createRecallReader(storage, source, createPrivatePeopleRead(access));
      byOwner.set(caller.userId, read);
    }
    return read.read(request, principal, (items) => memoryReadRequestDigest(principal, requestSemantics, items));
  };
  return Object.assign(dispatch, {
    clearPerson(owner: string, personId: string) { byOwner.get(owner)?.clearPerson(owner, personId); },
  });
}

export async function createPeopleOwnerReads(
  storage: PeopleReadStorage,
  source: PeopleReadSource,
  store: ConstructorParameters<typeof PersonMemoryOwnerReadService>[0],
  configuredOwner: string | undefined,
  sourceReaders?: PersonMemoryOwnerSourceReaderDeps,
) {
  await storage.runWrite(() => storage.db.exec(DIRECT_MEMORY_READ_SCHEMA));
  const sourceReader = sourceReaders && new PersonMemoryOwnerSourceReader(sourceReaders);
  const ownerReader = new PersonMemoryOwnerReadService(store, sourceReader);
  return async (operation: PeopleOwnerReadOperation, value: unknown) => {
    const caller = await source.caller?.();
    if (!caller || caller.viewer.type !== 'user' || !caller.privateOwnerAccess || caller.userId !== configuredOwner) {
      return operation === 'people.owner.list'
        ? { readStatus: 'unavailable' as const, entries: [] as [], error: 'Owner required' as const }
        : { error: 'Owner required' as const };
    }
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
    const usage = readMemoryUsage(storage.db, { owner, family: 'person_entity', anchor: `person-memory:${personId}`, revision,
      cueRevision: personDeliveryRevision(loaded) });
    const canReadThread = source.canReadThread?.bind(source);
    if (canReadThread) {
      usage.recent = await Promise.all(usage.recent.map(async (row) =>
        row.threadId && !(await canReadThread(row.threadId)) ? { ...row, threadId: null } : row,
      ));
      await source.assertCurrent();
    }
    return usage;
  };
}

export async function createPeopleReads(
  storage: PeopleReadStorage,
  source: PeopleReadSource,
  port: MemoryPeopleLegacyReadPort,
  configuredOwner?: string,
) {
  const store = new LegacyPersonRead(port);
  const { read } = createRecallReader(storage, source, store);
  const readOwnerMessage = port.readOwnerMessage?.bind(port);
  const ownerRead = await createPeopleOwnerReads(storage, source, store, configuredOwner, readOwnerMessage ? {
    readOwnerMessage: async (input) => memoryPeopleOwnerMessageResultSchema.parse(await readOwnerMessage(input)),
    readOwnerArtifact: port.readOwnerArtifact?.bind(port),
  } : undefined);
  return async (operation: 'people.recall' | 'people.drill' | 'people.proposal.status' | PeopleOwnerReadOperation, value: unknown) => {
    if (operation === 'people.owner.get' || operation === 'people.owner.list' || operation === 'people.owner.usage' || operation === 'people.owner.source') {
      return ownerRead(operation, value);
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

    const request = operation === 'people.recall'
      ? { operation, input: peopleRecallInputSchema.parse(value) }
      : { operation: 'people.drill' as const, input: peopleDrillInputSchema.parse(value) };
    return read(request, principal, port.readRequestDigest.bind(port));
  };
}
