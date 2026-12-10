import { z } from 'zod';

import { captureCandidateIdSchema } from './person-memory.js';
import { peopleDecisionReceiptSchema, peopleUndoReceiptSchema } from './people-operations.js';

const id = z.string().min(1).max(500);
const simpleFamily = z.enum([
  'candidate', 'person', 'alias', 'workspaceEntityPerson', 'claim', 'relationship', 'event',
  'personClaims', 'personRelationships', 'personEvents', 'relationshipEvents',
  'candidatePerson', 'candidateOwner', 'personCandidates', 'personArtifacts',
  'primaryRelationship', 'forgetFence', 'deferredDedupe',
]);
const doubleFamily = z.enum(['decision', 'undo', 'currentClaim']);
const singletonFamily = z.enum(['pending', 'settled']);
export const peopleDecisionKeySchema = z.union([
  z.object({ family: simpleFamily, id }).strict(),
  z.object({ family: doubleFamily, id, part: id }).strict(),
  z.object({ family: singletonFamily }).strict(),
]);
export type PeopleDecisionKey = z.infer<typeof peopleDecisionKeySchema>;

const keyIndex = z.number().int().min(1).max(256);
const valueType = z.enum(['string', 'set', 'zset']);
const peopleDecisionPlanSchema = z.object({
  fenceKeyIndexes: keyIndex.array(),
  expectedTypes: z.object({ keyIndex, type: valueType, allowNone: z.boolean() }).strict().array(),
  preconditions: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('string'), keyIndex, expected: z.string() }).strict(),
    z.object({ kind: z.literal('zrange'), keyIndex, expected: z.string().array() }).strict(),
  ]).array(),
  mutations: z.array(z.union([
    z.object({ op: z.literal('set'), keyIndex, value: z.string() }).strict(),
    z.object({ op: z.enum(['sadd', 'srem', 'zrem']), keyIndex, member: z.string() }).strict(),
    z.object({ op: z.enum(['sadd', 'srem']), keyIndex, artifact: peopleDecisionKeySchema }).strict(),
    z.object({ op: z.literal('zadd'), keyIndex, member: z.string(), score: z.number().finite() }).strict(),
    z.object({ op: z.literal('del'), keyIndex }).strict(),
  ])),
}).strict();

const frame = {
  proposalId: captureCandidateIdSchema,
  keys: peopleDecisionKeySchema.array().min(3).max(256),
  expectedCandidateRaw: z.string().min(1),
  updatedCandidateRaw: z.string().min(1),
  plan: peopleDecisionPlanSchema,
};
export const peopleDecisionCommitSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approve'), ...frame, receipt: peopleDecisionReceiptSchema,
    pendingScore: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal('undo'), ...frame, receipt: peopleUndoReceiptSchema,
    pendingAction: z.enum(['keep_pending', 'remove_pending']) }).strict(),
]).superRefine((request, context) => {
  const indexes = [
    ...request.plan.fenceKeyIndexes,
    ...request.plan.expectedTypes.map((entry) => entry.keyIndex),
    ...request.plan.preconditions.map((entry) => entry.keyIndex),
    ...request.plan.mutations.map((entry) => entry.keyIndex),
  ];
  if (indexes.some((index) => index > request.keys.length))
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['plan'], message: 'Plan references a missing coordinate' });
});
export type PeopleDecisionCommit = z.infer<typeof peopleDecisionCommitSchema>;

export interface MemoryPeopleDecisionStore {
  getDecisionValue(key: PeopleDecisionKey): Promise<string | null>;
  listDecisionValues(key: PeopleDecisionKey): Promise<readonly string[]>;
  commitDecision(request: PeopleDecisionCommit): Promise<string>;
}
