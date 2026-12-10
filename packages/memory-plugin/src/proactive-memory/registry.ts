import { personMemorySuppressionTokenSchema } from '@clowder-ai/plugin-memory-contract/people';
import { entityProposalRecordSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import type Database from 'better-sqlite3';
import type { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { createPrivatePeopleStore } from '../people/people-private-store.js';
import { normalizeCandidatePhrase } from '../people/people-registered-target.js';
import { candidateSubjectRefs } from '../people/person-memory-candidate-subject.js';
import { parseStoredCandidate } from '../people/person-memory-decision-types.js';
import { normalizePrivateAlias } from '../people/person-memory-keys.js';
import { parsePerson } from '../people/person-memory-records.js';
import type { EligibleRecurrenceKind } from './candidate.js';

export function createProactiveRegistry(
  db: Database.Database,
  store: ReturnType<typeof createPrivatePeopleStore>,
  registry: Pick<EntityRegistryStore, 'resolveExactAlias'>,
) {
  const proposalRows = db.prepare<[string], string>(`
    SELECT proposal_json FROM memory_entity_proposals
    WHERE owner_user_id=? AND json_extract(proposal_json,'$.status') IN ('pending','rejected')
  `).pluck();

  return (owner: string, assertCurrent: () => Promise<void>) => {
    const access = store.forOwner(owner, assertCurrent);
    let entityProposalAliases: Set<string> | undefined;
    let pendingPersonAliases: Set<string> | undefined;
    return (phrase: string): EligibleRecurrenceKind | null => {
      const entities = registry.resolveExactAlias(phrase, owner);
      const people = entities.filter((item) => item.type === 'person');
      if (people.length === 1) return 'registered_entity';
      if (entities.length) return null;

      const alias = normalizePrivateAlias(phrase);
      if (!alias) return null;
      const active = access.ordered({ family: 'alias', id: alias }).flatMap(({ member }) => {
        const person = parsePerson(access.get({ family: 'person', id: member }));
        return person?.ownerUserId === owner && person.personId === member && person.status === 'active' ? [person] : [];
      });
      if (active.length === 1) return 'registered_person';
      if (active.length > 1) return null;

      entityProposalAliases ??= new Set(proposalRows.all(owner).flatMap((raw) => {
        const record = entityProposalRecordSchema.parse(JSON.parse(raw));
        return record.ownerUserId === owner &&
          (record.visibilityScope === 'workspace' || record.visibilityScope === 'private:' + owner)
          ? [record.canonicalName, ...record.aliases].map(normalizeCandidatePhrase) : [];
      }));
      if (entityProposalAliases.has(normalizeCandidatePhrase(phrase))) return null;

      pendingPersonAliases ??= new Set(access.ordered({ family: 'pending' }).flatMap(({ member }) => {
        const candidate = parseStoredCandidate(access.get({ family: 'candidate', id: member }));
        if (!candidate || candidate.ownerUserId !== owner || candidate.candidateId !== member ||
            candidate.publication.state !== 'anchored' ||
            !['pending_approval', 'not_now', 'partially_materialized'].includes(candidate.state)) {
          throw new Error('pending candidate index is inconsistent');
        }
        return candidateSubjectRefs(candidate);
      }));
      if (pendingPersonAliases.has(alias)) return null;

      for (const { member: id } of access.ordered({ family: 'suppressionSubject', id: alias })) {
        const raw = access.get({ family: 'suppression', id });
        const token = raw && personMemorySuppressionTokenSchema.safeParse(JSON.parse(raw));
        if (token && token.success && token.data.ownerUserId === owner && token.data.candidateId === id &&
          token.data.subjectRefs.includes(alias)) return null;
        throw new Error('dormant candidate index is inconsistent');
      }
      return 'unregistered';
    };
  };
}
