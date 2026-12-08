import type { MemoryPeopleDispositionPort } from './people-disposition.js';
import type { PeoplePublicationMutation, PeoplePublicationMutationResult } from './people-publication.js';
import type { MemoryPeopleDecisionStore } from './people-decision-storage.js';
import { z } from 'zod';

import { captureCandidateIdSchema } from './person-memory.js';

export const memoryPeopleLegacyTransitionRequestSchema = z.object({
  action: z.enum(['not_now', 'withdraw']),
  proposalId: captureCandidateIdSchema,
  decisionId: z.string().trim().min(1).max(200),
  expectedRaw: z.string().min(1),
  nextRaw: z.string().min(1),
  now: z.number().int().nonnegative().finite(),
}).strict();
export const memoryPeopleLegacyTransitionResultSchema = z.enum(['applied', 'conflict', 'not_available']);
export interface MemoryPeopleLegacyWritePort extends Partial<MemoryPeopleDecisionStore & MemoryPeopleDispositionPort> {
  changePublication?(request: PeoplePublicationMutation): Promise<PeoplePublicationMutationResult>;
  transition(request: z.infer<typeof memoryPeopleLegacyTransitionRequestSchema>): Promise<
    z.infer<typeof memoryPeopleLegacyTransitionResultSchema>
  >;
}
