import {
  memoryIndexSummaryCommit,
  memoryIndexSummaryMaintain,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import { maintainSummaryProjection, writeSummaryProjection } from '@clowder-ai/plugin-memory-contract/summary-writes';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

export async function dispatchSummaryCommit(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
): Promise<{ committed: boolean }> {
  const { input } = memoryIndexSummaryCommit.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner || (input.curationState && input.curationState.ownerUserId !== owner)) {
    throw new Error('summary_commit_owner_required');
  }
  const { db } = storage;
  return storage.runWrite(async () => {
    await source.assertCurrent();
    return writeSummaryProjection(db, owner, input);
  });
}

export async function dispatchSummaryMaintenance(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
) {
  const { input } = memoryIndexSummaryMaintain.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner) throw new Error('summary_maintenance_owner_required');
  const { db } = storage;
  return storage.runWrite(async () => {
    await source.assertCurrent();
    return maintainSummaryProjection(db, owner, input);
  });
}
