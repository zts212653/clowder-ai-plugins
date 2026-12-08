import { type EntityRegistryStore, normalizeEntityAlias } from '../entity/EntityRegistry.js';
import type { EntityRecord } from '../entity/registry-types.js';

export type WorkspacePersonResolution =
  | { status: 'resolved'; entityRef: string; canonicalName: string }
  | { status: 'not_found' }
  | { status: 'ambiguous' }
  | { status: 'unavailable' };

export interface WorkspacePersonResolver {
  resolve(alias: string): Promise<WorkspacePersonResolution>;
}

function isActiveWorkspacePerson(record: EntityRecord | null): record is EntityRecord {
  return (
    record !== null &&
    record.type === 'person' &&
    (record.status ?? 'active') === 'active' &&
    (record.visibilityScope ?? 'workspace') === 'workspace'
  );
}

export function createWorkspacePersonResolver(
  registry: Partial<Pick<EntityRegistryStore, 'resolveQuery' | 'get'>>,
): WorkspacePersonResolver {
  return {
    async resolve(alias) {
      const normalizedAlias = normalizeEntityAlias(alias);
      if (!normalizedAlias || !registry.resolveQuery || !registry.get) {
        return { status: 'unavailable' };
      }

      try {
        const matches = registry.resolveQuery(alias);
        if (matches.length === 0) return { status: 'not_found' };

        const exactMatches = matches.filter(
          (candidate) => normalizeEntityAlias(candidate.matchedAlias) === normalizedAlias,
        );
        if (exactMatches.length === 0) return { status: 'unavailable' };

        const records = new Map<string, { status: 'resolved'; entityRef: string; canonicalName: string }>();
        for (const candidate of exactMatches) {
          const record = registry.get(candidate.entityId);
          if (!isActiveWorkspacePerson(record) || record.entityId !== candidate.entityId) {
            return { status: 'unavailable' };
          }
          records.set(record.entityId, {
            status: 'resolved',
            entityRef: record.entityId,
            canonicalName: record.canonicalName,
          });
        }

        if (records.size === 1) return [...records.values()][0];
        return { status: 'ambiguous' };
      } catch {
        return { status: 'unavailable' };
      }
    },
  };
}
