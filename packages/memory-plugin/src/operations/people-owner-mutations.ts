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
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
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
  admission: NonNullable<PeopleOwnerMutationAdmission>,
  existingTruthRef: PersonClaimVersion['claimId'] | InteractionEvent['eventId'],
) {
  return {
    kind: 'anchored_correction' as const,
    sourceMessageRef: admission.sourceMessageRef,
    existingTruthRef,
    authorizedAt: admission.at,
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
    const { payload, ...input } = request.input;
    const scope = { operation: request.operation, ...input } as const;
    const admission = await storage.admitOwnerMutation(scope);
    if (!admission) return missing;
    const { at, sourceMessageRef } = admission;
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

    const successor: InteractionEvent = {
      eventId: amendmentEventId(input.personId, input.requestId),
      relationshipId: original.relationshipId,
      ownerUserId,
      ...payload,
      recordedAt: at,
      sourceRefs: [sourceMessageRef],
      materializedBy: anchoredCorrection(admission, original.eventId),
      amendsEventId: original.eventId,
      status: 'active',
    };
    await host.assertCurrent();
    const raw = await storage.commitOwnerMutation({
      ...scope,
      expectedEventRaw,
      expectedRelationshipRaw,
      superseded: { ...original, status: 'superseded' },
      successor,
    });
    await host.assertCurrent();
    const result = commitResult(raw, interactionEventSchema);
    return 'record' in result ? { outcome: result.outcome, event: result.record } : result;
  }

  const { personId, requestId, expectedCurrentClaimId, sourceMessageId } = request.input;
  const scope = { operation: request.operation, personId, requestId, expectedCurrentClaimId, sourceMessageId };
  const admission = await storage.admitOwnerMutation(scope);
  if (!admission) return missing;
  const { at, sourceMessageRef } = admission;
  const expected = parseClaim(await storage.readOwnerMutationValue({ family: 'claim', id: expectedCurrentClaimId }));
  if (!expected || expected.ownerUserId !== ownerUserId || expected.personId !== personId ||
    expected.claimId !== expectedCurrentClaimId || expected.status !== 'current') return missing;

  const predicate = expected.payload.kind === 'reported_fact'
    ? expected.payload.predicate
    : 'assessment:' + expected.claimId;
  const correction = request.operation === 'people.claim.correct';
  const successor: PersonClaimVersion = {
    ...(correction ? {} : expected),
    claimId: correction ? correctionClaimId(personId, requestId) : retirementClaimId(personId, requestId),
    personId,
    ownerUserId,
    payload: correction ? request.input.payload : expected.payload,
    status: correction ? 'current' : 'retired',
    recordedAt: at,
    sourceRefs: [sourceMessageRef],
    materializedBy: anchoredCorrection(admission, expected.claimId),
    supersedesClaimId: expected.claimId,
  };
  const superseded: PersonClaimVersion = { ...expected, status: 'superseded', validTo: at };
  await host.assertCurrent();
  // The current-claim pointer compare, append, audit receipt and artifact membership share one Redis transaction.
  const raw = await storage.commitOwnerMutation(
    correction
      ? { ...scope, operation: 'people.claim.correct', predicate, superseded, successor }
      : { ...scope, operation: 'people.claim.retire', predicate, superseded, successor },
  );
  await host.assertCurrent();
  const result = commitResult(raw, personClaimVersionSchema);
  return 'record' in result ? { outcome: result.outcome, claim: result.record } : result;
}
