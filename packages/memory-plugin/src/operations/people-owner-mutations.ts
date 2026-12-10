import {
  type InteractionEvent,
  type MemoryPeopleOwnerMutationStore,
  type PeopleOwnerMutationAdmission,
  type PersonClaimVersion,
  interactionEventSchema,
  peopleClaimCorrectInputSchema,
  peopleClaimRetireInputSchema,
  peopleEventAmendInputSchema,
  personClaimVersionSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import { encodePeopleStorageCoordinate } from '../people/people-private-coordinate.js';
import { invalidatePrivatePeopleCandidateLineages, type PrivatePeopleEditOpportunities } from '../people/people-private-mutation-lineage.js';
import type { createPrivatePeopleStore, PrivatePeopleKey } from '../people/people-private-store.js';
import { ownerMemoryDigest } from '../people/person-memory-owner-revision.js';
import {
  amendmentEventId,
  correctionClaimId,
  parseClaim,
  parseEvent,
  parseRelationship,
  retirementClaimId,
} from '../people/person-memory-records.js';

const dispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('people.claim.correct'), input: peopleClaimCorrectInputSchema }).strict(),
  z.object({ operation: z.literal('people.claim.retire'), input: peopleClaimRetireInputSchema }).strict(),
  z.object({ operation: z.literal('people.event.amend'), input: peopleEventAmendInputSchema }).strict(),
]);

const missing = { outcome: 'not_available' } as const;
const conflict = { outcome: 'conflict' } as const;
type CallbackMutation = z.infer<typeof dispatchSchema>;
type EventAmendment = Extract<CallbackMutation, { operation: 'people.event.amend' }>;
type ClaimMutation = Exclude<CallbackMutation, EventAmendment>;
type Admission = NonNullable<PeopleOwnerMutationAdmission>;

function commitResult<T>(raw: string, record: z.ZodType<T, z.ZodTypeDef, unknown>) {
  if (raw === 'NOT_AVAILABLE') return missing;
  if (raw === 'CONFLICT') return conflict;
  if (raw.startsWith('APPLIED:')) {
    return { outcome: 'applied' as const, record: record.parse(JSON.parse(raw.slice(8))) };
  }
  if (raw.startsWith('REPLAYED:')) {
    return { outcome: 'replayed' as const, record: record.parse(JSON.parse(raw.slice(9))) };
  }
  throw new Error('Unexpected person memory mutation result');
}

function anchoredCorrection(
  admission: Admission,
  existingTruthRef: PersonClaimVersion['claimId'] | InteractionEvent['eventId'],
) {
  return {
    kind: 'anchored_correction' as const,
    sourceMessageRef: admission.sourceMessageRef,
    existingTruthRef,
    authorizedAt: admission.at,
  };
}

function claimChanges(request: ClaimMutation, expected: PersonClaimVersion, admission: Admission) {
  const { personId, requestId } = request.input;
  const { at, sourceMessageRef } = admission;
  const correction = request.operation === 'people.claim.correct';
  const successor: PersonClaimVersion = {
    ...(correction ? {} : expected),
    claimId: correction ? correctionClaimId(personId, requestId) : retirementClaimId(personId, requestId),
    personId,
    ownerUserId: expected.ownerUserId,
    payload: correction ? request.input.payload : expected.payload,
    status: correction ? 'current' : 'retired',
    recordedAt: at,
    sourceRefs: [sourceMessageRef],
    materializedBy: anchoredCorrection(admission, expected.claimId),
    supersedesClaimId: expected.claimId,
  };
  const superseded: PersonClaimVersion = { ...expected, status: 'superseded', validTo: at };
  const predicate = expected.payload.kind === 'reported_fact' ? expected.payload.predicate : 'assessment:' + expected.claimId;
  return { predicate, superseded, successor };
}

function eventChanges(request: EventAmendment, original: InteractionEvent, admission: Admission) {
  const { personId, payload, requestId } = request.input;
  const { at, sourceMessageRef } = admission;
  const successor: InteractionEvent = {
    eventId: amendmentEventId(personId, requestId),
    relationshipId: original.relationshipId,
    ownerUserId: original.ownerUserId,
    ...payload,
    recordedAt: at,
    sourceRefs: [sourceMessageRef],
    materializedBy: anchoredCorrection(admission, original.eventId),
    amendsEventId: original.eventId,
    status: 'active',
  };
  return { superseded: { ...original, status: 'superseded' as const }, successor };
}

