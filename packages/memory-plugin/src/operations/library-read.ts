import { threadRecallDocumentGuard } from '../message-search/thread-recall-read-boundary.js';

import { type LibraryCollectionReadMount, libraryReadDispatchSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';

import type { MemoryEmbeddingPort } from '../host-port.js';
import { publicIndexedMount, withIndexedLibrary as withReader } from '../library/indexed-library-read.js';
import { buildLibraryGraph, resolveLibraryGraph } from '../library/library-graph.js';
import { readLibraryRecent } from '../library/library-recent.js';
import { MarkerQueue } from '../library/MarkerQueue.js';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
export { withIndexedLibrary as withReader } from '../library/indexed-library-read.js';

type Document = { anchor: string; title: string; kind: string; updatedAt: string; status: string };
type DocumentSummary = Pick<Document, 'anchor' | 'title' | 'updatedAt'>;
type KindCount = Pick<Document, 'kind'> & { count: number };

const pending = new Set(['captured', 'normalized', 'needs_review']);
const settled = new Set(['approved', 'materialized', 'indexed', 'rejected']);

function collectionDetail(mount: LibraryCollectionReadMount) {
  const { manifest } = mount;
  const projections = withReader(mount, (db) => {
    const summary = db.prepare<[], { count: number; lastUpdate: string | null }>(
      'SELECT count(*) AS count, max(updated_at) AS lastUpdate FROM evidence_docs',
    ).get();
    const topKinds = db.prepare<[], KindCount>(
      'SELECT kind, count(*) AS count FROM evidence_docs GROUP BY kind ORDER BY count DESC LIMIT 5',
    ).all();
    const recentAnchors = db.prepare<[], DocumentSummary>(
      `SELECT anchor, title, updated_at AS updatedAt FROM evidence_docs WHERE 1=1${threadRecallDocumentGuard(db, 'evidence_docs.anchor')} ORDER BY updated_at DESC LIMIT 5`,
    ).all();
    const hasEdges = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='edges'").get();
    const orphanedAnchorCount = hasEdges ? Number(db.prepare(
      'SELECT count(*) FROM edges WHERE from_anchor NOT IN (SELECT anchor FROM evidence_docs) OR to_anchor NOT IN (SELECT anchor FROM evidence_docs)',
    ).pluck().get()) : 0;
    return {
      overview: {
        collectionId: manifest.id,
        displayName: manifest.displayName,
        sensitivity: manifest.sensitivity,
        docCount: summary?.count ?? 0,
        topKinds,
        recentAnchors,
        indexable: false,
        sourceAnchors: recentAnchors.map(({ anchor }) => anchor),
      },
      health: {
        collectionId: manifest.id,
        indexFreshness: summary?.lastUpdate ?? '',
        pendingReviewCount: 0,
        secretFindingsCount: 0,
        orphanedAnchorCount,
        indexable: false,
        sourceAnchors: [],
      },
    };
  });
  return { manifest, overview: projections?.overview ?? null, health: projections?.health ?? null };
}

function documentGroups(db: Database.Database, offset: number) {
  const counts = db.prepare<[], KindCount>(
    'SELECT kind, count(*) AS count FROM evidence_docs GROUP BY kind ORDER BY kind',
  ).all();
  const page = db.prepare<[string, number], DocumentSummary & { status: string }>(
    `SELECT anchor, title, status, updated_at AS updatedAt FROM evidence_docs WHERE kind = ?${threadRecallDocumentGuard(db, 'evidence_docs.anchor')} ORDER BY updated_at DESC LIMIT 20 OFFSET ?`,
  );
  return counts.map(({ kind, count }) => ({
    kind: kind || 'unknown', count, hasMore: count > offset + 20, documents: page.all(kind, offset),
  }));
}

export function createLibraryRead(
  catalog: Pick<OwnedLibraryCatalog, 'visible'>,
  markersDirectory: string,
  readOptions: {
    db?: Database.Database;
    embedding?: MemoryEmbeddingPort;
    threads?: Pick<PluginThreadHost, 'list' | 'invocationBinding'>;
  } = {},
) {
  const markerQueue = new MarkerQueue(markersDirectory);
  return async (value: unknown, caller?: PluginActionContext) => {
    if (caller?.catId !== 'user') throw new Error('memory_library_read_access_denied');
    await caller.assertCurrent();
    const privateAccess = caller.ownerAuthProvenance === 'strict';
    const { operation, input } = libraryReadDispatchSchema.parse(value);
    if (operation === 'library.graph' || operation === 'library.graph.resolve' || operation === 'library.recent') {
      const baseline = () => catalog.visible(caller.userId, false).filter(publicIndexedMount);
      const admitted = baseline();
      const options = { ...readOptions, owner: caller.userId, assertCurrent: () => caller.assertCurrent() };
      const result = operation === 'library.graph' ? await buildLibraryGraph(admitted, input, options)
        : operation === 'library.graph.resolve'
        ? await resolveLibraryGraph(admitted, input, options)
        : await readLibraryRecent(admitted, input, options);
      await caller.assertCurrent();
      const current = baseline();
      if (admitted.some((mount) => !current.some((next) => next.manifest.id === mount.manifest.id
        && next.sqlitePath === mount.sqlitePath && next.manifest.root === mount.manifest.root)))
        return { status: 503, error: 'Library source unavailable' } as const;
      return result;
    }
    const collectionId = 'collectionId' in input ? input.collectionId : undefined;
    const mounts = catalog.visible(caller.userId, privateAccess, collectionId);

    if (operation === 'library.catalog') return { collections: mounts.map(collectionDetail) };
    if (operation === 'library.read' || operation === 'library.documents') {
      const mount = mounts[0];
      if (!mount) return { status: 404, error: 'Collection "' + input.collectionId + '" not found' };
      if (operation === 'library.read') return collectionDetail(mount);
      const groups = withReader(mount, (db) => documentGroups(db, input.offset)) ?? [];
      return { collectionId: input.collectionId, groups };
    }
    if (operation === 'library.page_overview') {
      const collections = mounts.map((mount) => {
        const { manifest } = mount;
        const base = {
          id: manifest.id, name: manifest.displayName, kind: manifest.kind,
          visibility: manifest.sensitivity, status: manifest.status ?? 'active',
        };
        try {
          const row = withReader(mount, (db) => db.prepare<[], { docCount: number; lastDocumentUpdatedAt: string | null }>(
            'SELECT count(*) AS docCount, max(updated_at) AS lastDocumentUpdatedAt FROM evidence_docs',
          ).get());
          if (row) return { ...base, readStatus: 'ready', ...row };
        } catch {
          // One unreadable collection must not obscure the other cards.
        }
        return { ...base, readStatus: 'unavailable', docCount: null, lastDocumentUpdatedAt: null };
      });
      const targets = mounts.filter((mount, index) =>
        mount.defaultTarget && collections[index].status !== 'archived' && collections[index].readStatus === 'ready',
      );
      return { collections, defaultTargetCollectionId: targets.length === 1 ? targets[0].manifest.id : null };
    }

    const markers = await markerQueue.list();
    await caller.assertCurrent();
    const currentMounts = catalog.visible(caller.userId, privateAccess);
    const collectionById = new Map(currentMounts.filter(({ manifest }) => manifest.status !== 'archived')
      .map(({ manifest }) => [manifest.id, manifest]));
    const rows = markers
      .filter((marker) => marker.sourceCollectionId
        ? collectionById.has(marker.sourceCollectionId)
        : !marker.sourceSensitivity || marker.sourceSensitivity === 'public' || marker.sourceSensitivity === 'internal')
      .map((marker) => {
        const collection = marker.sourceCollectionId ? collectionById.get(marker.sourceCollectionId) : undefined;
        return {
          id: marker.id,
          content: marker.content.replace(/\b(?:thread_|thread-thread_)[a-z0-9_-]+\b/gi, '来源对话'),
          kind: marker.targetKind ?? 'lesson',
          createdAt: marker.createdAt,
          sourceCollectionId: marker.sourceCollectionId ?? null,
          sourceVisibility: marker.sourceSensitivity ?? collection?.sensitivity ?? null,
          collectionName: collection?.displayName ?? null,
          state: pending.has(marker.status)
            ? '待收录'
            : marker.status === 'approved'
              ? '已批准 · 收录结果没有记录'
              : marker.status === 'rejected' ? '未收录' : '已收录',
          pending: pending.has(marker.status),
          settled: settled.has(marker.status),
        };
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return { pending: rows.filter((row) => row.pending), processed: rows.filter((row) => row.settled) };
  };
}
