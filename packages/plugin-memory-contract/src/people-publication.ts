import { z } from 'zod';
import type { MemoryPeopleDispositionPort } from './people-disposition.js';
import { captureCandidateIdSchema, PERSON_MEMORY_CANDIDATE_STATES, personIdSchema, personMemorySourceRefSchema } from './person-memory.js';

const id = z.string().trim().min(1).max(500);
const timestamp = z.number().int().nonnegative().finite();
export const peopleProposalCardSchema = z.object({
  id, kind: z.literal('card'), v: z.literal(1), title: z.string(), bodyMarkdown: z.string(),
  tone: z.literal('info'),
  fields: z.object({ label: z.string(), value: z.string() }).strict().array(),
  actions: z.object({ label: z.string(), action: z.literal('person-memory:open-approval-hub'),
    payload: z.object({ candidateId: captureCandidateIdSchema }).strict() }).strict().array(),
  meta: z.object({
    kind: z.literal('person_memory_proposal'), candidateId: captureCandidateIdSchema, subjectDisplayName: z.string(),
    envelopeRef: z.string(), decisionSurface: z.literal('approval_hub'), status: z.enum(PERSON_MEMORY_CANDIDATE_STATES),
  }).strict(),
}).strict();
export type PeopleProposalCard = z.infer<typeof peopleProposalCardSchema>;

export const peopleApprovalEnvelopeSchema = z.object({
  canonicalProposalId: captureCandidateIdSchema, sourceFeatureId: z.literal('F276'), ownerUserId: id, requesterCatId: id,
  originRef: personMemorySourceRefSchema,
  approvalCardRef: z.object({ threadId: id, messageId: id }).strict(),
  createdAt: timestamp,
}).strict();
export type PeopleApprovalEnvelope = z.infer<typeof peopleApprovalEnvelopeSchema>;

const candidateRaw = z.string().min(1);
const proposalId = captureCandidateIdSchema;
const replacement = {
  originalProposalId: proposalId,
  expectedOriginalRaw: candidateRaw,
  withdrawnOriginalRaw: candidateRaw,
};
const personLineage = {
  personId: personIdSchema,
  rootProposalId: proposalId,
  opaqueLineageHandle: z.string().regex(/^f281_lineage_[A-Za-z0-9_-]{43}$/),
  bindingRaw: candidateRaw,
  locatorRaw: candidateRaw,
};
export const peoplePublicationAnchorMutationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('replacement'), ...replacement }).strict(),
  z.object({ kind: z.literal('person_lineage_root'), ...personLineage }).strict(),
  z.object({
    kind: z.literal('person_lineage_replacement'), ...personLineage, ...replacement, previousBindingRaw: candidateRaw,
  }).strict(),
]);
export type PeoplePublicationAnchorMutation = z.infer<typeof peoplePublicationAnchorMutationSchema>;

export const peoplePublicationMutationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('stage'), proposalId, candidateRaw }).strict(),
  z.object({ kind: z.literal('anchor'), proposalId, expectedCandidateRaw: candidateRaw, anchoredCandidateRaw: candidateRaw,
    envelope: peopleApprovalEnvelopeSchema, mutation: peoplePublicationAnchorMutationSchema.optional() }).strict(),
  z.object({ kind: z.literal('abort'), proposalId, expectedCandidateRaw: candidateRaw }).strict(),
]);
export const peoplePublicationMutationResultSchema = z.enum([
  'STAGED', 'EXISTS', 'NOT_AVAILABLE', 'DELTA_CONFLICT', 'ANCHORED', 'ABORTED', 'CONFLICT', 'LINEAGE_HANDLE_COLLISION',
]);
export type PeoplePublicationMutation = z.infer<typeof peoplePublicationMutationSchema>;
export type PeoplePublicationMutationResult = z.infer<typeof peoplePublicationMutationResultSchema>;

export const peoplePrepareApprovalWitnessSchema = z.object({
  proposalId,
  originRef: personMemorySourceRefSchema,
  cardContent: z.string(),
  cardBlock: peopleProposalCardSchema,
  createdAt: timestamp,
}).strict();
export const peoplePrepareApprovalWitnessResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('prepared'), envelope: peopleApprovalEnvelopeSchema }).strict(),
  z.object({ status: z.literal('rejected_before_card'), error: z.string() }).strict(),
]);
export const peopleFinishApprovalWitnessSchema = z.object({ envelope: peopleApprovalEnvelopeSchema }).strict();
export interface MemoryPeoplePublicationPort extends Partial<Pick<MemoryPeopleDispositionPort,
  'checkDispositionCandidate' | 'readDispositionBinding' | 'readDispositionLocator'>> {
  ownerDisplayName(): Promise<string>;
  prepareApprovalWitness(input: z.infer<typeof peoplePrepareApprovalWitnessSchema>): Promise<
    z.infer<typeof peoplePrepareApprovalWitnessResultSchema>
  >;
  finishApprovalWitness(input: z.infer<typeof peopleFinishApprovalWitnessSchema>): Promise<void>;
}
