import { createHash } from 'node:crypto';
import type {
  MemoryPeopleDecisionStore,
  MemoryPeopleLegacyWritePort,
  PeopleDispositionCursor,
  PeopleDecisionKey,
  PeoplePublicationMutationResult,
} from '@clowder-ai/plugin-memory-contract/people';
import type Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { createPrivateDeferredReceipts } from './people-private-deferred-store.js';
import { encodePeopleStorageCoordinate as address } from './people-private-coordinate.js';
import { createPrivatePeopleDisposition } from './people-private-disposition.js';
import { terminalDeferredProposalReceipt } from './people-publication-deferred.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from './person-memory-decision-types.js';
import { parsePerson } from './person-memory-records.js';
import { readC2PeopleProposalExport } from './people-proposal-import.js';

const pending = { family: 'pending' } as const;
const settled = { family: 'settled' } as const;
const candidate = (id: string) => ({ family: 'candidate', id }) as const;
export type PrivatePeopleKey = PeopleDecisionKey | { family: 'targetCandidates' | 'suppression' | 'suppressionSubject' | 'dispositionBinding' | 'dispositionLocator' | 'dispositionDecisionLocator' | 'dispositionReceipt' | 'proposalForgetFence' |
  'ownerActionReceipt' | 'ownerActionGeneration' | 'eventSuccessor' | 'forgetReceipt' | 'redaction' |
  'correction' | 'amendment' | 'candidateDecisions' | 'dispositionSubject' | 'dispositionCustody'; id: string } |
  { family: 'dispositionEpisodes' } | { family: 'proposalForgetReceipt'; id: string; part: string };
type Member = { member: string; score: number | null };
type Write = <T>(fn: () => T | Promise<T>) => Promise<T>;
const openStates = new Set(['pending_approval', 'not_now', 'partially_materialized']);

