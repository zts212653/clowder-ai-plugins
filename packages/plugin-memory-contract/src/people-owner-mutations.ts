import { z } from 'zod';
import {
  boundedString,
  interactionEventIdSchema,
  personClaimIdSchema,
  personIdSchema,
  personMemorySourceRefSchema,
  personRelationshipIdSchema,
  timestampSchema,
} from './person-memory-base.js';
import { interactionEventSchema, personClaimVersionSchema } from './person-memory.js';

const base = {
  personId: personIdSchema,
  requestId: boundedString(200),
  sourceMessageId: boundedString(240).optional(),
};
const correctScope = z.object({
  operation: z.literal('people.claim.correct'),
  ...base,
  expectedCurrentClaimId: personClaimIdSchema,
}).strict();
const retireScope = correctScope.extend({ operation: z.literal('people.claim.retire') });
const amendScope = z.object({
  operation: z.literal('people.event.amend'),
  ...base,
  expectedEventId: interactionEventIdSchema,
}).strict();

export const peopleOwnerMutationScopeSchema = z.discriminatedUnion('operation', [correctScope, retireScope, amendScope]);
export type PeopleOwnerMutationScope = z.infer<typeof peopleOwnerMutationScopeSchema>;

export const peopleOwnerMutationAdmissionSchema = z.object({
  sourceMessageRef: personMemorySourceRefSchema,
  at: timestampSchema,
}).strict().nullable();
export type PeopleOwnerMutationAdmission = z.infer<typeof peopleOwnerMutationAdmissionSchema>;

export const peopleOwnerMutationKeySchema = z.discriminatedUnion('family', [
  z.object({ family: z.literal('claim'), id: personClaimIdSchema }).strict(),
  z.object({ family: z.literal('event'), id: interactionEventIdSchema }).strict(),
  z.object({ family: z.literal('relationship'), id: personRelationshipIdSchema }).strict(),
  z.object({ family: z.literal('eventSuccessor'), id: interactionEventIdSchema }).strict(),
  z.object({ family: z.literal('amendment'), id: boundedString(200) }).strict(),
]);
export type PeopleOwnerMutationKey = z.infer<typeof peopleOwnerMutationKeySchema>;

const claimChange = {
  predicate: z.string().min(1),
  superseded: personClaimVersionSchema,
  successor: personClaimVersionSchema,
};
export const peopleOwnerMutationCommitSchema = z.discriminatedUnion('operation', [
  correctScope.extend(claimChange),
  retireScope.extend(claimChange),
  amendScope.extend({
    expectedEventRaw: z.string().min(1),
    expectedRelationshipRaw: z.string().min(1),
    superseded: interactionEventSchema,
    successor: interactionEventSchema,
  }),
]);
export type PeopleOwnerMutationCommit = z.infer<typeof peopleOwnerMutationCommitSchema>;

export interface MemoryPeopleOwnerMutationStore {
  /** Returns only the live, authenticated callback's exact origin and operation time. */
  admitOwnerMutation(scope: PeopleOwnerMutationScope): Promise<PeopleOwnerMutationAdmission>;
  readOwnerMutationValue(key: PeopleOwnerMutationKey): Promise<string | null>;
  listOwnerMutationEvents(input: { personId: z.infer<typeof personIdSchema> }): Promise<readonly z.infer<typeof interactionEventIdSchema>[]>;
  /** Reconstruct the named operation's physical keys from the bound callback, then run its fixed transaction. */
  commitOwnerMutation(request: PeopleOwnerMutationCommit): Promise<string>;
}
