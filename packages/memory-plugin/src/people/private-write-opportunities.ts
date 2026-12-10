import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import {
  deferredWriteOpportunitySourceRefV1Schema,
  peopleAbstainInputSchema,
  writeOpportunityLineageV1Schema,
  type WriteOpportunityLineageV1,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { createWriteOpportunityTerminalLedger } from './write-opportunity-terminal-ledger.js';

const instant = z.number().int().nonnegative();
const deliveredSchema = writeOpportunityLineageV1Schema
  .extend({
    v: z.literal(1),
    ownerUserId: z.string().min(1).max(160),
    threadId: z.string().min(1).max(160),
    consumerCatId: z.string().min(1).max(160),
    invocationId: z.string().min(1).max(240),
    eligibleAt: instant,
    expiresAt: instant,
    rearmPredicate: z.literal('next_eligible_owner_context_after_defer'),
    destinationProposalContract: z.literal('F276.CaptureCandidate.v1'),
    sourceRefs: deferredWriteOpportunitySourceRefV1Schema.array().min(1).max(8),
    presentedAt: instant,
    generationId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    evidenceRef: z.string().min(1).max(500),
    continuityDispositionRef: z.string().min(1).max(500),
  })
  .strict()
  .refine(({ eligibleAt, expiresAt }) => eligibleAt < expiresAt);

type Delivery = z.infer<typeof deliveredSchema>;

function immutableDelivery(record: Delivery) {
  const { invocationId: _invocation, presentedAt: _at, generationId: _generation,
    evidenceRef: _evidence, continuityDispositionRef: _continuity, ...scope } = record;
  return scope;
}
type OpportunityRef = NonNullable<z.infer<typeof peopleAbstainInputSchema>['writeOpportunityRef']>;
const exportSchema = z
  .object({
    v: z.literal(1),
    owners: z.array(
      z
        .object({
          ownerUserId: z.string().min(1).max(160),
          delivered: z.record(z.string(), z.string()),
          terminal: z.record(z.string(), z.record(z.string(), z.string())),
        })
        .strict(),
    ),
  })
  .strict();

type Caller = PluginActionContext & { signal?: AbortSignal };
type RunWrite = <T>(work: () => T | Promise<T>) => Promise<T>;
const rejected = (reason: string) => ({ error: 'write_opportunity_ref_rejected', reason });

async function localFile(path: string) {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) throw new Error('private_write_opportunity_path_not_regular');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

type AbstentionRequest = z.infer<typeof peopleAbstainInputSchema>;

function authorizeAbstention<T>(record: (caller: Caller, request: AbstentionRequest) => T) {
  return async (value: unknown, caller?: Caller) => {
    const request = peopleAbstainInputSchema.parse(value);
    if (!caller || caller.catId === 'user')
      return { error: 'not_available' };
    caller.signal?.throwIfAborted();
    await caller.assertCurrent();
    caller.signal?.throwIfAborted();
    try {
      return await record(caller, request);
    } catch {
      return { error: 'write_opportunity_terminal_authority_unavailable' };
    }
  };
}

function importLegacyWriteOpportunities(
  db: Database.Database,
  ledger: ReturnType<typeof createWriteOpportunityTerminalLedger>,
  snapshot: z.infer<typeof exportSchema>,
) {
  db.transaction(() => {
    const seen = new Set<string>();
    const imported = db
      .prepare<[string], string>('SELECT sha256 FROM write_opportunity_delivery_imports WHERE owner_user_id = ?')
      .pluck();
    const anyDelivery = db.prepare<[string]>(
      'SELECT 1 FROM write_opportunity_delivered WHERE owner_user_id = ? LIMIT 1',
    );
    const insert = db.prepare<[string, string, string, string]>(
      'INSERT INTO write_opportunity_delivered VALUES (?, ?, ?, ?)',
    );
    const mark = db.prepare<[string, string]>('INSERT INTO write_opportunity_delivery_imports VALUES (?, ?)');
    for (const { ownerUserId, delivered, terminal } of snapshot.owners) {
      if (seen.has(ownerUserId)) throw new Error('duplicate_write_opportunity_import_owner');
      seen.add(ownerUserId);
      const records = Object.keys(delivered)
        .sort()
        .map((key) => {
          const raw = delivered[key];
          const record = deliveredSchema.parse(JSON.parse(raw));
          const expected = `person-memory:write-opportunity-delivered:${encodeURIComponent(ownerUserId)}:${encodeURIComponent(record.opportunityId)}`;
          if (key !== expected || ownerUserId !== record.ownerUserId)
            throw new Error('legacy_write_opportunity_import_owner_or_key_mismatch');
          return { record, raw };
        });
      const digest = createHash('sha256')
        .update(JSON.stringify(records.map(({ raw }) => raw)))
        .digest('hex');
      ledger.importLegacy(ownerUserId, terminal);
      const previous = imported.get(ownerUserId);
      if (previous === digest) continue;
      if (previous || anyDelivery.get(ownerUserId)) throw new Error('legacy_write_opportunity_import_target_not_empty');
      for (const { record, raw } of records) insert.run(ownerUserId, record.opportunityId, record.invocationId, raw);
      mark.run(ownerUserId, digest);
    }
  }).immediate();
}

function validateDeliveryReference(
  record: Delivery,
  caller: Pick<Caller, 'userId' | 'invocationId' | 'catId' | 'threadId'>,
  ref: OpportunityRef,
  now: number,
  ledger: ReturnType<typeof createWriteOpportunityTerminalLedger>,
) {
  if (record.invocationId !== caller.invocationId) return rejected('invocation_mismatch');
  if (record.dedupeLineage !== ref.dedupeLineage) return rejected('lineage_mismatch');
  if (record.generation !== ref.generation) return rejected('generation_mismatch');
  if (record.expiresAt <= now) return rejected('expired');
  const state = ledger.readLineageStates(caller.userId, [record.dedupeLineage]).get(record.dedupeLineage);
  if (state?.invalidatedReason) return rejected('write_opportunity_lineage_invalidated');
  if (record.consumerCatId !== caller.catId || record.threadId !== caller.threadId) return rejected('lineage_mismatch');
  if (now < record.presentedAt)
    return { error: 'write_opportunity_disposition_rejected', reason: 'disposition_lineage_mismatch' };
}

function createPrivateAbstention(
  db: Database.Database,
  ledger: ReturnType<typeof createWriteOpportunityTerminalLedger>,
  runWrite: RunWrite,
  reserved: (owner: string, opportunityId: string, now: number) => string | undefined,
) {
  const byOpportunity = db
    .prepare<[string, string], string>(
      'SELECT payload FROM write_opportunity_delivered WHERE owner_user_id = ? AND opportunity_id = ?',
    )
    .pluck();
  const byInvocation = db.prepare<[string, string]>(
    'SELECT 1 FROM write_opportunity_delivered WHERE owner_user_id = ? AND invocation_id = ? LIMIT 1',
  );
  const recordAbstention = db.transaction((caller: Caller, request: AbstentionRequest) => {
    const ref = request.writeOpportunityRef;
    if (!ref)
      return byInvocation.get(caller.userId, caller.invocationId)
        ? rejected('write_opportunity_ref_required')
        : { status: 'recorded' as const };
    const raw = byOpportunity.get(caller.userId, ref.opportunityId);
    if (!raw) return rejected('unknown_opportunity');
    const record: Delivery = JSON.parse(raw);
    if (record.generation === 1 && caller.ownerAuthProvenance !== 'strict') return { error: 'not_available' as const };
    const now = Date.now();
    const failure = validateDeliveryReference(record, caller, ref, now, ledger);
    if (failure) return failure;
    if (reserved(caller.userId, record.opportunityId, now)) return { error: 'write_opportunity_generation_conflict' };
    const scope = { ownerUserId: caller.userId, dedupeLineage: record.dedupeLineage };
    const result = ledger.recordTerminal(scope, ref.generation, 'abstain', now);
    return result.status === 'generation_conflict'
      ? { error: 'write_opportunity_generation_conflict' }
      : { status: 'recorded' as const };
  }).immediate;
  return authorizeAbstention((caller, request) => runWrite(async () => {
    await caller.assertCurrent();
    caller.signal?.throwIfAborted();
    return recordAbstention(caller, request);
  }));
}

async function opportunitySnapshot(dataPath: string) {
  const file = join(dataPath, 'legacy-write-opportunities.json');
  if (await localFile(file)) return exportSchema.parse(JSON.parse(await readFile(file, 'utf8')));
}

export function createPrivateWriteOpportunities(db: Database.Database, runWrite: RunWrite) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS write_opportunity_delivered (
        owner_user_id TEXT NOT NULL,
        opportunity_id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, opportunity_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS write_opportunity_delivered_invocation
      ON write_opportunity_delivered (owner_user_id, invocation_id);
      CREATE TABLE IF NOT EXISTS write_opportunity_proposal_reservations (
        owner_user_id TEXT NOT NULL, opportunity_id TEXT NOT NULL, proposal_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (owner_user_id, opportunity_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS write_opportunity_delivery_imports (
        owner_user_id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL
      ) STRICT;
  `);
  const ledger = createWriteOpportunityTerminalLedger(db);
  const readDelivery = db.prepare<[string, string], string>(
    'SELECT payload FROM write_opportunity_delivered WHERE owner_user_id = ? AND opportunity_id = ?',
  ).pluck();
  const saveDelivery = db.prepare(`
    INSERT INTO write_opportunity_delivered (owner_user_id, opportunity_id, invocation_id, payload)
    VALUES (?, ?, ?, ?) ON CONFLICT(owner_user_id, opportunity_id) DO UPDATE SET
      invocation_id=excluded.invocation_id, payload=excluded.payload
  `);
  const invocationDelivered = db.prepare(
    'SELECT 1 FROM write_opportunity_delivered WHERE owner_user_id=? AND invocation_id=? LIMIT 1',
  );
  const removeLineageDeliveries = db.prepare<[string, string], { opportunity_id: string }>(
    `DELETE FROM write_opportunity_delivered WHERE owner_user_id=?
      AND json_extract(payload, '$.dedupeLineage')=? RETURNING opportunity_id`,
  );
  const removeLineageReservation = db.prepare(
    'DELETE FROM write_opportunity_proposal_reservations WHERE owner_user_id=? AND opportunity_id=?',
  );
  const removeCandidateReservations = db.prepare(
    'DELETE FROM write_opportunity_proposal_reservations WHERE owner_user_id=? AND proposal_id=?',
  );
  type BoundCaller = Pick<Caller, 'userId' | 'invocationId' | 'catId' | 'threadId' | 'ownerAuthProvenance'>;
  function resolveDeferred(caller: BoundCaller, ref: OpportunityRef | undefined, now: number, scheduledClerk = false) {
    if (!ref) return invocationDelivered.get(caller.userId, caller.invocationId)
      ? rejected('write_opportunity_ref_required') : { status: 'absent' as const };
    if (caller.ownerAuthProvenance !== 'strict' && !scheduledClerk)
      return { error: 'write_opportunity_disposition_unavailable', reason: 'write_opportunity_durable_authority_unavailable' };
    const raw = readDelivery.get(caller.userId, ref.opportunityId);
    if (!raw) return rejected('unknown_opportunity');
    const record: Delivery = JSON.parse(raw);
    const failure = validateDeliveryReference(record, caller, ref, now, ledger);
    return failure ?? { status: 'resolved' as const, record };
  }
  const reservedProposal = db.prepare<[string, string, number], string>(`
    SELECT proposal_id FROM write_opportunity_proposal_reservations WHERE owner_user_id=? AND opportunity_id=? AND expires_at>?
  `).pluck();
  const reserveProposal = db.prepare('INSERT OR IGNORE INTO write_opportunity_proposal_reservations VALUES (?,?,?,?)');
  const releaseProposal = db.prepare('DELETE FROM write_opportunity_proposal_reservations WHERE owner_user_id=? AND opportunity_id=? AND proposal_id=?');
  const expireProposal = db.prepare('DELETE FROM write_opportunity_proposal_reservations WHERE owner_user_id=? AND expires_at<=?');
  const reserved = (owner: string, opportunityId: string, now: number) => reservedProposal.get(owner, opportunityId, now);
  return {
    resolveDeferred,
    reserveOrCommitProposal(caller: BoundCaller, lineage: WriteOpportunityLineageV1, proposalId: string,
      now: number, phase: 'stage' | 'anchor', scheduledClerk: boolean) {
      if (!db.inTransaction) throw new Error('F296 proposal settlement must share the candidate transaction');
      const live = resolveDeferred(caller, lineage, now, scheduledClerk);
      if ('error' in live) return live;
      if (live.status === 'absent') return rejected('unknown_opportunity');
      const { ownerUserId, opportunityId, dedupeLineage, generation, reflexId, reflexVersion, expiresAt } = live.record;
      if (reflexId !== lineage.reflexId || reflexVersion !== lineage.reflexVersion) return rejected('lineage_mismatch');
      const state = ledger.readLineageStates(ownerUserId, [dedupeLineage]).get(dedupeLineage);
      const reservation = reserved(ownerUserId, opportunityId, now);
      const priorOutcome = state?.terminalGenerations.get(generation);
      if ((priorOutcome && (phase === 'stage' || priorOutcome !== 'propose')) || (reservation && reservation !== proposalId))
        return { error: 'write_opportunity_generation_conflict' };
      if (phase === 'stage') {
        expireProposal.run(ownerUserId, now);
        reserveProposal.run(ownerUserId, opportunityId, proposalId, expiresAt);
        return;
      }
      // A recovered staged row may predate local reservations. It is still scoped by the exact live delivery.
      const outcome = ledger.recordTerminal({ ownerUserId, dedupeLineage }, generation, 'propose', now);
      if (outcome.status === 'generation_conflict') return { error: 'write_opportunity_generation_conflict' };
      releaseProposal.run(ownerUserId, opportunityId, proposalId);
    },
    releaseProposedOpportunity: (owner: string, opportunityId: string, proposalId: string) => {
      releaseProposal.run(owner, opportunityId, proposalId);
    },
    readLineageStates: ledger.readLineageStates,
    recordPresentation(records: readonly { ref: string; delivery: Delivery }[], assertCurrent: () => Promise<void>) {
      return runWrite(async () => {
        await assertCurrent();
        return db.transaction(() => records.flatMap(({ ref, delivery }) => {
          const record = deliveredSchema.parse(delivery);
          const { ownerUserId, opportunityId, dedupeLineage, generation, presentedAt, eligibleAt, expiresAt } = record;
          if (presentedAt < eligibleAt || presentedAt >= expiresAt) return [];
          const state = ledger.readLineageStates(ownerUserId, [dedupeLineage]).get(dedupeLineage);
          if (state?.invalidatedReason || state?.terminalGenerations.has(generation)) return [];
          const original = readDelivery.get(ownerUserId, opportunityId);
          if (original && !isDeepStrictEqual(immutableDelivery(JSON.parse(original)), immutableDelivery(record))) return [];
          saveDelivery.run(ownerUserId, opportunityId, record.invocationId, JSON.stringify(record));
          return [ref];
        })).immediate();
      });
    },
    closeDeferredReentry(ownerUserId: string, dedupeLineage: string, next: number,
      reason: 'source_corrected' | 'source_forgotten' | 'scope_revoked' | 'expired' | 'terminal', now: number) {
      if (!db.inTransaction) throw new Error('F296 reentry disposition must share the receipt transaction');
      const scope = { ownerUserId, dedupeLineage };
      if (reason === 'expired') ledger.recordTerminal(scope, next, reason, now);
      else if (reason !== 'terminal') ledger.recordInvalidated(scope, reason, now);
    },
    recordDeferred(caller: BoundCaller, ref: OpportunityRef, now: number, scheduledClerk = false) {
      if (!db.inTransaction) throw new Error('F296 deferred outcome must share the receipt transaction');
      const binding = resolveDeferred(caller, ref, now, scheduledClerk);
      if ('error' in binding) return binding;
      if (binding.status !== 'resolved') return rejected('unknown_opportunity');
      if (reserved(caller.userId, ref.opportunityId, now)) return { error: 'write_opportunity_generation_conflict' };
      const result = ledger.recordTerminal({ ownerUserId: caller.userId, dedupeLineage: ref.dedupeLineage },
        ref.generation, 'defer', now);
      if (result.status === 'generation_conflict') return { error: 'write_opportunity_generation_conflict' };
    },
    invalidateDeferredCapture(caller: BoundCaller, ref: OpportunityRef, now: number, assertCurrent: () => Promise<void>, scheduledClerk = false) {
      return runWrite(async () => {
        await assertCurrent();
        return db.transaction(() => {
          const binding = resolveDeferred(caller, ref, now, scheduledClerk);
          if ('error' in binding) return binding.reason === 'write_opportunity_lineage_invalidated';
          if (binding.status !== 'resolved') return false;
          ledger.recordInvalidated({ ownerUserId: caller.userId, dedupeLineage: ref.dedupeLineage }, 'source_corrected', now);
          return true;
        }).immediate();
      });
    },
    abstain: createPrivateAbstention(db, ledger, runWrite, reserved),
    invalidateDeferred(ownerUserId: string, dedupeLineage: string, reason: 'source_forgotten' | 'superseded', now: number) {
      ledger.recordInvalidated({ ownerUserId, dedupeLineage }, reason, now);
    },
    invalidateForOwnerEdit(ownerUserId: string, lineage: string, reason: 'source_forgotten' | 'source_corrected', at: number) {
      ledger.recordInvalidated({ ownerUserId, dedupeLineage: lineage }, reason, at);
      for (const row of removeLineageDeliveries.all(ownerUserId, lineage)) {
        removeLineageReservation.run(ownerUserId, row.opportunity_id);
      }
    },
    purgeFromPersonClosure(ownerUserId: string, lineages: ReadonlySet<string>, candidates: ReadonlySet<string>) {
      if (!db.inTransaction) throw new Error('Person forget requires the private SQLite transaction');
      for (const lineage of lineages) {
        ledger.purgeFromPersonClosure(ownerUserId, lineage);
        for (const row of removeLineageDeliveries.all(ownerUserId, lineage)) {
          removeLineageReservation.run(ownerUserId, row.opportunity_id);
        }
      }
      for (const candidate of candidates) removeCandidateReservations.run(ownerUserId, candidate);
    },
    recordDeferredAbstention(
      caller: Pick<Caller, 'userId' | 'invocationId' | 'catId' | 'threadId' | 'ownerAuthProvenance'>,
      prior: WriteOpportunityLineageV1,
      ref: OpportunityRef,
      now: number,
    ) {
      const raw = readDelivery.get(caller.userId, ref.opportunityId);
      if (!raw) return rejected('unknown_opportunity');
      const record: Delivery = JSON.parse(raw);
      const failure = validateDeliveryReference(record, caller, ref, now, ledger);
      if (failure) return failure;
      const identity = prior.dedupeLineage.slice('write_lineage_'.length, 'write_lineage_'.length + 24);
      const nextId = 'write_opp_' + identity + (prior.generation + 1).toString(16).padStart(8, '0');
      if (record.dedupeLineage !== prior.dedupeLineage || record.reflexId !== prior.reflexId ||
        record.reflexVersion !== prior.reflexVersion || record.generation !== prior.generation + 1 ||
        record.opportunityId !== nextId) return { error: 'write_opportunity_ref_mismatch' };
      if (reserved(caller.userId, record.opportunityId, now)) return { error: 'write_opportunity_generation_conflict' };
      const result = ledger.recordTerminal(
        { ownerUserId: caller.userId, dedupeLineage: record.dedupeLineage }, record.generation, 'abstain', now,
      );
      if (result.status === 'generation_conflict') return { error: 'write_opportunity_generation_conflict' };
    },
    async importHistorical(dataPath: string) {
      const snapshot = await opportunitySnapshot(dataPath);
      if (snapshot) await runWrite(() => importLegacyWriteOpportunities(db, ledger, snapshot));
    },
  };
}
