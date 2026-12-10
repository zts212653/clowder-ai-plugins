import type { TurnEndedPayload } from '@clowder-ai/plugin-contract';
import type {
  PluginActionContext,
  PluginMessagingHost,
  PluginPublishedMessage,
  PluginScheduledActionContext,
  PluginThreadHost,
} from '@clowder-ai/plugin-sdk';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { reflectionDateKey } from './household-date.js';
import { MemoryReflectionStore } from './MemoryReflectionStore.js';
import { extractPublicReflection, REFLECTION_DAILY_BUDGET } from './public-reflection-extractor.js';

export const PUBLIC_REFLECTION_SCHEDULE = 'f271-daily-context-reflection';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;

interface Checkpoint {
  id: number;
  threadId: string;
  catId: string;
  invocationId: string;
  messageId: string;
  sourceRevision: string;
  eventAt: number;
  role: 'user' | 'assistant';
}

function matchPublished(
  message: PluginPublishedMessage | null,
  scope: { ownerUserId: string; threadId: string; catId: string; invocationId: string; messageId: string },
  role: Checkpoint['role'],
): message is PluginPublishedMessage {
  if (
    !message ||
    message.id !== scope.messageId ||
    message.userId !== scope.ownerUserId ||
    message.threadId !== scope.threadId
  )
    return false;
  return role === 'user'
    ? message.from?.kind === 'user' && message.from.userId === scope.ownerUserId
    : message.from?.kind === 'agent' &&
        message.from.catId === scope.catId &&
        message.publication.responseInvocationId === scope.invocationId;
}

