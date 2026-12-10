import { randomUUID } from 'node:crypto';
import {
  DEFERRED_PERSON_DAILY_BATCH_LIMIT,
  DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS,
  type DeferredPersonMemoryReceipt,
  type MemoryDeferredPersonDailyPort,
  deferredPersonDailyScheduleInputSchema,
  deferredPersonMemoryReceiptSchema,
  getDeferredPersonDailySlot,
} from '@clowder-ai/plugin-memory-contract/people';
import {
  deferredPersonMemoryTriggerContent,
  type DeferredPersonMemoryDailyItem,
} from '../people/deferred-person-daily-presentation.js';

export async function runDeferredPersonDaily(
  native: MemoryDeferredPersonDailyPort,
  value: unknown,
  signal?: AbortSignal,
  claimId: () => string = randomUUID,
) {
  deferredPersonDailyScheduleInputSchema.parse(value);
  signal?.throwIfAborted();
  const { ownerUserId, timeZone, now, scheduledAt } = await native.scheduleScope();
  const localDay = getDeferredPersonDailySlot(scheduledAt ?? now, timeZone);
  if (!localDay || !(await native.openDailyOccurrence({ localDay }))) return { processed: 0 };
  const ready = deferredPersonMemoryReceiptSchema
    .array()
    .max(DEFERRED_PERSON_DAILY_BATCH_LIMIT)
    .parse(await native.listReady({ limit: DEFERRED_PERSON_DAILY_BATCH_LIMIT }));
  const receipts: DeferredPersonMemoryReceipt['receiptId'][] = [];
  for (const receipt of ready) {
    signal?.throwIfAborted();
    if (receipt.ownerUserId !== ownerUserId) throw new Error('F276 deferred owner binding changed');
    if (
      receipt.state === 'claimed' &&
      receipt.claimId &&
      receipt.claimUntil !== undefined &&
      receipt.claimUntil <= now
    ) {
      await native.expireClaim({ receiptId: receipt.receiptId, claimId: receipt.claimId });
      continue;
    }
    if (receipt.state === 'deferred') receipts.push(receipt.receiptId);
  }
  if (!receipts.length) return { processed: 0 };
  const processor = await native.admitProcessor();
  if (!processor) return { processed: 0 };
  const active = new Map<DeferredPersonMemoryReceipt['receiptId'], string>();
  const items: DeferredPersonMemoryDailyItem[] = [];
  try {
    for (const receiptId of new Set(receipts)) {
      signal?.throwIfAborted();
      const latest = deferredPersonMemoryReceiptSchema.nullable().parse(await native.readReceipt({ receiptId }));
      if (
        !latest ||
        latest.ownerUserId !== ownerUserId ||
        latest.receiptId !== receiptId ||
        latest.state !== 'deferred'
      )
        continue;
      const ref = { receiptId, claimId: claimId() };
      const claimed = await native.claimReceipt({ ...ref, leaseMs: DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS });
      if (!claimed) continue;
      active.set(receiptId, ref.claimId);
      const row = deferredPersonMemoryReceiptSchema.parse(claimed);
      if (
        row.ownerUserId !== ownerUserId ||
        row.receiptId !== receiptId ||
        row.claimId !== ref.claimId ||
        row.state !== 'claimed' ||
        row.processorCatId !== processor.catId ||
        row.processingThreadId !== processor.threadId ||
        !row.originMessageRef ||
        !row.subject ||
        !row.registryBinding ||
        !row.sourceCoordinates
      ) {
        throw new Error('F276 daily receipt claim does not match the exact scheduled processor');
      }
      if (row.writeOpportunityLineage) {
        const reentry = await native.prepareReentry(ref);
        if (reentry !== 'prepared') {
          if (reentry === 'retry_later') await native.releaseClaim(ref);
          active.delete(receiptId);
          continue;
        }
      }
      items.push({
        receiptId,
        claimId: ref.claimId,
        originMessageRef: row.originMessageRef,
        subject: row.subject,
        registryBinding: row.registryBinding,
        sourceCoordinates: row.sourceCoordinates,
        writeOpportunityLineage: row.writeOpportunityLineage,
      });
    }
    if (!items.length) return { processed: 0 };
    signal?.throwIfAborted();
    const claims = items.map(({ receiptId, claimId }) => ({ receiptId, claimId }));
    const { messageId } = await native.deliver({ claims, content: deferredPersonMemoryTriggerContent(items) });
    for (const ref of claims) {
      signal?.throwIfAborted();
      if (!(await native.bindProcessingMessage({ ...ref, messageId })))
        throw new Error('F276 daily receipt ' + ref.receiptId + ' could not bind its processing message');
    }
    return { processed: claims.length };
  } catch (error) {
    await Promise.allSettled([...active].map(([receiptId, claimId]) => native.releaseClaim({ receiptId, claimId })));
    throw error;
  }
}
