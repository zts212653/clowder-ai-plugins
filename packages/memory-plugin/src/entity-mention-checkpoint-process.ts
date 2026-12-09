import Database from 'better-sqlite3';
import type {
  EntityMentionCheckpoint,
  EntityMentionCheckpointJob,
  EntityMentionProcessReply,
} from './entity/entity-mention-projection-types.js';
import { memorySqliteBinding } from './sqlite-binding-path.js';

process.once('message', (job: EntityMentionCheckpointJob) => {
  const reply = checkpoint(job.databasePath);
  process.send?.(reply, () => process.disconnect?.());
});

function checkpoint(databasePath: string): EntityMentionProcessReply {
  try {
    const db = new Database(databasePath, { fileMustExist: true, timeout: 0, nativeBinding: memorySqliteBinding() });
    try {
      const [result] = db.pragma('main.wal_checkpoint(PASSIVE)') as EntityMentionCheckpoint[];
      if (!result) throw new Error('SQLite did not report mention checkpoint progress');
      return { ok: true, result };
    } finally {
      db.close();
    }
  } catch (error) {
    return { ok: false, kind: 'unexpected', message: (error as Error).message };
  }
}
