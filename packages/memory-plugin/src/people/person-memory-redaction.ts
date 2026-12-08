import {
  type MemoryPeopleRedactionStore,
  type PeopleRedactionCommit,
  type PeopleRedactionScope,
  interactionEventIdSchema,
  peopleRedactInputSchema,
  personClaimIdSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import { personClaimOwnerRevision, personInteractionOwnerRevision } from './person-memory-owner-revision.js';
import { parseClaim, parseEvent, parseRelationship } from './person-memory-records.js';

const notAvailable = { outcome: 'not_available' } as const;
const conflict = { outcome: 'conflict' } as const;

async function readRedactionTarget(
  store: Pick<MemoryPeopleRedactionStore, 'readOwnerRedactionValue'>,
  ownerUserId: string,
  { personId, item }: PeopleRedactionScope['input'],
  at: number,
): Promise<{ target: PeopleRedactionCommit['target']; revision: string } | null> {
  if (item.kind === 'claim') {
    const id = personClaimIdSchema.safeParse(item.id);
    if (!id.success) return null;
    const expectedRaw = await store.readOwnerRedactionValue({ family: 'claim', id: id.data });
    const claim = parseClaim(expectedRaw);
    if (!expectedRaw || !claim || claim.claimId !== id.data ||
      claim.ownerUserId !== ownerUserId || claim.personId !== personId) return null;
    const { typedProvenance: _typedProvenance, ...base } = claim;
    const predicate = claim.payload.kind === 'reported_fact' ? claim.payload.predicate : 'assessment:' + claim.claimId;
    return {
      revision: personClaimOwnerRevision(claim),
      target: {
        kind: 'claim',
        expectedRaw,
        predicate,
        redacted: { ...base, payload: { kind: 'redacted' }, status: 'redacted', validTo: at, sourceRefs: [] },
      },
    };
  }
  const id = interactionEventIdSchema.safeParse(item.id);
  if (!id.success) return null;
  const expectedRaw = await store.readOwnerRedactionValue({ family: 'event', id: id.data });
  const event = parseEvent(expectedRaw);
  if (!expectedRaw || !event || event.eventId !== id.data || event.ownerUserId !== ownerUserId) return null;
  const expectedRelationshipRaw = await store.readOwnerRedactionValue({
    family: 'relationship',
    id: event.relationshipId,
  });
  const relationship = parseRelationship(expectedRelationshipRaw);
  if (!expectedRelationshipRaw || !relationship || relationship.relationshipId !== event.relationshipId ||
    relationship.ownerUserId !== ownerUserId || relationship.personId !== personId) return null;
  return {
    revision: personInteractionOwnerRevision(event),
    target: {
      kind: 'event',
      expectedRaw,
      expectedRelationshipRaw,
      redacted: {
        eventId: event.eventId,
        relationshipId: event.relationshipId,
        ownerUserId,
        recordedAt: event.recordedAt,
        eventKind: event.eventKind,
        headline: '[redacted]',
        sourceRefs: [],
        materializedBy: event.materializedBy,
        ...(event.amendsEventId ? { amendsEventId: event.amendsEventId } : {}),
        status: 'redacted',
      },
    },
  };
}

export async function redactPersonMemoryItem(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  store: MemoryPeopleRedactionStore,
  scope: PeopleRedactionScope,
) {
  const caller = await host.caller();
  if (scope.operation === 'people.owner.action' && caller.viewer.type !== 'user') return notAvailable;
  await host.assertCurrent();
  const admission = await store.admitOwnerRedaction(scope);
  if (!admission) return notAvailable;
  const target = await readRedactionTarget(store, caller.userId, scope.input, admission.at);
  if (!target) return notAvailable;

  const { item, requestId } = scope.input;
  const prior = await store.readOwnerRedactionValue({ family: 'redaction', id: requestId });
  await host.assertCurrent();
  if (prior) return prior === JSON.stringify(item) ? { outcome: 'replayed' as const, item } : conflict;
  if (scope.operation === 'people.owner.action' && scope.input.expectedRevision !== target.revision) {
    return { outcome: 'stale_revision' as const };
  }
  const raw = await store.commitOwnerRedaction({ scope, target: target.target });
  await host.assertCurrent();
  if (raw === 'CONFLICT') return conflict;
  if (raw === 'NOT_AVAILABLE') return notAvailable;
  if (raw.startsWith('APPLIED:') || raw.startsWith('REPLAYED:')) {
    const outcome = raw.startsWith('APPLIED:') ? 'applied' : 'replayed';
    const committed = peopleRedactInputSchema.shape.item.parse(JSON.parse(raw.slice(outcome === 'applied' ? 8 : 9)));
    if (committed.kind !== item.kind || committed.id !== item.id) return conflict;
    return { outcome, item: committed } as const;
  }
  throw new Error('Unexpected person memory redaction result');
}
