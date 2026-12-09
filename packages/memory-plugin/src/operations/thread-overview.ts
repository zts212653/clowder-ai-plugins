import {
  type MemoryThreadOverviewReadResult,
  type MemoryThreadOverviewResolveResult,
  memoryThreadOverviewDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type Database from 'better-sqlite3';
import { prepareCurationFrames } from '../curation/luna.js';
import { LunaThreadLibrarian } from '../curation/luna-thread-librarian.js';
import { createThreadOverviewRepository } from '../curation/thread-overview-repository.js';
import type { MemoryHostPorts } from '../host-port.js';

const notAvailable = { status: 'not_available', records: [] } satisfies MemoryThreadOverviewResolveResult;
const revoked = {
  status: 'not_available',
  invalidationReason: 'scope_revoked',
} satisfies MemoryThreadOverviewReadResult;

export async function dispatchThreadOverview(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: NonNullable<MemoryHostPorts['memoryThreadOverview']>,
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
    const result = await repository.read(request.input.threadId, signal);
    await source.assertCurrent();
    if (!result) return { status: 'not_available', invalidationReason: 'source_forgotten' };
    if (result.revision !== request.input.expectedRevision)
      return { status: 'not_available', invalidationReason: 'source_corrected' };
    return {
      status: 'ok',
      payload: {
        ...result,
        caution:
          '概况是历史线索。当前约定核 canonical 文档；工作进度核当前 Task/PR；逐条来源将 sources 的完整 ReadRef 原样交给 read_memory 回读。',
      },
    };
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
