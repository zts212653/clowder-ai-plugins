import {
  type MemoryPeoplePersonForgetStore,
  type PeoplePersonForgetResult,
  peoplePersonForgetCommitResultSchema,
  peoplePersonForgetDispatchSchema,
  peoplePersonForgetReservationSchema,
  peoplePersonForgetSnapshotSchema,
  personMemoryDeletionReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import { personAggregateOwnerRevision } from '../people/person-memory-owner-revision.js';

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