export function createPrivatePeopleCallbackMutations(
  store: ReturnType<typeof createPrivatePeopleStore>,
  opportunities: PrivatePeopleEditOpportunities,
) {
  return async (value: unknown, actor?: PluginActionContext) => {
    const request = dispatchSchema.parse(value);
    if (!actor || actor.producerKind !== 'invocation' || actor.catId === 'user') return missing;
    const { userId: owner, threadId, originTriggerMessageId: messageId } = actor;
    if (!messageId) return { error: 'exact_source_required' };
    const { requestId, personId, sourceMessageId } = request.input;
    if (sourceMessageId && sourceMessageId !== messageId) {
      return { error: 'sourceMessageId must match the authenticated invocation origin' };
    }
    const access = store.forOwner(owner, async () => {
      actor.signal?.throwIfAborted();
      await actor.assertCurrent();
    });
    return access.transaction(() => {
      const amend = request.operation === 'people.event.amend';
      const retire = request.operation === 'people.claim.retire';
      const receiptKey = { family: amend ? 'amendment' : 'correction', id: requestId } as const;
      const rawReceipt = access.get(receiptKey);
      if (rawReceipt) {
        const expectedId = amend ? request.input.expectedEventId : request.input.expectedCurrentClaimId;
        const row = amend ? parseEvent(rawReceipt)! : parseClaim(rawReceipt)!;
        const proof = row.materializedBy;
        if (row.ownerUserId !== owner || proof.kind !== 'anchored_correction' ||
          proof.existingTruthRef !== expectedId || proof.sourceMessageRef.threadId !== threadId ||
          proof.sourceMessageRef.messageId !== messageId) return conflict;
        if (amend && 'eventId' in row) {
          const { eventKind, headline, importanceOrTopic, uncertaintyNotes, occurredAt, duration } = row;
          if (row.eventId !== amendmentEventId(personId, requestId) ||
            ownerMemoryDigest('f276-callback-payload', { eventKind, headline, importanceOrTopic, uncertaintyNotes, occurredAt, duration }) !==
              ownerMemoryDigest('f276-callback-payload', request.input.payload)) return conflict;
          return { outcome: 'replayed' as const, event: row };
        }
        if (!amend && 'claimId' in row) {
          const expectedClaimId = retire ? retirementClaimId(personId, requestId) : correctionClaimId(personId, requestId);
          if (row.personId !== personId || row.claimId !== expectedClaimId ||
            (request.operation === 'people.claim.correct' &&
              ownerMemoryDigest('f276-callback-payload', row.payload) !== ownerMemoryDigest('f276-callback-payload', request.input.payload)))
            return conflict;
          return { outcome: 'replayed' as const, claim: row };
        }
        return conflict;
      }
      if (access.get({ family: 'forgetFence', id: personId })) return missing;
      const admission = { sourceMessageRef: { kind: 'message', threadId, messageId }, at: Date.now() } as const;
      const artifacts: PrivatePeopleKey[] = [receiptKey];
      let result;
      if (amend) {
        const oldKey = { family: 'event', id: request.input.expectedEventId } as const;
        const original = parseEvent(access.get(oldKey));
        if (!original || original.ownerUserId !== owner || original.eventId !== oldKey.id || original.status !== 'active')
          return missing;
        const relationship = parseRelationship(access.get({ family: 'relationship', id: original.relationshipId }));
        if (!relationship || relationship.ownerUserId !== owner || relationship.personId !== personId ||
          relationship.relationshipId !== original.relationshipId) return missing;
        const pointer = { family: 'eventSuccessor', id: original.eventId } as const;
        if (access.get(pointer)) return missing;
        const events = { family: 'personEvents', id: personId } as const;
        const indexed = access.ordered(events).map(({ member }) => parseEvent(access.get({ family: 'event', id: member })));
        if (indexed.some((item) => !item || item.ownerUserId !== owner)) throw new Error('F276 interaction event index is malformed');
        if (indexed.some((item) => item?.amendsEventId === original.eventId)) return missing;
        const { superseded, successor } = eventChanges(request, original, admission);
        const event = interactionEventSchema.parse(successor);
        const nextKey = { family: 'event', id: event.eventId } as const;
        if (access.get(nextKey)) return conflict;
        const relationshipEvents = { family: 'relationshipEvents', id: original.relationshipId } as const;
        access.writeValue(oldKey, JSON.stringify(superseded));
        access.writeValue(nextKey, JSON.stringify(event));
        access.writeValue(pointer, event.eventId);
        access.addMember(events, event.eventId, admission.at);
        access.addMember(relationshipEvents, event.eventId, admission.at);
        artifacts.push(oldKey, nextKey, pointer, events, relationshipEvents);
        result = { outcome: 'applied' as const, event };
      } else {
        const oldKey = { family: 'claim', id: request.input.expectedCurrentClaimId } as const;
        const current = parseClaim(access.get(oldKey));
        if (!current || current.ownerUserId !== owner || current.personId !== personId ||
          current.claimId !== oldKey.id || current.status !== 'current') return missing;
        const { predicate, superseded, successor } = claimChanges(request, current, admission);
        const pointer = { family: 'currentClaim', id: personId, part: predicate } as const;
        const previous = access.get(pointer);
        if (previous === null) return missing;
        if (previous !== current.claimId) return conflict;
        const claim = personClaimVersionSchema.parse(successor);
        const nextKey = { family: 'claim', id: claim.claimId } as const;
        if (access.get(nextKey)) return conflict;
        const claims = { family: 'personClaims', id: personId } as const;
        access.writeValue(oldKey, JSON.stringify(superseded));
        access.writeValue(nextKey, JSON.stringify(claim));
        if (retire) access.removeValue(pointer);
        else access.writeValue(pointer, claim.claimId);
        access.addMember(claims, claim.claimId, admission.at);
        artifacts.push(oldKey, nextKey, pointer, claims);
        result = { outcome: 'applied' as const, claim };
      }
      invalidatePrivatePeopleCandidateLineages(access, opportunities, owner, personId,
        retire ? 'source_forgotten' : 'source_corrected', admission.at);
      access.writeValue(receiptKey, JSON.stringify('claim' in result ? result.claim : result.event));
      for (const key of artifacts)
        access.addMember({ family: 'personArtifacts', id: personId }, encodePeopleStorageCoordinate(key), null);
      return result;
    });
  };
}

