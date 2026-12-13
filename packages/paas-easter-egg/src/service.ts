import { randomInt } from 'node:crypto';
import { publicText, publicVoucher } from './credential-html.js';
import { keyPrefix, idFor, voucherStorage } from './storage.js';
import { CampaignError, breeds, goldProbabilityPercent, passkey, record, roles, themeOf, voucherId,
  type Caller, type Edition, type Host, type Personalization, type Seat, type Voucher } from './types.js';

function text(value: unknown, limit: number, nicknames: readonly string[], fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > limit) throw new CampaignError(400, '活动文案长度或格式无效。');
  return publicText(value, nicknames);
}

// Only facts from the stored voucher are trusted here. With no voucher, the
// command may have failed before start/sign, so the reason must stay unknown.
export function unsignedFor(voucher: Voucher | undefined) {
  if (voucher?.issuedAt !== undefined) return undefined;
  if (!voucher) {
    return {
      code: 'awaiting',
      reason: '尚未收到签发结果。',
      retry: '可点击“重新检查”刷新；若仍无结果，请在当前对话重新发送 ' + passkey + '。',
      pendingCount: 0,
    };
  }
  const pendingCount = voucher.seats.filter(seat => seat.blessing === undefined).length;
  return {
    code: 'pending',
    reason: pendingCount > 0
      ? '已收到签发开始，仍有 ' + pendingCount + ' 位成员待联签。'
      : '凭证已记录，尚未收到签发完成结果。',
    retry: pendingCount > 0
      ? '请由下一位成员继续联签；已完成的签名会保留，完成后可预览和下载。'
      : '可点击“重新检查”刷新签发结果。',
    pendingCount,
  };
}

export function personalization(input: Record<string, unknown>, nicknames: readonly string[], base?: Personalization) {
  return {
    recipientHandle: text(input.recipientHandle, 64, nicknames, base?.recipientHandle),
    userGoal: text(input.userGoal, 240, nicknames, base?.userGoal),
    theme: themeOf(input.theme, base?.theme),
  };
}

export interface ServiceOptions {
  rollGold?: () => boolean;
}

