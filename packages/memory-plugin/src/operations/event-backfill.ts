import type { PluginMessagingHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { EventMemoryStore } from '../events/EventMemoryStore.js';
import { buildBackfillEvent, detectGradedMagicWords } from './magic-word-backfill.js';

/** Read the authenticated owner's delivered corpus through ordinary conversation ports. */
export async function backfillOwnedEvents(
  store: EventMemoryStore,
  source: { caller(): Promise<{ userId: string }>; assertCurrent(): Promise<void> },
  ports: {
    threads: Pick<PluginThreadHost, 'list' | 'readMessages'>;
    messaging: Pick<PluginMessagingHost, 'get'>;
  },
  governanceContent: string,
) {
  const { userId } = await source.caller();
  const { threads, messaging } = ports;
  const totals = { scanned: 0, marked: 0, skipped: 0, failed: 0 };
  const ids = new Set<string>();
  let beforeThread: { id: string; lastActiveAt: number } | undefined;
  for (;;) {
    await source.assertCurrent();
    const page = await threads.list({ limit: 50, ...(beforeThread ? { before: beforeThread } : {}) });
    for (const { id, createdBy } of page) {
      if (createdBy === userId || createdBy === 'system') ids.add(id);
    }
    const last = page.at(-1);
    if (!last || page.length < 50) break;
    beforeThread = { id: last.id, lastActiveAt: last.lastActiveAt };
  }
  for (const threadId of ids) {
    let before: { timestamp: number; id: string } | undefined;
    for (;;) {
      await source.assertCurrent();
      const positions = await threads.readMessages(threadId, { limit: 200, before });
      const first = positions[0];
      if (!first) break;
      before = { timestamp: first.timestamp, id: first.id };
      for (let offset = 0; offset < positions.length; offset += 8) {
        await source.assertCurrent();
        const items = positions.slice(offset, offset + 8);
        const messages = await Promise.all(items.map(({ id }) => messaging.get(id, { includeRoutingTargets: true })));
        await source.assertCurrent();
        for (const [index, message] of messages.entries()) {
          if (!message || message.id !== items[index]?.id || message.threadId !== threadId || message.userId !== userId ||
            (message.deliveryStatus !== undefined && message.deliveryStatus !== 'delivered')) continue;
          totals.scanned++;
          const authoredByOwner = message.from?.kind === 'user' || (!message.from && message.catId === null);
          for (const hit of detectGradedMagicWords(message.content, governanceContent, authoredByOwner)) {
            const record = buildBackfillEvent(message, hit);
            try {
              if (store.markEvent(record, userId).inserted) totals.marked++;
              else totals.skipped++;
            } catch (error) {
              store.appendDeadLetter(record, userId, String(error));
              totals.failed++;
            }
          }
        }
      }
    }
  }
  await source.assertCurrent();
  return totals;
}
