import type Database from 'better-sqlite3';
import {
  type CueInvocationAdmission,
  type CueInvocationRead,
  type CueSourceSummaryResult,
  type OwnerCueEntry,
  cueBatchReadDispatchSchema,
  cueMatterReadDispatchSchema,
  cueSourceSummaryDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { MemoryHostPorts } from '../host-port.js';
import type { MatterMemoryService } from '../matters/MatterMemoryService.js';
import { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import { MemoryCueSourceSummaryReader } from '../cue/MemoryCueSourceSummaryReader.js';
import { projectInvocationCues } from '../cue/project-invocation-cues.js';

type CueAuthority = Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>
  & Required<Pick<MemoryHostPorts['memorySource'], 'admitCueInvocation'>>;

export async function dispatchCueSourceSummary(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  matter: Pick<MatterMemoryService, 'project'>,
  request: unknown,
  signal?: AbortSignal,
): Promise<CueSourceSummaryResult> {
  const { input: { resolverFamily, sourceAnchor } } = cueSourceSummaryDispatchSchema.parse(request);
  const { userId, viewer, privateOwnerAccess } = await source.caller();
  if (viewer.type !== 'user' || privateOwnerAccess !== true) return { status: 403, error: 'Owner required' };
  await source.assertCurrent();
  signal?.throwIfAborted();

  if (resolverFamily === 'matter') {
    const missing = { status: 404, error: 'not_available' } as const;
    const matterId = sourceAnchor.startsWith('matter:') ? sourceAnchor.slice('matter:'.length) : '';
    if (!matterId || matterId !== matterId.trim() || matterId.length > 200) return missing;

    const page = await matter.project({ userId, viewer, signal }, matterId).catch(() => undefined);
    await source.assertCurrent();
    signal?.throwIfAborted();
    if (page === undefined) return { status: 503, error: 'Cue source unavailable' };
    if (!page) return missing;
  }

  return new MemoryCueSourceSummaryReader(db).summarize(userId, resolverFamily, sourceAnchor.trim());
}

export async function dispatchCueBatchRead(
  db: Database.Database,
  source: CueAuthority,
  matter: Pick<MatterMemoryService, 'readReceipt'>,
  request: unknown,
  signal?: AbortSignal,
) {
  const { input: { threadId, invocationIds, includeMatter } } = cueBatchReadDispatchSchema.parse(request);
  const { userId, privateOwnerAccess } = await source.caller();
  await source.assertCurrent();
  signal?.throwIfAborted();
  const ledger = new MemoryCueEpisodeStore(db);
  const canReadMatter = includeMatter === true && privateOwnerAccess === true;
  const admit = (invocationId: string) => source.admitCueInvocation({ threadId, invocationId });

  function finalize(result: CueInvocationRead, access: CueInvocationAdmission): CueInvocationRead {
    if (access.status !== 200) return { invocationId: result.invocationId, ...access };
    if (result.status !== 200) return result;
    return {
      ...result,
      cues: result.cues.filter((cue) =>
        cue.resolverFamily !== 'matter' || access.consumerCatIds.includes(cue.consumerCatId)),
    };
  }

  async function read(invocationId: string): Promise<CueInvocationRead> {
    const access = await admit(invocationId);
    if (access.status !== 200) return { invocationId, ...access };
    const entries = projectInvocationCues(ledger.listByInvocation(userId, threadId, invocationId));
    const cues: OwnerCueEntry[] = [];
    for (const { readDetails, ...cue } of entries) {
      if (cue.resolverFamily !== 'matter') {
        cues.push(cue);
        continue;
      }
      if (!canReadMatter || !readDetails || !access.consumerCatIds.includes(cue.consumerCatId)) continue;

      const read = await matter.readReceipt(userId, cue.consumerCatId, readDetails, true);
      if (read.status === 'current') {
        const { entries, matter } = read.page;
        const messageCount = new Set(
          entries.flatMap(({ quote, source }) => quote && 'messageId' in source
            ? [JSON.stringify([source.threadId, source.messageId])]
            : []),
        ).size;
        const summaryCount = entries.filter((entry) => entry.summary).length;
        cues.push({ ...cue, matterRead: {
          status: 'current', matterId: matter.matterId, title: matter.title, messageCount,
          ...(summaryCount ? { summaryCount } : {}),
        } });
      } else if (read.status === 'changed') {
        cues.push({ ...cue, matterRead: { status: 'changed', matterId: readDetails.matterId } });
      } else {
        cues.push({ ...cue, sourceAnchor: '', matterRead: { status: 'not_available' } });
      }
    }
    return finalize({ invocationId, status: 200, cues }, await admit(invocationId));
  }

  // Preserve legacy concurrency and per-invocation failure isolation in each pass.
  async function batch(items: readonly CueInvocationRead[], readRow: (row: CueInvocationRead) => Promise<CueInvocationRead>) {
    const result: CueInvocationRead[] = [];
    for (let offset = 0; offset < items.length; offset += 4) {
      signal?.throwIfAborted();
      result.push(...await Promise.all(items.slice(offset, offset + 4).map((row) =>
        readRow(row).catch(() => ({ invocationId: row.invocationId, status: 503, error: 'Cue source unavailable' } as const)),
      )));
    }
    return result;
  }
  const requested = [...new Set(invocationIds)].map((invocationId): CueInvocationRead => ({ invocationId, status: 200, cues: [] }));
  const projected = await batch(requested, (row) => read(row.invocationId));
  const refreshed = await batch(projected, (row) =>
    row.status === 200 && row.cues.some((cue) => cue.resolverFamily === 'matter') ? read(row.invocationId) : Promise.resolve(row));
  // Run the final authority checks only after the last possible source revalidation.
  const invocations = await batch(refreshed, async (row) => finalize(row, await admit(row.invocationId)));
  await source.assertCurrent();
  signal?.throwIfAborted();
  return { threadId, invocations };
}

export async function dispatchCueMatterRead(
  db: Database.Database,
  source: CueAuthority,
  matter: Pick<MatterMemoryService, 'readReceipt'>,
  request: unknown,
  signal?: AbortSignal,
) {
  const { input: { threadId, invocationId, cueId, consumerCatId } } = cueMatterReadDispatchSchema.parse(request);
  const { userId, privateOwnerAccess } = await source.caller();
  const missing = { status: 404, error: 'not_available' } as const;
  if (!privateOwnerAccess) return missing;
  await source.assertCurrent();
  signal?.throwIfAborted();

  const authorize = () => source.admitCueInvocation({ threadId, invocationId });
  const access = await authorize();
  if (access.status !== 200) return access;
  if (!access.consumerCatIds.includes(consumerCatId)) return missing;

  const ledger = new MemoryCueEpisodeStore(db);
  const entries = await Promise.resolve()
    .then(() => projectInvocationCues(ledger.listByInvocation(userId, threadId, invocationId)))
    .catch(() => null);
  if (!entries) return { status: 503 as const, error: 'Cue source unavailable' };
  const cue = entries.find((entry) => entry.cueId === cueId && entry.consumerCatId === consumerCatId && entry.resolverFamily === 'matter');
  if (!cue?.readDetails) return missing;
  const result = await matter.readReceipt(userId, consumerCatId, cue.readDetails, true);
  const current = await authorize();
  if (current.status !== 200) return current;
  if (!current.consumerCatIds.includes(consumerCatId)) return missing;
  await source.assertCurrent();
  signal?.throwIfAborted();
  return result;
}
