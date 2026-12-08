import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type MemoryPageDocumentSourcePort,
  type PageDocumentCandidate,
  type PageDocumentCollection,
  type PageDocumentSource,
  libraryPageDocumentOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/library';
import { createMemoryPageDocuments } from '../src/operations/library-page-documents.js';

const owner = 'owner';
const collection: PageDocumentCollection = {
  id: 'project:cat-cafe',
  sensitivity: 'internal',
  scopeRevision: 'current',
  available: true,
  projectSearch: 'native',
};
const candidate = (anchor: string): PageDocumentCandidate => ({
  anchor,
  kind: 'lesson',
  sourcePath: `bugs/${anchor}.md`,
  sourceHash: 'source-hash',
});
const document = (anchor: string): PageDocumentSource['document'] => ({
  ...candidate(anchor),
  title: 'x'.repeat(200),
  updatedAt: '2026-12-08T00:00:00.000Z',
  authority: 'canonical',
  summary: 'index summary',
});
const source = {
  caller: async () => ({ userId: owner, viewer: { type: 'user' as const }, threadId: 'page', invocationId: 'search' }),
  assertCurrent: async () => {},
};
const search = {
  query: async () => {
    throw new Error('Unexpected project search');
  },
};
const preview = { content: 'a'.repeat(110) + 'Needle' + 'b'.repeat(460), truncated: true, binary: false };

test('Memory page document search preserves rank, raw clipping, protected scopes, and final revision checks', async () => {
  let readStale = 0;
  const native: MemoryPageDocumentSourcePort = {
    async listPageDocumentCollections() {
      return [collection, { ...collection, id: 'private', available: false, sensitivity: 'private' }];
    },
    async searchPageDocumentCollection(input) {
      assert.deepEqual(input, {
        collectionId: collection.id,
        query: 'needle',
        depth: 'raw',
        limit: 5,
        offset: input.offset,
      });
      if (input.offset === 5) return { candidates: [candidate('missing')], degraded: false };
      assert.equal(input.offset, 0);
      return {
        candidates: ['document', 'taste-child', 'nested-child', 'stale', 'session'].map((anchor) =>
          anchor === 'session' ? { ...candidate(anchor), kind: 'session' } : candidate(anchor),
        ),
        nextCursor: '5',
        degraded: false,
      };
    },
    async readPageDocument(input) {
      assert.equal(input.preview, 'snippet');
      assert.equal(input.collectionId, collection.id);
      assert.notEqual(input.anchor, 'session');
      const row = document(input.anchor);
      if (row.anchor === 'stale' && readStale++ > 0) row.updatedAt = 'new-revision';
      return {
        scopeRevision: collection.scopeRevision,
        document: row,
        source:
          row.anchor === 'taste-child'
            ? 'taste'
            : row.anchor === 'nested-child'
              ? 'blocked'
              : row.anchor === 'missing'
                ? 'missing'
                : 'readable',
        preview,
      };
    },
  };
  const request = { operation: 'library.page_search_documents', input: { q: 'needle', depth: 'raw', limit: 4 } };
  const result = libraryPageDocumentOutputSchemas['library.page_search_documents'].parse(
    await createMemoryPageDocuments(native, search, source, owner)(request),
  );
  assert.deepEqual(result, {
    type: 'documents',
    status: 'partial',
    results: [
      {
        id: collection.id + ':document',
        title: 'x'.repeat(180),
        snippet: preview.content.slice(30, 510),
        displayType: '缺陷报告',
        authority: 'canonical',
        updatedAt: document('x').updatedAt,
        destination: { kind: 'document', collection: collection.id, anchor: 'document' },
        graph: { collection: collection.id, anchor: 'document' },
      },
      {
        id: collection.id + ':missing',
        title: 'x'.repeat(180),
        snippet: 'index summary',
        displayType: '缺陷报告',
        authority: 'canonical',
        updatedAt: document('x').updatedAt,
        destination: null,
        graph: null,
      },
    ],
    hasMore: false,
    degraded: false,
  });
});

test('Memory page project search keeps old cap when active and old degraded group while its index is pending', async () => {
  let pending = false;
  let calls = 0;
  const native: MemoryPageDocumentSourcePort = {
    async listPageDocumentCollections() {
      return [{ ...collection, projectSearch: 'plugin', initialDocumentIndexPending: pending }];
    },
    async searchPageDocumentCollection() {
      throw new Error('Expected native V84 project query');
    },
    async readPageDocument({ anchor, preview: mode }) {
      assert.equal(mode, 'none');
      return { scopeRevision: collection.scopeRevision, document: document(anchor), source: 'readable' };
    },
  };
  const run = createMemoryPageDocuments(
    native,
    {
      async query(input) {
        calls++;
        assert.deepEqual(input, {
          query: 'needle',
          options: { scope: 'docs', mode: 'hybrid', depth: 'summary', limit: 20 },
        });
        return {
          query: 'needle',
          hits: Array.from({ length: 20 }, (_, i) => ({
            ...candidate(String(i)),
            title: 'hit',
            snippet: 'snippet',
            rank: i + 1,
          })),
          degraded: false,
        };
      },
    },
    {
      ...source,
      caller: async () => ({
        userId: owner,
        viewer: { type: 'user' as const },
        threadId: 'page',
        invocationId: 'search',
        privateOwnerAccess: true,
      }),
    },
    owner,
  );
  const request = { operation: 'library.page_search_documents', input: { q: 'needle', depth: 'summary', limit: 20 } };
  const active = libraryPageDocumentOutputSchemas['library.page_search_documents'].parse(await run(request));
  assert.equal(active.status, 'ready');
  assert.equal(active.results.length, 20);
  assert.equal(active.hasMore, true);
  pending = true;
  assert.deepEqual(await run(request), {
    type: 'documents',
    status: 'partial',
    results: [],
    hasMore: false,
    degraded: true,
  });
  assert.equal(calls, 1);
});

test('Memory page detail binds exact source coordinates and keeps unavailable responses and owner scope', async () => {
  let binary = false;
  const native: MemoryPageDocumentSourcePort = {
    async listPageDocumentCollections() {
      return [];
    },
    async searchPageDocumentCollection() {
      throw new Error('Unexpected index access');
    },
    async readPageDocument(input) {
      assert.deepEqual(input, { collectionId: collection.id, anchor: 'document', preview: 'detail' });
      return {
        scopeRevision: collection.scopeRevision,
        document: document(input.anchor),
        source: 'readable',
        preview: { ...preview, binary },
      };
    },
  };
  const run = createMemoryPageDocuments(native, search, source, owner);
  const request = { operation: 'library.search_document', input: { collection: collection.id, anchor: 'document' } };
  assert.deepEqual(libraryPageDocumentOutputSchemas['library.search_document'].parse(await run(request)), {
    title: document('document').title,
    content: preview.content,
    truncated: true,
  });
  binary = true;
  assert.deepEqual(await run(request), { status: 404, error: 'Unavailable' });
  await assert.rejects(
    createMemoryPageDocuments(native, search, source, 'foreign')(request),
    /memory_source_access_denied/,
  );
});
