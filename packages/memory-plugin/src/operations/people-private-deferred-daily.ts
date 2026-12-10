import type { PluginManagedThreadsHost, PluginScheduledActionContext, ScheduledMemberCandidate } from '@clowder-ai/plugin-sdk';
import { preparePrivateAsrReentry, type ReentryAnnotationRead } from '../people/private-asr-reentry.js';
import type { createPrivateDeferredReceipts } from '../people/people-private-deferred-store.js';
import { runDeferredPersonDaily } from './people-deferred-daily.js';

type Store = ReturnType<typeof createPrivateDeferredReceipts>;

const processorRoles = ['memory-spike', 'assistant', 'thinker', 'reasoning', 'coder', 'architect'];

export function selectDeferredPersonProcessor(candidates: readonly ScheduledMemberCandidate[]): string | null {
  return candidates
    .filter((candidate) => !candidate.scarce)
    .map((candidate) => ({
      ...candidate,
      roleRank: processorRoles.findIndex((role) => candidate.roles.includes(role)),
    }))
    .filter((candidate) => candidate.roleRank >= 0)
    .sort((a, b) => Number(a.lead) - Number(b.lead) || a.roleRank - b.roleRank || a.catId.localeCompare(b.catId))[0]
    ?.catId ?? null;
}

type DeferredDelivery = Required<Pick<
  PluginManagedThreadsHost,
  'listScheduledMemberCandidates' | 'prepareScheduledMemberDelivery' | 'deliverScheduledMember'
>>;

/** The module action supplies a generic scheduled delivery carrier for its registered channel. */
export async function runPrivateDeferredPersonDaily(
  store: Store,
  ownerUserId: string,
  carrier: DeferredDelivery,
  input: unknown,
  context?: PluginScheduledActionContext,
  now = Date.now,
  claimId?: () => string,
  reentry?: {
    read: ReentryAnnotationRead;
    opportunities: Parameters<typeof preparePrivateAsrReentry>[3];
  },
) {
  if (context?.schedule?.contributionId !== 'deferred-person-memory-daily') return { processed: 0 };
  const { schedule, signal } = context;
  const scheduledAt = schedule.scheduledAt ? Date.parse(schedule.scheduledAt) : undefined;
  if (scheduledAt !== undefined && !Number.isFinite(scheduledAt)) return { processed: 0 };
  const assertCurrent = async () => signal.throwIfAborted();
  let processor: Awaited<ReturnType<typeof carrier.prepareScheduledMemberDelivery>>;
  const reentries = new Map<string, string>();
  let committed: { messageId: string; claims: ReadonlyMap<string, string> } | undefined;
  return runDeferredPersonDaily({
    async scheduleScope() { return { ownerUserId, timeZone: schedule.timeZone, now: now(), scheduledAt }; },
    openDailyOccurrence({ localDay }) {
      return store.openDailyOccurrence(ownerUserId, localDay, now(), assertCurrent);
    },
    async listReady({ limit }) { return store.listReady(ownerUserId, limit, now()); },
    async expireClaim(ref) { await store.expire({ ...ref, ownerUserId, now: now() }, assertCurrent); },
    async admitProcessor() {
      const channel = 'operations';
      const candidates = await carrier.listScheduledMemberCandidates({ channel });
      await assertCurrent();
      const targetCatId = selectDeferredPersonProcessor(candidates);
      if (!targetCatId) return null;
      processor = await carrier.prepareScheduledMemberDelivery({ channel, targetCatId });
      await assertCurrent();
      return processor ? { catId: processor.targetCatId, threadId: processor.threadId } : null;
    },
    async readReceipt({ receiptId }) { return store.get(ownerUserId, receiptId); },
    async claimReceipt(ref) {
      if (!processor) return null;
      const claim = await store.claim({
        ...ref, ownerUserId, processorCatId: processor.targetCatId, processingThreadId: processor.threadId, now: now(),
      }, assertCurrent);
      return claim.outcome === 'claimed' ? claim.receipt : null;
    },
    async prepareReentry(ref) {
      if (!reentry || !processor) return 'retry_later';
      const receipt = store.get(ownerUserId, ref.receiptId);
      const lineage = receipt?.writeOpportunityLineage;
      if (!receipt || !lineage || receipt.claimId !== ref.claimId) return 'retry_later';
      const at = now();
      const verdict = await preparePrivateAsrReentry(receipt, { catId: processor.targetCatId, threadId: processor.threadId },
        reentry.read, reentry.opportunities, at);
      await assertCurrent();
      if (verdict.kind === 'retry_later') return verdict.kind;
      if (verdict.kind === 'terminal') {
        const closed = await store.closeReentry({ ...ref, ownerUserId, processorCatId: processor.targetCatId,
          processingThreadId: processor.threadId, now: at }, assertCurrent, () =>
          reentry.opportunities.closeDeferredReentry(ownerUserId, lineage.dedupeLineage, lineage.generation + 1, verdict.reason, at));
        return closed ? 'terminal' : 'retry_later';
      }
      reentries.set(ref.receiptId, JSON.stringify(verdict.scene));
      return 'prepared';
    },
    async releaseClaim(ref) {
      if (committed?.claims.get(ref.receiptId) !== ref.claimId)
        await store.release({ ...ref, ownerUserId, now: now() });
    },
    async deliver({ claims, content }) {
      if (!processor) throw new Error('F276 daily processor was not admitted');
      await assertCurrent();
      const saved = await carrier.deliverScheduledMember({
        grantId: processor.grantId, content,
        idempotencyKey: 'deferred-person-memory:' + claims.map(({ claimId }) => claimId).join(','),
      });
      // Once generic delivery has committed, cancellation must keep its receipt bindings.
      const bound = await store.bindProcessingBatch({
        claims, ownerUserId, processorCatId: processor.targetCatId, processingThreadId: processor.threadId,
        processingMessageId: saved.messageId, now: now(),
        reentries: claims.flatMap(({ receiptId }) => {
          const payload = reentries.get(receiptId);
          return payload ? [{ receiptId, payload }] : [];
        }),
      });
      if (!bound) throw new Error('F276 daily scheduled message lost its exact receipt claims');
      committed = { messageId: saved.messageId, claims: new Map(claims.map(({ receiptId, claimId }) => [receiptId, claimId])) };
      return saved;
    },
    async bindProcessingMessage({ receiptId, claimId, messageId }) {
      return committed?.messageId === messageId && committed.claims.get(receiptId) === claimId;
    },
  }, input, signal, claimId);
}
