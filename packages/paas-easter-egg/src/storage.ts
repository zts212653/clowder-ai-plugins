import { createHash } from 'node:crypto';
import { CampaignError, breeds, editions, roles, type Current, type Storage, type Voucher } from './types.js';

export function keyPrefix(userId: string, threadId: string) {
  return 'vouchers:' + createHash('sha256').update(JSON.stringify([userId, threadId])).digest('hex') + ':';
}

export function idFor(prefix: string, originTriggerMessageId: string) {
  return 'paas-' + createHash('sha256').update(prefix + originTriggerMessageId).digest('hex').slice(0, 32);
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
}

function parseVoucher(value: unknown): Voucher | undefined {
  // This namespace contains only records written by this plugin. Reject invalid persisted rows before use.
  const item = value as Partial<Voucher> | null;
  if (!item || typeof item.id !== 'string' || !/^paas-[a-f0-9]{32}$/.test(item.id) ||
      !validTimestamp(item.createdAt) || (item.issuedAt !== undefined && !validTimestamp(item.issuedAt)) ||
      (item.autoOpenedAt !== undefined && !validTimestamp(item.autoOpenedAt)) ||
      typeof item.recipientHandle !== 'string' || typeof item.userGoal !== 'string' ||
      (item.theme !== 'white' && item.theme !== 'warm') ||
      (item.edition !== undefined && !editions.includes(item.edition)) ||
      !Array.isArray(item.seats) || item.seats.length < 1 || item.seats.length > roles.length ||
      !item.seats.every(seat => seat && typeof seat.catId === 'string' && roles.includes(seat.role) &&
        (seat.breed === undefined || breeds.includes(seat.breed)) &&
        (seat.blessing === undefined || typeof seat.blessing === 'string'))) {
    return undefined;
  }
  return item as Voucher;
}

function readVoucher(value: unknown) {
  const voucher = parseVoucher(value);
  if (!voucher) throw new CampaignError(500, '存储中的凭证格式无效。');
  return voucher;
}

export function voucherStorage(storage: Storage, warn: (message: string) => void) {
  return {
    async read(prefix: string, id: string) {
      const entry = await storage.get(prefix + id);
      return entry ? readVoucher(entry.value) : undefined;
    },
    async list(prefix: string) {
      const items = new Map<string, Voucher>();
      let cursor = '0';
      do {
        const page = await storage.scan({ prefix, cursor, count: 100 });
        for (const { value } of Object.values(page.entries)) {
          const item = parseVoucher(value);
          if (item) items.set(item.id, item);
          else warn('跳过一条格式无效的历史凭证。');
        }
        cursor = page.cursor;
      } while (cursor !== '0');
      return [...items.values()].sort((a, b) => b.createdAt - a.createdAt);
    },
    async change(prefix: string, id: string, caller: Current, modify: (previous?: Voucher) => Voucher) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const key = prefix + id;
        const entry = await storage.get(key);
        const previous = entry ? readVoucher(entry.value) : undefined;
        const next = modify(previous);
        await caller.assertCurrent();
        if (next === previous || (await storage.compareAndSet(key, entry?.revision ?? null, next)).applied) return next;
      }
      throw new CampaignError(409, '凭证刚被更新，请重试。');
    },
  };
}
