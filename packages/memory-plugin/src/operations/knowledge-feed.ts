import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import {
  type KnowledgeCollectionPort, type KnowledgeMarker, knowledgeApprovalCollectionsResultSchema,
  knowledgeApprovedDocumentResultSchema, knowledgeDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import type Database from 'better-sqlite3';
import { z } from 'zod';

import type { MemoryHostPorts } from '../host-port.js';
import { MarkerQueue } from '../library/MarkerQueue.js';
import { atomicWriteUtf8 } from '../profile/atomic-profile-write.js';

const targetDirectories = {
  feature: 'features', decision: 'decisions', architecture: 'architecture', plan: 'plans',
  session: 'evidence', lesson: 'lessons', thread: 'evidence', discussion: 'discussions',
  research: 'research', 'pack-knowledge': 'pack-knowledge',
} as const;
const pending = new Set<KnowledgeMarker['status']>(['captured', 'normalized', 'needs_review']);
const settled = new Set<KnowledgeMarker['status']>(['approved', 'materialized', 'indexed']);
const sensitivity = z.enum(['private', 'restricted', 'internal', 'public']);
const collectionMetadata = z.object({ id: z.string(), sensitivity }).array();
const PROJECT = 'project:cat-cafe';
const sensitivityOrder = { restricted: 0, private: 1, internal: 2, public: 3 } as const;

export function createKnowledgeFeed(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  config: { dataDir: string; docsRoot: string; ownerUserId: string },
  updateIndex: (paths: string[], assertCurrent: () => Promise<void>) => Promise<unknown>,
  collections?: KnowledgeCollectionPort,
) {
  const markers = new MarkerQueue(join(config.docsRoot, 'markers'));
  let writes = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>) => {
    const next = writes.then(work);
    writes = next.then(() => undefined, () => undefined);
    return next;
  };
  return {
    close() { return writes; },
    async dispatch(value: unknown) {
      const request = knowledgeDispatchSchema.parse(value);
      const caller = await source.caller();
      if (caller.userId !== config.ownerUserId || caller.viewer.type !== 'user') {
        return { status: 403, error: 'The configured owner is required' };
      }
      if (request.operation === 'knowledge.stats' || request.operation === 'knowledge.feed') {
        await source.assertCurrent();
        const sourceIds = collections?.visibleSourceCollectionIds
          ? new Set(await collections.visibleSourceCollectionIds()) : undefined;
        const all = (await markers.list()).filter((marker) => {
          const sourceId = marker.sourceCollectionId;
          const known = marker.sourceSensitivity ?? (sourceIds ? undefined : collectionSensitivity(config.dataDir, sourceId));
          if ((known === 'private' || known === 'restricted') && !caller.privateOwnerAccess) return false;
          if (!sourceId) return true;
          return sourceIds ? sourceIds.has(sourceId) : known !== undefined;
        });
        await source.assertCurrent();
        const needsReview = all.filter((marker) => pending.has(marker.status));
        const approved = all.filter((marker) => settled.has(marker.status));
        if (request.operation === 'knowledge.stats') return { pending: needsReview.length, settled: approved.length, total: all.length };
        return { needsReview, settled: approved, rejected: all.filter((marker) => marker.status === 'rejected'),
          stats: readCandidateStats(db) };
      }
      const { markerId } = request.input;
      return serialize(async () => {
        await source.assertCurrent();
        const marker = (await markers.list()).find((row) => row.id === markerId);
        if (collections?.visibleSourceCollectionIds) {
          const visible = new Set(await collections.visibleSourceCollectionIds());
          const sourceAllowed =
            marker && (marker.sourceCollectionId
              ? visible.has(marker.sourceCollectionId)
              : !marker.sourceSensitivity || marker.sourceSensitivity === 'public' || marker.sourceSensitivity === 'internal');
          const target = request.operation === 'knowledge.approve' ? request.input.targetCollectionId : undefined;
          if (!sourceAllowed || (target && !visible.has(target))) {
            return { status: 404, error: 'Candidate or target unavailable' };
          }
          await source.assertCurrent();
        }
        if (request.operation === 'knowledge.reject' || request.operation === 'knowledge.undo') {
          const status = request.operation === 'knowledge.reject' ? 'rejected' : 'needs_review';
          await markers.transition(markerId, status);
          return { status, markerId };
        }
        const { targetCollectionId, confirmVisibilityWidening } = request.input;
        if (!marker) return { status: 500, error: 'Failed to approve candidate' };
        const sourceCollectionId = marker.sourceCollectionId;
        const requestCollections = {
          ...(sourceCollectionId ? { sourceCollectionId } : {}),
          ...(targetCollectionId ? { targetCollectionId } : {}),
        };
        const current = collections
          ? knowledgeApprovalCollectionsResultSchema.parse(await collections.describeApprovalCollections(requestCollections))
          : undefined;
        const target = current?.target;
        if (targetCollectionId && collections) {
          if (!current?.catalogAvailable) return { status: 400, error: 'Collection catalog unavailable' };
          if (target?.id !== targetCollectionId) return { status: 400, error: 'Unknown target collection: ' + targetCollectionId };
          if (target.status === 'archived') return { status: 409, error: 'Target collection is archived: ' + targetCollectionId };
        } else if (targetCollectionId && targetCollectionId !== PROJECT) {
          return { status: 503, error: 'Target collection store unavailable: ' + targetCollectionId };
        }

        const sourceSensitivity = marker.sourceSensitivity ??
          (collections ? current?.sourceSensitivity : collectionSensitivity(config.dataDir, sourceCollectionId));
        if (sourceCollectionId && !sourceSensitivity) {
          return { status: 400, error: 'Source collection sensitivity is unavailable' };
        }
        if (!targetCollectionId && (sourceSensitivity === 'private' || sourceSensitivity === 'restricted')) {
          return { status: 400, error: 'targetCollectionId required for private/restricted source markers' };
        }
        if (targetCollectionId && sourceCollectionId !== targetCollectionId && sourceSensitivity) {
          const from = sensitivity.safeParse(sourceSensitivity);
          if (!from.success) {
            return { status: 400, error: `visibility-widening blocked: unrecognized source sensitivity "${sourceSensitivity}"` };
          }
          const to = target?.sensitivity ?? 'internal';
          if (sensitivityOrder[to] > sensitivityOrder[from.data] && confirmVisibilityWidening !== true) return {
            status: 400,
            error: 'visibility-widening requires confirmation',
            detail: `Promoting from ${from.data} (${sourceCollectionId ?? 'unknown source collection'}) to ${to} (${targetCollectionId}) widens visibility. Set confirmVisibilityWidening: true to proceed.`,
          };
        }
        if (target && !target.hasStore) {
          return { status: 400, error: 'Target collection store unavailable: ' + target.id };
        }

        await source.assertCurrent();
        await markers.transition(markerId, 'approved', targetCollectionId ? { targetCollectionId } : undefined);
        try {
          const approved = { ...marker, targetCollectionId: targetCollectionId ?? marker.targetCollectionId };
          const external = target && target.id !== PROJECT && !target.defaultTarget ? target : undefined;
          if (external && !isAbsolute(external.root)) throw new Error('Invalid collection root');
          const docsRoot = realpathSync(external?.root ?? config.docsRoot);
          const assertMaterializationCurrent = async () => {
            await source.assertCurrent();
            if (!external || !collections) return;
            const refreshed = knowledgeApprovalCollectionsResultSchema.parse(await collections.describeApprovalCollections(requestCollections));
            const same = refreshed.target;
            if (!same || same.id !== external.id || same.root !== external.root || same.status === 'archived' ||
              !same.hasStore || same.defaultTarget || same.sensitivity !== external.sensitivity ||
              refreshed.sourceSensitivity !== current?.sourceSensitivity) throw new Error('Target collection changed');
          };
          const materialized = await materializeKnowledge(docsRoot, approved, async (path, anchor) => {
            if (external && collections) {
              const result = knowledgeApprovedDocumentResultSchema.parse(await collections.indexApprovedDocument({
                collectionId: external.id, relativePath: relative(docsRoot, path).replaceAll('\\', '/'), anchor,
              }));
              return result.status === 'indexed';
            }
            await updateIndex([path], source.assertCurrent);
            const row = db.prepare<[string], { source_path: string | null }>('SELECT source_path FROM evidence_docs WHERE anchor = ?').get(anchor);
            return row?.source_path?.replaceAll('\\', '/') === relative(docsRoot, path).replaceAll('\\', '/');
          }, assertMaterializationCurrent);
          await markers.transition(markerId, 'materialized');
          return { status: 'approved', markerId, materialized, targetCollectionId };
        } catch {
          // Keep the source approved if its document could not be created.
          return { status: 'approved', markerId, targetCollectionId };
        }
      }).catch(() => ({
        status: 500,
        error: request.operation === 'knowledge.approve' ? 'Failed to approve candidate'
          : request.operation === 'knowledge.reject' ? 'Failed to reject candidate' : 'Failed to undo approval',
      }));
    },
  };
}

