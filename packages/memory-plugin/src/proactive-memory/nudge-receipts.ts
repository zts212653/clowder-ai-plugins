import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { candidatePolicy, formatProactiveContext, type ProactiveCandidate, type EligibleRecurrenceKind } from './candidate.js';

type Candidate = ProactiveCandidate & { registryKind: EligibleRecurrenceKind };
type ReceiptRow = {
  state: 'claimed' | 'delivered';
  lease_until: number | null;
  window_ends_at: number;
};

export const nudgeClaimLeaseMs = 2 * 60 * 1000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function createProactiveNudgeReceipts(db: Database.Database) {
  // The cold-start evidence backup already carries this table and key namespace.
  db.exec(`
    CREATE TABLE IF NOT EXISTS proactive_memory_nudge_receipts (
      owner_scope_hash TEXT NOT NULL,
      subject_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('claimed', 'delivered')),
      claim_id TEXT NOT NULL UNIQUE,
      lease_until INTEGER,
      delivered_at INTEGER,
      window_ends_at INTEGER NOT NULL,
      PRIMARY KEY (owner_scope_hash, subject_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_proactive_memory_nudge_receipt_expiry
      ON proactive_memory_nudge_receipts(window_ends_at);
  `);
  const read = db.prepare<[string, string], ReceiptRow>(`
    SELECT state, lease_until, window_ends_at
    FROM proactive_memory_nudge_receipts WHERE owner_scope_hash=? AND subject_hash=?
  `);
  const save = db.prepare<[string, string, string, number, number]>(`
    INSERT INTO proactive_memory_nudge_receipts
      (owner_scope_hash, subject_hash, state, claim_id, lease_until, delivered_at, window_ends_at)
    VALUES (?, ?, 'claimed', ?, ?, NULL, ?)
    ON CONFLICT(owner_scope_hash,subject_hash) DO UPDATE SET
      state=excluded.state, claim_id=excluded.claim_id, lease_until=excluded.lease_until,
      delivered_at=excluded.delivered_at, window_ends_at=excluded.window_ends_at
  `);
  const deliver = db.prepare<[number, string]>(`
    UPDATE proactive_memory_nudge_receipts SET state='delivered', lease_until=NULL, delivered_at=?
    WHERE claim_id=? AND state='claimed'
  `);
  const take = db.transaction((owner: string, candidates: readonly Candidate[], now: number, maxChars: number) => {
    const ownerKey = hash('F282:owner\0' + owner);
    const selected: Array<{ subjectKey: string; claimId: string; windowEndsAt: number; candidate: Candidate }> = [];
    for (const candidate of candidates) {
      if (selected.length === candidatePolicy.maxNudgesPerTurn) break;
      const windowEndsAt = candidate.window.untilInclusive + candidatePolicy.windowMs;
      if (windowEndsAt <= now) continue;
      const subjectKey = hash(['F282:subject', ownerKey, candidate.normalizedPhrase].join('\0'));
      const retained = read.get(ownerKey, subjectKey);
      const held = retained && (retained.state === 'delivered' ? retained.window_ends_at : retained.lease_until ?? 0) > now;
      if (held) {
        // The old route suppressed the whole duplicate batch with the same horizon.
        if (retained.window_ends_at === windowEndsAt) return [];
        continue;
      }
      if (formatProactiveContext([...selected.map((entry) => entry.candidate), candidate]).length <= maxChars)
        selected.push({ subjectKey, claimId: randomUUID(), windowEndsAt, candidate });
    }
    for (const { subjectKey, claimId, windowEndsAt } of selected)
      save.run(ownerKey, subjectKey, claimId, now + nudgeClaimLeaseMs, windowEndsAt);
    return selected.map(({ claimId, candidate }) => ({ claimId, candidate }));
  });
  const finish = db.transaction((claims: readonly string[], deliveredAt: number) =>
    claims.reduce((count, id) => count + deliver.run(deliveredAt, id).changes, 0),
  );
  return { claim: take.immediate, finalize: finish.immediate };
}
