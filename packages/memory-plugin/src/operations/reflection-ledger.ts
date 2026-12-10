import { reflectionLedgerRequest } from '@clowder-ai/plugin-memory-contract/governance';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { MemoryReflectionStore } from '../reflection/MemoryReflectionStore.js';

export function createReflectionLedger(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: MemoryHostPorts['memorySource'],
  privateOwnerUserId?: string,
) {
  const admitLegacy = source.admitReflectionLedger;
  if (!privateOwnerUserId && !admitLegacy) return undefined;
  const ledger = new MemoryReflectionStore(storage.db);
  const operations = [
    ...(admitLegacy ? ['reflection.ledger.accept'] : []),
    'reflection.ledger.pending',
    'reflection.ledger.deliver',
  ];
  const admit = async (request: import('@clowder-ai/plugin-memory-contract/governance').ReflectionLedgerRequest) => {
    if (privateOwnerUserId && request.operation !== 'reflection.ledger.accept') {
      const caller = await source.caller();
      if (caller.viewer.type !== 'user' || caller.userId !== privateOwnerUserId || !caller.privateOwnerAccess)
        throw new Error('reflection_ledger_owner_required');
      await source.assertCurrent();
      return { ownerUserId: privateOwnerUserId };
    }
    if (!admitLegacy) throw new Error('reflection_ledger_operation_unavailable');
    return admitLegacy(request);
  };
  const dispatch = async (value: unknown, signal?: AbortSignal) => {
    const request = reflectionLedgerRequest.parse(value);
    if (request.operation === 'reflection.ledger.pending') {
      const { ownerUserId } = await admit(request);
      signal?.throwIfAborted();
      return ledger.listPendingCues(ownerUserId, request.input.catId);
    }
    return storage.runWrite(async () => {
      signal?.throwIfAborted();
      const { ownerUserId } = await admit(request);
      signal?.throwIfAborted();
      if (request.operation === 'reflection.ledger.accept') {
        return ledger.acceptBatch({ ...request.input, ownerUserId });
      }
      const { outputId, catId, projectionRef, deliveredAt } = request.input;
      return ledger.markCueDelivered(outputId, ownerUserId, catId, projectionRef, deliveredAt);
    });
  };
  return Object.assign(dispatch, { operations });
}
