import { z } from 'zod';

const collection = z.string().min(1).max(160);
const anchor = z.string().min(1).max(256);
const depth = z.enum(['summary', 'raw']);

export const libraryPageDocumentDispatchSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('library.page_search_documents'),
      input: z
        .object({ q: z.string().trim().min(1).max(2000), depth, limit: z.number().int().min(1).max(20) })
        .strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('library.search_document'),
      input: z.object({ collection, anchor }).strict(),
    })
    .strict(),
]);

export type LibraryPageDocumentDispatch = z.infer<typeof libraryPageDocumentDispatchSchema>;
export const libraryPageDocumentOperations = libraryPageDocumentDispatchSchema.options.map(
  ({ shape }) => shape.operation.value,
);

export interface PageDocumentCollection {
  id: string;
  sensitivity: 'public' | 'internal' | 'private' | 'restricted';
  /** Bound to the currently readable catalog entry, configured root and access policy. */
  scopeRevision: string;
  available: boolean;
  projectSearch: 'plugin' | 'native';
  initialDocumentIndexPending?: boolean;
}

export interface PageDocumentCandidate {
  anchor: string;
  kind: string;
  sourcePath?: string;
  sourceHash?: string;
}

export interface PageDocumentSource {
  scopeRevision: string;
  document: PageDocumentCandidate & {
    title: string;
    summary?: string;
    updatedAt?: string;
    authority?: string;
  };
  source: 'readable' | 'missing' | 'unavailable' | 'blocked' | 'taste';
  preview?: { content: string; truncated: boolean; binary: boolean };
}

export interface MemoryPageDocumentSourcePort {
  listPageDocumentCollections(): Promise<readonly PageDocumentCollection[]>;
  searchPageDocumentCollection(input: {
    collectionId: string;
    query: string;
    depth: z.infer<typeof depth>;
    limit: number;
    offset: number;
  }): Promise<{ candidates: readonly PageDocumentCandidate[]; nextCursor?: string; degraded: boolean }>;
  readPageDocument(input: {
    collectionId: string;
    anchor: string;
    preview: 'none' | 'snippet' | 'detail';
  }): Promise<PageDocumentSource | null>;
}

const coordinate = z.object({ collection, anchor }).strict();
const pageDocumentRow = z
  .object({
    id: z.string(),
    title: z.string(),
    snippet: z.string(),
    displayType: z.string(),
    authority: z.string().nullable(),
    updatedAt: z.string().nullable(),
    destination: coordinate.extend({ kind: z.literal('document') }).nullable(),
    graph: coordinate.nullable(),
  })
  .strict();
export type PageDocumentRow = z.infer<typeof pageDocumentRow>;

export const libraryPageDocumentOutputSchemas = {
  'library.page_search_documents': z
    .object({
      type: z.literal('documents'),
      status: z.enum(['ready', 'partial', 'unavailable']),
      results: z.array(pageDocumentRow),
      hasMore: z.boolean(),
      degraded: z.boolean(),
    })
    .strict(),
  'library.search_document': z.union([
    z.object({ title: z.string(), content: z.string(), truncated: z.boolean() }).strict(),
    z.object({ status: z.literal(404), error: z.literal('Unavailable') }).strict(),
  ]),
} satisfies Record<LibraryPageDocumentDispatch['operation'], z.ZodType<unknown>>;
