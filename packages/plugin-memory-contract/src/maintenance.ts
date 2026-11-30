import { z } from 'zod';

export const memoryIndexStatusRequest = z
  .object({
    operation: z.literal('index.status'),
    input: z.object({ generationId: z.enum(['g0', 'g1']) }).strict(),
  })
  .strict();
export type MemoryIndexStatusRequest = z.infer<typeof memoryIndexStatusRequest>;

const count = z.number().int().nonnegative();
export const memoryIndexStatusResult = z
  .object({
    docs_count: count,
    threads_count: count,
    passages_count: count,
    edges_count: count,
    vectors_count: count,
    passage_vectors_count: count,
    passageVectorsReadable: z.boolean(),
    generationQuarantined: z.boolean(),
    last_rebuild_at: z.string().nullable(),
    last_document_updated_at: z.string().nullable(),
    embedding_model: z.string().nullable(),
  })
  .strict();
export type MemoryIndexStatusResult = z.infer<typeof memoryIndexStatusResult>;

const projectPath = z.string().min(1);
const indexState = z.object({
  id: z.string(),
  project_path: projectPath,
  status: z.enum(['missing', 'stale', 'building', 'ready', 'failed']),
  fingerprint: z.string(),
  last_scan_at: z.string().nullable(),
  snoozed_until: z.string().nullable(),
  docs_indexed: count.nullable(),
  docs_total: count.nullable(),
  error_message: z.string().nullable(),
  summary_json: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();
export type MemoryProjectIndexState = z.infer<typeof indexState>;

const projectIndexSettlement = z.discriminatedUnion('status', [
  z.object({ projectPath, status: z.literal('ready'), docsIndexed: count, summaryJson: z.string() }).strict(),
  z.object({ projectPath, status: z.literal('failed'), error: z.string() }).strict(),
]);
export const memoryProjectIndexRequest = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('index.project.read'),
    input: z.object({ projectPath, fingerprint: z.string().optional() }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('index.project.claim'),
    input: z.object({ projectPath, fingerprint: z.string() }).strict(),
  }).strict(),
  z.object({ operation: z.literal('index.project.settle'), input: projectIndexSettlement }).strict(),
  z.object({ operation: z.literal('index.project.snooze'), input: z.object({ projectPath }).strict() }).strict(),
]);
export type MemoryProjectIndexRequest = z.infer<typeof memoryProjectIndexRequest>;
export const memoryProjectIndexResponses = {
  'index.project.read': indexState,
  'index.project.claim': z.boolean(),
  'index.project.settle': z.null(),
  'index.project.snooze': z.string(),
} satisfies Record<MemoryProjectIndexRequest['operation'], z.ZodType>;

// Only the persisted row fields cross the index write boundary. Search results
// can carry other properties, which never become SQLite arguments.
const text = z.string();
const document = z.object({
  anchor: text.min(1),
  kind: text.min(1),
  status: text.min(1),
  title: text,
  summary: text.optional(),
  keywords: text.array().optional(),
  sourcePath: text.optional(),
  sourceHash: text.optional(),
  supersededBy: text.optional(),
  materializedFrom: text.optional(),
  updatedAt: text,
  packId: text.optional(),
  provenance: z.object({ tier: text, source: text }).strict().optional(),
  generalizable: z.boolean().optional(),
  authority: text.min(1),
  activation: text.optional(),
  verifiedAt: text.optional(),
  sourceIds: text.array().optional(),
  summaryOfAnchor: text.optional(),
  compressionRationale: text.optional(),
  contradicts: text.array().optional(),
  invalidAt: text.optional(),
  reviewCycleDays: z.number().finite().optional(),
  worldId: text.optional(),
  sceneId: text.optional(),
  drillDown: z.object({ tool: text, params: z.record(text), hint: text }).strict().optional(),
});
export type MemoryIndexDocument = z.infer<typeof document>;

export const INDEX_DOCUMENTS_COMMIT = 'index.documents.commit' as const;
export const memoryIndexDocumentsCommit = z.object({
  operation: z.literal(INDEX_DOCUMENTS_COMMIT),
  input: z.object({
    documents: z.array(z.object({ item: document, passages: text.array().optional() }).strict()).min(1).max(16),
  }).strict(),
}).strict();
export type MemoryIndexDocumentsCommit = z.infer<typeof memoryIndexDocumentsCommit>;
export const memoryIndexDocumentsCommitResult = z.object({ committed: text.array() }).strict();

const sourceFiles = z.array(z.tuple([text, text]));
const documentSourceEdge = z.object({
  fromAnchor: text,
  toAnchor: text,
  relation: z.enum(['related', 'related_to', 'supersedes', 'wikilink', 'doc_link', 'feature_ref']),
  provenance: z.enum(['frontmatter', 'content']),
});
export const INDEX_DOCUMENTS_MAINTAIN = 'index.documents.maintain' as const;
export const memoryIndexDocumentsMaintain = z.object({
  operation: z.literal(INDEX_DOCUMENTS_MAINTAIN),
  input: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('remove'), anchors: text.array() }).strict(),
    z.object({ kind: z.literal('edges'), anchors: text.array().optional(), edges: documentSourceEdge.array() }).strict(),
    z.object({ kind: z.literal('mentions'), anchors: text.array() }).strict(),
    z.object({ kind: z.literal('finish'), claims: sourceFiles, indexingVersion: z.number().int().optional() }).strict(),
    z.object({
      kind: z.literal('checkpoint'),
      root: text,
      revision: text,
      files: sourceFiles,
      at: text,
    }).strict(),
  ]),
}).strict();
export type MemoryIndexDocumentsMaintain = z.infer<typeof memoryIndexDocumentsMaintain>;

