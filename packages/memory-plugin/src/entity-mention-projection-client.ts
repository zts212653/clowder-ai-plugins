import { fork } from 'node:child_process';
import { EntityConflictInvalidResolutionError, EntityConflictStaleError } from './entity/entity-conflict-mutation.js';
import type {
  EntityMentionCheckpoint,
  EntityMentionCheckpointJob,
  EntityMentionProcessJob,
  EntityMentionProcessReply,
  EntityMentionProjection,
  EntityMentionStageJob,
} from './entity/entity-mention-projection-types.js';
import { EntitySurfaceConflictError } from './entity/entity-registry-mutation.js';

const projectionEntry = new URL('./entity-mention-projection-process.js', import.meta.url);
const checkpointEntry = new URL('./entity-mention-checkpoint-process.js', import.meta.url);

export function runEntityMentionProcess(
  job: EntityMentionStageJob,
  signal?: AbortSignal,
): Promise<EntityMentionProjection>;
export function runEntityMentionProcess(
  job: EntityMentionCheckpointJob,
  signal?: AbortSignal,
): Promise<EntityMentionCheckpoint>;
export async function runEntityMentionProcess(
  job: EntityMentionProcessJob,
  signal?: AbortSignal,
): Promise<EntityMentionProjection | EntityMentionCheckpoint> {
  signal?.throwIfAborted();
  const response = await new Promise<EntityMentionProcessReply>((resolve, reject) => {
    const child = fork(job.kind === 'stage' ? projectionEntry : checkpointEntry, [], {
      execArgv: ['--max-old-space-size=256'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let result: EntityMentionProcessReply | undefined;
    let failure: Error | undefined;
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    child.once('message', (reply: EntityMentionProcessReply) => {
      result = reply;
    });
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code === 0 && result) resolve(result);
      else reject(new Error('Entity mention process exited before returning a result'));
    });
    child.send(job, (error) => {
      if (error) {
        failure = error;
        abort();
      }
    });
  });
  if (response.ok) return response.result;
  switch (response.kind) {
    case 'stale':
      throw new EntityConflictStaleError(response.conflict);
    case 'invalid':
      throw new EntityConflictInvalidResolutionError(response.message, response.conflict);
    case 'surface':
      throw new EntitySurfaceConflictError(response.conflict);
    case 'unexpected':
      throw new Error(response.message);
  }
}
