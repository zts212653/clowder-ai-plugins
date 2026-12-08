import {
  interactionEventSchema,
  type MemoryPeopleLegacyReadPort,
  personClaimVersionSchema,
  personIdentitySchema,
  personRelationshipSchema,
  type PersonIdentity,
} from '@clowder-ai/plugin-memory-contract/people';
import type { z } from 'zod';
import type { PersonAliasResolution, PersonMemoryRecallStore } from './PersonMemoryRecallService.js';

export class LegacyPersonRead implements PersonMemoryRecallStore {
  constructor(private readonly port: Pick<MemoryPeopleLegacyReadPort, 'get' | 'members'>) {}

  private async record<T>(request: Parameters<MemoryPeopleLegacyReadPort['get']>[0], schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
    const raw = await this.port.get(request);
    return raw ? schema.parse(JSON.parse(raw)) : null;
  }

  getCandidate(candidateId: string) {
    return this.port.get({ family: 'candidate', id: candidateId });
  }

  async getPerson(owner: string, personId: string) {
    const person = await this.record({ family: 'person', id: personId }, personIdentitySchema);
    return person?.ownerUserId === owner && person.personId === personId ? person : null;
  }

  async resolveActivePersonByAlias(owner: string, alias: string): Promise<PersonAliasResolution> {
    const ids = await this.port.members({ family: 'alias', id: alias });
    const people = (await Promise.all(ids.slice(0, 4).map((id) => this.getPerson(owner, id))))
      .filter((person): person is PersonIdentity => person?.status === 'active');
    if (!people.length) return { status: 'not_available' };
    if (people.length === 1) return { status: 'resolved', person: people[0]! };
    return { status: 'ambiguous', people: people.slice(0, 3) };
  }

  async resolveActivePersonByWorkspaceEntityRef(owner: string, entityRef: string): Promise<PersonAliasResolution> {
    const personId = await this.port.get({ family: 'workspaceEntityPerson', id: entityRef });
    if (!personId) return { status: 'not_available' };
    const person = await this.getPerson(owner, personId);
    return person?.status === 'active' && person.workspaceEntityLink?.state === 'linked' &&
      person.workspaceEntityLink.entityRef === entityRef
      ? { status: 'resolved', person } : { status: 'not_available' };
  }

  async listClaims(owner: string, personId: string) {
    return (await this.records('personClaims', personId, 'claim', personClaimVersionSchema))
      .filter((entry) => entry.ownerUserId === owner && entry.personId === personId);
  }

  async listRelationships(owner: string, personId: string) {
    return (await this.records('personRelationships', personId, 'relationship', personRelationshipSchema))
      .filter((entry) => entry.ownerUserId === owner && entry.personId === personId);
  }

  async listInteractionEvents(owner: string, personId: string) {
    return (await this.records('personEvents', personId, 'event', interactionEventSchema))
      .filter((entry) => entry.ownerUserId === owner);
  }

  private async records<T>(list: 'personClaims' | 'personRelationships' | 'personEvents', personId: string,
    family: 'claim' | 'relationship' | 'event', schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
    const ids = await this.port.members({ family: list, id: personId });
    const records: T[] = [];
    for (const id of ids) {
      const row = await this.record({ family, id }, schema);
      if (row) records.push(row);
    }
    return records;
  }
}
