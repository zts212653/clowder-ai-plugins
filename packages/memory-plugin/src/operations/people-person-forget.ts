import {
  type MemoryPeoplePersonForgetStore,
  type PeoplePersonForgetResult,
  peoplePersonForgetCommitResultSchema,
  peoplePersonForgetDispatchSchema,
  peoplePersonForgetReservationSchema,
  peoplePersonForgetSnapshotSchema,
  personMemoryDeletionReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import { purgePrivatePerson, readPersonForgetAggregate } from '../people/people-private-forget.js';
import type { createPrivatePeopleStore } from '../people/people-private-store.js';
import { ownerMemoryDigest, personAggregateOwnerRevision } from '../people/person-memory-owner-revision.js';
import { parsePerson } from '../people/person-memory-records.js';
import type { createPrivateWriteOpportunities } from '../people/private-write-opportunities.js';

const privateForgetReceipt = z.object({ digest: z.string(), receipt: personMemoryDeletionReceiptSchema }).strict();
type ForgetActor = Pick<PluginActionContext, 'catId' | 'userId' | 'browserAuthority' | 'signal'> &
  Partial<Pick<PluginActionContext, 'producerKind' | 'threadId' | 'invocationId'>>;

export function createPrivatePeoplePersonForget(
  store: ReturnType<typeof createPrivatePeopleStore>,
  opportunities: Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'purgeFromPersonClosure'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  configuredOwner?: string,
  clearReadBudget?: (owner: string, personId: string) => void,
) {
  return async (value: unknown, actor?: ForgetActor): Promise<PeoplePersonForgetResult> => {
    const { input } = peoplePersonForgetDispatchSchema.parse(value);
    const browser = input.kind === 'browser_person';
    if (!actor || (browser
      ? actor.catId !== 'user' || actor.userId !== configuredOwner || actor.browserAuthority !== 'confirmed'
      : actor.catId === 'user' || actor.producerKind !== 'invocation')) return { outcome: 'not_available' };
    const caller = await source.caller();
    if (caller.userId !== actor.userId || (browser
      ? caller.viewer.type !== 'user' || !caller.privateOwnerAccess
      : caller.viewer.type !== 'cat' || caller.viewer.catId !== actor.catId ||
        caller.threadId !== actor.threadId || caller.invocationId !== actor.invocationId)) return { outcome: 'not_available' };
    const owner = caller.userId;
    const access = store.forOwner(owner, async () => {
      actor.signal?.throwIfAborted();
      await source.assertCurrent();
    });
    const result = await access.transaction<PeoplePersonForgetResult>(() => {
      const { personId, requestId } = input;
      const expectedPersonRevision = browser ? input.expectedPersonRevision : undefined;
      const digest = ownerMemoryDigest('f276-person-forget-v1', { owner, personId, expectedPersonRevision, requestId });
      const receiptKey = { family: 'forgetReceipt', id: requestId } as const;
      const raw = access.get(receiptKey);
      if (raw) {
        const stored: unknown = JSON.parse(raw);
        const prior = privateForgetReceipt.safeParse(stored);
        if (prior.success) return prior.data.digest === digest
          ? { outcome: 'replayed', receipt: prior.data.receipt } : { outcome: 'idempotency_conflict' };
        // Pre-cutover callback receipts were keyed by owner and request, with no person or revision in the row.
        const legacy = personMemoryDeletionReceiptSchema.safeParse(stored);
        if (!browser && legacy.success && legacy.data.ownerUserId === owner && legacy.data.requestId === requestId)
          return { outcome: 'replayed', receipt: legacy.data };
        return { outcome: 'idempotency_conflict' };
      }
      if (access.get({ family: 'ownerActionReceipt', id: requestId })) return { outcome: 'idempotency_conflict' };
      if (access.get({ family: 'forgetFence', id: personId })) return { outcome: 'mutation_unavailable' };
      const person = parsePerson(access.get({ family: 'person', id: personId }));
      if ((!person && browser) || (person && (person.ownerUserId !== owner || person.personId !== personId)))
        return { outcome: 'not_available' };
      const aggregate = readPersonForgetAggregate(access, { personId, ownerUserId: owner, person });
      if (!aggregate) return { outcome: 'mutation_unavailable' };
      if (browser && person && personAggregateOwnerRevision({ ...aggregate, person }) !== expectedPersonRevision)
        return { outcome: 'stale_revision' };
      const result = purgePrivatePerson(store, opportunities, access, aggregate);
      if (!result) return { outcome: 'mutation_unavailable' };
      const receipt = { requestId, ownerUserId: owner, completedAt: Date.now(), purgedSurfaceCounts: result.counts, verdict: result.verdict };
      access.writeValue(receiptKey, JSON.stringify({ digest, receipt }));
      return { outcome: 'purged', receipt };
    });
    if (!browser && 'receipt' in result) clearReadBudget?.(owner, input.personId);
    return result;
  };
}

export async function dispatchPeoplePersonForget(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryPeoplePersonForgetStore,
  value: unknown,
): Promise<PeoplePersonForgetResult> {
  const { input } = peoplePersonForgetDispatchSchema.parse(value);
  const caller = await source.caller();
  const browser = input.kind === 'browser_person';
  if (browser && caller.viewer.type !== 'user') return { outcome: 'not_available' };
  await source.assertCurrent();
  const grant = await native.admitPersonForget(input);
  if (!grant) return { outcome: 'not_available' };

  const ref = { personId: input.personId, requestId: input.requestId };
  const checkReceipt = (value: unknown) => {
    const receipt = personMemoryDeletionReceiptSchema.parse(value);
    if (receipt.ownerUserId !== caller.userId || receipt.requestId !== input.requestId)
      throw new Error('F276 person forget receipt is cross-wired');
    return receipt;
  };
  const createReceipt = (verdict: 'purged' | 'already_absent', purgedSurfaceCounts: Record<string, number>) =>
    personMemoryDeletionReceiptSchema.parse({
      requestId: input.requestId,
      ownerUserId: caller.userId,
      completedAt: grant.requestedAt,
      purgedSurfaceCounts,
      verdict,
    });
  await source.assertCurrent();
  const reservation = peoplePersonForgetReservationSchema.parse(await native.reservePersonForget(ref));
  await source.assertCurrent();
  if (reservation.status === 'replayed') return { outcome: 'replayed', receipt: checkReceipt(reservation.receipt) };
  if (reservation.status === 'idempotency_conflict') return { outcome: 'idempotency_conflict' };
  if (reservation.status === 'conflict') return { outcome: 'mutation_unavailable' };
  if (reservation.status === 'absent') {
    if (browser) return { outcome: 'not_available' };
    const absence = peoplePersonForgetCommitResultSchema.parse(
      await native.recordPersonForgetAbsence({
        ...ref,
        receipt: createReceipt('already_absent', {}),
      }),
    );
    await source.assertCurrent();
    return absence.status === 'conflict'
      ? { outcome: 'mutation_unavailable' }
      : { outcome: absence.status, receipt: checkReceipt(absence.receipt) };
  }

  let committed = false;
  try {
    const snapshot = peoplePersonForgetSnapshotSchema.parse(await native.readPersonForgetSnapshot(ref));
    if (snapshot.status === 'not_available') return { outcome: 'not_available' };
    if (snapshot.status !== 'ready') return { outcome: 'mutation_unavailable' };
    const aggregate = snapshot.aggregate;
    if (browser && !aggregate) return { outcome: 'not_available' };
    if (aggregate) {
      const { person, claims, relationships, events } = aggregate;
      if (person.personId !== input.personId || person.ownerUserId !== caller.userId)
        return { outcome: 'not_available' };
      const personIds = new Set(relationships.map(({ relationshipId }) => relationshipId));
      if (
        claims.some((claim) => claim.ownerUserId !== caller.userId || claim.personId !== input.personId) ||
        relationships.some(
          (relationship) => relationship.ownerUserId !== caller.userId || relationship.personId !== input.personId,
        ) ||
        events.some((event) => event.ownerUserId !== caller.userId || !personIds.has(event.relationshipId))
      )
        return { outcome: 'mutation_unavailable' };
      if (browser && personAggregateOwnerRevision(aggregate) !== input.expectedPersonRevision)
        return { outcome: 'stale_revision' };
    }
    await source.assertCurrent();
    const result = peoplePersonForgetCommitResultSchema.parse(
      await native.finishPersonForget({
        ...ref,
        snapshotId: snapshot.snapshotId,
        receipt: createReceipt('purged', snapshot.surfaceCounts),
      }),
    );
    if (result.status === 'conflict') return { outcome: 'mutation_unavailable' };
    const receipt = checkReceipt(result.receipt);
    committed = true;
    await source.assertCurrent();
    return { outcome: result.status, receipt };
  } finally {
    if (browser && !committed) await native.releasePersonForget(ref);
  }
}
