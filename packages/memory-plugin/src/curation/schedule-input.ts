import type { CurationReadBatch } from '@clowder-ai/plugin-memory-contract/curation';

type Scanned = CurationReadBatch['scannedMessages'];
type Eligibility = {
  pending_message_count: number;
  pending_token_count: number;
  pending_signal_flags: number;
  carry_over: number;
  last_abstractive_at: string | null;
};

export function dailyCurationDue(state: Eligibility, timeZone: string, now: number) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(now));
  if (state.pending_message_count <= 0 || hour < 4) return false;
  if (!state.last_abstractive_at) return true;
  const date = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return date.format(Date.parse(state.last_abstractive_at)) !== date.format(now);
}

export function eligible(state: Eligibility, activity: number | null, startedAt: number | null, now: number, daily: boolean) {
  if (startedAt && (activity === null || activity < startedAt)) return false;
  if (daily) return state.pending_message_count > 0;
  if (activity !== null && now - activity < 10 * 60_000) return false;
  const bypass = Boolean(state.pending_signal_flags & 7) || state.carry_over === 1;
  if (!bypass && state.pending_message_count < 20 && state.pending_token_count < 1500) return false;
  return bypass || !state.last_abstractive_at || now - Date.parse(state.last_abstractive_at) >= 2 * 3_600_000;
}

export function pendingAmounts(rows: Scanned, scanIncomplete = false) {
  return { count: rows.length + Number(scanIncomplete), tokens: rows.reduce((sum, row) => sum + row.tokenCount, 0) };
}

/** Stop before the first uncovered model row. Historical work cannot subtract newer live counters. */
export function inputSettlement(batch: CurationReadBatch, coveredCount: number, canonicalWatermark?: string | null) {
  const unread = batch.messages[coveredCount];
  const boundary = unread ? batch.scannedMessages.findIndex((row) => row.id === unread.id) : batch.scannedMessages.length;
  if (boundary <= 0) return null;
  const cursor = batch.scannedMessages[boundary - 1].cursor;
  if (canonicalWatermark && cursor <= canonicalWatermark) return null;
  const afterWatermark = (rows: Scanned) => canonicalWatermark
    ? rows.filter((row) => row.cursor > canonicalWatermark)
    : rows;
  return {
    cursor,
    processed: pendingAmounts(afterWatermark(batch.scannedMessages.slice(0, boundary))),
    pending: pendingAmounts(afterWatermark(batch.scannedMessages.slice(boundary)), batch.scanIncomplete),
  };
}
