import { isPluginDeliveryInput, type PluginMessageDelivery } from '@clowder-ai/plugin-contract';
import { z } from 'zod';
import type { SuperagentHost } from './runtime.js';

const id = z.string().trim().min(1).max(500);
// Stored by the plugin; members and conversations are its configuration (scopeSchema).
export const preferencesSchema = z.object({
  v: z.literal(1).default(1),
  name: z.string().min(1).max(80).default('我的助手'),
  enabled: z.boolean().default(false),
  started: z.boolean().default(false),
  responsibility: z.string().max(4000).default(''),
  // Older versions saved the scope here. A confirmed settings import copies it to Host configuration.
  coordinatorId: id.optional(),
  workerIds: z.array(id).optional(),
  threadIds: z.array(id).optional(),
});
// A multiple member / thread configuration value is a JSON array string of ids (the saved scope is an array).
const ids = z.preprocess((value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])), z.array(id));
const scopeSchema = z.object({ coordinatorId: id.optional(), workerIds: ids, threadIds: ids });
export type Preferences = z.infer<typeof preferencesSchema> & z.infer<typeof scopeSchema>;
export async function readPreferences(host: SuperagentHost): Promise<Preferences> {
  const [row, coordinatorId, workerIds, threadIds] = await Promise.all([
    host.storage.get('preferences'),
    host.config.get('coordinatorId'),
    host.config.get('workerIds'),
    host.config.get('threadIds'),
  ]);
  const saved = preferencesSchema.parse(row?.value ?? {});
  return {
    ...saved,
    ...scopeSchema.parse({ coordinatorId, workerIds, threadIds }),
  };
}
export async function editPreferences(
  host: SuperagentHost,
  update: (value: z.infer<typeof preferencesSchema>) => z.infer<typeof preferencesSchema>,
  current: () => Promise<void>,
) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await host.storage.get('preferences');
    const next = update(preferencesSchema.parse(row?.value ?? {}));
    await current();
    if ((await host.storage.compareAndSet('preferences', row?.revision ?? null, next)).applied) return next;
  }
  throw new Error('设置正在更新，请重试本次选择');
}
export const runtimeSchema = z
  .object({
    mainThreadId: id.optional(),
    coordinationThreadId: id.optional(),
    error: z.string().optional(),
    /** Command-center chat mirror cursor (last mirrored message timestamp). */
    chatSince: z.number().optional(),
    /** Throttle for the zero-LLM patrol. */
    lastPatrolAt: z.number().optional(),
    patrolNotice: z.object({ id, text: z.string() }).optional(),
    /** Last commander wake and the daily budget counters. */
    commanderWakeAt: z.number().optional(),
    wakeDay: z.string().optional(),
    wakeCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export const inboxSchema = z
  .object({
    // Only persisted pre-reason inboxes are normalized; live observe() stays strict.
    delivery: z.preprocess(
      (v) =>
        v !== null && typeof v === 'object' && 'kind' in v && v.kind === 'message' && !Object.hasOwn(v, 'reason')
          ? { ...v, reason: 'subscription' }
          : v,
      z.custom<PluginMessageDelivery>((v) => isPluginDeliveryInput(v) && v.kind === 'message'),
    ),
    phase: z.enum(['pending', 'routed', 'confirming', 'failed', 'done']),
    attempt: z.number().int().nonnegative().default(0),
    wakeMessageId: id.optional(),
    confirmedBy: id.optional(),
    consoleIntent: z.enum(['reply', 'route_work']).optional(),
    coordinationThreadId: id.optional(),
    receivedAt: z.number(),
  })
  .strict();
export const decisionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('start'),
      title: z.string().min(1).max(180),
      outcome: z.string().min(1).max(4000),
      workerId: id,
      questionId: id.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('follow_up'),
      workId: id,
      content: z.string().min(1).max(16000),
      questionId: id.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('ask'),
      workId: id.optional(),
      content: z.string().min(1).max(4000),
    })
    .strict(),
  z
    .object({
      kind: z.literal('deliver'),
      workId: id,
      content: z.string().min(1).max(16000),
    })
    .strict(),
  z.object({ kind: z.literal('accept'), workId: id }).strict(),
  z
    .object({
      kind: z.literal('ignore'),
      reason: z.string().min(1).max(1000),
      questionId: id.optional(),
    })
    .strict(),
]);
export const planSchema = z
  .object({
    eventId: id,
    decisions: z.array(decisionSchema).min(1).max(10),
    applied: z.boolean().default(false),
  })
  .strict();
