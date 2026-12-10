import { z } from 'zod';
import { libraryCollectionSensitivity } from './library-read.js';

const id = z.string().min(1).max(300);
export const knowledgeApprovalCollectionsInputSchema = z.object({
  sourceCollectionId: id.optional(),
  targetCollectionId: id.optional(),
}).strict();
export const knowledgeApprovalCollectionsResultSchema = z.object({
  catalogAvailable: z.boolean(),
  sourceSensitivity: libraryCollectionSensitivity.optional(),
  target: z.object({
    id,
    sensitivity: libraryCollectionSensitivity,
    status: z.string().optional(),
    root: z.string().min(1),
    hasStore: z.boolean(),
    defaultTarget: z.boolean(),
  }).strict().optional(),
}).strict();
export const knowledgeApprovedDocumentInputSchema = z.object({
  collectionId: id,
  relativePath: z.string().min(1).max(1_000),
  anchor: z.string().min(1).max(500),
}).strict();
export const knowledgeApprovedDocumentResultSchema = z.object({ status: z.enum(['indexed', 'declined']) }).strict();

export interface KnowledgeCollectionPort {
  visibleSourceCollectionIds?(): Promise<readonly string[]>;
  describeApprovalCollections(input: z.infer<typeof knowledgeApprovalCollectionsInputSchema>): Promise<
    z.infer<typeof knowledgeApprovalCollectionsResultSchema>
  >;
  indexApprovedDocument(input: z.infer<typeof knowledgeApprovedDocumentInputSchema>): Promise<
    z.infer<typeof knowledgeApprovedDocumentResultSchema>
  >;
}
