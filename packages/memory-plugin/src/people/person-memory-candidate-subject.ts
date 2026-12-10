import type { StoredPersonMemoryCandidate } from './person-memory-decision-types.js';
import { normalizePrivateAlias } from './person-memory-keys.js';

export function candidateSubjectRefs({ personDraft }: StoredPersonMemoryCandidate): string[] {
  if (!personDraft) return [];
  return [...new Set([personDraft.displayName, ...personDraft.privateAliases].map(normalizePrivateAlias).filter(Boolean))];
}
