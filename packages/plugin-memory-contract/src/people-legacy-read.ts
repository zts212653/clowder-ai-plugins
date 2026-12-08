import { z } from 'zod';

const id = z.string().min(1).max(500);
export const memoryPeopleLegacyGetRequestSchema = z.object({
  family: z.enum(['candidate', 'person', 'workspaceEntityPerson', 'claim', 'relationship', 'event']),
  id,
}).strict();
export const memoryPeopleLegacyMembersRequestSchema = z.object({
  family: z.enum(['alias', 'personClaims', 'personRelationships', 'personEvents']),
  id,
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

export interface MemoryPeopleLegacyReadPort {
  get(input: z.infer<typeof memoryPeopleLegacyGetRequestSchema>): Promise<string | null>;
  members(input: z.infer<typeof memoryPeopleLegacyMembersRequestSchema>): Promise<readonly string[]>;
  caller(): Promise<PeopleCallbackAuthority>;
  readRequestDigest(items: readonly PeopleReadObservation[]): Promise<string | null>;
}
