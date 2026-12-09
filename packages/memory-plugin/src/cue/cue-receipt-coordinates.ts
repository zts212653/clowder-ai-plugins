import type { CueToolDrillCoordinate as MemoryCueDrillCoordinate } from '@clowder-ai/plugin-memory-contract/cue';
export {
  type CueToolDrillCoordinate as MemoryCueDrillCoordinate,
  cueToolDrillCoordinateSchema as memoryCueDrillCoordinateSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import { memoryCueResolverFamilies as RECALL_RESOLVER_FAMILIES } from '@clowder-ai/plugin-memory-contract/recall';

export const RECALL_OPPORTUNITY_CATALOG_VERSION = 9 as const;

export { RECALL_RESOLVER_FAMILIES };

export type RecallResolverFamily = (typeof RECALL_RESOLVER_FAMILIES)[number];

const MEMORY_CUE_DRILL_FAMILY_BY_RESOLVER = Object.freeze({
  person_entity: 'person_memory' as const,
  operational_precedent: 'evidence' as const,
  taste: 'taste' as const,
  profile: 'profile' as const,
  event: 'event' as const,
  decision: 'evidence' as const,
  project_knowledge: 'evidence' as const,
  cat_owned_seed: 'owned_seed' as const,
  thread_overview: 'thread_overview' as const,
  matter: 'matter' as const,
  message_evidence: 'evidence' as const,
});

export function memoryCueDrillFamilyForResolver(
  resolverFamily: RecallResolverFamily,
): MemoryCueDrillCoordinate['family'] {
  return MEMORY_CUE_DRILL_FAMILY_BY_RESOLVER[resolverFamily];
}
