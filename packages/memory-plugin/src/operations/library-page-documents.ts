import {
  type MemoryPageDocumentSourcePort,
  type PageDocumentCandidate,
  type PageDocumentRow,
  type PageDocumentSource,
  libraryPageDocumentDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import type { MemoryHostPorts } from '../host-port.js';
import { checkDiscoveryLifetime, discoverKnowledge, type KnowledgeDiscoverySource } from '../knowledge-discovery.js';
import type { SearchOperations } from './search.js';

const labels: Record<string, string> = {
  feature: '功能',
  decision: '决策',
  plan: '计划',
  architecture: '设计规范',
  spec: '设计规范',
  lesson: '猫的笔记',
  research: '研究',
  discussion: '讨论',
  diary: '日记',
  'pack-knowledge': '资料',
};

function projectDocument(
  collection: string,
  graphVisible: boolean,
  { document, source, preview }: PageDocumentSource,
  query: string,
): PageDocumentRow {
  let snippet = document.summary ?? '';
  if (source === 'readable' && preview && !preview.binary) {
    const at = preview.content.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
    const start = Math.max(0, at - 80);
    snippet = preview.content.slice(start, start + 480);
  }
  const coordinate = { collection, anchor: document.anchor };
  return {
    id: `${collection}:${document.anchor}`,
    title: document.title.slice(0, 180),
    snippet: snippet.slice(0, 480),
    displayType: document.sourcePath?.startsWith('bugs/') ? '缺陷报告' : (labels[document.kind] ?? '文档'),
    authority: document.authority ?? null,
    updatedAt: document.updatedAt ?? null,
    destination: source === 'readable' ? { kind: 'document', ...coordinate } : null,
    graph: source === 'readable' && graphVisible ? coordinate : null,
  };
}

export function createMemoryPageDocuments(
  native: MemoryPageDocumentSourcePort,
  search: Pick<SearchOperations, 'query'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  ownerUserId: string,
) {
  return async (value: unknown, signal?: AbortSignal) => {
    const request = libraryPageDocumentDispatchSchema.parse(value);
    const caller = await source.caller();
    if (caller.viewer.type !== 'user' || caller.userId !== ownerUserId) throw new Error('memory_source_access_denied');
    const execution = { signal, deadlineAt: Date.now() + 15_000 };
    await source.assertCurrent();

    if (request.operation === 'library.search_document') {
      const unavailable = { status: 404, error: 'Unavailable' } as const;
      try {
        const { collection, anchor } = request.input;
        const row = await native.readPageDocument({ collectionId: collection, anchor, preview: 'detail' });
        checkDiscoveryLifetime(execution);
        await source.assertCurrent();
        if (!row || row.document.anchor !== anchor || row.source !== 'readable' || !row.preview || row.preview.binary)
          return unavailable;
        return { title: row.document.title, content: row.preview.content, truncated: row.preview.truncated };
      } catch {
        return unavailable;
      }
    }

    const { q, depth, limit } = request.input;
    const visible = await native.listPageDocumentCollections();
    checkDiscoveryLifetime(execution);
    let partial = false;
    let degraded = false;
    const sources = visible.flatMap((manifest): KnowledgeDiscoverySource<PageDocumentCandidate, PageDocumentRow>[] => {
      if (!manifest.available) {
        partial = true;
        return [];
      }
      const preview = depth === 'raw' ? 'snippet' : 'none';
      const graphVisible = manifest.sensitivity === 'public' || manifest.sensitivity === 'internal';
      const observed = new Map<string, PageDocumentSource['document']>();
      const project = async (candidate: PageDocumentCandidate, original?: PageDocumentSource['document']) => {
        checkDiscoveryLifetime(execution);
        if (/^(thread|session)$/.test(candidate.kind)) return null;
        const current = await native.readPageDocument({ collectionId: manifest.id, anchor: candidate.anchor, preview });
        if (!current || current.scopeRevision !== manifest.scopeRevision) {
          partial = true;
          return null;
        }
        if (current.source === 'taste') return null;
        const document = current.document;
        if (
          document.anchor !== candidate.anchor ||
          document.kind !== candidate.kind ||
          document.sourcePath !== candidate.sourcePath ||
          ((original !== undefined || candidate.sourceHash !== undefined) &&
            document.sourceHash !== candidate.sourceHash) ||
          (original !== undefined && document.updatedAt !== original.updatedAt)
        ) {
          partial = true;
          return null;
        }
        if (current.source === 'blocked') return null;
        const row = projectDocument(manifest.id, graphVisible, current, q);
        observed.set(row.id, document);
        return row;
      };
      return [
        {
          id: manifest.id,
          read: async (page) => {
            const pageLimit = Math.min(page.limit, limit + 1);
            if (manifest.projectSearch === 'plugin' && caller.privateOwnerAccess === true) {
              if (manifest.initialDocumentIndexPending) {
                partial = true;
                degraded = true;
                return { candidates: [] };
              }
              const queryLimit = Math.min(limit + 1, 20);
              const result = await search.query({
                query: page.query,
                options: { scope: 'docs', mode: 'hybrid', depth, limit: queryLimit },
              });
              if (result.degraded) {
                partial = true;
                degraded = true;
              }
              return { candidates: [...result.hits], truncated: result.hits.length >= queryLimit };
            }
            const result = await native.searchPageDocumentCollection({
              collectionId: manifest.id,
              query: page.query,
              depth,
              limit: pageLimit,
              offset: Number(page.cursor ?? 0),
            });
            if (result.degraded) {
              partial = true;
              degraded = true;
            }
            return { candidates: [...result.candidates], nextCursor: result.nextCursor };
          },
          project,
          revalidate: async (row) => {
            const original = observed.get(row.id);
            return original ? project(original, original) : null;
          },
          key: (row) => row.id,
          tolerateError: true,
        },
      ];
    });
    const found = await discoverKnowledge(q, { sources, limit: limit + 1, merge: 'source_order', ...execution });
    await source.assertCurrent();
    const unavailable = visible.length > 0 && !found.sources.some(({ stopReason }) => stopReason !== 'error');
    return {
      type: 'documents' as const,
      status: unavailable
        ? ('unavailable' as const)
        : partial || found.sources.some(({ stopReason }) => stopReason === 'error')
          ? ('partial' as const)
          : ('ready' as const),
      results: found.items.slice(0, limit),
      hasMore:
        found.items.length > limit ||
        found.sources.some(({ stopReason }) => ['limit', 'candidate_budget', 'source_budget'].includes(stopReason)),
      degraded,
    };
  };
}
