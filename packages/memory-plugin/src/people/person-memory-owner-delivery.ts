import {
  type InteractionEvent,
  type PersonClaimVersion,
  type PersonIdentity,
  type PersonRelationship,
} from '@clowder-ai/plugin-memory-contract/people';
import { boundedRelationshipCard } from './PersonMemoryRecallService.js';
import { personMemoryCardRevision } from './person-memory-card-revision.js';
export interface OwnerPersonSnapshot {
  person: PersonIdentity;
  claims: PersonClaimVersion[];
  relationships: PersonRelationship[];
  events: InteractionEvent[];
}
export function personDeliveryRevision(snapshot: OwnerPersonSnapshot): string | null {
  const { person, claims, relationships, events } = snapshot;
  const relationship = relationships.at(-1);
  if (person.status !== 'active' || !relationship) return null;
  return personMemoryCardRevision(
    boundedRelationshipCard({
      personId: person.personId,
      displayName: person.displayName,
      relationship,
      claims,
      events,
    }),
  );
}
