import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import {
  type DeferredPersonMemoryReceipt, captureCandidateIdSchema,
  deferredPersonMemoryReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { encodePeopleStorageCoordinate } from './people-private-coordinate.js';
import { readC2DeferredReceiptExport } from './people-deferred-receipt-import.js';
import { deferredOwnerRevision } from '../operations/people-deferred-read.js';
import { deferredReceiptLineageMarker, parsePersonMemoryDeltaLineageMarker } from './person-memory-delta-lineage.js';

type Write = <T>(work: () => T | Promise<T>) => Promise<T>;
type Row = { raw: string; ready_at: number | null };
type Scoped = { ownerUserId: string; receiptId: string };
type Claim = Scoped & { claimId: string; now: number };
type Processor = Claim & { processorCatId: string; processingThreadId: string };
type Message = Processor & { processingMessageId: string };
type Invocation = Message & { processorInvocationId: string };
type Dispose = Processor & { processorInvocationId: string; disposition: 'awaiting_confirmation' | 'insufficient_evidence' };
type Matched = Pick<DeferredPersonMemoryReceipt, 'claimId' | 'processorCatId' | 'processingThreadId' | 'processorInvocationId' | 'processingMessageId'>;

const dedupe = (id: string) => encodePeopleStorageCoordinate({ family: 'deferredDedupe', id });
const missing = { outcome: 'not_available' } as const;
const conflict = { outcome: 'conflict' } as const;
const stale = { outcome: 'stale_revision' } as const;
const absent = { outcome: 'already_absent' } as const;
const live = (receipt: DeferredPersonMemoryReceipt, now: number) =>
  receipt.state === 'claimed' && (receipt.claimUntil ?? 0) > now;
const normalized = deferredPersonMemoryReceiptSchema.parse;
const sameOpportunity = (left: DeferredPersonMemoryReceipt, right: DeferredPersonMemoryReceipt) =>
  isDeepStrictEqual(left.writeOpportunityLineage, right.writeOpportunityLineage) &&
  isDeepStrictEqual(left.writeOpportunityReceipt, right.writeOpportunityReceipt);

function unclaimed(receipt: DeferredPersonMemoryReceipt, state: 'deferred' | 'awaiting_confirmation', updatedAt: number) {
  return normalized({
    ...receipt, state, updatedAt, claimId: undefined, claimUntil: undefined, processorCatId: undefined,
    processingThreadId: undefined, processingMessageId: undefined, processorInvocationId: undefined,
  });
}

function closed(
  receipt: DeferredPersonMemoryReceipt, state: 'withdrawn' | 'not_actionable' | 'proposed', updatedAt: number,
  result: Pick<DeferredPersonMemoryReceipt, 'resolution' | 'proposalId' | 'ownerForget'> = {},
) {
  const { receiptId, ownerUserId, requesterCatId, dedupeHash, writeOpportunityLineage, retention, createdAt } = receipt;
  return normalized({
    receiptId, ownerUserId, requesterCatId, dedupeHash, writeOpportunityLineage, state, retention, createdAt, updatedAt, ...result,
  });
}

type Reentry = { receiptId: string; payload: string };

export function createPrivateDeferredReceipts(db: Database.Database, runWrite: Write) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS people_deferred_receipt (
      receipt_id TEXT PRIMARY KEY, owner TEXT NOT NULL, raw TEXT NOT NULL, ready_at INTEGER,
      binding_kind TEXT, binding_ref TEXT, proposal_id TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS people_deferred_owner ON people_deferred_receipt(owner, receipt_id);
    CREATE INDEX IF NOT EXISTS people_deferred_ready ON people_deferred_receipt(owner, ready_at, receipt_id)
      WHERE ready_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS people_deferred_binding ON people_deferred_receipt(owner, binding_kind, binding_ref, receipt_id)
      WHERE binding_kind IS NOT NULL;
    CREATE INDEX IF NOT EXISTS people_deferred_proposal ON people_deferred_receipt(owner, proposal_id)
      WHERE proposal_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS people_deferred_reentry (
      owner TEXT NOT NULL, message_id TEXT NOT NULL, receipt_id TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(owner, message_id, receipt_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS people_deferred_reentry_receipt ON people_deferred_reentry(owner, receipt_id);
    CREATE TABLE IF NOT EXISTS people_deferred_daily_occurrence (
      owner TEXT NOT NULL, local_day TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(owner, local_day)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS people_deferred_legacy_import (
      owner TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS people_private_value (
      owner TEXT NOT NULL, coordinate TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner, coordinate)
    ) WITHOUT ROWID;
  `);
  const addReentry = db.prepare('INSERT OR IGNORE INTO people_deferred_reentry VALUES (?,?,?,?)');
  const dropReentry = db.prepare('DELETE FROM people_deferred_reentry WHERE owner=? AND receipt_id=?');
  const reentriesFor = db.prepare<[string, string], { receiptId: string; payload: string; raw: string }>(`
    SELECT b.receipt_id AS receiptId, b.payload, r.raw
    FROM people_deferred_reentry b JOIN people_deferred_receipt r ON r.owner=b.owner AND r.receipt_id=b.receipt_id
    WHERE b.owner=? AND b.message_id=? ORDER BY b.receipt_id
  `);
  const byId = db.prepare<[string, string], Row>('SELECT raw, ready_at FROM people_deferred_receipt WHERE owner=? AND receipt_id=?');
  const ownerOf = db.prepare<[string], string>('SELECT owner FROM people_deferred_receipt WHERE receipt_id=?').pluck();
  const upsert = db.prepare(`
    INSERT INTO people_deferred_receipt (receipt_id, owner, raw, ready_at, binding_kind, binding_ref, proposal_id)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(receipt_id) DO UPDATE SET
      raw=excluded.raw, ready_at=excluded.ready_at, binding_kind=excluded.binding_kind, binding_ref=excluded.binding_ref,
      proposal_id=excluded.proposal_id WHERE owner=excluded.owner
  `);
  const discard = db.prepare('DELETE FROM people_deferred_receipt WHERE owner=? AND receipt_id=?');
  const markerFor = db.prepare<[string, string], string>(
    'SELECT value FROM people_private_value WHERE owner=? AND coordinate=?',
  ).pluck();
  const remember = db.prepare('INSERT OR REPLACE INTO people_private_value (owner,coordinate,value) VALUES (?,?,?)');
  const forget = db.prepare('DELETE FROM people_private_value WHERE owner=? AND coordinate=? AND value IN (?,?)');
  const readyRows = db.prepare<[string, number], string>(`
    SELECT raw FROM people_deferred_receipt WHERE owner=? AND ready_at IS NOT NULL ORDER BY ready_at, receipt_id LIMIT ?
  `).pluck();
  const expireDailyOccurrences = db.prepare('DELETE FROM people_deferred_daily_occurrence WHERE owner=? AND expires_at<=?');
  const openDailyOccurrence = db.prepare('INSERT OR IGNORE INTO people_deferred_daily_occurrence VALUES (?,?,?)');
  const ownerRows = db.prepare<[string, number], string>(
    'SELECT raw FROM people_deferred_receipt WHERE owner=? ORDER BY receipt_id LIMIT 201 OFFSET ?',
  ).pluck();
  const boundRows = db.prepare<[string, string, string], string>(
    'SELECT raw FROM people_deferred_receipt WHERE owner=? AND binding_kind=? AND binding_ref=?',
  ).pluck();
  const proposalRows = db.prepare<[string, string], string>(
    'SELECT raw FROM people_deferred_receipt WHERE owner=? AND proposal_id=?',
  ).pluck();
  const lineageRows = db.prepare<[string, string], string>(
    "SELECT raw FROM people_deferred_receipt WHERE owner=? AND json_extract(raw, '$.writeOpportunityLineage.dedupeLineage')=?",
  ).pluck();
  const parse = (raw: string) => normalized(JSON.parse(raw));
  const locate = (ownerUserId: string, receiptId: string) => byId.get(ownerUserId, receiptId);
  const getRaw = (ownerUserId: string, receiptId: string) => locate(ownerUserId, receiptId)?.raw ?? null;
  type Commit = () => { error: string; reason?: string } | undefined;
  const transaction = <T>(work: () => T, assertCurrent?: () => Promise<void>) => runWrite(async () => {
    await assertCurrent?.();
    return db.transaction(work).immediate();
  });
  const save = (receipt: DeferredPersonMemoryReceipt, readyAt: number | null) => {
    upsert.run(receipt.receiptId, receipt.ownerUserId, JSON.stringify(receipt), readyAt,
      receipt.registryBinding?.kind ?? null, receipt.registryBinding?.ref ?? null, receipt.proposalId ?? null);
    if (!receipt.processingMessageId) dropReentry.run(receipt.ownerUserId, receipt.receiptId);
  };
  const clearMarker = (receipt: DeferredPersonMemoryReceipt) =>
    forget.run(receipt.ownerUserId, dedupe(receipt.dedupeHash), deferredReceiptLineageMarker(receipt.receiptId), receipt.receiptId);
  const mutate = <T>(
    input: Scoped,
    change: (receipt: DeferredPersonMemoryReceipt | null, readyAt: number | null) => T,
    assertCurrent?: () => Promise<void>,
  ) => transaction(() => {
    const row = locate(input.ownerUserId, input.receiptId);
    return change(row ? parse(row.raw) : null, row?.ready_at ?? null);
  }, assertCurrent);

  function bind(input: Message | Invocation, assertCurrent?: () => Promise<void>) {
    return mutate(input, (receipt, ready) => {
      if (!receipt) return missing;
      if (!live(receipt, input.now) || receipt.claimId !== input.claimId ||
        receipt.processorCatId !== input.processorCatId || receipt.processingThreadId !== input.processingThreadId)
        return conflict;
      const invocation = 'processorInvocationId' in input;
      if (invocation && receipt.processingMessageId !== input.processingMessageId) return conflict;
      const field = invocation ? 'processorInvocationId' : 'processingMessageId';
      const expected = invocation ? input.processorInvocationId : input.processingMessageId;
      if (receipt[field]) return receipt[field] === expected ? { outcome: 'replayed' as const, receipt } : conflict;
      const next = normalized({ ...receipt, [field]: expected, updatedAt: input.now });
      save(next, ready);
      return { outcome: 'bound' as const, receipt: next };
    }, assertCurrent);
  }

  return {
    openDailyOccurrence(ownerUserId: string, localDay: string, now: number, assertCurrent: () => Promise<void>) {
      return transaction(() => {
        expireDailyOccurrences.run(ownerUserId, now);
        return openDailyOccurrence.run(ownerUserId, localDay, now + 3 * 86_400_000).changes === 1;
      }, assertCurrent);
    },
    async importHistorical(dataPath: string) {
      const owners = await readC2DeferredReceiptExport(dataPath);
      if (!owners.length) return;
      await transaction(() => {
        const imported = db.prepare<[string], string>('SELECT fingerprint FROM people_deferred_legacy_import WHERE owner=?').pluck();
        const mark = db.prepare('INSERT INTO people_deferred_legacy_import (owner, fingerprint) VALUES (?,?)');
        const insertMarker = db.prepare('INSERT OR IGNORE INTO people_private_value (owner, coordinate, value) VALUES (?,?,?)');
        for (const batch of owners) {
          const { ownerUserId, receipts, markers } = batch;
          const fingerprint = createHash('sha256').update(JSON.stringify(batch)).digest('hex');
          const prior = imported.get(ownerUserId);
          if (prior) {
            if (prior !== fingerprint) throw new Error('legacy deferred export changed after import');
            continue;
          }
          for (const { raw, receipt, readyAt } of receipts) {
            const locatedOwner = ownerOf.get(receipt.receiptId);
            if (locatedOwner) {
              if (locatedOwner !== ownerUserId || getRaw(ownerUserId, receipt.receiptId) !== raw)
                throw new Error('legacy deferred receipt conflicts with private state');
              continue;
            }
            upsert.run(receipt.receiptId, ownerUserId, raw, readyAt,
              receipt.registryBinding?.kind ?? null, receipt.registryBinding?.ref ?? null, receipt.proposalId ?? null);
          }
          for (const [dedupeHash, marker] of markers) insertMarker.run(ownerUserId, dedupe(dedupeHash), marker);
          mark.run(ownerUserId, fingerprint);
        }
      });
    },
    get(ownerUserId: string, receiptId: string) {
      const raw = getRaw(ownerUserId, receiptId);
      return raw ? parse(raw) : null;
    },
    getRaw,
    listBound(ownerUserId: string, kind: 'registered_person' | 'registered_entity', ref: string) {
      return boundRows.all(ownerUserId, kind, ref).map(parse);
    },
    listByProposal(ownerUserId: string, proposalId: string) {
      return proposalRows.all(ownerUserId, proposalId).map(parse);
    },
    listByLineage(ownerUserId: string, lineage: string) {
      return lineageRows.all(ownerUserId, lineage).map(parse);
    },
    purgeFromPersonClosure(ownerUserId: string, receiptIds: ReadonlySet<string>) {
      if (!db.inTransaction) throw new Error('Person forget requires the private SQLite transaction');
      for (const receiptId of receiptIds) {
        discard.run(ownerUserId, receiptId);
        dropReentry.run(ownerUserId, receiptId);
      }
    },
    scan(ownerUserId: string, cursor: string) {
      const offset = Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) return { records: [], nextCursor: null };
      const rows = ownerRows.all(ownerUserId, offset);
      return { records: rows.slice(0, 200), nextCursor: rows.length > 200 ? String(offset + 200) : null };
    },
    listReady(ownerUserId: string, limit: number, now = Date.now()) {
      const bounded = Math.max(0, Math.min(50, Math.trunc(limit)));
      return readyRows.all(ownerUserId, bounded * 3).map(parse)
        .filter((r) => r.state === 'deferred' || (r.state === 'claimed' && (r.claimUntil ?? Infinity) <= now))
        .slice(0, bounded);
    },
    stage(receipt: DeferredPersonMemoryReceipt, assertCurrent?: () => Promise<void>, commit?: Commit) {
      return transaction(() => {
        const { ownerUserId, receiptId, dedupeHash } = receipt;
        if (receipt.state !== 'deferred' && receipt.state !== 'awaiting_confirmation') return conflict;
        const existing = getRaw(ownerUserId, receiptId);
        if (existing) {
          const old = parse(existing);
          if (old.dedupeHash !== dedupeHash || old.invocationId !== receipt.invocationId ||
            old.sourceBundleDigest !== receipt.sourceBundleDigest || !sameOpportunity(old, receipt)) return conflict;
          const failure = commit?.();
          return failure ?? { outcome: 'replayed' as const, receipt: old };
        }
        if (ownerOf.get(receiptId)) return conflict;
        const marker = markerFor.get(ownerUserId, dedupe(dedupeHash));
        if (marker) {
          const split = parsePersonMemoryDeltaLineageMarker(marker);
          if (split?.kind === 'proposal') return { outcome: 'already_proposed' as const, proposalId: captureCandidateIdSchema.parse(split.id) };
          const raw = getRaw(ownerUserId, split?.id ?? marker);
          if (!raw) return conflict;
          const old = parse(raw);
          if (old.state === 'awaiting_confirmation' && receipt.state === 'deferred') {
            if (!sameOpportunity(old, receipt) && (!old.writeOpportunityLineage || receipt.writeOpportunityLineage)) return conflict;
            const next = normalized({
              ...receipt, receiptId: old.receiptId, createdAt: old.createdAt,
              writeOpportunityLineage: old.writeOpportunityLineage, writeOpportunityReceipt: old.writeOpportunityReceipt,
            });
            save(next, receipt.createdAt);
            return { outcome: 'confirmed' as const, receipt: next };
          }
          return sameOpportunity(old, receipt) ? { outcome: 'deduped' as const, receipt: old } : conflict;
        }
        const failure = commit?.();
        if (failure) return failure;
        save(receipt, receipt.state === 'deferred' ? receipt.createdAt : null);
        remember.run(ownerUserId, dedupe(dedupeHash), deferredReceiptLineageMarker(receiptId));
        return { outcome: 'created' as const, receipt };
      }, assertCurrent);
    },
    rearm(input: Invocation & {
      dedupeHash: string;
      lineage: NonNullable<DeferredPersonMemoryReceipt['writeOpportunityLineage']>;
      opportunityReceipt: NonNullable<DeferredPersonMemoryReceipt['writeOpportunityReceipt']>;
    }, assertCurrent: () => Promise<void>, commit: Commit) {
      return mutate(input, (receipt, ready) => {
        if (!receipt) return missing;
        const prior = receipt.writeOpportunityLineage;
        if (!live(receipt, input.now) || receipt.claimId !== input.claimId ||
          receipt.processorCatId !== input.processorCatId || receipt.processingThreadId !== input.processingThreadId ||
          receipt.processingMessageId !== input.processingMessageId || receipt.processorInvocationId !== input.processorInvocationId ||
          receipt.dedupeHash !== input.dedupeHash || !prior ||
          prior.dedupeLineage !== input.lineage.dedupeLineage || prior.reflexId !== input.lineage.reflexId ||
          prior.reflexVersion !== input.lineage.reflexVersion || prior.generation + 1 !== input.lineage.generation) return conflict;
        const failure = commit();
        if (failure) return failure;
        const next = normalized({ ...unclaimed(receipt, 'deferred', input.now), writeOpportunityLineage: input.lineage,
          writeOpportunityReceipt: input.opportunityReceipt });
        save(next, ready);
        return { outcome: 'rearmed' as const, receipt: next };
      }, assertCurrent);
    },
    claim(input: Processor & { leaseMs: number }, assertCurrent?: () => Promise<void>) {
      return mutate(input, (receipt, ready) => {
        if (!receipt || !input.processorCatId || !input.processingThreadId ||
          (receipt.state !== 'deferred' && receipt.state !== 'claimed')) return missing;
        if (live(receipt, input.now)) return { outcome: 'claimed_elsewhere' as const };
        const next = normalized({
          ...receipt, state: 'claimed', claimId: input.claimId, claimUntil: input.now + input.leaseMs,
          processorCatId: input.processorCatId, processingThreadId: input.processingThreadId,
          processingMessageId: undefined, processorInvocationId: undefined, updatedAt: input.now,
        });
        save(next, ready);
        return { outcome: 'claimed' as const, receipt: next };
      }, assertCurrent);
    },
    bindProcessingMessage(input: Message, assertCurrent?: () => Promise<void>) { return bind(input, assertCurrent); },
    closeReentry(input: Processor, assertCurrent: () => Promise<void>, settle: () => void) {
      return mutate(input, (receipt) => {
        if (!receipt || !live(receipt, input.now) || receipt.claimId !== input.claimId ||
          receipt.processorCatId !== input.processorCatId || receipt.processingThreadId !== input.processingThreadId) return false;
        settle();
        discard.run(input.ownerUserId, input.receiptId);
        dropReentry.run(input.ownerUserId, input.receiptId);
        clearMarker(receipt);
        return true;
      }, assertCurrent);
    },
    readReentryCandidates(input: Omit<Message, 'receiptId' | 'claimId'>) {
      return reentriesFor.all(input.ownerUserId, input.processingMessageId).flatMap(({ raw, receiptId, payload }) => {
        const receipt = parse(raw);
        return live(receipt, input.now) && receipt.processingMessageId === input.processingMessageId &&
          receipt.processorCatId === input.processorCatId && receipt.processingThreadId === input.processingThreadId
          ? [{ receiptId, payload, receipt }] : [];
      });
    },
    bindProcessingBatch(input: Omit<Message, 'receiptId' | 'claimId'> & {
      claims: readonly Pick<Claim, 'receiptId' | 'claimId'>[];
      reentries?: readonly Reentry[];
    }) {
      return transaction(() => {
        const changes = input.claims.map(({ receiptId, claimId }) => {
          const row = locate(input.ownerUserId, receiptId);
          if (!row) return null;
          const receipt = parse(row.raw);
          if (!live(receipt, input.now) || receipt.claimId !== claimId || receipt.processorCatId !== input.processorCatId ||
            receipt.processingThreadId !== input.processingThreadId ||
            (receipt.processingMessageId && receipt.processingMessageId !== input.processingMessageId)) return null;
          return { receipt, readyAt: row.ready_at };
        });
        if (changes.some((change) => change === null) ||
          input.reentries?.some(({ receiptId }) => !input.claims.some((claim) => claim.receiptId === receiptId))) return false;
        changes.forEach((change) => {
          if (change && !change.receipt.processingMessageId)
            save(normalized({ ...change.receipt, processingMessageId: input.processingMessageId, updatedAt: input.now }), change.readyAt);
        });
        input.reentries?.forEach(({ receiptId, payload }) =>
          addReentry.run(input.ownerUserId, input.processingMessageId, receiptId, payload));
        return true;
      });
    },
    bindProcessorInvocation(input: Invocation, assertCurrent?: () => Promise<void>) { return bind(input, assertCurrent); },
    release(input: Claim, assertCurrent?: () => Promise<void>) {
      return mutate(input, (receipt, ready) => {
        if (receipt?.state !== 'claimed' || receipt.claimId !== input.claimId) return false;
        save(unclaimed(receipt, 'deferred', input.now), ready);
        return true;
      }, assertCurrent);
    },
    expire(input: Claim, assertCurrent?: () => Promise<void>) {
      return mutate(input, (receipt) => {
        if (!receipt) return missing;
        if (receipt.state !== 'claimed' || receipt.claimId !== input.claimId || live(receipt, input.now)) return conflict;
        const next = closed(receipt, 'not_actionable', input.now, { resolution: 'unresolved_after_clerk_attempt' });
        save(next, null);
        return { outcome: 'not_actionable' as const, receipt: next };
      }, assertCurrent);
    },
    dispose(
      input: Dispose,
      assertCurrent?: () => Promise<void>,
      recordDisposition?: (receipt: DeferredPersonMemoryReceipt) => { error: string; reason?: string } | undefined,
    ) {
      return mutate(input, (receipt) => {
        if (!receipt) return missing;
        if (!live(receipt, input.now) || receipt.claimId !== input.claimId || receipt.processorCatId !== input.processorCatId ||
          receipt.processingThreadId !== input.processingThreadId || receipt.processorInvocationId !== input.processorInvocationId)
          return conflict;
        const error = recordDisposition?.(receipt);
        if (error) return error;
        const next = input.disposition === 'awaiting_confirmation'
          ? unclaimed(receipt, 'awaiting_confirmation', input.now)
          : closed(receipt, 'not_actionable', input.now, { resolution: 'insufficient_evidence' });
        save(next, null);
        return { outcome: next.state === 'awaiting_confirmation' ? 'awaiting_confirmation' as const : 'not_actionable' as const, receipt: next };
      }, assertCurrent);
    },
    withdraw(
      input: Scoped & { now: number; expectedRevision?: string },
      assertCurrent?: () => Promise<void>,
      invalidate?: (receipt: DeferredPersonMemoryReceipt) => void,
    ) {
      return mutate(input, (receipt) => {
        if (!receipt) return missing;
        if (receipt.ownerForget) return conflict;
        if (receipt.state === 'withdrawn') {
          invalidate?.(receipt);
          return { outcome: 'replayed' as const, receipt };
        }
        if (input.expectedRevision && deferredOwnerRevision(receipt) !== input.expectedRevision) return stale;
        if (!['awaiting_confirmation', 'deferred', 'claimed'].includes(receipt.state)) return conflict;
        const next = closed(receipt, 'withdrawn', input.now);
        invalidate?.(receipt);
        save(next, null);
        clearMarker(receipt);
        return { outcome: 'withdrawn' as const, receipt: next };
      }, assertCurrent);
    },
    prepareOwnerForget(
      input: Scoped & { now: number; requestId: string; expectedRevision: string },
      assertCurrent?: () => Promise<void>,
      invalidate?: (receipt: DeferredPersonMemoryReceipt) => void,
    ) {
      return mutate(input, (receipt) => {
        if (!receipt) return absent;
        if (receipt.state === 'proposed' && receipt.proposalId)
          return { outcome: 'proposal_bound' as const, proposalId: receipt.proposalId };
        if (receipt.writeOpportunityLineage && !invalidate)
          return { outcome: 'invalidation_unavailable' as const };
        const pending = receipt.ownerForget;
        if (pending?.requestId === input.requestId) {
          if (pending.expectedRevision !== input.expectedRevision) return { outcome: 'idempotency_conflict' as const };
          invalidate?.(receipt);
          return { outcome: 'replayed' as const, receipt };
        }
        if (deferredOwnerRevision(receipt) !== input.expectedRevision) return stale;
        invalidate?.(receipt);
        if (pending) return { outcome: 'replayed' as const, receipt };
        const next = closed(receipt, 'withdrawn', input.now, {
          ownerForget: { requestId: input.requestId, expectedRevision: input.expectedRevision },
        });
        save(next, null);
        clearMarker(receipt);
        return { outcome: 'prepared' as const, receipt: next };
      }, assertCurrent);
    },
    hardForget(input: Scoped & { expectedRevision?: string; ownerForgetRequestId?: string }, assertCurrent?: () => Promise<void>) {
      return mutate(input, (receipt) => {
        if (!receipt) return absent;
        if (receipt.state === 'proposed' && receipt.proposalId)
          return { outcome: 'proposal_bound' as const, proposalId: receipt.proposalId };
        if (receipt.ownerForget?.requestId !== input.ownerForgetRequestId ||
          (input.expectedRevision && input.expectedRevision !== deferredOwnerRevision(receipt))) return stale;
        discard.run(input.ownerUserId, input.receiptId);
        dropReentry.run(input.ownerUserId, input.receiptId);
        clearMarker(receipt);
        return { outcome: 'purged' as const };
      }, assertCurrent);
    },
    /** Called inside the proposal writer's final publication transaction. */
    linkProposal(input: Scoped & Required<Omit<Matched, 'processingMessageId'>> & {
      now: number; dedupeHash: string; registryBinding: NonNullable<DeferredPersonMemoryReceipt['registryBinding']>;
      proposalId: NonNullable<DeferredPersonMemoryReceipt['proposalId']>;
      terminalReceipt?: DeferredPersonMemoryReceipt;
    }, approve?: () => boolean) {
      if (!db.inTransaction) throw new Error('F276 linked receipts must share the proposal transaction');
      const row = locate(input.ownerUserId, input.receiptId);
      if (!row) return false;
      const receipt = parse(row.raw);
      const marker = markerFor.get(input.ownerUserId, dedupe(input.dedupeHash));
      if (!live(receipt, input.now) || receipt.claimId !== input.claimId || receipt.processorCatId !== input.processorCatId ||
        receipt.processingThreadId !== input.processingThreadId || receipt.processorInvocationId !== input.processorInvocationId ||
        receipt.dedupeHash !== input.dedupeHash || !isDeepStrictEqual(receipt.registryBinding, input.registryBinding) ||
        (marker !== input.receiptId && marker !== deferredReceiptLineageMarker(input.receiptId))) return false;
      if (approve && !approve()) return false;
      save(input.terminalReceipt ?? closed(receipt, 'proposed', input.now, { proposalId: input.proposalId }), null);
      remember.run(input.ownerUserId, dedupe(input.dedupeHash), input.receiptId);
      return true;
    },
  };
}