export function createPrivatePeopleStore(db: Database.Database, runWrite: Write) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS people_private_value (
      owner TEXT NOT NULL, coordinate TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner, coordinate)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS people_private_member (
      owner TEXT NOT NULL, coordinate TEXT NOT NULL, member TEXT NOT NULL, score REAL,
      PRIMARY KEY(owner, coordinate, member)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS people_private_legacy_import (
      owner TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS people_private_rank ON people_private_member(owner, coordinate, score, member);
    CREATE INDEX IF NOT EXISTS people_private_membership ON people_private_member(owner, member, coordinate);
  `);
  const deferred = createPrivateDeferredReceipts(db, runWrite);
  const read = db.prepare<[string, string], string>('SELECT value FROM people_private_value WHERE owner=? AND coordinate=?').pluck();
  const valueRows = db.prepare<[string, string, string], { coordinate: string; value: string }>(
    'SELECT coordinate, value FROM people_private_value WHERE owner=? AND coordinate>=? AND coordinate<?',
  );
  const list = db.prepare<[string, string], Member>(
    'SELECT member, score FROM people_private_member WHERE owner=? AND coordinate=? ORDER BY score, member',
  );
  const readScore = db.prepare<[string, string, string], number | null>(
    'SELECT score FROM people_private_member WHERE owner=? AND coordinate=? AND member=?',
  ).pluck();
  const dispositionPage = db.prepare<[string, string, number], { member: string; score: number }>(`
    SELECT member, score FROM people_private_member
    WHERE owner=? AND coordinate=? AND score IS NOT NULL
    ORDER BY score DESC, member COLLATE BINARY DESC LIMIT ?
  `);
  const dispositionPageAfter = db.prepare<[string, string, number, string, number], { member: string; score: number }>(`
    SELECT member, score FROM people_private_member
    WHERE owner=? AND coordinate=? AND score IS NOT NULL AND (score, member COLLATE BINARY) < (?, ?)
    ORDER BY score DESC, member COLLATE BINARY DESC LIMIT ?
  `);
  const memberCoordinates = db.prepare<[string, string], string>(
    'SELECT coordinate FROM people_private_member WHERE owner=? AND member=?',
  ).pluck();
  const remove = db.prepare('DELETE FROM people_private_value WHERE owner=? AND coordinate=?');
  const removeAll = db.prepare('DELETE FROM people_private_member WHERE owner=? AND coordinate=?');
  const removeMember = db.prepare('DELETE FROM people_private_member WHERE owner=? AND coordinate=? AND member=?');
  const put = db.prepare('INSERT OR REPLACE INTO people_private_value (owner, coordinate, value) VALUES (?,?,?)');
  const add = db.prepare('INSERT OR REPLACE INTO people_private_member (owner, coordinate, member, score) VALUES (?,?,?,?)');
  const identify = (owner: string, key: PrivatePeopleKey): [string, string] =>
    [key.family === 'candidateOwner' ? '' : owner, address(key)];
  function forOwner(owner: string, assertCurrent: () => Promise<void>, opportunity?: {
    settle(row: StoredPersonMemoryCandidate, phase: 'stage' | 'anchor', claimed?: NonNullable<ReturnType<typeof deferred.get>>): boolean;
    release(row: StoredPersonMemoryCandidate): void;
  }) {
    const get = (key: PrivatePeopleKey): string | null => read.get(...identify(owner, key)) ?? null;
    const ordered = (key: PrivatePeopleKey) => list.all(...identify(owner, key));
    const score = (key: PrivatePeopleKey, member: string) => readScore.get(...identify(owner, key), member);
    const writeValue = (key: PrivatePeopleKey, value: string) => put.run(...identify(owner, key), value);
    const addMember = (key: PrivatePeopleKey, member: string, score: number | null) =>
      add.run(...identify(owner, key), member, score);
    const removeFrom = (key: PrivatePeopleKey, member: string) => removeMember.run(...identify(owner, key), member);
    const disposition = createPrivatePeopleDisposition(owner, { get, score, ordered, writeValue, addMember, removeFrom });
    const transaction = <T>(work: () => T) => runWrite(async () => {
      await assertCurrent();
      return db.transaction(work).immediate();
    });
    const currentDeferredClaim = (row: StoredPersonMemoryCandidate, claimId?: string, invocationId?: string) => {
      if (!row.deferredReceiptId || !claimId || !invocationId) return null;
      const receipt = deferred.get(owner, row.deferredReceiptId);
      if (!receipt || receipt.state !== 'claimed' || (receipt.claimUntil ?? 0) <= Date.now() ||
        receipt.claimId !== claimId || receipt.processorInvocationId !== invocationId ||
        receipt.dedupeHash !== row.deltaFingerprint ||
        !isDeepStrictEqual(receipt.originMessageRef, row.sourceMessageRef)) return null;
      return receipt;
    };
    const decision: MemoryPeopleDecisionStore = {
      async getDecisionValue(key) { return get(key); },
      async listDecisionValues(key) { return ordered(key).map(({ member }) => member); },
      async commitDecision(request) {
        return transaction(() => {
          const { keys, plan, proposalId } = request;
          const first = candidate(proposalId);
          const receiptKey = keys[2];
          if (!receiptKey || address(first) !== address(keys[0])) return 'CONFLICT';
          const previous = get(receiptKey);
          if (previous) return 'REPLAYED:' + previous;
          const raw = get(first);
          if (!raw || (request.kind === 'undo' && !get(keys[1]))) return 'NOT_AVAILABLE';
          if (raw !== request.expectedCandidateRaw) return 'CONFLICT';
          const current = parseStoredCandidate(raw);
          const next = parseStoredCandidate(request.updatedCandidateRaw);
          if (!current || !next || current.ownerUserId !== owner || next.ownerUserId !== owner || next.candidateId !== proposalId)
            return 'CONFLICT';
          if (request.kind === 'approve' && (
            current.publication.state !== 'anchored' || !openStates.has(current.state) ||
            !request.receipt.selectedDraftIds.every((id) => current.remainingDraftIds.includes(id))
          )) return 'CONFLICT';
          if (plan.fenceKeyIndexes.some((index) => get(keys[index - 1]) !== null)) return 'NOT_AVAILABLE';
          for (const predicate of plan.preconditions) {
            const key = keys[predicate.keyIndex - 1];
            if (predicate.kind === 'string') {
              if ((get(key) ?? '') !== predicate.expected) return 'CONFLICT';
            } else if (!isDeepStrictEqual(ordered(key).map(({ member }) => member), predicate.expected)) {
              return 'CONFLICT';
            }
          }
          for (const { keyIndex, type, allowNone } of plan.expectedTypes) {
            const key = keys[keyIndex - 1];
            const collection = ordered(key);
            const actual = get(key) !== null ? 'string' : collection.length
              ? collection[0].score === null ? 'set' : 'zset' : 'none';
            if (actual !== type && !(allowNone && actual === 'none')) return 'CONFLICT';
          }
          for (const mutation of plan.mutations) {
            const key = keys[mutation.keyIndex - 1];
            if (mutation.op === 'set') writeValue(key, mutation.value);
            else if (mutation.op === 'del') {
              remove.run(...identify(owner, key));
              removeAll.run(...identify(owner, key));
            } else {
              const member = 'artifact' in mutation ? address(mutation.artifact) : mutation.member;
              if (mutation.op === 'srem' || mutation.op === 'zrem') removeFrom(key, member);
              else addMember(key, member, mutation.op === 'zadd' ? mutation.score : null);
            }
          }
          const receipt = JSON.stringify(request.receipt);
          writeValue(first, request.updatedCandidateRaw);
          writeValue(receiptKey, receipt);
          if (request.kind === 'approve') {
            if (next.state === 'materialized') removeFrom(pending, proposalId);
            else addMember(pending, proposalId, request.pendingScore);
          } else if (request.pendingAction === 'keep_pending') {
            addMember(pending, proposalId, request.receipt.undoneAt);
          } else {
            removeFrom(pending, proposalId);
          }
          return 'APPLIED:' + receipt;
        });
      },
    };
    const write = {
      ...decision,
      async checkDispositionCandidate({ proposalId, personId, membership }) {
        return score({ family: membership === 'materialized' ? 'personCandidates' : 'targetCandidates', id: personId },
          proposalId) !== undefined;
      },
      async readDispositionBinding({ rootProposalId }) {
        return get({ family: 'dispositionBinding', id: rootProposalId });
      },
      async readDispositionLocator({ handle }) {
        return get({ family: 'dispositionLocator', id: handle });
      },
      async readDispositionSuppression({ proposalId }) {
        return get({ family: 'suppression', id: proposalId });
      },
      async commitRejection(request) {
        return transaction(() => {
          const { proposalId, decisionId, feedback } = request;
          const key = candidate(proposalId);
          const raw = get(key);
          if (!raw) return 'NOT_AVAILABLE';
          if (raw !== request.expectedCandidateRaw) return 'SNAPSHOT_CONFLICT';
          const current = parseStoredCandidate(raw);
          const next = parseStoredCandidate(request.updatedCandidateRaw);
          if (!current || !next || current.ownerUserId !== owner || current.candidateId !== proposalId || next.ownerUserId !== owner ||
            next.candidateId !== proposalId) return 'CONFLICT';
          if (request.kind === 'legacy' && current.dispositionLineageBindingKey) return 'INVARIANT_FAILURE';
          if (request.kind === 'legacy' && request.personId && get({ family: 'forgetFence', id: request.personId }))
            return 'NOT_AVAILABLE';
          const suppression = { family: 'suppression', id: proposalId } as const;
          if (request.kind === 'person_lineage') {
            const applied = disposition.commitRejection(request, current, next);
            if (applied !== 'UPDATED') return applied;
          } else if (request.kind === 'proposal_lineage') {
            const { rootProposalId, receipt } = request;
            if (get({ family: 'proposalForgetFence', id: rootProposalId })) return 'NOT_AVAILABLE';
            const binding = { family: 'dispositionBinding', id: rootProposalId } as const;
            const locator = { family: 'dispositionLocator', id: receipt.subjectRef } as const;
            const decisionLocator = { family: 'dispositionDecisionLocator', id: receipt.sourceRef } as const;
            const receiptKey = { family: 'dispositionReceipt', id: receipt.sourceRef } as const;
            const ownerIndex = { family: 'dispositionEpisodes' } as const;
            const subjectIndex = { family: 'dispositionSubject', id: receipt.subjectRef } as const;
            if (current.state === 'rejected') {
              if (!current.humanDispositionLedgerEntry) return 'LEGACY_UNMIGRATED';
              if (current.latestDecisionId !== decisionId || !isDeepStrictEqual(current.latestHumanDisposition, feedback))
                return 'CONFLICT';
              return get(binding) === request.previousBindingRaw && get(locator) === request.lineageLocatorRaw &&
                get(decisionLocator) === request.decisionLocatorRaw && get(receiptKey) === JSON.stringify(receipt) &&
                isDeepStrictEqual(current.humanDispositionLedgerEntry, next.humanDispositionLedgerEntry)
                ? 'REPLAYED' : 'INVARIANT_FAILURE';
            }
            if (!openStates.has(current.state) || current.publication.state !== 'anchored') return 'CONFLICT';
            if (get(binding)) return 'BINDING_CONFLICT';
            if (get(locator)) return 'LINEAGE_HANDLE_COLLISION';
            if (get(decisionLocator)) return 'DECISION_RECEIPT_COLLISION';
            if (get(receiptKey) || score(ownerIndex, receipt.sourceRef) !== undefined || ordered(subjectIndex).length)
              return 'INVARIANT_FAILURE';
            writeValue(binding, request.updatedBindingRaw);
            writeValue(locator, request.lineageLocatorRaw);
            writeValue(decisionLocator, request.decisionLocatorRaw);
            writeValue(receiptKey, JSON.stringify(receipt));
            addMember(ownerIndex, receipt.sourceRef, receipt.decidedAt);
            addMember(subjectIndex, receipt.sourceRef, receipt.decidedAt);
          } else {
            if (current.state === 'rejected') return current.latestDecisionId === decisionId &&
              isDeepStrictEqual(current.latestHumanDisposition, feedback) ? 'REPLAYED' : 'CONFLICT';
            if (!openStates.has(current.state) || current.publication.state !== 'anchored') return 'CONFLICT';
          }
          if (request.suppression) {
            writeValue(suppression, JSON.stringify(request.suppression));
            for (const subject of request.suppression.subjectRefs) {
              addMember({ family: 'suppressionSubject', id: subject }, proposalId, null);
            }
          }
          writeValue(key, request.updatedCandidateRaw);
          removeFrom(pending, proposalId);
          addMember(settled, proposalId, request.kind === 'person_lineage' ? request.receipt.decidedAt : request.decidedAt);
          return 'UPDATED';
        });
      },
      async changePublication(request): Promise<PeoplePublicationMutationResult> {
        return transaction(() => {
          const key = candidate(request.proposalId);
          const locator = { family: 'candidateOwner', id: request.proposalId } as const;
          const raw = get(key);
          if (request.kind === 'stage') {
            const row = parseStoredCandidate(request.candidateRaw);
            if (!row || row.ownerUserId !== owner || row.candidateId !== request.proposalId ||
              row.state !== 'staged' || row.publication.state !== 'staged') return 'CONFLICT';
            if (raw || get(locator)) return 'EXISTS';
            const personId = row.targetPersonId;
            if (personId) {
              const person = parsePerson(get({ family: 'person', id: personId }));
              if (person?.ownerUserId !== owner || person.personId !== personId || person.status !== 'active' ||
                get({ family: 'forgetFence', id: personId })) return 'NOT_AVAILABLE';
            }
            if (row.replacesProposalId) {
              if (!personId || row.deferredReceiptId) return 'NOT_AVAILABLE';
              const original = parseStoredCandidate(get(candidate(row.replacesProposalId)));
              if (!original || original.ownerUserId !== owner || original.candidateId !== row.replacesProposalId ||
                (original.materializedPersonId ?? original.targetPersonId) !== personId ||
                original.publication.state !== 'anchored' || (original.state !== 'pending_approval' && original.state !== 'not_now'))
                return 'CONFLICT';
            }
            const claimed = currentDeferredClaim(row, row.deferredReceiptClaimId, row.deferredReceiptProcessorInvocationId);
            if (row.deferredReceiptId && !claimed) return 'NOT_AVAILABLE';
            if (claimed?.writeOpportunityLineage && !row.writeOpportunityLineage) return 'NOT_AVAILABLE';
            if (row.writeOpportunityLineage && !opportunity?.settle(row, 'stage', claimed ?? undefined)) return 'NOT_AVAILABLE';
            writeValue(key, request.candidateRaw);
            writeValue(locator, owner);
            if (personId && !row.deferredReceiptId) {
              addMember({ family: 'targetCandidates', id: personId }, row.candidateId, null);
              addMember({ family: 'personArtifacts', id: personId }, address(key), null);
            }
            return 'STAGED';
          }
          if (!raw) return 'NOT_AVAILABLE';
          const row = parseStoredCandidate(raw);
          if (!row || row.ownerUserId !== owner || row.candidateId !== request.proposalId ||
            row.state !== 'staged' || row.publication.state !== 'staged') return 'CONFLICT';
          if (request.kind === 'renew_deferred') {
            const { receiptId, nextClaimId, previousClaimId, processorInvocationId, fingerprint, renewedCandidateRaw } = request;
            if (row.deferredReceiptId !== receiptId || row.deltaFingerprint !== fingerprint ||
              !currentDeferredClaim(row, nextClaimId, processorInvocationId)) return 'CONFLICT';
            if (raw === renewedCandidateRaw && row.deferredReceiptClaimId === nextClaimId &&
              row.deferredReceiptProcessorInvocationId === processorInvocationId) return 'REPLAYED';
            if (raw !== request.expectedCandidateRaw || row.deferredReceiptClaimId !== previousClaimId ||
              renewedCandidateRaw !== JSON.stringify({
                ...row, deferredReceiptClaimId: nextClaimId, deferredReceiptProcessorInvocationId: processorInvocationId,
              })) return 'CONFLICT';
            writeValue(key, renewedCandidateRaw);
            return 'RENEWED';
          }
          if (raw !== request.expectedCandidateRaw) return 'CONFLICT';
          if (request.kind === 'abort') {
            opportunity?.release(row);
            remove.run(...identify(owner, key));
            remove.run(...identify(owner, locator));
            if (row.targetPersonId && !row.deferredReceiptId) {
              removeFrom({ family: 'targetCandidates', id: row.targetPersonId }, row.candidateId);
              removeFrom({ family: 'personArtifacts', id: row.targetPersonId }, address(key));
            }
            return 'ABORTED';
          }
          const { mutation } = request;
          const next = parseStoredCandidate(request.anchoredCandidateRaw);
          if (!next || next.ownerUserId !== owner || next.candidateId !== request.proposalId ||
            next.state !== 'pending_approval' || next.publication.state !== 'anchored' ||
            !isDeepStrictEqual(next.writeOpportunityLineage, row.writeOpportunityLineage)) return 'CONFLICT';
          if (row.targetPersonId && get({ family: 'forgetFence', id: row.targetPersonId })) return 'NOT_AVAILABLE';
          if (mutation?.kind === 'deferred') {
            const { receiptId, claimId, processorInvocationId, fingerprint, registryBinding, terminalReceipt } = mutation;
            const receipt = currentDeferredClaim(row, claimId, processorInvocationId);
            const proposalId = request.proposalId;
            if (!receipt?.processorCatId || !receipt.processingThreadId || row.deferredReceiptId !== receiptId ||
              row.deferredReceiptClaimId !== claimId || row.deferredReceiptProcessorInvocationId !== processorInvocationId ||
              next.deferredReceiptId !== receiptId || next.deltaFingerprint !== fingerprint ||
              next.deferredReceiptClaimId || next.deferredReceiptProcessorInvocationId ||
              next.presentedAt !== terminalReceipt.updatedAt ||
              !isDeepStrictEqual(terminalDeferredProposalReceipt(receipt, proposalId, terminalReceipt.updatedAt), terminalReceipt) ||
              !deferred.linkProposal({
                ownerUserId: owner, receiptId, claimId, processorInvocationId, dedupeHash: fingerprint, registryBinding,
                processorCatId: receipt.processorCatId, processingThreadId: receipt.processingThreadId, now: terminalReceipt.updatedAt, proposalId,
                terminalReceipt,
              }, () => row.writeOpportunityLineage ? opportunity?.settle(row, 'anchor', receipt) === true : !receipt.writeOpportunityLineage))
              return 'CONFLICT';
          } else {
            if (row.deferredReceiptId || mutation?.kind === 'replacement') return 'CONFLICT';
            if (row.targetPersonId && !mutation) return 'CONFLICT';
            const apply = mutation && disposition.prepareAnchor(mutation, row, next);
            if (typeof apply === 'string') return apply;
            if (row.writeOpportunityLineage && !opportunity?.settle(row, 'anchor')) return 'CONFLICT';
            apply?.();
          }
          writeValue(key, request.anchoredCandidateRaw);
          addMember(pending, request.proposalId, typeof next.presentedAt === 'number' ? next.presentedAt : next.createdAt);
          return 'ANCHORED';
        });
      },
      async transition(request) {
        return transaction(() => {
          const key = candidate(request.proposalId);
          const raw = get(key);
          if (!raw) return 'not_available';
          if (raw !== request.expectedRaw) return 'conflict';
          const next = parseStoredCandidate(request.nextRaw);
          if (!next || next.ownerUserId !== owner || next.candidateId !== request.proposalId)
            return 'conflict';
          const personId = next.materializedPersonId ?? next.targetPersonId;
          if (personId && get({ family: 'forgetFence', id: personId })) return 'not_available';
          writeValue(key, request.nextRaw);
          if (request.action === 'not_now') addMember(pending, request.proposalId, request.now);
          else {
            removeFrom(pending, request.proposalId);
            addMember(settled, request.proposalId, request.now);
          }
          return 'applied';
        });
      },
    } satisfies MemoryPeopleLegacyWritePort;
    const valuesForFamily = (family: PrivatePeopleKey['family']) => {
      const head = address({ family }).split(',')[0]!;
      return valueRows.all(owner, `${head},`, `${head}-`);
    };
    return {
      get, ordered, score, valuesForFamily, listPersonRecords: () => valuesForFamily('person').map(({ value }) => value),
      write, transaction, writeValue, addMember, removeFrom,
      dispositionPage(subjectRef: string | undefined, after: PeopleDispositionCursor | undefined, limit: number) {
        const key = subjectRef ? { family: 'dispositionSubject', id: subjectRef } as const : { family: 'dispositionEpisodes' } as const;
        const index = identify(owner, key);
        return after ? dispositionPageAfter.all(...index, after.decidedAt, after.sourceRef, limit)
          : dispositionPage.all(...index, limit);
      },
      prepareWrite: <T>(prepare: () => Promise<() => T>) => runWrite(async () => {
        await assertCurrent();
        const commit = await prepare();
        await assertCurrent();
        return db.transaction(commit).immediate();
      }),
      memberCoordinates: (member: string) => memberCoordinates.all(owner, member),
      removeValue: (key: PrivatePeopleKey) => remove.run(...identify(owner, key)),
      removeCollection: (key: PrivatePeopleKey) => removeAll.run(...identify(owner, key)),
    };
  }
  async function importHistorical(dataPath: string) {
    const snapshot = await readC2PeopleProposalExport(dataPath);
    if (!snapshot.length) return;
    await runWrite(() => db.transaction(() => {
      const useValue = db.prepare('INSERT OR IGNORE INTO people_private_value (owner, coordinate, value) VALUES (?,?,?)');
      const useMember = db.prepare(
        'INSERT OR IGNORE INTO people_private_member (owner, coordinate, member, score) VALUES (?,?,?,?)',
      );
      const imported = db.prepare<[string], string>('SELECT fingerprint FROM people_private_legacy_import WHERE owner=?').pluck();
      const mark = db.prepare('INSERT INTO people_private_legacy_import (owner, fingerprint) VALUES (?,?)');
      for (const batch of snapshot) {
        const { ownerUserId, values, members } = batch;
        const fingerprint = createHash('sha256').update(JSON.stringify(batch)).digest('hex');
        const priorFingerprint = imported.get(ownerUserId);
        if (priorFingerprint) {
          if (priorFingerprint !== fingerprint) throw new Error('legacy people export changed after import');
          continue;
        }
        const existingCandidates = new Set<string>();
        for (const { key, value } of values) {
          const ref = identify(ownerUserId, key);
          if (key.family === 'candidate' || key.family === 'candidateOwner') {
            const locator = identify(ownerUserId, { family: 'candidateOwner', id: key.id });
            const currentOwner = read.get(...locator);
            if (currentOwner && currentOwner !== ownerUserId) throw new Error('legacy people target owner mismatch');
            useValue.run(...locator, ownerUserId);
            if (key.family === 'candidate') {
              const target = read.get(...ref);
              if (target !== undefined) {
                if (target !== value) throw new Error('legacy people candidate diverges from private state');
                existingCandidates.add(key.id);
              }
            }
          }
          useValue.run(...ref, value);
        }
        for (const { key, members: collection } of members) {
          const ref = identify(ownerUserId, key);
          for (const { value, score } of collection) {
            // A replay must not put a proposal decided in SQLite back in its old queue.
            if ((key.family === 'pending' || key.family === 'settled') &&
              typeof value === 'string' && existingCandidates.has(value)) continue;
            useMember.run(...ref, typeof value === 'string' ? value : address(value), score);
          }
        }
        if ('disposition' in batch) {
          for (const { sourceRef, subjectRef, decidedAt, raw } of batch.disposition) {
            const ref = identify(ownerUserId, { family: 'dispositionReceipt', id: sourceRef });
            const prior = read.get(...ref);
            if (prior !== undefined && prior !== raw) throw new Error('historical F281 receipt diverges from private state');
            useValue.run(...ref, raw);
            for (const key of [{ family: 'dispositionEpisodes' }, { family: 'dispositionSubject', id: subjectRef }] as const) {
              const index = identify(ownerUserId, key);
              const storedScore = readScore.get(...index, sourceRef);
              if (storedScore !== undefined && storedScore !== decidedAt) throw new Error('historical F281 index diverges from private state');
              useMember.run(...index, sourceRef, decidedAt);
            }
          }
        }
        mark.run(ownerUserId, fingerprint);
      }
    }).immediate());
  }
  return { deferred, forOwner, importHistorical };
}
