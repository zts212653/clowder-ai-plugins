import {
  type MemoryApprovalReadInput,
  type MemoryApprovalRecordPage,
  memoryApprovalRecordSchema,
  type ProfileProposalJournalRequest,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { openMemoryStorage } from '../open-memory-storage.js';
import {
  matchesProfilePublication,
  type OwnedProfileProposal,
  ownedProfileProposalSchema,
  readLegacyProfileProposalExport,
} from './profile-proposal-import.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { memorySqliteBinding } from '../sqlite-binding-path.js';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
type Row = { record: string; owner: string; settledAt: number | null };
type Checkpoint = { writtenPath: string; provenancePath: string };

function settled(proposal: OwnedProfileProposal) {
  if (proposal.status === 'approved') return proposal.approvedAt ?? 0;
  if (proposal.status === 'rejected') return proposal.rejectedAt ?? 0;
  return null;
}

function applyJournal(
  proposal: OwnedProfileProposal,
  command: ProfileProposalJournalRequest,
  target: Checkpoint | undefined,
  now: number,
) {
  if (command.action === 'reject') {
    if (proposal.status !== 'pending') return null;
    return {
      ...proposal,
      status: 'rejected' as const,
      rejectedAt: now,
      rejectedBy: proposal.createdBy,
      ...(command.rejectionReason ? { rejectionReason: command.rejectionReason } : {}),
    };
  }
  if (!target) return null;
  if (command.action === 'claim') {
    return proposal.status === 'pending'
      ? { ...proposal, status: 'approving' as const, approvedBy: proposal.createdBy, claimedAt: now }
      : null;
  }
  if (proposal.status !== 'approving' || proposal.approvedBy !== proposal.createdBy) return null;
  if (command.action === 'checkpoint') {
    if (command.step === 'content') return { ...proposal, writtenPath: target.writtenPath };
    return proposal.writtenPath ? { ...proposal, provenancePath: target.provenancePath } : null;
  }
  if (command.action === 'rollback') {
    if (proposal.writtenPath || proposal.provenancePath) return null;
    const { approvedBy, claimedAt, ...pending } = proposal;
    return { ...pending, status: 'pending' as const };
  }
  if (!proposal.writtenPath || !proposal.provenancePath) return null;
  const { claimedAt, ...approved } = proposal;
  return { ...approved, status: 'approved' as const, approvedAt: now };
}

export function openWorkerProfileProposalStore(storage: Storage, now = Date.now) {
  const { db } = storage;
  db.exec(
    'CREATE TABLE IF NOT EXISTS memory_profile_proposals (' +
      'id TEXT PRIMARY KEY, owner TEXT NOT NULL, client_request_id TEXT, target_path TEXT NOT NULL, created_at INTEGER NOT NULL, ' +
      'settled_at INTEGER, state TEXT NOT NULL, record TEXT NOT NULL, UNIQUE(owner,client_request_id));' +
      "CREATE INDEX IF NOT EXISTS memory_profile_proposals_pending ON memory_profile_proposals(owner, created_at DESC, id DESC) WHERE state='pending';" +
      'CREATE INDEX IF NOT EXISTS memory_profile_proposals_settled ON memory_profile_proposals(owner, settled_at DESC, id ASC) WHERE settled_at IS NOT NULL;' +
      'CREATE INDEX IF NOT EXISTS memory_profile_proposals_target ON memory_profile_proposals(owner,target_path,created_at DESC,id DESC);',
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS memory_profile_proposal_reservations (' +
      'owner TEXT NOT NULL, client_request_id TEXT NOT NULL, proposal_id TEXT NOT NULL, expires_at INTEGER NOT NULL, ' +
      'PRIMARY KEY(owner,client_request_id));',
  );
  const get = db.prepare<[string], Row>(
    'SELECT record, owner, settled_at AS settledAt FROM memory_profile_proposals WHERE id=?',
  );
  const byRequest = db.prepare<[string, string], { id: string }>(
    'SELECT id FROM memory_profile_proposals WHERE owner=? AND client_request_id=?',
  );
  const reservation = db.prepare<[string, string], { proposal_id: string; expires_at: number }>(
    'SELECT proposal_id,expires_at FROM memory_profile_proposal_reservations WHERE owner=? AND client_request_id=?',
  );
  const insert = db.prepare(
    'INSERT INTO memory_profile_proposals(id,owner,client_request_id,target_path,created_at,state,settled_at,record) VALUES(?,?,?,?,?,?,?,?)',
  );
  const update = db.prepare('UPDATE memory_profile_proposals SET state=?,settled_at=?,record=? WHERE id=? AND owner=?');
  const read = (row: Row) => ownedProfileProposalSchema.parse(JSON.parse(row.record));
  const add = (proposal: OwnedProfileProposal) =>
    insert.run(
      proposal.proposalId,
      proposal.createdBy,
      proposal.clientRequestId ?? null,
      proposal.targetPath,
      proposal.createdAt,
      proposal.status,
      settled(proposal),
      JSON.stringify(proposal),
    );
  const rows = (predicate: string) =>
    db.prepare(
      'SELECT record, owner, settled_at AS settledAt FROM memory_profile_proposals WHERE owner=? AND ' + predicate,
    );
  const pending = rows("state='pending' ORDER BY created_at DESC,id DESC LIMIT 100");
  const history = rows('settled_at IS NOT NULL ORDER BY settled_at DESC,id ASC LIMIT ?');
  const historyBefore = rows(
    'settled_at IS NOT NULL AND (settled_at<? OR (settled_at=? AND id>?)) ORDER BY settled_at DESC,id ASC LIMIT ?',
  );
  const byTarget = rows('target_path=? ORDER BY created_at DESC,id DESC LIMIT ?');

  return {
    get(proposalId: string) {
      const row = get.get(proposalId);
      return row ? read(row) : null;
    },
    findByRequest(owner: string, clientRequestId: string) {
      const row = byRequest.get(owner, clientRequestId);
      if (!row) return null;
      const proposal = get.get(row.id);
      return proposal ? read(proposal) : null;
    },
    reserve(owner: string, clientRequestId: string, proposalId: string, leaseMs = 30_000) {
      return storage.runWrite(() => db.transaction(() => {
        const existing = byRequest.get(owner, clientRequestId);
        if (existing) return { proposalId: existing.id, reserved: false };
        const current = reservation.get(owner, clientRequestId);
        if (current && current.expires_at > now()) return { proposalId: current.proposal_id, reserved: false };
        db.prepare(
          'INSERT INTO memory_profile_proposal_reservations(owner,client_request_id,proposal_id,expires_at) VALUES(?,?,?,?) ' +
          'ON CONFLICT(owner,client_request_id) DO UPDATE SET proposal_id=excluded.proposal_id,expires_at=excluded.expires_at',
        ).run(owner, clientRequestId, proposalId, now() + leaseMs);
        return { proposalId, reserved: true };
      }).immediate());
    },
    async create(proposal: OwnedProfileProposal) {
      return storage.runWrite(() => db.transaction(() => {
        if (proposal.clientRequestId) {
          const existing = byRequest.get(proposal.createdBy, proposal.clientRequestId);
          if (existing) return { proposal: read(get.get(existing.id)!), created: false };
        }
        add(proposal);
        return { proposal, created: true };
      }).immediate());
    },
    async createReserved(proposal: OwnedProfileProposal, assertCurrent: () => Promise<void>) {
      return storage.runWrite(async () => {
        await assertCurrent();
        return db.transaction(() => {
          if (proposal.clientRequestId) {
            const existing = byRequest.get(proposal.createdBy, proposal.clientRequestId);
            if (existing) return { status: 'existing' as const, proposal: read(get.get(existing.id)!) };
            const current = reservation.get(proposal.createdBy, proposal.clientRequestId);
            if (!current || current.proposal_id !== proposal.proposalId || current.expires_at <= now())
              return { status: 'reservation_changed' as const };
          }
          add(proposal);
          if (proposal.clientRequestId)
            db.prepare('DELETE FROM memory_profile_proposal_reservations WHERE owner=? AND client_request_id=? AND proposal_id=?')
              .run(proposal.createdBy, proposal.clientRequestId, proposal.proposalId);
          return { status: 'created' as const, proposal };
        }).immediate();
      });
    },
    releaseReservation(owner: string, clientRequestId: string, proposalId: string) {
      return storage.runWrite(() => db.transaction(() => {
        if (byRequest.get(owner, clientRequestId)) return;
        db.prepare('DELETE FROM memory_profile_proposal_reservations WHERE owner=? AND client_request_id=? AND proposal_id=?')
          .run(owner, clientRequestId, proposalId);
      }).immediate());
    },
    anchor(
      proposalId: string,
      owner: string,
      cardMessageId: string,
      publication: OwnedProfileProposal['publication'],
      assertCurrent: () => Promise<void>,
    ) {
      return storage.runWrite(async () => {
        await assertCurrent();
        return db.transaction(() => {
          const row = get.get(proposalId);
          if (!row || row.owner !== owner) return null;
          const proposal = read(row);
          if (proposal.publication?.state === 'anchored') return proposal;
          if (proposal.publication?.state === 'staged' && publication?.state !== 'anchored') return null;
          if (proposal.publication?.state === 'tombstoned') return null;
          const next = { ...proposal, cardMessageId, publication };
          update.run(next.status, settled(next), JSON.stringify(next), proposalId, owner);
          return next;
        }).immediate();
      });
    },
    async importHistorical(directory: string) {
      const proposals = await readLegacyProfileProposalExport(directory);
      if (!proposals.length) return;
      await storage.runWrite(() =>
        db
          .transaction(() => {
            for (const proposal of proposals) {
              const row = get.get(proposal.proposalId);
              if (row) {
                if (row.owner !== proposal.createdBy) throw new Error('legacy_profile_proposal_target_owner_conflict');
                continue;
              }
              if (proposal.clientRequestId && byRequest.get(proposal.createdBy, proposal.clientRequestId))
                throw new Error('legacy_profile_proposal_target_request_conflict');
              add(proposal);
            }
          })
          .immediate(),
      );
    },
    change(
      owner: string,
      request: ProfileProposalJournalRequest,
      target: Checkpoint | undefined,
      assertCurrent: () => Promise<void>,
    ) {
      return storage.runWrite(async () => {
        await assertCurrent();
        return db
          .transaction(() => {
            const row = get.get(request.proposalId);
            if (!row || row.owner !== owner) return null;
            const proposal = read(row);
            if (
              proposal.publication?.state === 'staged' ||
              proposal.publication?.state === 'tombstoned' ||
              !matchesProfilePublication(proposal)
            )
              return null;
            const next = applyJournal(proposal, request, target, now());
            if (!next) return null;
            update.run(next.status, settled(next), JSON.stringify(next), next.proposalId, owner);
            return next;
          })
          .immediate();
      });
    },
    listByTarget(owner: string, targetPath: string, limit = 100) {
      return (byTarget.all(owner, targetPath, Math.min(100, limit)) as Row[]).map(read);
    },
    async readApprovalRecords(input: MemoryApprovalReadInput, owner: string): Promise<MemoryApprovalRecordPage> {
      if (input.featureId !== 'F231') return { records: [], frontier: null, hasMore: false };
      let selected: Row[];
      const limit = 'limit' in input ? (input.limit ?? 100) : 100;
      if (input.kind === 'pending') selected = pending.all(owner) as Row[];
      else if (input.kind === 'decision') {
        const row = get.get(input.proposalId);
        selected = row?.owner === owner ? [row] : [];
      } else if (input.kind === 'settled_page' && input.before) {
        const { decidedAt, proposalId } = input.before;
        selected = historyBefore.all(owner, decidedAt, decidedAt, proposalId, limit + 1) as Row[];
      } else selected = history.all(owner, limit + 1) as Row[];
      const hasMore = input.kind === 'settled_page' && selected.length > limit;
      const page = selected.slice(0, limit);
      const values = page.map(read);
      const records = values.map((proposal) => memoryApprovalRecordSchema.parse({ featureId: 'F231', proposal }));
      const final = values.at(-1);
      return {
        records,
        hasMore,
        frontier:
          input.kind === 'settled_page' && final && settled(final) !== null
            ? { decidedAt: settled(final)!, proposalId: final.proposalId }
            : null,
      };
    },
  };
}
export type WorkerProfileProposalStore = ReturnType<typeof openWorkerProfileProposalStore>;

export async function openWorkerProfileProposals(dataPath: string, now = Date.now) {
  await mkdir(dataPath, { recursive: true });
  const db = new Database(join(dataPath, 'profile-proposals.sqlite'), { nativeBinding: memorySqliteBinding() });
  db.pragma('journal_mode = WAL');
  let tail = Promise.resolve();
  let closed = false;
  const runWrite = <T>(work: () => T | Promise<T>) => {
    if (closed) return Promise.reject(new Error('private profile proposal store is closed'));
    const result = tail.then(work);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  const store = openWorkerProfileProposalStore({ db, runWrite }, now);
  try {
    await store.importHistorical(dataPath);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    store,
    async close() {
      if (closed) return;
      closed = true;
      await tail;
      db.close();
    },
  };
}
