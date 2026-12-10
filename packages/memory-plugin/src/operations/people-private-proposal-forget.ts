import {
  type CaptureCandidateId,
  type DeferredPersonMemoryReceipt,
  type MemoryPeopleProposalForgetReadStore,
  type PeopleProposalForgetPreview,
  type PeopleProposalForgetWriteResult,
  peopleProposalForgetDispatchSchema,
  peopleProposalForgetInspectSchema,
  personMemoryDeletionReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';
import type { createPrivatePeopleStore } from '../people/people-private-store.js';
import { parsePersonMemoryDeltaLineageMarker } from '../people/person-memory-delta-lineage.js';
import { parseStoredCandidate } from '../people/person-memory-decision-types.js';
import type { createPrivateWriteOpportunities } from '../people/private-write-opportunities.js';
import { loadForgetLineage } from './people-proposal-forget.js';

type Actor = Pick<PluginActionContext, 'catId' | 'userId' | 'browserAuthority' | 'producerKind' | 'threadId' | 'invocationId' | 'signal'>;
const conflict = { outcome: 'conflict' } as const;

export function createPrivatePeopleProposalForget(
  store: ReturnType<typeof createPrivatePeopleStore>,
  opportunities: Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'purgeFromPersonClosure'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  configuredOwner?: string,
) {
  async function authorize(actor: Actor | undefined, mode: 'inspect' | 'browser' | 'callback') {
    if (!actor || (mode === 'callback'
      ? actor.catId === 'user' || actor.producerKind !== 'invocation'
      : actor.userId !== configuredOwner || actor.catId !== 'user' ||
        (mode === 'inspect' ? !actor.browserAuthority : actor.browserAuthority !== 'confirmed'))) return null;
    const caller = await source.caller();
    if (caller.userId !== actor.userId || (mode === 'callback'
      ? caller.viewer.type !== 'cat' || caller.viewer.catId !== actor.catId ||
        caller.threadId !== actor.threadId || caller.invocationId !== actor.invocationId
      : caller.viewer.type !== 'user' || !caller.privateOwnerAccess)) return null;
    const assertCurrent = async () => {
      actor.signal?.throwIfAborted();
      await source.assertCurrent();
      actor.signal?.throwIfAborted();
    };
    await assertCurrent();
    const owner = caller.userId;
    const access = store.forOwner(owner, assertCurrent);
    const read: Pick<MemoryPeopleProposalForgetReadStore, 'readProposalForgetValue' | 'readProposalForgetDisposition'> = {
      async readProposalForgetValue(key) {
        if (key.family === 'deferredReceipt') return store.deferred.getRaw(owner, key.id);
        if (key.family === 'dispositionLineageLocator') return access.get({ family: 'dispositionLocator', id: key.id });
        if (key.family === 'candidatePerson') {
          const pointer = access.get({ family: 'candidatePerson', id: key.id });
          if (pointer) return pointer;
          for (const coordinate of access.memberCoordinates(key.id)) {
            const [family, id] = JSON.parse(coordinate);
            if (family === 'personCandidates' || family === 'targetCandidates') return id;
          }
          return null;
        }
        return access.get(key);
      },
      async readProposalForgetDisposition({ receiptRef, subjectRef }) {
        const ownerScore = access.score({ family: 'dispositionEpisodes' }, receiptRef);
        const subject = { family: 'dispositionSubject', id: subjectRef } as const;
        const subjectScore = access.score(subject, receiptRef);
        return {
          receiptRaw: access.get({ family: 'dispositionReceipt', id: receiptRef }),
          ownerScore: ownerScore == null ? null : String(ownerScore),
          subjectScore: subjectScore == null || access.ordered(subject).length !== 1 ? null : String(subjectScore),
        };
      },
    };
    return { owner, access, read, assertCurrent };
  }

  async function plan(scope: NonNullable<Awaited<ReturnType<typeof authorize>>>, proposalId: CaptureCandidateId) {
    const { owner, access, read } = scope;
    const loaded = await loadForgetLineage(read, owner, proposalId);
    if (loaded.outcome !== 'eligible') return loaded;
    const { lineage, disposition } = loaded;
    if (access.get({ family: 'proposalForgetFence', id: lineage[0].proposalId })) return conflict;
    const candidates = new Set<string>(lineage.map(({ proposalId: id }) => id));
    const deferred = new Map<string, DeferredPersonMemoryReceipt>();
    const opportunityLineages = new Set<string>();
    const receiptRefs = new Set<string>();
    for (const row of loaded.candidates) {
      if (row.writeOpportunityLineage) opportunityLineages.add(row.writeOpportunityLineage.dedupeLineage);
      if (row.deferredReceiptId) {
        receiptRefs.add(row.deferredReceiptId);
        const receipt = store.deferred.get(owner, row.deferredReceiptId);
        if (receipt) deferred.set(receipt.receiptId, receipt);
      }
      for (const receipt of store.deferred.listByProposal(owner, row.candidateId)) deferred.set(receipt.receiptId, receipt);
    }
    for (const receipt of deferred.values()) {
      if (receipt.ownerUserId !== owner || (receipt.proposalId && !candidates.has(receipt.proposalId))) return conflict;
      receiptRefs.add(receipt.receiptId);
      const marker = access.get({ family: 'deferredDedupe', id: receipt.dedupeHash });
      const ref = parsePersonMemoryDeltaLineageMarker(marker ?? '');
      if (marker && (ref
        ? !(ref.kind === 'proposal' ? candidates : receiptRefs).has(ref.id)
        : marker !== receipt.receiptId)) return conflict;
      if (receipt.writeOpportunityLineage) opportunityLineages.add(receipt.writeOpportunityLineage.dedupeLineage);
    }
    for (const { proposalId: id, deltaFingerprint } of lineage) {
      if (!deltaFingerprint) continue;
      const marker = access.get({ family: 'deferredDedupe', id: deltaFingerprint });
      if (marker && marker !== 'proposal:' + id) return conflict;
    }
    for (const id of opportunityLineages) {
      if (store.deferred.listByLineage(owner, id).some(({ receiptId }) => !deferred.has(receiptId))) return conflict;
    }
    if (opportunityLineages.size && access.valuesForFamily('candidate').some(({ value }) => {
      const row = parseStoredCandidate(value)!;
      return !candidates.has(row.candidateId) && row.writeOpportunityLineage && opportunityLineages.has(row.writeOpportunityLineage.dedupeLineage);
    })) return conflict;
    const dedupe = access.valuesForFamily('deferredDedupe').flatMap(({ coordinate, value }) => {
      const marker = parsePersonMemoryDeltaLineageMarker(value);
      if (marker ? (marker.kind === 'proposal' ? candidates : receiptRefs).has(marker.id) : receiptRefs.has(value)) {
        const [, id] = JSON.parse(coordinate);
        return [{ family: 'deferredDedupe', id } as const];
      }
      return [];
    });
    const purge = () => {
      if (disposition) {
        access.removeValue({ family: 'dispositionBinding', id: lineage[0].proposalId });
        access.removeValue({ family: 'dispositionLocator', id: disposition.lineageRef });
        access.removeValue({ family: 'dispositionDecisionLocator', id: disposition.decisionRef });
        access.removeValue({ family: 'dispositionReceipt', id: disposition.decisionRef });
        access.removeFrom({ family: 'dispositionEpisodes' }, disposition.decisionRef);
        access.removeFrom({ family: 'dispositionSubject', id: disposition.subjectRef }, disposition.decisionRef);
      }
      for (const { proposalId: id, suppression } of lineage) {
        for (const family of ['candidate', 'candidateOwner', 'candidatePerson', 'suppression'] as const) access.removeValue({ family, id });
        for (const family of ['pending', 'settled'] as const) access.removeFrom({ family }, id);
        access.removeCollection({ family: 'candidateDecisions', id });
        for (const subject of suppression?.subjectRefs ?? []) access.removeFrom({ family: 'suppressionSubject', id: subject }, id);
      }
      for (const family of ['decision', 'undo'] as const) {
        for (const { coordinate } of access.valuesForFamily(family)) {
          const [, id, part] = JSON.parse(coordinate);
          if (candidates.has(id)) access.removeValue({ family, id, part });
        }
      }
      for (const key of dedupe) access.removeValue(key);
      store.deferred.purgeFromPersonClosure(owner, new Set(deferred.keys()));
      opportunities.purgeFromPersonClosure(owner, opportunityLineages, candidates);
    };
    return { ...loaded, purge, counts: { candidates: lineage.length, deferredReceipts: deferred.size, dispositionEntries: disposition ? 1 : 0 } };
  }

  return {
    async inspect(value: unknown, actor?: Actor): Promise<PeopleProposalForgetPreview> {
      const { proposalId } = peopleProposalForgetInspectSchema.parse(value).input;
      const scope = await authorize(actor, 'inspect');
      if (!scope) return { outcome: 'absent' };
      const loaded = await plan(scope, proposalId);
      await scope.assertCurrent();
      if (loaded.outcome !== 'eligible') return { outcome: loaded.outcome };
      return {
        outcome: 'eligible', count: loaded.lineage.length, revision: loaded.revision,
        proposalIds: loaded.lineage.map(({ proposalId: id }) => id),
      };
    },
    async forget(value: unknown, actor?: Actor): Promise<PeopleProposalForgetWriteResult> {
      const { input } = peopleProposalForgetDispatchSchema.parse(value);
      const scope = await authorize(actor, input.kind === 'browser_proposal' ? 'browser' : 'callback');
      if (!scope) return conflict;
      const { owner, access } = scope;
      const { proposalId, requestId } = input;
      const requestedAt = Date.now();
      const receiptKey = { family: 'proposalForgetReceipt', id: proposalId, part: requestId } as const;
      return access.prepareWrite<PeopleProposalForgetWriteResult>(async () => {
        const prior = access.get(receiptKey);
        if (prior) {
          const receipt = personMemoryDeletionReceiptSchema.parse(JSON.parse(prior));
          return () => receipt.ownerUserId === owner && receipt.requestId === requestId
            ? { outcome: receipt.verdict, receipt } : conflict;
        }
        const loaded = await plan(scope, proposalId);
        const record = (verdict: 'purged' | 'already_absent', purgedSurfaceCounts: Record<string, number>) => {
          const receipt = { verdict, requestId, ownerUserId: owner, completedAt: requestedAt, purgedSurfaceCounts };
          access.writeValue(receiptKey, JSON.stringify(receipt));
          return { outcome: verdict, receipt };
        };
        if (loaded.outcome === 'absent') return () => record('already_absent', {});
        if (loaded.outcome !== 'eligible') {
          const outcome = loaded.outcome;
          return () => ({ outcome });
        }
        if (input.kind === 'browser_proposal' && input.expectedRevision !== loaded.revision)
          return () => ({ outcome: 'stale_revision' });
        return () => {
          loaded.purge();
          return record('purged', loaded.counts);
        };
      });
    },
  };
}
