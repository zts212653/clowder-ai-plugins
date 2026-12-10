import {
  publishGovernanceDispatchSchema,
  type PublishGovernanceResult,
} from '@clowder-ai/plugin-memory-contract/governance';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { openMemoryStorage } from '../open-memory-storage.js';

type Status = Extract<PublishGovernanceResult, { previousStatus: unknown }>['previousStatus'];
type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;

const transitions: Readonly<Record<string, Status>> = {
  'draft:submit_review': 'pending_review',
  'pending_review:approve': 'published',
  'published:archive': 'archived',
  'published:rollback': 'draft',
};

export async function createPublishGovernance({ db, runWrite }: Storage) {
  await runWrite(async () => {
    db.exec("CREATE TABLE IF NOT EXISTS memory_publication_governance (" +
      "owner_user_id TEXT NOT NULL, entry_id TEXT NOT NULL, status TEXT NOT NULL," +
      "updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(owner_user_id,entry_id))");
  });
  const current = db.prepare<[string, string], { status: Status }>(
    'SELECT status FROM memory_publication_governance WHERE owner_user_id=? AND entry_id=?',
  );
  const update = db.prepare(
    'INSERT INTO memory_publication_governance(owner_user_id, entry_id, status, updated_by, updated_at) VALUES (?,?,?,?,?)' +
    ' ON CONFLICT(owner_user_id,entry_id) DO UPDATE SET status=excluded.status, updated_by=excluded.updated_by, updated_at=excluded.updated_at',
  );
  return async (value: unknown, caller?: PluginActionContext): Promise<PublishGovernanceResult> => {
    const { entryId, action } = publishGovernanceDispatchSchema.parse(value).input;
    if (!caller || (caller.catId === 'user' ? caller.browserAuthority !== 'confirmed' : caller.ownerAuthProvenance !== 'strict'))
      throw new Error('Memory publication requires an authenticated owner or invocation');
    return runWrite(async () => {
      caller.signal?.throwIfAborted();
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
      return db.transaction((): PublishGovernanceResult => {
        const row = current.get(caller.userId, entryId);
        if (!row && action !== 'submit_review')
          return { status: 404, error: 'Entry ' + entryId + ' not found', action };
        const previousStatus = row?.status ?? 'draft';
        const currentStatus = transitions[previousStatus + ':' + action];
        if (!currentStatus)
          return { status: 409, error: 'Invalid transition: cannot ' + action + ' from ' + previousStatus, currentStatus: previousStatus, action };
        update.run(caller.userId, entryId, currentStatus, caller.catId, Date.now());
        return { entryId, previousStatus, currentStatus };
      }).immediate();
    });
  };
}