export const INDEX_PROJECT_DOCUMENTS = 'index.project.documents' as const;
export const memoryProjectDocuments = z.object({
  operation: z.literal(INDEX_PROJECT_DOCUMENTS),
  input: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('start') }).strict(),
    z.object({ kind: z.literal('rebuild'), force: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal('update'), paths: text.array().min(1) }).strict(),
    z.object({ kind: z.literal('exclude'), paths: text.array().min(1) }).strict(),
  ]),
}).strict();
export type MemoryProjectDocuments = z.infer<typeof memoryProjectDocuments>;
export const memoryProjectDocumentsResult = z.object({
  docsIndexed: z.number().int().nonnegative(),
  docsSkipped: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
}).nullable();

export const INDEX_THREADS_WRITE = 'index.threads.write' as const;
const threadPassage = z.object({
  id: text.min(1),
  content: text,
  speaker: text,
  position: z.number().int().nonnegative(),
  createdAt: text,
}).strict();
export const memoryThreadIndexWrite = z.object({
  operation: z.literal(INDEX_THREADS_WRITE),
  input: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('document'),
      threadId: text.min(1),
      item: document,
      expectedSourceHash: text.nullable(),
      suppressed: text.array(),
    }).strict(),
    z.object({
      kind: z.literal('messages'),
      threadId: text.min(1),
      passages: threadPassage.extend({ id: text.startsWith('msg-') }).array().max(16),
    }).strict(),
    z.object({
      kind: z.literal('transcript'),
      threadId: text.min(1),
      passages: threadPassage.extend({ id: text.startsWith('transcript-') }).array().max(16),
    }).strict(),
    z.object({ kind: z.literal('checkpoint'), threadId: text.min(1), files: sourceFiles }).strict(),
    z.object({ kind: z.literal('mentions'), threadId: text.min(1) }).strict(),
    z.object({ kind: z.literal('remove'), threadId: text.min(1) }).strict(),
    z.object({ kind: z.literal('aliases') }).strict(),
    z.object({ kind: z.literal('delta'), threadId: text.min(1), tokens: z.number().int().nonnegative(),
      signals: z.number().int().nonnegative() }).strict(),
  ]),
}).strict();
export type MemoryThreadIndexWrite = z.infer<typeof memoryThreadIndexWrite>;
export const memoryThreadIndexWriteResult = z.number().int().nonnegative();

export const INDEX_VECTORS_COMMIT = 'index.vectors.commit' as const;
export const vectorWriteModel = z.object({
  modelId: text.min(1),
  modelRev: text,
  dim: z.number().int().min(1).max(16384),
  generationId: z.enum(['g0', 'g1']).optional(),
  representationFingerprint: text.optional(),
  queryInstruction: text.optional(),
}).strict();
export type VectorWriteModel = z.infer<typeof vectorWriteModel>;
export const memoryIndexVectorsCommit = z.object({
  operation: z.literal(INDEX_VECTORS_COMMIT),
  input: z.object({
    model: vectorWriteModel,
    vectors: z.array(z.object({
      kind: z.enum(['documents', 'passages']),
      key: text.min(1),
      sourceHash: text,
      revisionHash: text,
      vector: z.number().finite().array().min(1).max(16384),
    }).strict()).min(1).max(16),
  }).strict(),
}).strict();
export type MemoryIndexVectorsCommit = z.infer<typeof memoryIndexVectorsCommit>;
export const memoryIndexVectorsCommitResult = z.boolean().array().max(16);

export const INDEX_VECTORS_PREPARE = 'index.vectors.prepare' as const;
export const memoryIndexVectorsPrepare = z.object({
  operation: z.literal(INDEX_VECTORS_PREPARE),
  input: z.object({ model: vectorWriteModel, pending: text.array(), force: z.boolean() }).strict(),
}).strict();
export type MemoryIndexVectorsPrepare = z.infer<typeof memoryIndexVectorsPrepare>;
export const memoryIndexVectorsPrepareResult = z.object({ pending: text.array(), invalidated: z.boolean() }).strict();

export const INDEX_VECTORS_FINISH = 'index.vectors.finish' as const;
export const memoryIndexVectorsFinish = z.object({
  operation: z.literal(INDEX_VECTORS_FINISH),
  input: z.object({ fingerprint: text.min(1), epoch: text.min(1) }).strict(),
}).strict();
export type MemoryIndexVectorsFinish = z.infer<typeof memoryIndexVectorsFinish>;

export const INDEX_VECTORS_MAINTAIN = 'index.vectors.maintain' as const;
const generationId = z.enum(['g0','g1']);
export const memoryIndexVectorsMaintain = z.object({
  operation: z.literal(INDEX_VECTORS_MAINTAIN),
  input: z.discriminatedUnion('kind', [
    z.object({kind:z.literal('initialize-shadow'), model:vectorWriteModel}).strict(),
    z.object({kind:z.literal('initialize-active'), model:vectorWriteModel}).strict(),
    z.object({kind:z.literal('repack'), generationId}).strict(),
    z.object({kind:z.literal('reconcile'), generationId}).strict(),
    z.object({
      kind:z.literal('prune'),
      generationId,
      orphanDocuments:text.array().max(8),
      orphanPassages:text.array().max(8),
    }).strict(),
    z.object({
      kind:z.literal('finish-shadow'),
      generationId,
      fingerprint:text.min(1),
      epoch:text.min(1),
      sourceCutHash:text.min(1),
    }).strict(),
  ]),
}).strict();
export type MemoryIndexVectorsMaintain = z.infer<typeof memoryIndexVectorsMaintain>;
