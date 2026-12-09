import Database from 'better-sqlite3';
import { EntityRegistryStore } from './EntityRegistry.js';
import type { EntityMentionMutation, EntityMentionProjection } from './entity-mention-projection-types.js';

/** Calculate against one WAL read snapshot. Only the private staging DB is written. */
export function projectEntityMentions(
  source: Database.Database,
  stagingPath: string,
  mutation: EntityMentionMutation,
): EntityMentionProjection {
  const stage = new Database(stagingPath);
  try {
    return source.transaction(() => {
      const sourceRevision = (
        source.prepare('SELECT revision FROM memory_source_revision WHERE id=1').get() as { revision: number }
      ).revision;
      for (const table of ['entity_registry', 'entity_aliases', 'entity_revision_events']) {
        const schema = source.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as {
          sql: string;
        };
        stage.exec(schema.sql);
        if (table === 'entity_revision_events') continue;
        const rows = source.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
        const first = rows[0];
        if (!first) continue;
        const keys = Object.keys(first);
        const insert = stage.prepare(
          `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
        );
        stage.transaction(() => {
          for (const row of rows) insert.run(...keys.map((key) => row[key]));
        })();
      }
      stage.exec(`CREATE TABLE entity_mentions (
        entity_id TEXT NOT NULL, doc_anchor TEXT NOT NULL, passage_id TEXT NOT NULL DEFAULT '',
        surface TEXT NOT NULL, surface_norm TEXT NOT NULL, source TEXT NOT NULL,
        provenance_json TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (entity_id, doc_anchor, passage_id, surface_norm))`);
      const registry = new EntityRegistryStore(stage, source);
      const entityIds = applyEntityMentionMutation(registry, mutation);
      registry.refreshMentionsForEntities(entityIds);
      return { sourceRevision, entityIds };
    })();
  } finally {
    stage.close();
  }
}

export function applyEntityMentionMutation(
  registry: EntityRegistryStore,
  { incoming, context, resolution }: EntityMentionMutation,
): string[] {
  if (resolution) {
    const result = registry.resolveConflict(incoming, resolution, context);
    return result.changed ? result.affectedEntityIds : [];
  }
  const changed = registry.upsert([incoming], { ...context, conflictPolicy: 'reject-conflict' });
  return changed ? [incoming.entityId] : [];
}
