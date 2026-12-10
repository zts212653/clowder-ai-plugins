import { z } from 'zod';

import { messageReadRefSchema } from './matter.js';

const id = z.string().min(1).max(256);
const mode = z.enum(['lexical', 'semantic', 'hybrid']);
const sort = z.enum(['time', 'relevance']);
const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
const dateFilter = z.string().datetime({ offset: true }).or(dateOnly).optional();

export const messageSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(2000),
  threadId: id.optional(),
  sort: sort.optional(),
  mode: mode.optional(),
  limit: z.number().int().min(1).max(20).optional(),
  dateFrom: dateFilter,
  dateTo: dateFilter,
}).strict();
export type MessageSearchInput = z.infer<typeof messageSearchInputSchema>;

export const messageSearchDispatchSchema = z.object({
  operation: z.literal('search.messages'),
  input: messageSearchInputSchema,
}).strict();

const count = z.number().int().nonnegative();
const offsets = z.object({start: count, end: count});

export const messagePassageCandidateSchema = z.object({
  docAnchor: z.string().min(1),
  passageId: z.string().min(1),
  threadId: id,
  messageId: id,
  content: z.string(),
  speaker: z.string().optional(),
  createdAt: z.string().optional(),
  match: mode,
  suppressThreadTitle: z.boolean().optional(),
}).strict();
export type MessagePassageCandidate = z.infer<typeof messagePassageCandidateSchema>;

const decisionSource = z.object({
  status: z.enum(['decided', 'not-adopted', 'superseded']),
  conclusion: z.string(),
  featureId: z.string(),
  documentPath: z.string(),
  documentRevision: z.string(),
  line: count,
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  historical: z.boolean().optional(),
});

const result = z.object({
  readRef: messageReadRefSchema.optional(),
  threadId: id,
  messageId: id,
  threadTitle: z.string(),
  speaker: z.string(),
  speakerLabel: z.string().optional(),
  timestamp: z.number().finite(),
  timelineOrderAt: z.number().finite(),
  snippet: offsets.extend({ text: z.string(), source: z.enum(['body', 'attachment-text']) }),
  highlights: offsets.array(),
  match: mode,
  matchEvidence: z.object({ kind: z.enum(['literal', 'lexical', 'semantic']), terms: z.string().array() }).optional(),
  contentRevision: z.string(),
  publiclyQuotable: z.boolean(),
  decisionSources: decisionSource.array().optional(),
}).passthrough();
export type MessageSearchResult = z.infer<typeof result>;

export const canonicalSearchCandidateSchema = z.object({
  threadId: id,
  messageId: id,
  contentRevision: z.string(),
  result,
  candidate: messagePassageCandidateSchema,
}).strict();
export type CanonicalSearchCandidate = z.infer<typeof canonicalSearchCandidateSchema>;

export const messageSearchResponseSchema = z.object({
  searchId: z.string(),
  query: z.string(),
  notice: z.object({ summary: z.string(), coverage: z.string(), nextStep: z.string() }).passthrough().optional(),
  results: result.array(),
  meta: z.object({
    scope: z.enum(['thread', 'global']),
    threadId: id.optional(),
    sort,
    requestedMode: mode,
    effectiveMode: mode,
    degraded: z.boolean(),
    degradeReason: z.string().optional(),
    partial: z.boolean(),
    hasMore: z.boolean(),
    candidateLimit: count,
    semanticCandidatesLimited: z.boolean(),
    sourceCoverage: z.literal('unknown'),
    freshness: z.literal('unknown'),
    resultKind: z.literal('sources'),
    timeWindow: z.object({ limit: count, admitted: count, complete: z.boolean() }).optional(),
    decisionIndex: z.object({ status: z.enum(['ready', 'unavailable']), revision: z.string().optional() }).optional(),
    response: z.object({
      budgetChars: count, serializedChars: count, truncated: z.boolean(), continuation: z.literal('unavailable'),
    }),
  }),
});
export type MessageSearchResponse = z.infer<typeof messageSearchResponseSchema>;

export interface MessageSearchAdmission {
  threadIds: string[];
  excludedSource?: { threadId: string; messageId: string };
}

const callbackDocumentQuery = z.object({
  query: z.string().trim().min(1).max(2000),
  limit: z.number().int().min(1).max(20),
}).strict();

export const callbackEvidenceDispatchSchema = z.object({
  operation: z.literal('search.callback_evidence'),
  input: callbackDocumentQuery,
}).strict();

const callbackEvidenceHit = z.object({
  title: z.string(),
  anchor: z.string(),
  snippet: z.string(),
  matchRank: z.enum(['high', 'mid', 'low']),
  rank: z.number().int().positive(),
  relevance: z.object({ state: z.enum(['exact_anchor', 'exact_title', 'phrase', 'unknown']) }).strict(),
  sourceType: z.enum(['decision', 'phase', 'feature', 'architecture', 'lesson', 'research', 'diary', 'knowledge', 'discussion', 'commit']),
  authority: z.string().optional(),
  updatedAt: z.string().optional(),
}).strict();

export const callbackEvidenceResultSchema = z.object({
  results: callbackEvidenceHit.array(),
  degraded: z.literal(false),
}).strict();
export type CallbackEvidenceDispatch = z.infer<typeof callbackEvidenceDispatchSchema>;

export * from './search-navigation.js';
export * from './search-answer-read.js';
export * from './search-answer-publication.js';
export * from './search-evidence.js';
export * from './search-evidence-coverage.js';
