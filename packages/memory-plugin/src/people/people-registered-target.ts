import { type MemoryPeopleLegacyReadPort, personIdentitySchema } from '@clowder-ai/plugin-memory-contract/people';
import type { EntityRegistryStore } from '../entity/EntityRegistry.js';
import { normalizePrivateAlias } from './person-memory-keys.js';

export const normalizeCandidatePhrase = (phrase: string) => phrase.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

export async function resolveRegisteredPeopleTarget(
  registry: Pick<EntityRegistryStore, 'resolveExactAlias'>,
  read: Pick<MemoryPeopleLegacyReadPort, 'get' | 'members'>,
  userId: string,
  phrase: string,
) {
  try {
    const entities = registry.resolveExactAlias(phrase, userId);
    const people = entities.filter((entity) => entity.type === 'person');
    if (people.length > 1) return { kind: 'blocked' as const };
    if (people[0]) return { kind: 'registered_entity' as const, ref: people[0].entityId };
    if (entities.length > 0) return { kind: 'blocked' as const };
    const aliases = await read.members({ family: 'alias', id: normalizePrivateAlias(phrase) });
    const candidates = await Promise.all(aliases.slice(0, 4).map((id) => read.get({ family: 'person', id })));
    const active = candidates.flatMap((raw) => {
      if (!raw) return [];
      const person = personIdentitySchema.parse(JSON.parse(raw));
      return person.ownerUserId === userId && person.status === 'active' ? [person] : [];
    });
    if (active.length > 1) return { kind: 'blocked' as const };
    if (active[0]) return { kind: 'registered_person' as const, ref: active[0].personId };
    return { kind: 'absent' as const };
  } catch {
    return { kind: 'blocked' as const };
  }
}
