import { z } from 'zod';
import { captureCandidateIdSchema, PERSON_MEMORY_CANDIDATE_STATES, personMemorySourceRefSchema } from './person-memory.js';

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
export const peoplePublicationMutationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('stage'), proposalId, candidateRaw }).strict(),
  z.object({ kind: z.literal('anchor'), proposalId, expectedCandidateRaw: candidateRaw, anchoredCandidateRaw: candidateRaw,
    envelope: peopleApprovalEnvelopeSchema }).strict(),
  z.object({ kind: z.literal('abort'), proposalId, expectedCandidateRaw: candidateRaw }).strict(),
]);
export const peoplePublicationMutationResultSchema = z.enum([
  'STAGED', 'EXISTS', 'NOT_AVAILABLE', 'DELTA_CONFLICT', 'ANCHORED', 'ABORTED', 'CONFLICT',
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
export interface MemoryPeoplePublicationPort {
  ownerDisplayName(): Promise<string>;
  prepareApprovalWitness(input: z.infer<typeof peoplePrepareApprovalWitnessSchema>): Promise<
    z.infer<typeof peoplePrepareApprovalWitnessResultSchema>
  >;
  finishApprovalWitness(input: z.infer<typeof peopleFinishApprovalWitnessSchema>): Promise<void>;
}
