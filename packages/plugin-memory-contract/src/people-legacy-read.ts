import type { OwnerMessageSourceCoordinate, OwnerMessageSourceResult, PeopleProposalMessageCoordinate } from './people-owner-source.js';
import { z } from 'zod';
import { captureCandidateIdSchema } from './person-memory-base.js';

const id = z.string().min(1).max(500);
export const memoryPeopleLegacyGetRequestSchema = z.object({
  family: z.enum(['candidate', 'person', 'workspaceEntityPerson', 'claim', 'relationship', 'event']),
  id,
}).strict();
export const memoryPeopleLegacyMembersRequestSchema = z.object({
  family: z.enum(['alias', 'personClaims', 'personRelationships', 'personEvents', 'personCandidates', 'targetCandidates']),
  id,
}).strict();

const scanCursor = z.string().regex(/^(0|[1-9]\d{0,19})$/).refine((cursor) => BigInt(cursor) <= 0xffff_ffff_ffff_ffffn);
export const memoryPeopleLegacyScanRequestSchema = z.object({ cursor: scanCursor.optional() }).strict();
export const memoryPeopleLegacyScanResultSchema = z.object({
  nextCursor: scanCursor.nullable(),
  records: z.string().array().readonly(),
}).strict();

export const peopleCallbackAuthoritySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('invocation'), userId: id, catId: id, threadId: id,
    invocationId: id, parentInvocationId: id.optional() }).strict(),
  z.object({ kind: z.literal('agent_key'), userId: id, catId: id, agentKeyId: id }).strict(),
]);
export type PeopleCallbackAuthority = z.infer<typeof peopleCallbackAuthoritySchema>;

export const peopleReadObservationSchema = z.object({
  family: z.literal('person_entity'), anchor: id, sourceRevision: id, memoryRevision: id,
}).strict();
export type PeopleReadObservation = z.infer<typeof peopleReadObservationSchema>;

export const memoryPeopleOwnerProposalStatusRequestSchema = z.object({ proposalId: captureCandidateIdSchema }).strict();

export interface MemoryPeopleLegacyReadPort {
  get(input: z.infer<typeof memoryPeopleLegacyGetRequestSchema>): Promise<string | null>;
  members(input: z.infer<typeof memoryPeopleLegacyMembersRequestSchema>): Promise<readonly string[]>;
  scanPeople?(input: z.infer<typeof memoryPeopleLegacyScanRequestSchema>): Promise<z.infer<typeof memoryPeopleLegacyScanResultSchema>>;
  readProposalMessage?(input: PeopleProposalMessageCoordinate): Promise<OwnerMessageSourceResult>;
  readOwnerMessage?(input: OwnerMessageSourceCoordinate): Promise<OwnerMessageSourceResult>;
  readOwnerArtifact?(input: { artifactLocator: string }): Promise<{ digest: string; boundedText: string } | null>;
  /** Read the exact browser-granted proposal in the authenticated owner's namespace. */
  readOwnerProposalStatus?(input: z.infer<typeof memoryPeopleOwnerProposalStatusRequestSchema>): Promise<string | null>;
  caller(): Promise<PeopleCallbackAuthority>;
  readRequestDigest(items: readonly PeopleReadObservation[]): Promise<string | null>;
}
