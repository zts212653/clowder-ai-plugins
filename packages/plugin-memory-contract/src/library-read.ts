import { z } from 'zod';
import { perspectiveReadRefSchema } from './library-perspectives-federated.js';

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
const graphCoordinate = z.string().min(1);
const graphDepth = z.number().int().min(0).max(3);
export const libraryGraphRelations = ['wikilink', 'doc_link', 'feature_ref', 'related_to'] as const;
export const libraryRecentScopes = ['docs', 'threads', 'memory', 'all', 'trajectories'] as const;
const relativeSince = /^(\d{1,5})([dh])$/;
const isoSince = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
export function isLibraryRecentSince(value: string): boolean {
  return relativeSince.test(value) || (isoSince.test(value) && Number.isFinite(Date.parse(value)));
}
export function libraryRecentSinceToIso(value: string, now = Date.now()): string {
  const relative = relativeSince.exec(value);
  return new Date(relative
    ? now - Number(relative[1]) * (relative[2] === 'd' ? 86_400_000 : 3_600_000)
    : Date.parse(value)).toISOString();
}

export const libraryReadDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('library.catalog'), input: empty }).strict(),
  z.object({ operation: z.literal('library.read'), input: z.object({ collectionId }).strict() }).strict(),
  z.object({
    operation: z.literal('library.documents'),
    input: z.object({ collectionId, offset: z.number().int().min(0).max(1_000_000) }).strict(),
  }).strict(),
  z.object({ operation: z.literal('library.page_overview'), input: empty }).strict(),
  z.object({ operation: z.literal('library.feed'), input: empty }).strict(),
  z.object({ operation: z.literal('library.graph'), input: z.object({
    anchor: graphCoordinate, depth: graphDepth.optional(), collection: collectionId.optional(),
  }).strict() }).strict(),
  z.object({ operation: z.literal('library.graph.resolve'), input: z.object({
    query: z.string().trim().min(1), depth: graphDepth.optional(), relations: z.enum(libraryGraphRelations).array().optional(),
  }).strict() }).strict(),
  z.object({ operation: z.literal('library.recent'), input: z.object({
    scope: z.enum(libraryRecentScopes).optional(), since: z.string().refine(isLibraryRecentSince).optional(),
    limit: z.number().int().min(1).max(100).optional(), kinds: z.string().array().optional(),
    verified: z.boolean().optional(), currentThreadId: z.string().optional(),
  }).strict() }).strict(),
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
const graphNode = z.object({
  anchor: graphCoordinate, collectionId: z.string(), sensitivity: libraryCollectionSensitivity, kind: z.string(),
  displayType: z.string().optional(), title: z.string(), redacted: z.boolean(), readRef: perspectiveReadRefSchema.optional(),
}).strict();
const graphEdge = z.object({
  from: graphCoordinate, to: graphCoordinate, relation: z.string(), crossCollection: z.boolean(),
  edgeSensitivity: libraryCollectionSensitivity, provenance: z.string(), redacted: z.boolean(), weight: z.number().optional(),
}).strict();
export const libraryGraphResultSchema = z.object({
  nodes: graphNode.array().max(50), edges: graphEdge.array(), center: graphCoordinate.optional(), depth: graphDepth,
  truncated: z.boolean().optional(), deprecationWarnings: z.string().array().optional(),
}).strict();
const graphCandidate = z.object({
  anchor: graphCoordinate, title: z.string(), kind: z.string(), collectionId,
  source: z.string().optional(), matchReason: z.enum(['anchor', 'title', 'source', 'summary', 'keyword', 'content']),
  snippet: z.string().optional(), edgeCount: count.optional(), weightedEdgeScore: z.number().optional(),
  textMatchScore: count.optional(), readRef: perspectiveReadRefSchema.optional(),
}).strict();
export const libraryGraphResolutionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('graph'), queryKind: z.literal('exact'), query: z.string(), resolvedAnchor: graphCoordinate,
    resolvedCollectionId: collectionId.optional(), resolvedSource: z.string().optional(), graph: libraryGraphResultSchema,
    note: z.literal('no_edges').optional() }).strict(),
  z.object({ status: z.literal('candidates'), queryKind: z.literal('search'), query: z.string(),
    candidates: graphCandidate.array().max(8) }).strict(),
  z.object({ status: z.literal('no_match'), queryKind: z.literal('search'), query: z.string(),
    message: z.string(), examples: z.string().array() }).strict(),
]);
const recentItem = z.object({
  anchor: z.string(), title: z.string(), kind: z.string(), updatedAt: z.string(), source: z.string(),
  readRef: perspectiveReadRefSchema.optional(), filesRead: count.optional(), filesModified: count.optional(),
  verified: z.boolean().optional(), suggestedAction: z.object({
    type: z.literal('cross_post'), threadId: z.string(), reason: z.string(), source: z.literal('list_recent'),
  }).strict().optional(),
}).strict();
export const libraryRecentResultSchema = z.object({
  items: recentItem.array().max(100),
  groups: z.object({ key: z.string(), type: z.literal('collection'), label: z.string(), count, available: count }).strict().array().optional(),
  nudge: z.string().optional(),
}).strict();
export type LibraryGraphResult = z.infer<typeof libraryGraphResultSchema>;
export type LibraryGraphResolution = z.infer<typeof libraryGraphResolutionSchema>;
export type LibraryRecentResult = z.infer<typeof libraryRecentResultSchema>;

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
  'library.graph': libraryGraphResultSchema,
  'library.graph.resolve': libraryGraphResolutionSchema,
  'library.recent': libraryRecentResultSchema,
} satisfies Record<LibraryReadDispatch['operation'], z.ZodType<unknown>>;
