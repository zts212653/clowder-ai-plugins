import type { SearchHitDto } from '@clowder-ai/plugin-memory-contract';
import type { PerspectiveFederatedSourcePort, PerspectiveSearchResult } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { MemoryEmbeddingPort } from '../host-port.js';
import { discoverKnowledge, type KnowledgeDiscoverySource } from '../knowledge-discovery.js';
import {
  baselineLibraryAnchor as baseline,
  homeCollection as home,
  openIndexedLibrary,
  projectIndexedRow as projectRow,
  publicIndexedMount as exposed,
  selectIndexedEvidence as selectEvidence,
  type IndexedMount as Mount,
} from '../library/indexed-library-read.js';
import { resolveLibraryGraph } from '../library/library-graph.js';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import { loadMemoryVectorExtension } from '../open-memory-storage.js';
import { SearchOperations } from '../operations/search.js';

const global = 'global:methods';
type SearchItem = PerspectiveSearchResult['items'][number];
type SearchOptions = Parameters<PerspectiveFederatedSourcePort['searchPerspective']>[0]['options'];

export function createOwnedPerspectiveFederation(options: {
  catalog: Pick<OwnedLibraryCatalog, 'visible'>;
  db: Database.Database;
  search: SearchOperations;
  embedding?: MemoryEmbeddingPort;
  threads?: Pick<PluginThreadHost, 'list'>;
  owner: string;
  assertCurrent: () => Promise<void>;
}): PerspectiveFederatedSourcePort {
  const { catalog, owner, assertCurrent, embedding } = options;
  const mounts = () => catalog.visible(owner, false).filter(exposed);
  const current = (mount: Mount, authorized: readonly Mount[]) =>
    authorized.some((item) => item.manifest.id === mount.manifest.id &&
      item.sqlitePath === mount.sqlitePath && item.manifest.root === mount.manifest.root);

  async function within<T>(
    mount: Mount,
    work: (db: Database.Database, search: SearchOperations) => T | Promise<T>,
  ): Promise<T> {
    if (mount.manifest.id === home) return work(options.db, options.search);
    const db = openIndexedLibrary(mount.sqlitePath!);
    try {
      const sourceEmbedding = mount.manifest.status === 'stale' ? undefined : embedding;
      if (sourceEmbedding) loadMemoryVectorExtension(db);
      return await work(db, new SearchOperations(db, sourceEmbedding, assertCurrent));
    } finally {
      db.close();
    }
  }

  function selected(mount: Mount, request: SearchOptions) {
    const id = mount.manifest.id;
    switch (request.dimension) {
      case 'library': return true;
      case 'collection': return request.collections?.includes(id) ?? false;
      case 'project': return id === home;
      case 'global': return id === global;
      default: return id === home || (id === global && request.scope !== 'threads' && request.scope !== 'sessions');
    }
  }

  return {
    async searchPerspective({ query, options: request }) {
      await assertCurrent();
      const limit = request.limit ?? 10;
      const eligible = mounts().filter((mount) => selected(mount, request) &&
        (mount.manifest.id === home || mount.sqlitePath));
      if (request.dimension === 'collection')
        eligible.sort((a, b) => request.collections!.indexOf(a.manifest.id) - request.collections!.indexOf(b.manifest.id));
      const metas: PerspectiveSearchResult['meta'][] = [];
      const sources = eligible.map((mount): KnowledgeDiscoverySource<SearchHitDto, { mount: Mount; item: SearchItem }> => {
        const id = mount.manifest.id;
        const candidates = new Map<string, SearchItem>();
        const generic = id !== home || request.dimension === 'collection' || request.dimension === 'library';
        return {
          id,
          tolerateError: id !== home || generic,
          async read({ limit: pageLimit, cursor }) {
            const offset = Number(cursor ?? 0);
            const end = Math.min(100, offset + pageLimit);
            return within(mount, async (db, search) => {
              const result = await search.query({ query, options: { ...request, limit: end } });
              if (result.degraded) metas.push({ degraded: true, degradeReason: result.degradeReason, effectiveMode: result.effectiveMode });
              await assertCurrent();
              const lookup = selectEvidence(db, mount);
              const hits = result.hits.slice(offset, end);
              for (const hit of hits) {
                const row = lookup.get(hit.anchor, id);
                if (row) candidates.set(hit.anchor, projectRow(mount, row, hit.snippet));
              }
              return { candidates: hits, ...(end < 100 && result.hits.length >= end ? { nextCursor: String(end) } : {}) };
            });
          },
          eligible: ({ anchor }) => !generic || baseline(anchor),
          async project(hit) {
            const item = candidates.get(hit.anchor);
            return item ? { mount, item } : null;
          },
          key: ({ item }) => item.anchor,
        };
      });
      const result = await discoverKnowledge(query, { sources, limit, candidateBudget: 100 });
      await assertCurrent();
      const authorized = mounts();
      const error = result.sources.some(({ stopReason }) => stopReason === 'error');
      return {
        items: result.items.flatMap(({ mount, item }) => current(mount, authorized) ? [item] : []),
        meta: error ? { degraded: true, degradeReason: 'evidence_store_error' } : metas[0] ?? { degraded: false },
      };
    },
    async resolvePerspectiveGraph({ anchor }) {
      await assertCurrent();
      const admitted = mounts();
      const result = await resolveLibraryGraph(admitted, { query: anchor, depth: 0 },
        { db: options.db, embedding, threads: options.threads, assertCurrent });
      await assertCurrent();
      const authorized = mounts();
      const present = (id: string) => admitted.some((mount) => mount.manifest.id === id && current(mount, authorized));
      if (result.status === 'graph' && result.resolvedCollectionId && present(result.resolvedCollectionId)) {
        const readRef = result.graph.nodes.find(({ anchor }) => anchor === result.resolvedAnchor)?.readRef;
        return {
          status: 'graph', anchor: result.resolvedAnchor, collectionId: result.resolvedCollectionId,
          ...(result.resolvedSource ? { sourcePath: result.resolvedSource } : {}), ...(readRef ? { readRef } : {}),
        };
      }
      if (result.status === 'candidates') {
        const candidates = result.candidates.filter(({ collectionId }) => present(collectionId))
          .map(({ anchor, title, collectionId, source, readRef }) =>
            ({ anchor, title, collectionId, ...(source ? { sourcePath: source } : {}), ...(readRef ? { readRef } : {}) }));
        if (candidates.length) return { status: 'candidates', candidates };
      }
      return { status: 'no_match' };
    },
  };
}
