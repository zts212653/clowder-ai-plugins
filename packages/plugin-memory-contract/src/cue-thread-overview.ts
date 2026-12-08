import { z } from 'zod';
import type { CurationMessageFrame, CurationNativeUsage } from './curation.js';

const threadId = z.string().min(1);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const memoryThreadOverviewSchema = z
  .object({
    threadId,
    title: z.string(),
    summary: z.string(),
    revision,
    directoryLine: z.string(),
    sources: z
      .object({ threadId, messageId: z.string().min(1) })
      .strict()
      .array(),
    legacy: z.boolean(),
  })
  .strict();
export type MemoryThreadOverview = z.infer<typeof memoryThreadOverviewSchema>;
export const memoryThreadOverviewBackgroundSchema = z
  .object({
    overview: memoryThreadOverviewSchema,
    reason: z.string().max(400),
    background: z.string().max(500),
    sourceIds: z.string().array().min(1),
  })
  .strict();
export type MemoryThreadOverviewBackground = z.infer<typeof memoryThreadOverviewBackgroundSchema>;
export const memoryThreadOverviewDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('cue.thread_overview.resolve'), input: z.object({}).strict() }).strict(),
  z
    .object({
      operation: z.literal('cue.thread_overview.read'),
      input: z.object({ threadId, expectedRevision: revision }).strict(),
    })
    .strict(),
]);
export const memoryThreadOverviewResolveResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), records: memoryThreadOverviewBackgroundSchema.array().max(6) }).strict(),
  z.object({ status: z.literal('not_available'), records: z.tuple([]) }).strict(),
]);
export const memoryThreadOverviewReadResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), payload: memoryThreadOverviewSchema.extend({ caution: z.string() }) }).strict(),
  z
    .object({
      status: z.literal('not_available'),
      invalidationReason: z.enum(['scope_revoked', 'source_forgotten', 'source_corrected']),
    })
    .strict(),
]);
export type MemoryThreadOverviewResolveResult = z.infer<typeof memoryThreadOverviewResolveResultSchema>;
export type MemoryThreadOverviewReadResult = z.infer<typeof memoryThreadOverviewReadResultSchema>;

export interface MemoryThreadOverviewPort {
  /** Rechecks the exact first canonical, still owner-visible opening admitted by the Host. */
  readOpening(): Promise<CurationMessageFrame | null>;
  listReadableThreads(): Promise<readonly { threadId: string; title: string }[]>;
  readThread(input: { threadId: string }): Promise<{ threadId: string; title: string } | null>;
  readRecentMessages(input: { threadId: string }): Promise<{
    allCurationReadable: boolean;
    rows: readonly { messageId: string; speaker: string; text: string; consumerReadable: boolean }[];
  }>;
  hasReadableSources(input: { threadId: string; messageIds: string[] }): Promise<boolean>;
  invokeNative(input: { prompt: string; instructions: string }): Promise<{
    text: string;
    success: boolean;
    modelId: string;
    elapsedMs: number;
    usage?: CurationNativeUsage;
  }>;
}
