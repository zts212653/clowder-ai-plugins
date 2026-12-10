import { z } from 'zod';
import type { MemoryPeopleDispositionPort } from './people-disposition.js';

import { peopleSubjectProofInputSchema, peopleSubjectProofResultSchema } from './people-operations.js';

export const peopleSubjectInputSchema = peopleSubjectProofInputSchema;
export const peopleSubjectResultSchema = peopleSubjectProofResultSchema;
export type PeopleSubjectProof = z.infer<typeof peopleSubjectProofResultSchema>;

export const peopleSubjectEntityQuerySchema = z.object({ state: z.enum(['pending', 'settled']) }).strict();
export const peopleSubjectSuppressionQuerySchema = z.object({
  normalizedSubject: z.string().min(1).max(500),
}).strict();

export interface MemoryPeopleSubjectPort extends Omit<MemoryPeopleDispositionPort, 'commitRejection'> {
  listPendingCandidates(): Promise<readonly string[]>;
  listSuppressedCandidates(input: z.infer<typeof peopleSubjectSuppressionQuerySchema>): Promise<readonly string[]>;
  listEntityProposals(input: z.infer<typeof peopleSubjectEntityQuerySchema>): Promise<readonly {
    ownerUserId: string;
    proposalId: string;
    visibilityScope: string;
    canonicalName: string;
    aliases: readonly string[];
    status: string;
  }[]>;
}
