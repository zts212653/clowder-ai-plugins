import {
  type MemoryThreadOverviewPort,
  type MemoryThreadOverviewReadResult,
  type MemoryThreadOverviewResolveResult,
  memoryThreadOverviewDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import { prepareCurationFrames } from '../curation/luna.js';
import { LunaThreadLibrarian } from '../curation/luna-thread-librarian.js';
import { createThreadOverviewRepository } from '../curation/thread-overview-repository.js';
import type { MemoryCueDrillCoordinate } from '../cue/MemoryCueDrillHandleService.js';
import type { MemoryHostPorts } from '../host-port.js';

const notAvailable = { status: 'not_available', records: [] } satisfies MemoryThreadOverviewResolveResult;
const revoked = {
  status: 'not_available',
  invalidationReason: 'scope_revoked',
} satisfies MemoryThreadOverviewReadResult;

export const THREAD_OVERVIEW_ANCHOR = 'thread-overview:';

type Repository = Pick<ReturnType<typeof createThreadOverviewRepository>, 'read'>;

export async function readThreadOverview(
  repository: Repository,
  threadId: string,
  expectedRevision: string,
  signal: AbortSignal,
): Promise<MemoryThreadOverviewReadResult> {
  const overview = await repository.read(threadId, signal);
  if (!overview) return { status: 'not_available', invalidationReason: 'source_forgotten' };
  if (overview.revision !== expectedRevision)
    return { status: 'not_available', invalidationReason: 'source_corrected' };
  return {
    status: 'ok',
    payload: {
      ...overview,
      caution:
        '概况是历史线索。当前约定核 canonical 文档；工作进度核当前 Task/PR；逐条来源将 sources 的完整 ReadRef 原样交给 read_memory 回读。',
    },
  };
}

export function isThreadOverviewCue(coordinate: MemoryCueDrillCoordinate) {
  return coordinate.family === 'thread_overview' &&
    coordinate.resolverFamily === 'thread_overview' &&
    coordinate.anchor.startsWith(THREAD_OVERVIEW_ANCHOR) &&
    coordinate.anchor.length > THREAD_OVERVIEW_ANCHOR.length;
}

export function createThreadOverviewCueRead(repository: Repository, ownerUserId: string) {
  return (coordinate: MemoryCueDrillCoordinate, signal: AbortSignal): Promise<MemoryThreadOverviewReadResult> =>
    coordinate.scope.ownerUserId === ownerUserId && isThreadOverviewCue(coordinate)
      ? readThreadOverview(repository, coordinate.anchor.slice(THREAD_OVERVIEW_ANCHOR.length), coordinate.revision, signal)
      : Promise.resolve(revoked);
}

export function createOwnedThreadOverviewRead(repository: Repository, ownerUserId: string) {
  return async (value: unknown, caller?: PluginActionContext): Promise<MemoryThreadOverviewReadResult> => {
    const request = memoryThreadOverviewDispatchSchema.parse(value);
    if (request.operation !== 'cue.thread_overview.read' || !caller || caller.catId === 'user' ||
        caller.ownerAuthProvenance !== 'strict' || caller.userId !== ownerUserId) return revoked;
    const signal = caller.signal ?? AbortSignal.timeout(2_000);
    await caller.assertCurrent();
    const result = await readThreadOverview(repository, request.input.threadId, request.input.expectedRevision, signal);
    await caller.assertCurrent();
    return result;
  };
}

export async function dispatchThreadOverview(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryThreadOverviewPort,
  value: unknown,
  cancellation?: AbortSignal,
): Promise<MemoryThreadOverviewReadResult | MemoryThreadOverviewResolveResult> {
  const request = memoryThreadOverviewDispatchSchema.parse(value);
  const budget = AbortSignal.timeout(180_000);
  const signal = cancellation ? AbortSignal.any([budget, cancellation]) : budget;
  signal.throwIfAborted();
  const caller = await source.caller();
  if (caller.viewer.type !== 'cat') return request.operation === 'cue.thread_overview.read' ? revoked : notAvailable;
  await source.assertCurrent();
  const repository = createThreadOverviewRepository(db, caller.userId, native);
  if (request.operation === 'cue.thread_overview.read') {
    const result = await readThreadOverview(repository, request.input.threadId, request.input.expectedRevision, signal);
    await source.assertCurrent();
    return result;
  }

  const frame = await native.readOpening();
  if (!frame || frame.id !== caller.triggerMessageId) return notAvailable;
  const header = 'Summarize the following thread messages.\n\n\n\n## Messages\n';
  const opening = prepareCurationFrames([frame])
    .fragments.map((body) => header + body)
    .join('\n');
  const librarian = new LunaThreadLibrarian({ repository, native });
  const records = await librarian.recall({ opening, threadId: caller.threadId, signal });
  signal.throwIfAborted();
  const current = await native.readOpening();
  await source.assertCurrent();
  if (!current || JSON.stringify(current) !== JSON.stringify(frame)) return notAvailable;
  return { status: 'ready', records };
}
