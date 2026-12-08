import { z } from 'zod';
import type { MemoryPeopleDispositionPort } from './people-disposition.js';

export const peopleSubjectInputSchema = z.object({ phrase: z.string().min(1).max(500) }).strict();
export const peopleSubjectResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unknown') }).strict(),
  z.object({
    status: z.literal('verified'),
    subjectRef: z.string().regex(/^f281_lineage_[A-Za-z0-9_-]{43}$/),
    currentSupersessionKey: z.string().regex(/^f281_supersession_[A-Za-z0-9_-]{43}$/),
  }).strict(),
]);
export type PeopleSubjectProof = z.infer<typeof peopleSubjectResultSchema>;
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
