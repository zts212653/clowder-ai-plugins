import {
  type QueryReplayResponse,
  type QueryReplaySourcePort,
  queryReplayDispatchSchema,
  resolveQueryReplayInputSchema,
  resolveQueryReplayResultSchema,
} from '@clowder-ai/plugin-memory-contract/governance';
import type { EvidenceSearchDispatch, EvidenceSearchResult } from '@clowder-ai/plugin-memory-contract/search';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

const captureSchema = resolveQueryReplayInputSchema.shape.options
  .extend({
    query: z.string(),
    resolverVersion: z.unknown(),
    topKPerCollection: z.unknown(),
  })
  .strip();
const anchorEntries = z.record(z.object({ anchors: z.string().array() }));
const capturedCollections = z.record(z.unknown());
type ReplayDatabase = Awaited<ReturnType<typeof openMemoryStorage>>['db'];
const missingCapture = (captureId: number) => ({ status: 404, error: 'Capture ' + captureId + ' not found' }) as const;

export function createOwnedQueryReplay(
  db: ReplayDatabase,
  catalog: Pick<OwnedLibraryCatalog, 'ownerUserId' | 'visible'>,
  search: (request: EvidenceSearchDispatch, actor: PluginActionContext) => Promise<EvidenceSearchResult>,
) {
  const owner = catalog.ownerUserId;
  const readable = () =>
    new Set(
      catalog
        .visible(owner, true)
        .filter(({ manifest }) => manifest.status !== 'archived' && manifest.status !== 'blocked')
        .map(({ manifest }) => manifest.id),
    );
  return async (value: unknown, actor?: PluginActionContext): Promise<QueryReplayResponse> => {
    const { captureId } = queryReplayDispatchSchema.parse(value).input;
    if (actor?.userId !== owner || actor.catId !== 'user' || actor.ownerAuthProvenance !== 'strict')
      return { status: 403, error: 'The configured owner is required' };
    await actor.assertCurrent();
    return compareQueryReplay(
      db,
      captureId,
      () => actor.assertCurrent(),
      async ({ query, options, capturedCollectionIds }) => {
        const selected = options.dimension === 'collection' ? (options.collections ?? []) : [];
        const required = [...capturedCollectionIds, ...selected];
        const admitted = readable();
        if (required.some((id) => !admitted.has(id))) return { status: 'forbidden' };
        const result = await search(
          {
            operation: 'search.evidence',
            input: {
              query,
              options: {
                ...options,
                limit: options.limit === undefined ? undefined : Math.min(20, Math.max(1, Math.trunc(options.limit))),
                // The original replay omitted mode, which defaults to lexical.
                mode: 'lexical',
                includeExpansion: false,
              },
            },
          },
          actor,
        );
        const current = readable();
        if (required.some((id) => !current.has(id))) return { status: 'forbidden' };
        return {
          status: 'ready',
          resolverVersion: result.resolverVersion,
          collectionGroups: (result.collectionGroups ?? []).flatMap(({ collectionId, items }) =>
            current.has(collectionId) ? [{ collectionId, anchors: items.map(({ anchor }) => anchor) }] : [],
          ),
        };
      },
    );
  };
}

export async function dispatchQueryReplay(
  db: ReplayDatabase,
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
  if (!(await source.admitQueryReplay({ captureId }))) return missingCapture(captureId);
  return compareQueryReplay(db, captureId, source.assertCurrent, source.resolveQueryReplay);
}

async function compareQueryReplay(
  db: ReplayDatabase,
  captureId: number,
  assertCurrent: () => Promise<void>,
  resolveQueryReplay: QueryReplaySourcePort['resolveQueryReplay'],
): Promise<QueryReplayResponse> {
  const missing = missingCapture(captureId);
  const row = db
    .prepare<[number], { payload: string; capturedAt: string }>(
      "SELECT payload,created_at AS capturedAt FROM f163_logs WHERE id=? AND log_type='search'",
    )
    .get(captureId);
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
    replay = resolveQueryReplayResultSchema.parse(
      await resolveQueryReplay({
        captureId,
        query,
        options: { ...params, limit },
        capturedCollectionIds: [first, ...rest],
      }),
    );
  } catch {
    return { status: 500, error: 'KnowledgeResolver replay failed' };
  }
  await assertCurrent();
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
      jaccardSimilarity:
        union.size === 0 ? 1 : [...previous].filter((anchor) => current.has(anchor)).length / union.size,
    },
  };
}
