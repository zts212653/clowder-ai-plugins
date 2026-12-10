import { createHash } from 'node:crypto';
import {
  type BrowserOwnerActionCommand,
  type InteractionEvent,
  type MemoryPeopleBrowserOwnerActionStore,
  type MemoryPeopleLegacyReadPort,
  type OwnerMemoryActionEvidence,
  type PeopleBrowserOwnerActionCommit,
  type PeopleBrowserOwnerActionReceipt,
  type PeopleBrowserOwnerActionTarget,
  type PeopleRedactionScope,
  type PersonClaimVersion,
  interactionEventIdSchema,
  interactionEventSchema,
  memoryPeopleOwnerMessageResultSchema,
  ownerMemoryActionEvidenceSchema,
  peopleBrowserOwnerActionCommitResultSchema,
  peopleBrowserOwnerActionEvidenceResultSchema,
  peopleBrowserOwnerActionReceiptSchema,
  peopleBrowserOwnerActionReplayResultSchema,
  peopleBrowserOwnerActionScopeSchema,
  peopleBrowserOwnerActionTargetSchema,
  peopleOwnerActionInputSchema,
  personClaimIdSchema,
  personClaimVersionSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import { PersonMemoryOwnerSourceReader } from '../people/PersonMemoryOwnerSourceReader.js';
import {
  ownerMemoryDigest,
  personClaimOwnerRevision,
  personInteractionOwnerRevision,
} from '../people/person-memory-owner-revision.js';
import { storedOwnerActionTime } from '../people/person-memory-owner-source-provenance.js';
import { parseClaim, parseEvent, parsePerson, parseRelationship, parseStoredCandidate } from '../people/person-memory-records.js';
import { type createPrivatePeopleStore, type PrivatePeopleKey } from '../people/people-private-store.js';
import { encodePeopleStorageCoordinate } from '../people/people-private-coordinate.js';
import { applyPrivatePeopleRedaction } from '../people/person-memory-redaction.js';
import type { createPrivateWriteOpportunities } from '../people/private-write-opportunities.js';

const missing = { error: 'not_available' } as const;
const stale = { error: 'stale_revision' } as const;
const unavailable = { error: 'mutation_unavailable' } as const;

type Change = PeopleBrowserOwnerActionCommit['target'];
type Target =
  | { kind: 'claim'; raw: string; record: PersonClaimVersion }
  | { kind: 'event'; raw: string; relationshipRaw: string; record: InteractionEvent };

type OwnerAccess = ReturnType<ReturnType<typeof createPrivatePeopleStore>['forOwner']>;

function currentClaimKey(access: OwnerAccess, claim: PersonClaimVersion, payload = claim.payload): PrivatePeopleKey {
  let part;
  if (payload.kind === 'reported_fact') {
    part = payload.predicate;
  } else {
    let ancestor = claim;
    const visited = new Set<string>();
    while (ancestor.materializedBy.kind !== 'card_approval' && ancestor.supersedesClaimId) {
      if (visited.has(ancestor.claimId) || visited.size >= 200) throw new Error('Invalid person claim ancestry');
      visited.add(ancestor.claimId);
      const previous = parseClaim(access.get({ family: 'claim', id: ancestor.supersedesClaimId }));
      if (!previous || previous.personId !== claim.personId || previous.ownerUserId !== claim.ownerUserId)
        throw new Error('Invalid person claim ancestry');
      ancestor = previous;
    }
    part = `assessment:${ancestor.materializedBy.kind === 'card_approval' ? ancestor.materializedBy.draftId : ancestor.claimId}`;
  }
  return { family: 'currentClaim', id: claim.personId, part };
}

export function createPrivatePeopleRedaction(
  store: ReturnType<typeof createPrivatePeopleStore>,
  opportunities: Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'invalidateForOwnerEdit'>,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>,
  owner: string,
) {
  return async (command: Extract<PeopleRedactionScope, { operation: 'people.owner.action' }>['input']) => {
    const caller = await source.caller();
    if (caller.viewer.type !== 'user' || !caller.privateOwnerAccess || caller.userId !== owner) return missing;
    const result = await applyPrivatePeopleRedaction(store, opportunities, owner, command, source.assertCurrent.bind(source));
    return 'item' in result ? { action: command.action, ...result } : { error: result.outcome };
  };
}

function selectTarget(command: BrowserOwnerActionCommand, ownerUserId: string, target: PeopleBrowserOwnerActionTarget) {
  if (command.action === 'amend_event') {
    if (target?.kind !== 'event') return missing;
    const event = parseEvent(target.raw);
    if (!event || event.ownerUserId !== ownerUserId || event.eventId !== command.eventId) return missing;
    if (personInteractionOwnerRevision(event) !== command.expectedRevision) return stale;
    if (event.status !== 'active') return missing;
    const relationship = parseRelationship(target.relationshipRaw);
    if (
      !relationship ||
      relationship.ownerUserId !== ownerUserId ||
      relationship.personId !== command.personId ||
      relationship.relationshipId !== event.relationshipId
    )
      return missing;
    return { ...target, record: event } satisfies Target;
  }
  if (target?.kind !== 'claim') return missing;
  const claim = parseClaim(target.raw);
  if (
    !claim ||
    claim.ownerUserId !== ownerUserId ||
    claim.personId !== command.personId ||
    claim.claimId !== command.claimId
  )
    return missing;
  if (personClaimOwnerRevision(claim) !== command.expectedRevision) return stale;
  if (claim.status !== 'current' && (command.action !== 'correct_claim' || claim.status !== 'retired')) return missing;
  return { ...target, record: claim } satisfies Target;
}

function changeFor(
  command: BrowserOwnerActionCommand,
  ownerUserId: string,
  target: Target,
  evidence: OwnerMemoryActionEvidence,
): Change {
  const hash = createHash('sha256')
    .update(ownerUserId)
    .update('\0')
    .update(command.personId)
    .update('\0')
    .update(command.action)
    .update('\0')
    .update(command.requestId)
    .digest('hex')
    .slice(0, 40);
  const recordedAt = evidence.issuedAt;
  const materializedBy = evidence;
  if (command.action === 'amend_event' && target.kind === 'event') {
    const event = target.record;
    return {
      kind: target.kind,
      expectedRaw: target.raw,
      expectedRelationshipRaw: target.relationshipRaw,
      superseded: { ...event, status: 'superseded' },
      successor: interactionEventSchema.parse({
        eventId: interactionEventIdSchema.parse('person_event_owner_action_' + hash),
        relationshipId: event.relationshipId,
        ownerUserId,
        ...command.payload,
        recordedAt,
        sourceRefs: [],
        materializedBy,
        amendsEventId: event.eventId,
        status: 'active',
      }),
    };
  }
  if (target.kind !== 'claim' || command.action === 'amend_event')
    throw new Error('Invalid browser Owner action target');
  const claim = target.record;
  const claimId = personClaimIdSchema.parse('person_claim_owner_action_' + hash);
  const { typedProvenance: _typedProvenance, validTo: _validTo, ...base } = claim;
  const successor =
    command.action === 'retire_claim'
      ? { ...base, status: 'retired', validTo: recordedAt }
      : { personId: command.personId, ownerUserId, payload: command.payload, status: 'current' };
  return {
    kind: target.kind,
    expectedRaw: target.raw,
    superseded: claim.status === 'current' ? { ...claim, status: 'superseded', validTo: recordedAt } : null,
    successor: personClaimVersionSchema.parse({
      ...successor,
      claimId,
      recordedAt,
      sourceRefs: [],
      materializedBy,
      supersedesClaimId: claim.claimId,
    }),
  };
}

type BrowserAuthorization = Pick<OwnerMemoryActionEvidence, 'sessionBindingDigest' | 'csrfVerificationDigest'>;

export function createPrivatePeopleBrowserAction(
  store: ReturnType<typeof createPrivatePeopleStore>,
  opportunities: Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'invalidateForOwnerEdit'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  owner: string,
  readSource: PersonMemoryOwnerSourceReader,
) {
  const redact = createPrivatePeopleRedaction(store, opportunities, source, owner);
  return async (input: unknown, authorization?: BrowserAuthorization) => {
    const command = peopleOwnerActionInputSchema.parse(input);
    if (command.action === 'redact_item') return redact(command);
    if (command.action === 'hard_forget_person' || !authorization) return unavailable;
    const caller = await source.caller();
    if (caller.viewer.type !== 'user' || !caller.privateOwnerAccess || caller.userId !== owner) return missing;
    await source.assertCurrent();
    const access = store.forOwner(owner, source.assertCurrent.bind(source));
    const { personId, requestId } = command;
    const receiptKey = { family: 'ownerActionReceipt', id: requestId } as const;
    const requestDigest = ownerMemoryDigest('f276-owner-action-request-v1', { ownerUserId: owner, command });
    const replay = () => {
      const raw = access.get(receiptKey);
      if (!raw) return access.get({ family: 'forgetReceipt', id: requestId }) ? { error: 'idempotency_conflict' } : undefined;
      const receipt = peopleBrowserOwnerActionReceiptSchema.parse(JSON.parse(raw));
      return receipt.requestDigest === requestDigest && receipt.action === command.action
        ? { action: command.action, outcome: 'replayed' as const, itemId: receipt.itemId, revision: receipt.revision }
        : { error: 'idempotency_conflict' };
    };
    const prior = replay();
    if (prior) return prior;
    const personKey = { family: 'person', id: personId } as const;
    const personRaw = access.get(personKey);
    const person = parsePerson(personRaw);
    if (person?.ownerUserId !== owner || person.personId !== personId) return missing;
    const itemId = command.action === 'amend_event' ? command.eventId : command.claimId;
    let snapshot: PeopleBrowserOwnerActionTarget;
    if (command.action === 'amend_event') {
      const raw = access.get({ family: 'event', id: itemId });
      const event = parseEvent(raw);
      const relationshipRaw = event && access.get({ family: 'relationship', id: event.relationshipId });
      snapshot = raw && relationshipRaw ? { kind: 'event', raw, relationshipRaw } : null;
    } else {
      const raw = access.get({ family: 'claim', id: itemId });
      snapshot = raw ? { kind: 'claim', raw } : null;
    }
    const target = selectTarget(command, owner, snapshot);
    if ('error' in target) return target;
    const indexes = { family: target.kind === 'claim' ? 'personClaims' : 'personEvents', id: personId } as const;
    if (!access.ordered(indexes).some(({ member }) => member === itemId)) return missing;
    const live = (await readSource.read(owner, target.record)).status === 'ready';
    if (!live && command.action !== 'retire_claim') return { error: 'source_unavailable' };
    const issuedAt = Date.now();
    const unsigned = {
      kind: 'owner_memory_action' as const, action: command.action, ownerUserId: owner, requestId, requestDigest, issuedAt,
      actionId: `owner_action_${ownerMemoryDigest('f276-owner-action-id-v1', { owner, requestId, requestDigest, issuedAt }).slice(7, 47)}`,
      sessionBindingDigest: authorization.sessionBindingDigest,
      csrfVerificationDigest: authorization.csrfVerificationDigest,
      target: { personId, itemKind: target.kind, itemId, expectedRevision: command.expectedRevision },
      statementDigest: ownerMemoryDigest('f276-owner-action-statement-v1', command.action === 'retire_claim' ? { intent: command.action } : command.payload),
      sourceState: live ? 'live' as const : 'unavailable_erasure_only' as const,
    };
    const evidence = ownerMemoryActionEvidenceSchema.parse({
      ...unsigned, evidenceDigest: ownerMemoryDigest('f276-owner-action-evidence-v1', unsigned),
    });
    const change = changeFor(command, owner, target, evidence);
    return access.transaction(() => {
      const committed = replay();
      if (committed) return committed;
      if (access.get({ family: 'forgetFence', id: personId }) || !access.get(personKey)) return missing;
      const itemKey = { family: change.kind, id: itemId } as const;
      if (access.get(personKey) !== personRaw || access.get(itemKey) !== change.expectedRaw ||
        !access.ordered(indexes).some(({ member }) => member === itemId)) return stale;

      const item = change.successor;
      const revisedId = 'claimId' in item ? item.claimId : item.eventId;
      const successorKey = { family: change.kind, id: revisedId } as const;
      if (access.get(successorKey)) return stale;
      const generationKey = { family: 'ownerActionGeneration', id: personId } as const;
      const generation = Number(access.get(generationKey) ?? '0');
      if (!Number.isSafeInteger(generation) || generation < 0 || generation === Number.MAX_SAFE_INTEGER)
        return unavailable;
      const artifacts: PrivatePeopleKey[] = [itemKey, successorKey, indexes, generationKey, receiptKey];

      if (change.kind === 'claim') {
        const claim = parseClaim(change.expectedRaw)!;
        const oldKey = currentClaimKey(access, claim);
        const oldPointer = access.get(oldKey);
        if (claim.status === 'current' ? oldPointer !== itemId : oldPointer === itemId) return stale;
        if (change.successor.status === 'current') {
          const newKey = currentClaimKey(access, claim, change.successor.payload);
          const newPointer = access.get(newKey);
          if (newPointer && (claim.status === 'retired' || newPointer !== itemId)) return stale;
          if (oldPointer === itemId) access.removeValue(oldKey);
          access.writeValue(newKey, revisedId);
          artifacts.push(newKey);
        } else {
          access.removeValue(oldKey);
        }
        artifacts.push(oldKey);
      } else {
        const relationship = { family: 'relationship', id: change.successor.relationshipId } as const;
        const pointer = { family: 'eventSuccessor', id: itemId } as const;
        const indexed = { family: 'relationshipEvents', id: relationship.id } as const;
        if (access.get(relationship) !== change.expectedRelationshipRaw || access.get(pointer) ||
          access.ordered(indexes).some(({ member }) =>
            parseEvent(access.get({ family: 'event', id: member }))?.amendsEventId === itemId))
          return stale;
        access.writeValue(pointer, revisedId);
        access.addMember(indexed, revisedId, issuedAt);
        artifacts.push(pointer, indexed);
      }

      const candidates = new Set([
        ...access.ordered({ family: 'personCandidates', id: personId }),
        ...access.ordered({ family: 'targetCandidates', id: personId }),
      ].map(({ member }) => member));
      const deferred = [
        ...store.deferred.listBound(owner, 'registered_person', personId),
        ...(person.workspaceEntityLink?.state === 'linked'
          ? store.deferred.listBound(owner, 'registered_entity', person.workspaceEntityLink.entityRef) : []),
      ];
      const lineages = new Set(deferred.flatMap(({ writeOpportunityLineage }) =>
        writeOpportunityLineage ? [writeOpportunityLineage.dedupeLineage] : []));
      for (const id of candidates) {
        const row = parseStoredCandidate(access.get({ family: 'candidate', id }));
        if (!row || row.ownerUserId !== owner || row.candidateId !== id) throw new Error('Invalid person candidate index');
        if (row.writeOpportunityLineage) lineages.add(row.writeOpportunityLineage.dedupeLineage);
      }
      for (const lineage of lineages) {
        opportunities.invalidateForOwnerEdit(owner, lineage, command.action === 'retire_claim' ? 'source_forgotten' : 'source_corrected', issuedAt);
      }
      if (change.superseded) access.writeValue(itemKey, JSON.stringify(change.superseded));
      access.writeValue(successorKey, JSON.stringify(item));
      access.addMember(indexes, revisedId, issuedAt);
      access.writeValue(generationKey, String(generation + 1));
      const revision = 'claimId' in item ? personClaimOwnerRevision(item) : personInteractionOwnerRevision(item);
      const receipt: PeopleBrowserOwnerActionReceipt = {
        v: 1, ownerUserId: owner, requestId, requestDigest, action: command.action,
        itemId: revisedId, revision, completedAt: issuedAt,
      };
      access.writeValue(receiptKey, JSON.stringify(receipt));
      for (const artifact of artifacts) {
        access.addMember({ family: 'personArtifacts', id: personId }, encodePeopleStorageCoordinate(artifact), null);
      }
      return { action: command.action, outcome: 'applied' as const, itemId: revisedId, revision };
    });
  };
}

function projectReceipt(
  receipt: PeopleBrowserOwnerActionReceipt,
  outcome: 'applied' | 'replayed',
  command: BrowserOwnerActionCommand,
  ownerUserId: string,
  requestDigest: string,
) {
  if (
    receipt.ownerUserId !== ownerUserId ||
    receipt.requestId !== command.requestId ||
    receipt.requestDigest !== requestDigest ||
    receipt.action !== command.action
  )
    return unavailable;
  return { action: receipt.action, outcome, itemId: receipt.itemId, revision: receipt.revision };
}

export function createPeopleBrowserOwnerAction(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryPeopleBrowserOwnerActionStore,
  configuredOwner: string | undefined,
  readPort?: Pick<MemoryPeopleLegacyReadPort, 'readOwnerMessage' | 'readOwnerArtifact'>,
) {
  const readSource = new PersonMemoryOwnerSourceReader({
    async readOwnerMessage(input) {
      return readPort?.readOwnerMessage
        ? memoryPeopleOwnerMessageResultSchema.parse(await readPort.readOwnerMessage(input))
        : { status: 'unavailable', reason: 'thread_unavailable' };
    },
    readOwnerArtifact: readPort?.readOwnerArtifact?.bind(readPort),
  });

  return async (input: unknown) => {
    const scope = peopleBrowserOwnerActionScopeSchema.parse(input);
    const command = scope.input;
    const { userId: ownerUserId, viewer, privateOwnerAccess } = await host.caller();
    if (viewer.type !== 'user' || !privateOwnerAccess || ownerUserId !== configuredOwner) return missing;
    await host.assertCurrent();

    const requestDigest = ownerMemoryDigest('f276-owner-action-request-v1', { ownerUserId, command });
    const request = { scope, requestDigest };
    const replay = peopleBrowserOwnerActionReplayResultSchema.parse(await native.readBrowserOwnerActionReplay(request));
    await host.assertCurrent();
    if (replay.outcome === 'idempotency_conflict') return { error: replay.outcome } as const;
    if (replay.outcome === 'replayed')
      return projectReceipt(replay.receipt, replay.outcome, command, ownerUserId, requestDigest);

    const snapshot = peopleBrowserOwnerActionTargetSchema.parse(await native.readBrowserOwnerActionTarget(scope));
    await host.assertCurrent();
    const target = selectTarget(command, ownerUserId, snapshot);
    if ('error' in target) return target;
    const source = await readSource.read(ownerUserId, target.record);
    await host.assertCurrent();
    const sourceState = source.status === 'ready' ? 'live' : 'unavailable_erasure_only';
    if (sourceState !== 'live' && command.action !== 'retire_claim') return { error: 'source_unavailable' } as const;

    const evidence = peopleBrowserOwnerActionEvidenceResultSchema.parse(
      await native.issueBrowserOwnerActionEvidence({
        ...request,
        targetRaw: target.raw,
        sourceState,
      }),
    );
    await host.assertCurrent();
    if ('error' in evidence) return evidence;
    const itemId = command.action === 'amend_event' ? command.eventId : command.claimId;
    const statement = command.action === 'retire_claim' ? { intent: command.action } : command.payload;
    if (
      storedOwnerActionTime(ownerUserId, evidence, itemId) === null ||
      evidence.action !== command.action ||
      evidence.requestId !== command.requestId ||
      evidence.requestDigest !== requestDigest ||
      evidence.sourceState !== sourceState ||
      evidence.statementDigest !== ownerMemoryDigest('f276-owner-action-statement-v1', statement) ||
      evidence.target.itemKind !== target.kind ||
      evidence.target.personId !== command.personId ||
      evidence.target.expectedRevision !== command.expectedRevision
    )
      return unavailable;

    const change = changeFor(command, ownerUserId, target, evidence);
    const receipt: PeopleBrowserOwnerActionReceipt = {
      v: 1,
      ownerUserId,
      requestId: command.requestId,
      requestDigest,
      action: command.action,
      itemId: change.kind === 'claim' ? change.successor.claimId : change.successor.eventId,
      revision:
        change.kind === 'claim'
          ? personClaimOwnerRevision(change.successor)
          : personInteractionOwnerRevision(change.successor),
      completedAt: evidence.issuedAt,
    };
    const committed = peopleBrowserOwnerActionCommitResultSchema.parse(
      await native.commitBrowserOwnerAction({
        ...request,
        evidenceDigest: evidence.evidenceDigest,
        target: change,
        receipt,
      }),
    );
    await host.assertCurrent();
    if (!('receipt' in committed)) return { error: committed.outcome } as const;
    return projectReceipt(committed.receipt, committed.outcome, command, ownerUserId, requestDigest);
  };
}