export const workSchema = z
  .object({
    key: id,
    title: z.string(),
    outcome: z.string(),
    workerId: id,
    threadId: id,
    sourceThreadId: id,
    sourceMessageId: id,
    taskId: id.optional(),
    deliveredMessageId: id.optional(),
  })
  .strict();
export type WorkLink = z.infer<typeof workSchema>;
export const reportSchema = z
  .object({
    workId: id,
    reportId: id,
    kind: z.enum(['progress', 'question', 'result', 'error']),
    content: z.string().min(1).max(16000),
    applied: z.boolean().default(false),
    invocationId: id,
  })
  .strict();
export const questionSchema = z
  .object({
    id,
    workId: id.optional(),
    sourceThreadId: id,
    content: z.string(),
    kind: z.literal('result').optional(),
    resolved: z.boolean().default(false),
  })
  .strict();
/**
 * A blocker is a derived fact, not a stored opinion: the patrol recomputes it
 * from the source on every pass. `verifyRule` names the source to re-read and
 * `autoCloseWhen` names the condition under which it disappears, so a merged PR
 * cannot leave a stale "waiting for you" row behind.
 */
export const blockerKindSchema = z.enum(['approval', 'window', 'external', 'member', 'conflict']);
export const blockerSchema = z
  .object({
    id,
    kind: blockerKindSchema,
    title: z.string().min(1).max(300),
    detail: z.string().max(4000),
    /** The one action that moves this blocker: shown as the row's primary button. */
    actionLabel: z.string().min(1).max(80),
    /** Machine-readable action the console dispatches; validated before it runs. */
    actionKind: z.enum(['open_review', 'request_window', 'nudge', 'wait', 'rebind']),
    workId: id.optional(),
    threadId: id.optional(),
    /** Evidence the blocker was derived from, e.g. message:<id> or task:<id>. */
    sourceRef: z.string().min(1).max(500),
    /** Human sentence naming which source gets re-read on the next patrol. */
    verifyRule: z.string().min(1).max(500),
    /** Human sentence naming when this row closes itself. */
    autoCloseWhen: z.string().min(1).max(500),
    /** Last time the source was actually re-read (not when the row was written). */
    verifiedAt: z.number(),
    firstSeenAt: z.number(),
    status: z.enum(['open', 'resolved', 'stale']),
    /** Snooze deadline: the patrol keeps verifying but stops surfacing it. */
    snoozedUntil: z.number().optional(),
    dismissedAt: z.number().optional(),
  })
  .strict();
export type Blocker = z.infer<typeof blockerSchema>;

/** Owner-facing decision on one artifact version; a new revision reopens review. */
export const reviewSchema = z
  .object({
    id,
    title: z.string().min(1).max(300),
    artifactKind: z.enum(['plan', 'prototype', 'release']),
    revision: z.string().min(1).max(200),
    sourceRef: z.string().min(1).max(500),
    threadId: id.optional(),
    workId: id.optional(),
    status: z.enum(['pending', 'approved', 'changes_requested', 'deferred', 'superseded']),
    createdAt: z.number(),
    decidedAt: z.number().optional(),
    note: z.string().max(4000).optional(),
  })
  .strict();
export type Review = z.infer<typeof reviewSchema>;

/**
 * A chat command that would change something is recorded as a proposal first.
 * Nothing executes until the owner confirms the exact proposal the console shows.
 */
export const proposalSchema = z
  .object({
    id,
    createdAt: z.number(),
    /** The owner's original words, kept verbatim for the audit trail. */
    command: z.string().min(1).max(4000),
    kind: z.enum(['route_work', 'nudge', 'snooze', 'wake_member', 'reply']),
    summary: z.string().min(1).max(1000),
    payload: z.record(z.string(), z.unknown()).default({}),
    status: z.enum(['pending', 'confirmed', 'applied', 'rejected', 'expired']),
    confirmedBy: id.optional(),
    appliedAt: z.number().optional(),
    result: z.string().max(1000).optional(),
  })
  .strict();
export type Proposal = z.infer<typeof proposalSchema>;

