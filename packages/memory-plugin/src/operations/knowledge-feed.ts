import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import { type KnowledgeMarker, knowledgeDispatchSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import { z } from 'zod';

import { indexKnowledgeCollectionDocument } from '../library/index-knowledge-collection-document.js';
import { MarkerQueue } from '../library/MarkerQueue.js';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import { atomicWriteUtf8 } from '../profile/atomic-profile-write.js';

const targetDirectories = {
  feature: 'features',
  decision: 'decisions',
  architecture: 'architecture',
  plan: 'plans',
  session: 'evidence',
  lesson: 'lessons',
  thread: 'evidence',
  discussion: 'discussions',
  research: 'research',
  'pack-knowledge': 'pack-knowledge',
} as const;
const pending = new Set<KnowledgeMarker['status']>(['captured', 'normalized', 'needs_review']);
const settled = new Set<KnowledgeMarker['status']>(['approved', 'materialized', 'indexed']);
const sensitivity = z.enum(['private', 'restricted', 'internal', 'public']);
const PROJECT = 'project:cat-cafe';
const sensitivityOrder = { restricted: 0, private: 1, internal: 2, public: 3 } as const;

export function createKnowledgeFeed(
  db: Database.Database,
  config: { docsRoot: string; markersDirectory: string; ownerUserId: string; catalog: Pick<OwnedLibraryCatalog, 'visible'> },
  updateIndex: (paths: string[], assertCurrent: () => Promise<void>) => Promise<unknown>,
  runWrite: <T>(work: () => Promise<T>) => Promise<T>,
) {
  const markers = new MarkerQueue(config.markersDirectory);
  let writes = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>) => {
    const next = writes.then(work);
    writes = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  return {
    close() {
      return writes;
    },
    async dispatch(value: unknown, actor?: PluginActionContext) {
      const request = knowledgeDispatchSchema.parse(value);
      if (actor?.catId !== 'user' || actor.userId !== config.ownerUserId)
        return { status: 403, error: 'The configured owner is required' };
      const privateAccess = actor.ownerAuthProvenance === 'strict';
      const assertCurrent = () => actor.assertCurrent();
      const visible = () => config.catalog.visible(actor.userId, privateAccess);
      if (request.operation === 'knowledge.stats' || request.operation === 'knowledge.feed') {
        await actor.assertCurrent();
        const markersRead = await markers.list();
        await actor.assertCurrent();
        const sourceIds = new Set(
          visible().filter(({ manifest }) => manifest.status !== 'archived').map(({ manifest }) => manifest.id),
        );
        const all = markersRead.filter(
          ({ sourceCollectionId, sourceSensitivity }) =>
            (privateAccess || (sourceSensitivity !== 'private' && sourceSensitivity !== 'restricted')) &&
            (!sourceCollectionId || sourceIds.has(sourceCollectionId)),
        );
        const needsReview = all.filter((marker) => pending.has(marker.status));
        const approved = all.filter((marker) => settled.has(marker.status));
        if (request.operation === 'knowledge.stats')
          return { pending: needsReview.length, settled: approved.length, total: all.length };
        return {
          needsReview,
          settled: approved,
          rejected: all.filter((marker) => marker.status === 'rejected'),
          stats: readCandidateStats(db),
        };
      }
      const { markerId } = request.input;
      return serialize(async () => {
        await assertCurrent();
        const marker = (await markers.list()).find((row) => row.id === markerId);
        const mounts = visible();
        const lookup = (id: string | undefined) => mounts.find(({ manifest }) => manifest.id === id);
        const sourceCollection = lookup(marker?.sourceCollectionId);
        const requestedTarget =
          request.operation === 'knowledge.approve' ? request.input.targetCollectionId : undefined;
        const target = lookup(requestedTarget);
        const sourceAllowed =
          marker &&
          (marker.sourceCollectionId
            ? Boolean(sourceCollection && sourceCollection.manifest.status !== 'archived')
            : !marker.sourceSensitivity ||
              marker.sourceSensitivity === 'public' ||
              marker.sourceSensitivity === 'internal');
        if (!marker || !sourceAllowed || (requestedTarget && !target))
          return { status: 404, error: 'Candidate or target unavailable' };
        await assertCurrent();
        if (request.operation === 'knowledge.reject' || request.operation === 'knowledge.undo') {
          const status = request.operation === 'knowledge.reject' ? 'rejected' : 'needs_review';
          await markers.transition(markerId, status);
          return { status, markerId };
        }
        const { targetCollectionId, confirmVisibilityWidening } = request.input;
        const sourceCollectionId = marker.sourceCollectionId;
        if (target?.manifest.status === 'archived')
          return { status: 409, error: 'Target collection is archived: ' + targetCollectionId };

        const sourceSensitivity = marker.sourceSensitivity ?? sourceCollection?.manifest.sensitivity;
        if (sourceCollectionId && !sourceSensitivity) {
          return { status: 400, error: 'Source collection sensitivity is unavailable' };
        }
        if (!targetCollectionId && (sourceSensitivity === 'private' || sourceSensitivity === 'restricted')) {
          return { status: 400, error: 'targetCollectionId required for private/restricted source markers' };
        }
        if (targetCollectionId && sourceCollectionId !== targetCollectionId && sourceSensitivity) {
          const from = sensitivity.safeParse(sourceSensitivity);
          if (!from.success) {
            return {
              status: 400,
              error: `visibility-widening blocked: unrecognized source sensitivity "${sourceSensitivity}"`,
            };
          }
          const to = target?.manifest.sensitivity ?? 'internal';
          if (sensitivityOrder[to] > sensitivityOrder[from.data] && confirmVisibilityWidening !== true)
            return {
              status: 400,
              error: 'visibility-widening requires confirmation',
              detail: `Promoting from ${from.data} (${sourceCollectionId ?? 'unknown source collection'}) to ${to} (${targetCollectionId}) widens visibility. Set confirmVisibilityWidening: true to proceed.`,
            };
        }
        if (target && !target.sqlitePath && target.manifest.id !== PROJECT) {
          return { status: 400, error: 'Target collection store unavailable: ' + target.manifest.id };
        }

        await assertCurrent();
        await markers.transition(markerId, 'approved', targetCollectionId ? { targetCollectionId } : undefined);
        try {
          const approved = { ...marker, targetCollectionId: targetCollectionId ?? marker.targetCollectionId };
          const external = target && target.manifest.id !== PROJECT && !target.defaultTarget ? target : undefined;
          const externalRoot = external && z.string().parse(external.manifest.root);
          if (externalRoot && !isAbsolute(externalRoot)) throw new Error('Invalid collection root');
          const docsRoot = realpathSync(externalRoot ?? config.docsRoot);
          const assertMaterializationCurrent = async () => {
            await assertCurrent();
            const refreshed = visible();
            const currentSource = refreshed.find(({ manifest }) => manifest.id === sourceCollectionId);
            const currentTarget = refreshed.find(({ manifest }) => manifest.id === targetCollectionId);
            if (
              JSON.stringify(currentSource) !== JSON.stringify(sourceCollection) ||
              JSON.stringify(currentTarget) !== JSON.stringify(target) ||
              realpathSync(externalRoot ?? config.docsRoot) !== docsRoot
            )
              throw new Error('Target collection changed');
          };
          const materialized = await materializeKnowledge(
            docsRoot,
            approved,
            async (path, anchor) => {
              if (external)
                return runWrite(() =>
                  indexKnowledgeCollectionDocument(
                    external,
                    docsRoot,
                    path,
                    { anchor, markerId },
                    assertMaterializationCurrent,
                  ),
                );
              await updateIndex([path], assertMaterializationCurrent);
              const row = db
                .prepare<[string], { source_path: string | null }>(
                  'SELECT source_path FROM evidence_docs WHERE anchor = ?',
                )
                .get(anchor);
              return row?.source_path?.replaceAll('\\', '/') === relative(docsRoot, path).replaceAll('\\', '/');
            },
            assertMaterializationCurrent,
          );
          await markers.transition(markerId, 'materialized');
          return { status: 'approved', markerId, materialized, targetCollectionId };
        } catch {
          // Keep the source approved if its document could not be created.
          return { status: 'approved', markerId, targetCollectionId };
        }
      }).catch(() => ({
        status: 500,
        error:
          request.operation === 'knowledge.approve'
            ? 'Failed to approve candidate'
            : request.operation === 'knowledge.reject'
              ? 'Failed to reject candidate'
              : 'Failed to undo approval',
      }));
    },
  };
}

function readCandidateStats(db: Database.Database) {
  const stats = { decisions: 0, lessons: 0, methods: 0, total: 0 };
  const rows = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'summary_segments'").get()
    ? db
        .prepare<[], { candidates: string }>(
          "SELECT candidates FROM summary_segments WHERE candidates IS NOT NULL AND candidates != 'null'",
        )
        .all()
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
    '---',
    '',
    marker.content,
    '',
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
  return {
    markerId: marker.id,
    outputPath,
    anchor,
    committed: false,
    reindexed: reindexError === undefined,
    reindexError,
  };
}