/** Candidate supply from exact published turn sources and the existing F271 ledger. */
export async function createPublishedReflectionRuntime(
  storage: Storage,
  deps: {
    ownerUserId: string;
    threads: Pick<PluginThreadHost, 'get'>;
    readPublished: NonNullable<PluginMessagingHost['readPublished']>;
    assertCurrent(): Promise<void>;
    now?: () => number;
  },
) {
  const { db } = storage;
  const { ownerUserId } = deps;
  if (!ownerUserId.trim()) throw new Error('Reflection owner is required');
  const now = deps.now ?? Date.now;
  const ledger = new MemoryReflectionStore(db);
  await storage.runWrite(async () => {
    await deps.assertCurrent();
    db.exec(`
      CREATE TABLE IF NOT EXISTS reflection_published_checkpoints (
        id INTEGER PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        cat_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        event_at INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')),
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processed','unavailable')),
        finished_at INTEGER,
        UNIQUE(owner_user_id, cat_id, thread_id, message_id, source_revision)
      );
      CREATE INDEX IF NOT EXISTS idx_reflection_published_pending
        ON reflection_published_checkpoints(owner_user_id, state, event_at, id);
    `);
  });
  const insert = db.prepare(`
    INSERT INTO reflection_published_checkpoints
      (owner_user_id, cat_id, thread_id, invocation_id, message_id, source_revision, event_at, role)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_user_id, cat_id, thread_id, message_id, source_revision) DO NOTHING
  `);
  const due = db.prepare<[string], Checkpoint>(`
    SELECT id, thread_id AS threadId, cat_id AS catId, invocation_id AS invocationId,
           message_id AS messageId, source_revision AS sourceRevision, event_at AS eventAt, role
    FROM reflection_published_checkpoints WHERE owner_user_id=? AND state='pending' ORDER BY event_at, id LIMIT 100
  `);
  const finish = db.prepare(`
    UPDATE reflection_published_checkpoints SET state=?, finished_at=?
    WHERE owner_user_id=? AND id=? AND state='pending'
  `);

  async function ownedThread(threadId: string) {
    const thread = await deps.threads.get(threadId);
    return thread?.createdBy === ownerUserId && !thread.systemManaged;
  }

  async function process(
    checkpoint: Checkpoint,
    stamp: { householdLocalDate: string; createdAt: string },
    signal: AbortSignal,
  ) {
    const { threadId, catId, invocationId, messageId, eventAt, role } = checkpoint;
    signal.throwIfAborted();
    const threadCurrent = await ownedThread(threadId);
    signal.throwIfAborted();
    const message = threadCurrent ? await deps.readPublished({ threadId, messageId }) : null;
    const current =
      matchPublished(message, { ownerUserId, threadId, catId, invocationId, messageId }, role) &&
      message.sourceRevision === checkpoint.sourceRevision;
    const sourceRef = { threadId, messageId, eventAt, ...(role === 'assistant' && { invocationId }) };
    const outputs = current ? extractPublicReflection({ role, content: message.content, sourceRef }) : [];
    return storage.runWrite(async () => {
      await deps.assertCurrent();
      signal.throwIfAborted();
      return db
        .transaction(() => {
          if (finish.run(current ? 'processed' : 'unavailable', now(), ownerUserId, checkpoint.id).changes === 0)
            return undefined;
          const batch = outputs.length
            ? ledger.acceptBatch({ ownerUserId, catId, ...stamp, budget: REFLECTION_DAILY_BUDGET, outputs })
            : undefined;
          return { batch, unavailable: current ? 0 : 1 };
        })
        .immediate();
    });
  }

  return {
    async capture(input: TurnEndedPayload, caller?: PluginActionContext) {
      const { assistantMessageRef, userMessageRef, catId, threadId, invocationId } = input;
      if (
        input.status !== 'completed' ||
        !assistantMessageRef ||
        input.ownerUserId !== ownerUserId ||
        caller?.userId !== ownerUserId ||
        caller.threadId !== threadId ||
        caller.catId !== catId ||
        caller.invocationId !== invocationId
      )
        return { queued: 0 };
      caller.signal?.throwIfAborted();
      await caller.assertCurrent();
      if (!(await ownedThread(threadId))) return { queued: 0 };
      caller.signal?.throwIfAborted();

      const assistant = await deps.readPublished({ threadId, messageId: assistantMessageRef });
      const actor = { ownerUserId, threadId, catId, invocationId };
      if (!matchPublished(assistant, { ...actor, messageId: assistantMessageRef }, 'assistant')) return { queued: 0 };
      caller.signal?.throwIfAborted();
      const user = await deps.readPublished({ threadId, messageId: userMessageRef });
      if (!matchPublished(user, { ...actor, messageId: userMessageRef }, 'user')) return { queued: 0 };
      return storage.runWrite(async () => {
        await caller.assertCurrent();
        caller.signal?.throwIfAborted();
        return db
          .transaction(() => {
            const question = insert.run(
              ownerUserId,
              catId,
              threadId,
              invocationId,
              user.id,
              user.sourceRevision,
              user.timestamp,
              'user',
            );
            const reply = insert.run(
              ownerUserId,
              catId,
              threadId,
              invocationId,
              assistant.id,
              assistant.sourceRevision,
              assistant.timestamp,
              'assistant',
            );
            return { queued: question.changes + reply.changes };
          })
          .immediate();
      });
    },

    async runDaily(context?: PluginScheduledActionContext) {
      const totals = { processed: 0, accepted: 0, duplicates: 0, rejected: 0, unavailable: 0 };
      if (context?.schedule.contributionId !== PUBLIC_REFLECTION_SCHEDULE) return totals;
      const { schedule, signal } = context;
      const localDay = reflectionDateKey(schedule.timeZone);
      const startedAt = now();
      const scheduledAt = schedule.scheduledAt === undefined ? startedAt : Date.parse(schedule.scheduledAt);
      const cutoff = localDay(scheduledAt);
      const householdLocalDate = localDay(startedAt);
      const createdAt = new Date(startedAt).toISOString();
      while (true) {
        signal.throwIfAborted();
        const batch = due.all(ownerUserId).filter(({ eventAt }) => localDay(eventAt) < cutoff);
        if (batch.length === 0) return totals;
        for (const checkpoint of batch) {
          const outcome = await process(checkpoint, { householdLocalDate, createdAt }, signal);
          if (!outcome) continue;
          totals.processed += 1;
          totals.unavailable += outcome.unavailable;
          totals.accepted += outcome.batch?.accepted.length ?? 0;
          totals.duplicates += outcome.batch?.duplicates.length ?? 0;
          totals.rejected += outcome.batch?.rejected.length ?? 0;
        }
      }
    },
  };
}
