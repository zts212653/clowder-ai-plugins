import { createHash } from 'node:crypto';
import {
  peopleDeferredActionInputSchema,
  type MemoryPeopleLegacyReadPort,
  type DeferredPersonMemoryReceipt,
  writeOpportunityLineageV1Schema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { createPrivateDeferredReceipts } from '../people/people-private-deferred-store.js';
import type { createPrivateWriteOpportunities } from '../people/private-write-opportunities.js';
import { dispatchPeopleDefer } from './people-deferred-capture.js';
import { deferredOwnerRevision, dispatchPeopleDeferredList } from './people-deferred-read.js';

type Store = ReturnType<typeof createPrivateDeferredReceipts>;
type Source = Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>;
type Read = Pick<MemoryPeopleLegacyReadPort, 'get' | 'members' | 'readProposalMessage'>;

export function createPrivateDeferredDispatch(
  store: Store,
  opportunities: Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'recordDeferredAbstention' | 'invalidateDeferred' | 'resolveDeferred' | 'recordDeferred' | 'invalidateDeferredCapture'>,
) {
  return async (
    operation: 'people.defer' | 'people.deferred.list' | 'people.deferred.action',
    input: unknown,
    deps: {
      source: Source; read: Read; registry: Pick<EntityRegistryStore, 'resolveExactAlias'>;
      ownerAuthProvenance?: Parameters<typeof opportunities.recordDeferredAbstention>[0]['ownerAuthProvenance'];
    },
    now = Date.now(),
  ) => {
    const { source, read, registry } = deps;
    const { userId: ownerUserId, viewer, invocationId, threadId, triggerMessageId, privateOwnerAccess } = await source.caller();
    const assertCurrent = () => source.assertCurrent();
    await assertCurrent();
    if (operation === 'people.defer') {
      if (viewer.type !== 'cat' || !triggerMessageId) return { error: 'exact_invocation_origin_required' };
      const caller = { userId: ownerUserId, catId: viewer.catId, threadId, invocationId,
        ownerAuthProvenance: deps.ownerAuthProvenance };
      const processor = { ownerUserId, processingThreadId: threadId, processorCatId: viewer.catId,
        processingMessageId: triggerMessageId, processorInvocationId: invocationId };
      let scheduledClerk = false;
      return dispatchPeopleDefer(registry, source, read, undefined, input, now, undefined, {
        async bindReentry(ref) {
          const bound = await store.bindProcessorInvocation({ ...ref, ...processor, now }, assertCurrent);
          scheduledClerk = 'receipt' in bound && bound.receipt.writeOpportunityLineage !== undefined;
          return 'receipt' in bound ? bound.receipt : null;
        },
        resolveOpportunity(ref, at) {
          const result = opportunities.resolveDeferred(caller, ref, at, scheduledClerk);
          if ('error' in result || result.status === 'absent') return result;
          const { reflexId, reflexVersion, opportunityId, dedupeLineage, generation } = result.record;
          return { ...result, lineage: writeOpportunityLineageV1Schema.parse({ reflexId, reflexVersion,
            opportunityId, dedupeLineage, generation }), recordedAt: at };
        },
        invalidate(ref) {
          return opportunities.invalidateDeferredCapture(caller, ref, Date.now(), assertCurrent, scheduledClerk);
        },
        async commit({ receipt, reentry }) {
          const { writeOpportunityLineage: lineage, writeOpportunityReceipt: opportunityReceipt } = receipt;
          if (!lineage || !opportunityReceipt) return store.stage(receipt, assertCurrent);
          const terminal = () => opportunities.recordDeferred(caller, lineage, Date.now(), scheduledClerk);
          if (reentry) {
            const head = 'write_lineage_'.length;
            const nextId = 'write_opp_' + lineage.dedupeLineage.slice(head, head + 24) + lineage.generation.toString(16).padStart(8, '0');
            if (lineage.opportunityId !== nextId) return { outcome: 'conflict' };
            return store.rearm({ ...reentry, ...processor, now: Date.now(), dedupeHash: receipt.dedupeHash,
              lineage, opportunityReceipt }, assertCurrent, terminal);
          }
          const prior = store.get(ownerUserId, receipt.receiptId);
          const previous = prior?.writeOpportunityReceipt;
          if (prior && previous && previous.eligibleAt === prior.createdAt + 1 && previous.eligibleAt <= opportunityReceipt.eligibleAt) {
            receipt = { ...receipt, createdAt: prior.createdAt, updatedAt: prior.updatedAt,
              writeOpportunityReceipt: { ...opportunityReceipt, eligibleAt: previous.eligibleAt } };
          }
          return store.stage(receipt, assertCurrent, terminal);
        },
      });
    }
    if (operation === 'people.deferred.list') {
      return dispatchPeopleDeferredList(source, {
        async scanOwnerDeferredReceipts({ cursor }) { return store.scan(ownerUserId, cursor); },
      }, read, input);
    }

    const request = peopleDeferredActionInputSchema.parse(input);
    const { receiptId } = request;
    const coordinate = { ownerUserId, receiptId };
    if (request.action === 'dispose') {
      const rejected = { error: 'deferred_receipt_conflict' } as const;
      if (viewer.type !== 'cat' || !triggerMessageId) return rejected;
      const processor = {
        ...coordinate, claimId: request.claimId, processorCatId: viewer.catId, processingThreadId: threadId,
        processingMessageId: triggerMessageId, processorInvocationId: invocationId, now,
      };
      const bound = await store.bindProcessorInvocation(processor, assertCurrent);
      if (!('receipt' in bound)) return rejected;
      const result = await store.dispose({ ...processor, disposition: request.disposition }, assertCurrent, (receipt) => {
        const prior = receipt.writeOpportunityLineage;
        const ref = request.writeOpportunityRef;
        if ((prior !== undefined) !== (ref !== undefined)) return { error: 'write_opportunity_ref_mismatch' };
        if (prior && ref) {
          return opportunities.recordDeferredAbstention({
            userId: ownerUserId, invocationId, threadId, catId: viewer.catId,
            ownerAuthProvenance: deps.ownerAuthProvenance,
          }, prior, ref, now);
        }
      });
      if ('error' in result) return result;
      if ('receipt' in result) return { receiptId, status: result.outcome };
      return result.outcome === 'not_available' ? { error: 'not_available' } : rejected;
    }

    const callback = !('requestId' in request);
    if (callback ? viewer.type !== 'cat' : viewer.type !== 'user' || !privateOwnerAccess)
      return { error: 'invalid_action' };
    const current = store.get(ownerUserId, receiptId);
    const { action } = request;
    const replay = callback
      ? action === 'withdraw' ? { receiptId, status: 'withdrawn', replayed: true } as const
        : { receiptId, status: 'already_absent' } as const
      : { action, outcome: 'replayed' } as const;
    const applied = callback
      ? action === 'withdraw' ? { receiptId, status: 'withdrawn', replayed: false } as const
        : { receiptId, status: 'purged' } as const
      : { action, outcome: 'applied' } as const;
    if (!current) return action === 'forget' ? replay : { error: 'not_available' };
    if (current.state === 'proposed') {
      return callback && action === 'withdraw' ? { error: 'receipt_not_withdrawable' }
        : { error: 'proposal_bound', proposalId: current.proposalId };
    }
    if (action === 'withdraw' && (current.ownerForget || current.state === 'not_actionable'))
      return { error: 'receipt_not_withdrawable' };
    const invalidate = (receipt: DeferredPersonMemoryReceipt) => {
      const lineage = receipt.writeOpportunityLineage;
      if (lineage) {
        opportunities.invalidateDeferred(
          ownerUserId, lineage.dedupeLineage, action === 'withdraw' ? 'superseded' : 'source_forgotten', now,
        );
      }
    };
    const requestId = callback
      ? 'deferred_callback_' + createHash('sha256').update([ownerUserId, invocationId, action, receiptId].join('\0')).digest('hex')
      : request.requestId;
    const expectedRevision = callback
      ? current.ownerForget?.requestId === requestId ? current.ownerForget.expectedRevision
        : deferredOwnerRevision(current)
      : request.expectedRevision;

    if (action === 'withdraw') {
      const result = await store.withdraw({ ...coordinate, expectedRevision, now }, assertCurrent, invalidate);
      switch (result.outcome) {
        case 'withdrawn': return applied;
        case 'replayed': return replay;
        case 'conflict': return { error: 'receipt_not_withdrawable' };
        default: return { error: result.outcome };
      }
    }
    const ready = await store.prepareOwnerForget({
      ...coordinate, requestId, expectedRevision, now,
    }, assertCurrent, invalidate);
    if (ready.outcome === 'already_absent') return replay;
    if (ready.outcome === 'proposal_bound') return { error: 'proposal_bound', proposalId: ready.proposalId };
    if (ready.outcome !== 'prepared' && ready.outcome !== 'replayed') return { error: ready.outcome };
    const plan = ready.receipt.ownerForget;
    if (!plan) return { error: 'deferred_memory_unavailable' };
    const result = await store.hardForget({
      ...coordinate, expectedRevision: deferredOwnerRevision(ready.receipt), ownerForgetRequestId: plan.requestId,
    }, assertCurrent);
    if (result.outcome === 'purged') return applied;
    if (result.outcome === 'already_absent') return replay;
    return { error: 'deferred_memory_unavailable' };
  };
}