export async function dispatchPeopleOwnerMutation(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  storage: MemoryPeopleOwnerMutationStore,
  value: unknown,
) {
  const request = dispatchSchema.parse(value);
  const { userId: ownerUserId } = await host.caller();
  await host.assertCurrent();
  if (request.operation === 'people.event.amend') {
    const { payload: _payload, ...input } = request.input;
    const scope = { operation: request.operation, ...input } as const;
    const admission = await storage.admitOwnerMutation(scope);
    if (!admission) return missing;
    const prior = await storage.readOwnerMutationValue({ family: 'amendment', id: input.requestId });
    if (prior) {
      const event = interactionEventSchema.parse(JSON.parse(prior));
      await host.assertCurrent();
      return { outcome: 'replayed' as const, event };
    }

    const expectedEventRaw = await storage.readOwnerMutationValue({ family: 'event', id: input.expectedEventId });
    const original = parseEvent(expectedEventRaw);
    if (!expectedEventRaw || !original || original.ownerUserId !== ownerUserId ||
      original.eventId !== input.expectedEventId || original.status !== 'active') return missing;
    const expectedRelationshipRaw = await storage.readOwnerMutationValue({
      family: 'relationship',
      id: original.relationshipId,
    });
    const relationship = parseRelationship(expectedRelationshipRaw);
    if (!expectedRelationshipRaw || !relationship || relationship.ownerUserId !== ownerUserId ||
      relationship.relationshipId !== original.relationshipId || relationship.personId !== input.personId) return missing;
    if (await storage.readOwnerMutationValue({ family: 'eventSuccessor', id: original.eventId })) return missing;
    const ids = await storage.listOwnerMutationEvents({ personId: input.personId });
    const events = await Promise.all(ids.map(async (id) =>
      parseEvent(await storage.readOwnerMutationValue({ family: 'event', id }))));
    if (events.some((event) => !event || event.ownerUserId !== ownerUserId))
      throw new Error('F276 interaction event index is malformed');
    if (events.some((event) => event?.amendsEventId === original.eventId)) return missing;

    await host.assertCurrent();
    const raw = await storage.commitOwnerMutation({
      ...scope,
      expectedEventRaw,
      expectedRelationshipRaw,
      ...eventChanges(request, original, admission),
    });
    await host.assertCurrent();
    const result = commitResult(raw, interactionEventSchema);
    return 'record' in result ? { outcome: result.outcome, event: result.record } : result;
  }

  const { personId, requestId, expectedCurrentClaimId, sourceMessageId } = request.input;
  const scope = { operation: request.operation, personId, requestId, expectedCurrentClaimId, sourceMessageId };
  const admission = await storage.admitOwnerMutation(scope);
  if (!admission) return missing;
  const expected = parseClaim(await storage.readOwnerMutationValue({ family: 'claim', id: expectedCurrentClaimId }));
  if (!expected || expected.ownerUserId !== ownerUserId || expected.personId !== personId ||
    expected.claimId !== expectedCurrentClaimId || expected.status !== 'current') return missing;

  const correction = request.operation === 'people.claim.correct';
  const changes = claimChanges(request, expected, admission);
  await host.assertCurrent();
  const raw = await storage.commitOwnerMutation(
    correction
      ? { ...scope, operation: 'people.claim.correct', ...changes }
      : { ...scope, operation: 'people.claim.retire', ...changes },
  );
  await host.assertCurrent();
  const result = commitResult(raw, personClaimVersionSchema);
  return 'record' in result ? { outcome: result.outcome, claim: result.record } : result;
}
