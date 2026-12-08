import {
  type QueryReplayResponse,
  type QueryReplaySourcePort,
  queryReplayDispatchSchema,
  resolveQueryReplayInputSchema,
  resolveQueryReplayResultSchema,
} from '@clowder-ai/plugin-memory-contract/governance';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

const captureSchema = resolveQueryReplayInputSchema.shape.options.extend({
  query: z.string(),
  resolverVersion: z.unknown(),
  topKPerCollection: z.unknown(),
}).strip();
const anchorEntries = z.record(z.object({ anchors: z.string().array() }));
const capturedCollections = z.record(z.unknown());

export async function dispatchQueryReplay(
  db: Awaited<ReturnType<typeof openMemoryStorage>>['db'],
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'> & Partial<QueryReplaySourcePort>,
  ownerUserId: string,
  value: unknown,
): Promise<QueryReplayResponse> {
  const { captureId } = queryReplayDispatchSchema.parse(value).input;
  const caller = await source.caller();
  if (caller.userId !== ownerUserId || caller.viewer.type !== 'user') {
    return { status: 403, error: 'The configured owner is required' };
  }
  await source.assertCurrent();
  if (!source.admitQueryReplay || !source.resolveQueryReplay)
    return { status: 503, error: 'KnowledgeResolver not available' };
  const missing = { status: 404, error: 'Capture ' + captureId + ' not found' } as const;
  if (!(await source.admitQueryReplay({ captureId }))) return missing;
  const row = db.prepare<[number], { payload: string; capturedAt: string }>(
    "SELECT payload,created_at AS capturedAt FROM f163_logs WHERE id=? AND log_type='search'",
  ).get(captureId);
  if (!row) return missing;

  let stored: unknown;
  try {
    stored = JSON.parse(row.payload);
  } catch {
    return { status: 500, error: 'Stored capture could not be read' };
  }
  const parsed = captureSchema.safeParse(stored);
  if (!parsed.success) {
    return { status: 422, error: `Unsupported capture format: invalid query parameters (captureId=${captureId})` };
  }
  const { query, scope, dimension, collections, limit, resolverVersion, topKPerCollection } = parsed.data;
  const captured = capturedCollections.safeParse(topKPerCollection);
  const ids = captured.success ? Object.keys(captured.data) : [];
  if (!captured.success || !ids.length) {
    return {
      status: 422,
      error: `Unsupported capture format: missing or empty topKPerCollection (captureId=${captureId})`,
    };
  }
  const anchors = anchorEntries.safeParse(captured.data);
  if (!anchors.success) {
    return {
      status: 422,
      error: `Unsupported capture format: topKPerCollection entries must have anchors array (captureId=${captureId})`,
    };
  }

  const [first, ...rest] = ids;
  const params = { scope, dimension, collections };
  let replay;
  try {
    replay = resolveQueryReplayResultSchema.parse(await source.resolveQueryReplay({
      captureId,
      query,
      options: { ...params, limit },
      capturedCollectionIds: [first, ...rest],
    }));
  } catch {
    return { status: 500, error: 'KnowledgeResolver replay failed' };
  }
  await source.assertCurrent();
  if (replay.status === 'forbidden') return missing;
  if (replay.status === 'unavailable') return { status: 503, error: 'KnowledgeResolver not available' };

  const capturedAnchors: string[] = [];
  const replayedAnchors: string[] = [];
  const collectionIds = new Set([...ids, ...replay.collectionGroups.map((item) => item.collectionId)]);
  const perCollection = [...collectionIds].map((collectionId) => {
    const before = anchors.data[collectionId]?.anchors ?? [];
    const after = replay.collectionGroups.find((item) => item.collectionId === collectionId)?.anchors ?? [];
    const previous = new Set(before);
    const current = new Set(after);
    capturedAnchors.push(...before);
    replayedAnchors.push(...after);
    return {
      collectionId,
      captured: before.length,
      replayed: after.length,
      overlap: before.filter((anchor) => current.has(anchor)),
      added: after.filter((anchor) => !previous.has(anchor)),
      removed: before.filter((anchor) => !current.has(anchor)),
    };
  });

  const previous = new Set(capturedAnchors);
  const current = new Set(replayedAnchors);
  const union = new Set([...previous, ...current]);
  return {
    captureId,
    capturedAt: row.capturedAt,
    query,
    params,
    resolverVersions: {
      captured: typeof resolverVersion === 'string' ? resolverVersion : 'unknown',
      replayed: replay.resolverVersion ?? 'unknown',
      comparable: Boolean(resolverVersion && resolverVersion === replay.resolverVersion),
    },
    perCollection,
    aggregated: {
      capturedAnchors,
      replayedAnchors,
      jaccardSimilarity: union.size === 0 ? 1 : [...previous].filter((anchor) => current.has(anchor)).length / union.size,
    },
  };
}
