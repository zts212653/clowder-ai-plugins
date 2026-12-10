import type { createPrivatePeopleStore } from './people-private-store.js';
import { parseStoredCandidate } from './person-memory-records.js';
import type { createPrivateWriteOpportunities } from './private-write-opportunities.js';

export type PrivatePeopleEditOpportunities = Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'invalidateForOwnerEdit'>;

export function invalidatePrivatePeopleCandidateLineages(
  access: ReturnType<ReturnType<typeof createPrivatePeopleStore>['forOwner']>,
  opportunities: PrivatePeopleEditOpportunities,
  owner: string,
  personId: string,
  reason: 'source_forgotten' | 'source_corrected',
  at: number,
) {
  const indexedCandidates = new Set([
    ...access.ordered({ family: 'personCandidates', id: personId }),
    ...access.ordered({ family: 'targetCandidates', id: personId }),
  ].map(({ member }) => member));
  const lineages = new Set<string>();
  for (const { value: raw } of access.valuesForFamily('candidate')) {
    const row = parseStoredCandidate(raw)!;
    if (row.targetPersonId !== personId && row.materializedPersonId !== personId && !indexedCandidates.has(row.candidateId))
      continue;
    if (row.ownerUserId !== owner) throw new Error('F276 candidate index has a foreign owner');
    if (row.writeOpportunityLineage) lineages.add(row.writeOpportunityLineage.dedupeLineage);
  }
  for (const lineage of lineages) opportunities.invalidateForOwnerEdit(owner, lineage, reason, at);
}
