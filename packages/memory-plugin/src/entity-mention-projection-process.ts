import Database from 'better-sqlite3';
import { EntityConflictInvalidResolutionError, EntityConflictStaleError } from './entity/entity-conflict-mutation.js';
import type { EntityMentionProcessReply, EntityMentionStageJob } from './entity/entity-mention-projection-types.js';
import { EntitySurfaceConflictError } from './entity/entity-registry-mutation.js';
import { projectEntityMentions } from './entity/project-entity-mentions.js';
import { memorySqliteBinding } from './sqlite-binding-path.js';

process.once('message', (job: EntityMentionStageJob) => {
  const reply = execute(job);
  process.send?.(reply, () => process.disconnect?.());
});

function execute(job: EntityMentionStageJob): EntityMentionProcessReply {
  try {
    const db = new Database(job.databasePath, {
      fileMustExist: true,
      readonly: true,
      timeout: 5000,
      nativeBinding: memorySqliteBinding(),
    });
    try {
      return { ok: true, result: projectEntityMentions(db, job.stagingPath, job.mutation) };
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof EntityConflictStaleError) return { ok: false, kind: 'stale', conflict: error.conflict };
    if (error instanceof EntityConflictInvalidResolutionError) {
      return { ok: false, kind: 'invalid', message: error.message, conflict: error.conflict };
    }
    if (error instanceof EntitySurfaceConflictError) {
      const { incomingEntityId, conflictingEntityIds, conflictingSurfaces, reason } = error;
      return {
        ok: false,
        kind: 'surface',
        conflict: { incomingEntityId, conflictingEntityIds, conflictingSurfaces, reason },
      };
    }
    return { ok: false, kind: 'unexpected', message: (error as Error).message };
  }
}
