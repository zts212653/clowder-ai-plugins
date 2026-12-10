import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type DeferredPersonMemoryReceipt, deferredPersonMemoryReceiptIdSchema, deferredPersonMemoryReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { DeferredPersonMemoryReceiptKeys as keys } from './deferred-person-memory-redis-contract.js';

const legacy = z.object({
  v: z.literal(1),
  owners: z.array(z.object({
    ownerUserId: z.string().min(1),
    values: z.record(z.string(), z.string()),
    ready: z.record(z.string(), z.tuple([deferredPersonMemoryReceiptIdSchema, z.number().finite()]).array()).optional(),
  }).strict()),
}).strict();

export async function readC2DeferredReceiptExport(dataPath: string) {
  const file = join(dataPath, 'legacy-deferred-person-memory.json');
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat) return [];
  if (!stat.isFile()) throw new Error('legacy deferred export must be a regular file');
  const owners = new Set<string>();
  return legacy.parse(JSON.parse(await readFile(file, 'utf8'))).owners.map(({ ownerUserId, values, ready = {} }) => {
    if (owners.has(ownerUserId)) throw new Error('duplicate legacy deferred owner');
    owners.add(ownerUserId);
    const receipts = new Map<string, { raw: string; receipt: DeferredPersonMemoryReceipt }>();
    const locators = new Set<string>();
    const proposals = new Map<string, string>();
    const markers = new Map<string, string>();
    for (const [key, raw] of Object.entries(values)) {
      if (key.startsWith(keys.receipt(ownerUserId, ''))) {
        const receipt = deferredPersonMemoryReceiptSchema.parse(JSON.parse(raw));
        if (receipt.ownerUserId !== ownerUserId || key !== keys.receipt(ownerUserId, receipt.receiptId))
          throw new Error('legacy deferred receipt owner mismatch');
        receipts.set(receipt.receiptId, { receipt, raw });
      } else if (key.startsWith(keys.owner(''))) {
        const id = deferredPersonMemoryReceiptIdSchema.parse(key.slice(keys.owner('').length));
        if (raw !== ownerUserId) throw new Error('legacy deferred locator owner mismatch');
        locators.add(id);
      } else if (key.startsWith(keys.dedupe(ownerUserId, ''))) {
        const digest = key.slice(keys.dedupe(ownerUserId, '').length);
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('legacy deferred dedupe key mismatch');
        markers.set(digest, raw);
      } else if (key.startsWith(keys.proposal(ownerUserId, ''))) {
        const id = deferredPersonMemoryReceiptIdSchema.parse(raw);
        proposals.set(id, key);
      } else {
        throw new Error('legacy deferred key outside exact owner namespace');
      }
    }
    for (const [id, key] of proposals) {
      const proposalId = receipts.get(id)?.receipt.proposalId;
      if (!proposalId || key !== keys.proposal(ownerUserId, proposalId))
        throw new Error('legacy deferred proposal locator mismatch');
    }
    const rank = new Map<string, number>();
    for (const [key, members] of Object.entries(ready)) {
      if (key !== keys.ready(ownerUserId)) throw new Error('legacy deferred ready owner mismatch');
      for (const [id, score] of members) {
        // C2 skips stale/missing entries and locators. Readable history is still retained below.
        if (locators.has(id)) rank.set(id, score);
      }
    }
    return {
      ownerUserId,
      receipts: [...receipts.values()].map(({ raw, receipt }) => ({
        raw, receipt, readyAt: rank.get(receipt.receiptId) ?? null,
      })),
      markers: [...markers],
    };
  });
}