function readCandidateStats(db: Database.Database) {
  const stats = { decisions: 0, lessons: 0, methods: 0, total: 0 };
  const rows = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'summary_segments'").get()
    ? db.prepare<[], { candidates: string }>("SELECT candidates FROM summary_segments WHERE candidates IS NOT NULL AND candidates != 'null'").all()
    : [];
  for (const { candidates } of rows) {
    try {
      const decoded: unknown = JSON.parse(candidates);
      if (!Array.isArray(decoded)) continue;
      for (const candidate of decoded) {
        if (candidate?.kind === 'decision') stats.decisions++;
        else if (candidate?.kind === 'lesson') stats.lessons++;
        else if (candidate?.kind === 'method') stats.methods++;
        stats.total++;
      }
    } catch {
      // A malformed historical summary does not spoil the feed.
    }
  }
  return stats;
}

function collectionSensitivity(dataDir: string, id: string | undefined) {
  if (!id) return undefined;
  if (id === PROJECT || id === 'global:methods') return 'internal';
  if (id === 'world:diary' || id === 'domain:personal-memory' || id === 'domain:user-profile') return 'private';
  const root = realpathSync(dataDir);
  const library = join(root, 'library');
  const file = join(library, 'collections.json');
  if (!lstatSync(library, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  const parsed = collectionMetadata.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  return parsed.success ? parsed.data.find((row) => row.id === id)?.sensitivity : undefined;
}

async function materializeKnowledge(
  docsRoot: string,
  marker: KnowledgeMarker,
  update: (path: string, anchor: string) => Promise<boolean>,
  assertCurrent: () => Promise<void>,
) {
  const kind = marker.targetKind ?? 'lesson';
  if (!Object.hasOwn(targetDirectories, kind)) throw new Error(`Invalid targetKind: ${kind}`);
  const directory = join(docsRoot, targetDirectories[kind as keyof typeof targetDirectories]);
  await assertCurrent();
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) mkdirSync(directory);
  else if (!entry.isDirectory()) throw new Error('Invalid knowledge destination');
  const anchor = `${kind}-${marker.id}`;
  let outputPath = join(directory, `${anchor}.md`);
  for (let suffix = 2; existsSync(outputPath); suffix++) outputPath = join(directory, `${anchor}-${suffix}.md`);
  const content = [
    '---',
    `anchor: ${anchor}`,
    `doc_kind: ${kind}`,
    `materialized_from: ${marker.id}`,
    `created: ${new Date().toISOString().split('T')[0]}`,
    ...(marker.targetCollectionId ? [`target_collection: ${marker.targetCollectionId}`] : []),
    ...(marker.sourceCollectionId ? [`source_collection: ${marker.sourceCollectionId}`] : []),
    '---', '', marker.content, '',
  ].join('\n');
  await assertCurrent();
  atomicWriteUtf8(outputPath, content);
  let reindexError: string | undefined;
  try {
    if (!(await update(outputPath, anchor))) {
      reindexError = `Scanner declined materialized document: ${outputPath}`;
    }
  } catch (error) {
    reindexError = error instanceof Error ? error.message : String(error);
  }
  return { markerId: marker.id, outputPath, anchor, committed: false, reindexed: reindexError === undefined, reindexError };
}
