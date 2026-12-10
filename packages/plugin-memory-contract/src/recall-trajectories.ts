import { z } from 'zod';

const days = z.number().int().min(1).max(90);
const count = z.number().int().nonnegative();
const coordinate = z.string().min(1);
export const MEMORY_RECALL_TRAJECTORY_SIGNALS = [
  'pr_merged',
  'cvo_accepted',
  'reviewer_approved',
  'ci_passed',
] as const;
const signals = z.array(z.enum(MEMORY_RECALL_TRAJECTORY_SIGNALS)).nonempty();

export const memoryRecallTrajectoryRequest = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('recall.trajectories.list'),
      input: z
        .object({
          days,
          limit: z.number().int().min(1).max(100),
          catId: coordinate.optional(),
          invocationId: coordinate.optional(),
          verified: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('recall.trajectories.verify_pending'),
      input: z.object({ days }).strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('recall.trajectories.signals'),
      input: z.object({ trajectoryId: coordinate, signals }).strict(),
    })
    .strict(),
]);
export type MemoryRecallTrajectoryRequest = z.infer<typeof memoryRecallTrajectoryRequest>;

export interface MemoryRecallTrajectorySourcePort {
  admitRecallTrajectory(request: MemoryRecallTrajectoryRequest): Promise<{
    threadIds: string[];
    allowSharedDefault?: boolean;
  }>;
  isOwnedRecallTrajectoryInvocation(input: { threadId: string; invocationId: string }): Promise<boolean>;
  readRecallTrajectoryDecisionFacts(input: { threadId: string; invocationId: string }): Promise<{
    cvoAccepted: boolean;
    reviewerApproved: boolean;
  } | null>;
}

const trajectory = z
  .object({
    trajectoryId: z.string(),
    invocationId: z.string(),
    threadId: z.string(),
    catId: z.string(),
    taskContext: z.string().nullable(),
    searchEventIds: z.array(z.string()),
    filesRead: z.array(z.string()),
    filesModified: z.array(z.string()),
    outputVerified: z.boolean(),
    outputVerifiedSignals: z.array(z.string()),
    totalTokenCost: count,
    duration: count,
    createdAt: count,
    updatedAt: count,
  })
  .strict();

export const memoryRecallTrajectoryListResult = z.object({ trajectories: z.array(trajectory) }).strict();
export const memoryRecallTrajectoryVerifyPendingResult = z.object({ checked: count, verified: count }).strict();
export const memoryRecallTrajectorySignalsResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('missing') }).strict(),
  z.object({ status: z.literal('ok'), trajectoryId: z.string(), signals }).strict(),
]);
export type MemoryRecallTrajectoryListResult = z.infer<typeof memoryRecallTrajectoryListResult>;
export type MemoryRecallTrajectoryVerifyPendingResult = z.infer<typeof memoryRecallTrajectoryVerifyPendingResult>;
export type MemoryRecallTrajectorySignalsResult = z.infer<typeof memoryRecallTrajectorySignalsResult>;
