import { z } from 'zod';

export const libraryCollectionSensitivity = z.enum(['public', 'internal', 'private', 'restricted']);
export const libraryCollectionManifestSchema = z.object({
  id: z.string().min(1),
  kind: z.string(),
  displayName: z.string(),
  sensitivity: libraryCollectionSensitivity,
  status: z.string().optional(),
}).passthrough();

const collectionId = z.string().min(1);
const empty = z.object({}).strict();

export const libraryReadDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('library.catalog'), input: empty }).strict(),
  z.object({ operation: z.literal('library.read'), input: z.object({ collectionId }).strict() }).strict(),
  z.object({
    operation: z.literal('library.documents'),
    input: z.object({ collectionId, offset: z.number().int().min(0).max(1_000_000) }).strict(),
  }).strict(),
  z.object({ operation: z.literal('library.page_overview'), input: empty }).strict(),
  z.object({ operation: z.literal('library.feed'), input: empty }).strict(),
]);

export type LibraryReadDispatch = z.infer<typeof libraryReadDispatchSchema>;
export const libraryReadOperations = libraryReadDispatchSchema.options.map((schema) => schema.shape.operation.value);

export interface LibraryCollectionReadMount {
  readonly manifest: z.infer<typeof libraryCollectionManifestSchema>;
  /** Host-resolved existing data path, unavailable for a store without a persistent database. */
  readonly sqlitePath?: string;
  readonly defaultTarget: boolean;
}

export interface LibraryReadSourcePort {
  mounts(input: { operation: LibraryReadDispatch['operation']; collectionId?: string }): Promise<readonly LibraryCollectionReadMount[]>;
}

export const libraryReadErrorSchema = z.object({ status: z.union([z.literal(404), z.literal(503)]), error: z.string() }).strict();

const count = z.number().int().nonnegative();
const documentSummary = z.object({ anchor: z.string(), title: z.string(), updatedAt: z.string() }).strict();
const collectionDetail = z.object({
  manifest: libraryCollectionManifestSchema,
  overview: z.object({
    collectionId, displayName: z.string(), sensitivity: libraryCollectionSensitivity, docCount: count,
    topKinds: z.array(z.object({ kind: z.string(), count }).strict()),
    recentAnchors: z.array(documentSummary), indexable: z.literal(false), sourceAnchors: z.array(z.string()),
  }).strict().nullable(),
  health: z.object({
    collectionId, indexFreshness: z.string(), pendingReviewCount: count, secretFindingsCount: count,
    orphanedAnchorCount: count, indexable: z.literal(false), sourceAnchors: z.array(z.string()),
  }).strict().nullable(),
}).strict();
const pageCollection = z.object({
  id: collectionId, name: z.string(), kind: z.string(), visibility: libraryCollectionSensitivity, status: z.string(),
  readStatus: z.enum(['ready', 'unavailable']), docCount: count.nullable(), lastDocumentUpdatedAt: z.string().nullable(),
}).strict();
const feedRow = z.object({
  id: z.string(), content: z.string(), kind: z.string(), createdAt: z.string(),
  sourceCollectionId: z.string().nullable(), sourceVisibility: z.string().nullable(), collectionName: z.string().nullable(),
  state: z.string(), pending: z.boolean(), settled: z.boolean(),
}).strict();

export const libraryReadOutputSchemas = {
  'library.catalog': z.object({ collections: z.array(collectionDetail) }).strict(),
  'library.read': collectionDetail,
  'library.documents': z.object({
    collectionId,
    groups: z.array(z.object({
      kind: z.string(), count, hasMore: z.boolean(), documents: z.array(documentSummary.extend({ status: z.string() })),
    }).strict()),
  }).strict(),
  'library.page_overview': z.object({ collections: z.array(pageCollection), defaultTargetCollectionId: collectionId.nullable() }).strict(),
  'library.feed': z.object({ pending: z.array(feedRow), processed: z.array(feedRow) }).strict(),
} satisfies Record<LibraryReadDispatch['operation'], z.ZodType<unknown>>;
