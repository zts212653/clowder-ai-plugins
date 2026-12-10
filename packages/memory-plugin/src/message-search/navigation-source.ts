import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  type MemoryMessageNavigationPort,
  type MessageNavigationSourceResult,
  messageNavigationSourceDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import type Database from 'better-sqlite3';

import { readMessagePassageState } from './message-passage-state.js';

const NAVIGATION_BUDGET_MS = 15_000;

/** Reopen exact coordinates using the canonical source and the current plugin index. */
export async function dispatchMessageNavigationSource(
  db: Database.Database,
  source: MemoryMessageNavigationPort,
  assertCurrent: () => Promise<void>,
  value: unknown,
  signal?: AbortSignal,
): Promise<MessageNavigationSourceResult> {
  const {
    input: { threadId, messageId, contentRevision, contextCount },
  } = messageNavigationSourceDispatchSchema.parse(value);
  const deadline = AbortSignal.timeout(NAVIGATION_BUDGET_MS);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  lifetime.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(lifetime, () => reject(lifetime.reason));
  });
  async function read<T>(work: () => Promise<T>) {
    lifetime.throwIfAborted();
    const result = await Promise.race([Promise.resolve().then(work), cancelled]);
    lifetime.throwIfAborted();
    return result;
  }

  const admitThread = () => read(() => source.admitNavigationThread({ threadId }));
  try {
    if ((await admitThread()).status === 'forbidden') return { status: 'forbidden' };
    if (!messageId) {
      await read(assertCurrent);
      return { status: 'available', target: { threadId }, updated: false };
    }

    const coordinate = { threadId, messageId };
    const docAnchor = 'thread-' + threadId;
    const passageId = 'msg-' + messageId;
    const indexedContent = db.prepare<[string, string], { content: string }>(
      'SELECT content FROM evidence_passages WHERE doc_anchor=? AND passage_id=?',
    );
    const indexCurrent = (revision: string) => {
      const row = indexedContent.get(docAnchor, passageId);
      return (
        !!row &&
        createHash('sha256').update(row.content).digest('hex') === revision &&
        readMessagePassageState(db, { docAnchor, passageId, content: row.content }).current
      );
    };
    const project = (id: string, includeBody: boolean) =>
      read(() => source.projectNavigationMessage({ threadId, messageId: id, includeBody }));
    const first = await project(messageId, false);
    if (!first || !indexCurrent(first.contentRevision)) return { status: 'missing' };
    const revision = first.contentRevision;
    const admission = {
      status: 'available' as const,
      target: { ...coordinate, contentRevision: revision },
      updated: contentRevision !== undefined && contentRevision !== revision,
    };
    if (contextCount === undefined) {
      const fresh = await project(messageId, false);
      await read(assertCurrent);
      return fresh?.contentRevision === revision && indexCurrent(revision) ? admission : { status: 'missing' };
    }

    const ids = await read(() => source.listNavigationFollowers({ ...coordinate, limit: contextCount }));
    const following = [];
    for (const id of ids.slice(0, contextCount)) {
      if (id === messageId) continue;
      const current = await project(id, true);
      if (
        current?.message?.threadId === threadId &&
        current.message.messageId === id &&
        current.message.contentRevision === current.contentRevision
      )
        following.push(current.message);
    }

    const body = await project(messageId, true);
    if ((await admitThread()).status === 'forbidden') return { status: 'forbidden' };
    const fresh = await project(messageId, false);
    await read(assertCurrent);
    if (
      fresh?.contentRevision !== revision ||
      body?.contentRevision !== revision ||
      body.message?.threadId !== threadId ||
      body.message.messageId !== messageId ||
      body.message.contentRevision !== revision ||
      !indexCurrent(revision)
    )
      return { status: 'missing' };
    return { ...admission, message: body.message, following };
  } finally {
    listener?.[Symbol.dispose]();
  }
}
