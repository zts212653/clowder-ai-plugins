import { z } from 'zod';
import { TASTE_DIMENSIONS, tasteMemoryCorrectionTargetSchema } from './taste.js';

const proposalId = z.string().min(1).max(200);
const time = z.number().int().nonnegative().finite();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const state = z.enum(['pending', 'approving', 'approved', 'rejected']);
export const tasteProposalRecordSchema = z.object({
  id: proposalId,
  userId: z.string().min(1),
  catId: z.string().min(1),
  threadId: z.string().min(1),
  scene: z.string(),
  quote: z.string(),
  resolvedQuotes: z.string().array().optional(),
  takeaway: z.string().optional(),
  tags: z.string().array(),
  dimension: z.enum(TASTE_DIMENSIONS),
  privacy: z.enum(['public', 'sensitive']),
  createdAt: time,
  status: state,
  publicationState: z.enum(['staged', 'anchored', 'tombstoned', 'legacy_unanchored']).optional(),
  correctionTarget: tasteMemoryCorrectionTargetSchema.optional(),
  approvedBy: z.string().optional(),
  decisionDigest: digest.optional(),
  legacyPublicationRecovery: z.literal(true).optional(),
  vignetteSlug: z.string().optional(),
  vignettePath: z.string().optional(),
}).strict();
export type TasteProposalRecord = z.infer<typeof tasteProposalRecordSchema>;

/** String representations match the existing Redis snapshot bytes and digest field order. */
export const tasteDecisionFieldsSchema = z.object({
  id: z.string(), userId: z.string(), catId: z.string(), threadId: z.string(),
  sourceMessageId: z.string(), scene: z.string(), quote: z.string(), resolvedQuotes: z.string(),
  takeaway: z.string(), tags: z.string(), dimension: z.string(), privacy: z.string(), createdAt: z.string(),
  approvalOriginRef: z.string(), correctionTarget: z.string(), publication: z.string(),
}).strict();
export const TASTE_DECISION_FIELDS = Object.keys(tasteDecisionFieldsSchema.shape) as (keyof z.infer<typeof tasteDecisionFieldsSchema>)[];
export const tasteDecisionSnapshotSchema = z.object({
  proposalId, ownerUserId: z.string().min(1), fields: tasteDecisionFieldsSchema, digest,
}).strict();
export type TasteDecisionSnapshot = z.infer<typeof tasteDecisionSnapshotSchema>;

export const tasteProposalReadSchema = z.object({ proposalId }).strict();
export const tasteProposalReadResultSchema = z.union([
  z.object({ status: z.enum(['missing', 'foreign']) }).strict(),
  z.object({ status: z.literal('owned'), proposal: tasteProposalRecordSchema,
    snapshotFields: tasteDecisionFieldsSchema.optional() }).strict(),
]);
const decision = { proposalId, decidedAt: time };
export const tasteProposalDecisionInputSchema = z.discriminatedUnion('action', [
  z.object({ ...decision, action: z.literal('approve'), decisionDigest: digest.optional() }).strict(),
  z.object({ ...decision, action: z.literal('reject'), rejectionReason: z.string().trim().min(1).max(500).optional() }).strict(),
]);
export const tasteProposalDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('taste.proposal.get'), input: tasteProposalReadSchema }).strict(),
  z.object({ operation: z.literal('taste.proposal.preview'), input: tasteProposalReadSchema }).strict(),
  z.object({ operation: z.literal('taste.proposal.decide'), input: tasteProposalDecisionInputSchema }).strict(),
]);
export const tasteProposalJournalSchema = z.discriminatedUnion('action', [
  z.object({ ...decision, action: z.literal('claim'), expected: tasteDecisionSnapshotSchema.optional() }).strict(),
  z.object({ ...decision, action: z.literal('record_proof'), expected: tasteDecisionSnapshotSchema }).strict(),
  z.object({ ...decision, action: z.literal('rollback') }).strict(),
  z.object({ ...decision, action: z.literal('checkpoint'), vignetteSlug: z.string().min(1), vignettePath: z.string().min(1) }).strict(),
  z.object({ ...decision, action: z.literal('finalize'), vignetteSlug: z.string().min(1), vignettePath: z.string().min(1) }).strict(),
  z.object({ ...decision, action: z.literal('reject'), rejectionReason: z.string().min(1).max(500) }).strict(),
]);
export type TasteProposalJournalRequest = z.infer<typeof tasteProposalJournalSchema>;

const proposalError = z.object({
  status: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(500), z.literal(503)]),
  error: z.string(), code: z.string().optional(), proposalStatus: state.optional(), detail: z.string().optional(),
}).strict();
export const tasteProposalGetResultSchema = z.union([z.object({ proposalId, status: state }).strict(), proposalError]);
export const tasteProposalPreviewResultSchema = z.union([tasteDecisionSnapshotSchema, proposalError]);
export const publishedIndexProjectionSchema = z.object({
  state: z.enum(['pending', 'up_to_date', 'degraded']),
  publicationRef: z.enum(['origin/main', 'HEAD']).optional(),
  observedVersion: z.string().optional(),
  indexedVersion: z.string().optional(),
  pendingPaths: z.number().int().nonnegative().optional(),
  lastSuccessAt: z.string().optional(),
  error: z.string().optional(),
}).strict();
export type PublishedIndexProjection = z.infer<typeof publishedIndexProjectionSchema>;

export const tasteProposalDecideResultSchema = z.union([
  z.object({ proposalId, status: z.literal('approved'), vignettePath: z.string().optional(),
    recovered: z.boolean(), publicIndexProjection: z.boolean(), indexProjection: publishedIndexProjectionSchema.optional() }).strict(),
  z.object({ proposalId, status: z.literal('rejected') }).strict(),
  proposalError,
]);

export interface MemoryTasteProposalPort {
  readTasteProposal(input: z.infer<typeof tasteProposalReadSchema>): Promise<z.infer<typeof tasteProposalReadResultSchema>>;
  tasteOriginCurrent(input: z.infer<typeof tasteProposalReadSchema>): Promise<boolean>;
  changeTasteProposal(input: TasteProposalJournalRequest): Promise<TasteProposalRecord | null>;
}
