import { createHash } from 'node:crypto';
import {
  type DeferredPersonMemoryReceipt,
  type MemoryPeopleDeferredReadPort,
  type MemoryPeopleLegacyReadPort,
  deferredPersonMemoryReceiptSchema,
  peopleDeferredListInputSchema,
  peopleDeferredScanResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import { parseStoredCandidate } from '../people/person-memory-decision-types.js';

export function deferredOwnerRevision(receipt: DeferredPersonMemoryReceipt): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
}

export async function dispatchPeopleDeferredList(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  port: MemoryPeopleDeferredReadPort,
  people: Pick<MemoryPeopleLegacyReadPort, 'get'>,
  input: unknown,
) {
  const request = peopleDeferredListInputSchema.parse(input);
  const unavailable = { error: 'deferred_memory_unavailable' as const };
  try {
    const caller = await source.caller();
    if (caller.viewer.type !== 'user' || !caller.privateOwnerAccess) return unavailable;
    await source.assertCurrent();
    const entries = new Map<string, DeferredPersonMemoryReceipt>();
    let cursor: string | null = request.cursor ?? '0';
    for (let window = 0; window < 10 && cursor !== null; window += 1) {
      const page = peopleDeferredScanResultSchema.parse(await port.scanOwnerDeferredReceipts({ cursor }));
      for (const raw of page.records) {
        const receipt = deferredPersonMemoryReceiptSchema.parse(JSON.parse(raw));
        if (receipt.ownerUserId === caller.userId) entries.set(receipt.receiptId, receipt);
      }
      cursor = page.nextCursor;
      if (entries.size >= (request.limit ?? 20)) break;
    }
    const projected = await Promise.all([...entries.values()].map(async (receipt) => {
      const entry = {
        receiptId: receipt.receiptId,
        revision: deferredOwnerRevision(receipt),
        ...(receipt.subject ? { subject: receipt.subject } : {}),
        state: receipt.state,
        createdAt: receipt.createdAt,
        updatedAt: receipt.updatedAt,
        sourceCount: receipt.sourceCoordinates?.length ?? 0,
        ...(receipt.ownerForget ? { pendingAction: 'forget' as const } : {}),
        ...(receipt.proposalId ? { proposalId: receipt.proposalId } : {}),
      };
      const proposal = receipt.proposalId
        ? parseStoredCandidate(await people.get({ family: 'candidate', id: receipt.proposalId })) : null;
      if (!proposal || proposal.ownerUserId !== caller.userId || proposal.candidateId !== receipt.proposalId ||
        proposal.state === 'staged' || proposal.publication.state === 'staged' || proposal.publication.state === 'tombstoned') return entry;
      return { ...entry, proposalSection:
        proposal.state === 'pending_approval' || proposal.state === 'partially_materialized' ? 'pending' as const : 'history' as const };
    }));
    await source.assertCurrent();
    return { entries: projected, nextCursor: cursor };
  } catch {
    return unavailable;
  }
}