/** Append-only audit trail shared by the patrol, the commander and owner actions. */
export const auditSchema = z
  .object({
    id,
    at: z.number(),
    actor: z.enum(['owner', 'patrol', 'commander', 'worker', 'system']),
    action: z.string().min(1).max(120),
    summary: z.string().min(1).max(2000),
    refs: z.array(z.string()).default([]),
  })
  .strict();
export type Audit = z.infer<typeof auditSchema>;

const queueSchema = z.object({
  inbox: z.array(id).default([]),
  plans: z.array(id).default([]),
  reports: z.array(id).default([]),
  works: z.array(id).default([]),
  questions: z.array(id).default([]),
  blockers: z.array(id).default([]),
  closedBlockers: z.array(id).default([]),
  reviews: z.array(id).default([]),
  artifacts: z.array(id).default([]),
  proposals: z.array(id).default([]),
  audits: z.array(id).default([]),
});
type QueueKind = keyof z.infer<typeof queueSchema>;

/** Small durable pending index; historical events stay intact and are not scanned every tick. */
export async function editQueue(host: SuperagentHost, kind: QueueKind, id: string, add: boolean) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await host.storage.get('queue');
    const queue = queueSchema.parse(row?.value ?? {});
    const next = add ? [...new Set([...queue[kind], id])] : queue[kind].filter((entry) => entry !== id);
    if (JSON.stringify(next) === JSON.stringify(queue[kind])) return;
    const written = await host.storage.compareAndSet('queue', row?.revision ?? null, { ...queue, [kind]: next });
    if (written.applied) return;
  }
  throw new Error('Superagent pending index is busy; retry the original delivery');
}

export async function queued<T>(host: SuperagentHost, kind: QueueKind, prefix: string, schema: z.ZodType<T>) {
  const queue = queueSchema.parse((await host.storage.get('queue'))?.value ?? {});
  const entries: T[] = [];
  // Storage crosses the execution RPC boundary; a retained backlog must not fan out into one request per record.
  for (const id of queue[kind]) {
    const entry = await read(host, `${prefix}${id}`, schema);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
}

export async function read<T>(host: SuperagentHost, key: string, schema: z.ZodType<T>) {
  const row = await host.storage.get(key);
  return row ? schema.parse(row.value) : undefined;
}

/** Queue kind and storage prefix for each durable record family. */
const family = {
  work: { kind: 'works', prefix: 'work:' },
  question: { kind: 'questions', prefix: 'question:' },
  blocker: { kind: 'blockers', prefix: 'blocker:' },
  closedBlocker: { kind: 'closedBlockers', prefix: 'closed-blocker:' },
  review: { kind: 'reviews', prefix: 'review:' },
  artifact: { kind: 'artifacts', prefix: 'artifact:' },
  proposal: { kind: 'proposals', prefix: 'proposal:' },
  audit: { kind: 'audits', prefix: 'audit:' },
} as const satisfies Record<string, { kind: QueueKind; prefix: string }>;
export type Family = keyof typeof family;

export function records<T>(host: SuperagentHost, name: Family, schema: z.ZodType<T>) {
  return queued(host, family[name].kind, family[name].prefix, schema);
}

/** Read one durable record by its bare identifier. */
export function record<T>(host: SuperagentHost, name: Family, id: string, schema: z.ZodType<T>) {
  return read(host, `${family[name].prefix}${id}`, schema);
}

/** Write one durable record by its bare identifier. */
export function writeRecord<T>(host: SuperagentHost, name: Family, id: string, value: T) {
  return host.storage.set(`${family[name].prefix}${id}`, value);
}

/** Add or remove one identifier from a family index. */
export function editIndex(host: SuperagentHost, name: Family, id: string, add: boolean) {
  return editQueue(host, family[name].kind, id, add);
}

export async function saveOnce<T extends { applied: boolean }>(host: SuperagentHost, key: string, value: T) {
  const result = await host.storage.compareAndSet(key, null, value);
  if (!result.applied) {
    const before = await host.storage.get(key);
    const { applied: _previousPhase, ...previous } = z
      .object({ applied: z.boolean() })
      .passthrough()
      .parse(before?.value);
    const { applied: _nextPhase, ...next } = value;
    if (JSON.stringify(previous) !== JSON.stringify(next)) throw new Error('Superagent operation ID conflict');
  }
}