export function createService(host: Host, options: ServiceOptions = {}) {
  const store = voucherStorage(host.storage, message => host.log('warn', message));
  const rollGold = options.rollGold ?? (() => randomInt(100) < goldProbabilityPercent);

  async function roster(threadId: string) {
    const [thread, members] = await Promise.all([host.threads.getCats(threadId), host.members.list()]);
    const available = new Map(members.filter(member => member.available).map(member => [member.catId, member]));
    const routes = new Map([...thread.routableNow, ...thread.routableNotJoined].flatMap(cat => {
      const member = available.get(cat.catId);
      if (!member) return [];
      const name = member.displayName.split('·')[0]?.trim();
      const breed = breeds.find(label => label.split('·')[0]?.trim() === name);
      return [[cat.catId, { breed }] as const];
    }));
    const nicknames = members.flatMap(member => member.nickname ? [member.nickname] : []);
    return { routes, nicknames };
  }

  function planSeats(current: Seat[], routes: Awaited<ReturnType<typeof roster>>['routes'], callingCat: string): Seat[] {
    const seats = current.filter(seat => seat.blessing !== undefined || routes.has(seat.catId));
    const passed = new Set(seats.map(seat => seat.catId));
    const openRoles = roles.filter(role => !seats.some(seat => seat.role === role));
    const candidates = [...new Set([callingCat, ...routes.keys()])]
      .filter(id => routes.has(id) && !passed.has(id)).slice(0, openRoles.length);
    return [...seats, ...candidates.map((catId, index) => ({ catId, role: openRoles[index]!, breed: routes.get(catId)?.breed }))]
      .sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role));
  }

  function receipt(voucher: Voucher, caller: Caller, routes: Awaited<ReturnType<typeof roster>>['routes']) {
    const pending = voucher.seats.filter(seat => seat.blessing === undefined);
    const next = pending.find(seat => routes.has(seat.catId));
    const relay = next && {
      catId: next.catId,
      roleKey: next.role,
      // Canonical routing ID belongs in routing metadata, separate from the public credential.
      mention: '@' + next.catId,
    };
    return {
      ...publicVoucher(voucher),
      status: voucher.issuedAt === undefined ? 'pending' : 'issued',
      myRole: pending.find(seat => seat.catId === caller.catId)?.role,
      pendingCount: pending.length,
      next: relay,
    };
  }

  return {
    store,
    async start(input: unknown, caller: Caller) {
      const args = record(input);
      if (typeof args.passkey !== 'string' || args.passkey.trim() !== passkey) {
        throw new CampaignError(400, '请发送固定口令 ' + passkey);
      }
      await caller.assertCurrent();
      const triggerId = caller.originTriggerMessageId;
      const source = triggerId && await host.messaging.get(triggerId);
      if (!triggerId || !source || source.threadId !== caller.threadId || source.userId !== caller.userId ||
          source.from?.kind !== 'user' || source.from.userId !== caller.userId || !source.content.split(/\s+/u).includes(passkey)) {
        throw new CampaignError(403, '请在当前会话发送包含独立口令词元的消息。');
      }
      const { routes, nicknames } = await roster(caller.threadId);
      const prefix = keyPrefix(caller.userId, caller.threadId);
      const id = idFor(prefix, triggerId);
      const draft = personalization(args, nicknames);
      let rolled: Edition | undefined;
      const voucher = await store.change(prefix, id, caller, previous => {
        if (previous) return previous;
        if (!routes.has(caller.catId)) throw new CampaignError(409, '当前成员暂无可签发席位。');
        rolled ??= rollGold() ? 'gold' : 'standard';
        return { id, createdAt: source.timestamp, ...draft, edition: rolled, seats: planSeats([], routes, caller.catId) };
      });
      return receipt(voucher, caller, routes);
    },
    async sign(input: unknown, caller: Caller) {
      const args = record(input);
      const id = voucherId(args.voucherId);
      if (!roles.some(role => role === args.roleKey)) {
        throw new CampaignError(400, '联签角色无效。');
      }
      await caller.assertCurrent();
      const { routes, nicknames } = await roster(caller.threadId);
      const blessing = text(args.blessing, 240, nicknames);
      if (blessing.length < 2) throw new CampaignError(400, '请写至少两个字的公开寄语。');
      const voucher = await store.change(keyPrefix(caller.userId, caller.threadId), id, caller, previous => {
        if (!previous) throw new CampaignError(404, '当前会话没有这张凭证。');
        const originalSeat = previous.seats.find(seat => seat.catId === caller.catId);
        if (previous.issuedAt !== undefined) return previous;
        // Preserve completed signatures, replace unreachable pending seats, and never manufacture a signature.
        const seats = planSeats(previous.seats, routes, caller.catId);
        const seat = seats.find(candidate => candidate.catId === caller.catId);
        if (!seat || args.roleKey !== seat.role || (seat.blessing === undefined && !routes.has(caller.catId))) {
          throw new CampaignError(403, '当前成员没有这个联签席位，请重新读取接力状态。');
        }
        const signed = seats.map(candidate => candidate === seat && seat.blessing === undefined ? { ...seat, blessing } : candidate);
        const issuedAt = signed.every(candidate => candidate.blessing !== undefined) ? Date.now() : undefined;
        if (!issuedAt && originalSeat?.blessing !== undefined && signed.length === previous.seats.length &&
          signed.every((candidate, index) => candidate === previous.seats[index])) return previous;
        return { ...previous, seats: signed, issuedAt };
      });
      return receipt(voucher, caller, routes);
    },
    async read(input: unknown, caller: Caller) {
      const { voucherId: id } = record(input);
      await caller.assertCurrent();
      const prefix = keyPrefix(caller.userId, caller.threadId);
      const voucher = id === undefined ? (await store.list(prefix))[0] : await store.read(prefix, voucherId(id));
      if (!voucher) {
        if (id !== undefined) throw new CampaignError(404, '当前会话还没有这张凭证。');
        return { status: 'unsigned', unsigned: unsignedFor(undefined) };
      }
      const { routes } = await roster(caller.threadId);
      await caller.assertCurrent();
      // Show newly available seats before the next signer commits the current roster.
      return receipt(voucher.issuedAt === undefined
        ? { ...voucher, seats: planSeats(voucher.seats, routes, caller.catId) }
        : voucher, caller, routes);
    },
  };
}
