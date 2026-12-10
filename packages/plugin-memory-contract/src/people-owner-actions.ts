import { z } from 'zod';
import { peopleOwnerActionInputSchema, peopleRedactInputSchema } from './people-operations.js';
import {
  boundedString,
  interactionEventIdSchema,
  personClaimIdSchema,
  personRelationshipIdSchema,
  timestampSchema,
} from './person-memory-base.js';
import { interactionEventSchema, personClaimVersionSchema } from './person-memory.js';

type OwnerCommand = z.infer<typeof peopleOwnerActionInputSchema>;
export type RedactPersonItemCommand = Extract<OwnerCommand, { action: 'redact_item' }>;
const ownerRedactionCommand = peopleOwnerActionInputSchema.refine(
  (input): input is RedactPersonItemCommand => input.action === 'redact_item',
);

export const peopleRedactionScopeSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('people.redact'), input: peopleRedactInputSchema }).strict(),
  z.object({ operation: z.literal('people.owner.action'), input: ownerRedactionCommand }).strict(),
]);
export type PeopleRedactionScope = z.infer<typeof peopleRedactionScopeSchema>;

export const peopleRedactionAdmissionSchema = z.object({ at: timestampSchema }).strict().nullable();

export const peopleRedactionKeySchema = z.discriminatedUnion('family', [
  z.object({ family: z.literal('claim'), id: personClaimIdSchema }).strict(),
  z.object({ family: z.literal('event'), id: interactionEventIdSchema }).strict(),
  z.object({ family: z.literal('relationship'), id: personRelationshipIdSchema }).strict(),
  z.object({ family: z.literal('redaction'), id: boundedString(200) }).strict(),
]);

export const peopleRedactionCommitSchema = z.object({
  scope: peopleRedactionScopeSchema,
  target: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('claim'),
      expectedRaw: z.string().min(1),
      predicate: z.string().min(1),
      redacted: personClaimVersionSchema,
    }).strict(),
    z.object({
      kind: z.literal('event'),
      expectedRaw: z.string().min(1),
      expectedRelationshipRaw: z.string().min(1),
      redacted: interactionEventSchema,
    }).strict(),
  ]),
}).strict();
export type PeopleRedactionCommit = z.infer<typeof peopleRedactionCommitSchema>;

export interface MemoryPeopleRedactionStore {
  /** The callback or confirmed owner browser request is bound to exactly this item. */
  admitOwnerRedaction(scope: PeopleRedactionScope): Promise<z.infer<typeof peopleRedactionAdmissionSchema>>;
  readOwnerRedactionValue(key: z.infer<typeof peopleRedactionKeySchema>): Promise<string | null>;
  /** Hosts the existing REDACT_ITEM_LUA receipt, snapshot CAS and forget fence. */
  commitOwnerRedaction(request: PeopleRedactionCommit): Promise<string>;
}
