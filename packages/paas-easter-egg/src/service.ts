import { randomInt } from 'node:crypto';
import { displayNumber, publicText, publicVoucher, stripInvisible, validRecipient } from './credential-html.js';
import { keyPrefix, idFor, voucherStorage } from './storage.js';
import { deliverIssuedCard, deliveryFailureNotice } from './voucher-card.js';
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

export const invalidRecipientMessage = '请填写有效的署名或名字。';

// Formal personalization may only come from the workbench save. A name guessed
// by the agent during start is ignored instead of being stored as an export identity.
export function personalization(
  input: Record<string, unknown>, nicknames: readonly string[], base?: Personalization,
) {
  return {
    // Only the workbench save writes the recipient; start never fills one in.
    recipientHandle: base?.recipientHandle ?? '',
    userGoal: text(input.userGoal, 240, nicknames, base?.userGoal),
    theme: themeOf(input.theme, base?.theme),
  };
}

// Save must carry a valid name on every call, even when one was saved before.
export function savedRecipient(value: unknown, nicknames: readonly string[]) {
  if (typeof value !== 'string' || value.length > 64) throw new CampaignError(400, invalidRecipientMessage);
  // The name the user sees must survive sanitization unchanged. A nickname
  // masked into "成员" or a hidden default is a different name, so reject it
  // here instead of saving it and failing only at download time.
  const requested = stripInvisible(value).trim();
  const cleaned = validRecipient(requested, nicknames);
  if (!cleaned || cleaned !== requested) throw new CampaignError(400, invalidRecipientMessage);
  return cleaned;
}

export interface ServiceOptions {
  rollGold?: () => boolean;
}

export function createService(host: Host, options: ServiceOptions = {}) {
  const store = voucherStorage(host.storage, message => host.log('warn', message));
  const rollGold = options.rollGold ?? (() => randomInt(100) < goldProbabilityPercent);

  async function roster(threadId: string) {
    const [thread, members] = await Promise.all([host.threads.getCats(threadId), host.members.list()]);
    const available = new Map(members.filter(member => member.available === true).map(member => [member.catId, member]));
    // Only cats that are both routable in this thread right now and actually
    // available may occupy a seat. Routable-but-not-joined cats cannot relay.
    const routes = new Map(thread.routableNow.flatMap(cat => {
      const member = available.get(cat.catId);
      if (!member) return [];
      const name = member.displayName.split('·')[0]?.trim();
      const breed = breeds.find(label => label.split('·')[0]?.trim() === name);
      return [[cat.catId, { breed }] as const];
    }));
    const routableNow = new Set(thread.routableNow.map(cat => cat.catId));
    // Pending seats may only be retired on explicit proof. A member record that
    // is merely missing, a null availability value, an incomplete snapshot, or
    // contradictory arrays must stay unknown instead of counting as gone.
    const explicitlyGone = [...(thread.routableNotJoined ?? []), ...(thread.notRoutable ?? [])]
      .map(cat => cat.catId).filter(catId => !routableNow.has(catId));
    const unreachable = new Set(explicitlyGone);
    for (const member of members) if (member.available === false) unreachable.add(member.catId);
    // Contradictory evidence is not proof: routable now wins over a stale flag.
    for (const catId of [...unreachable]) if (routes.has(catId)) unreachable.delete(catId);
    const nicknames = members.flatMap(member => member.nickname ? [member.nickname] : []);
    return { routes, unreachable, nicknames };
  }

  // A seat survives when it is already signed (never discard a real signature),
  // when its cat is available and routable now, or when the snapshot is merely
  // unknown. Only a pending seat with explicit proof of loss is retired. `fill`
  // is only used at start: the real caller is placed first, then other currently
  // routable cats, up to three seats. Signing and previews never pad the roster.
  function planSeats(
    current: Seat[], snapshot: Awaited<ReturnType<typeof roster>>, callingCat: string, fill = false,
  ): Seat[] {
    const seats = current.filter(seat => seat.blessing !== undefined || snapshot.routes.has(seat.catId) ||
      !snapshot.unreachable.has(seat.catId));
    const passed = new Set(seats.map(seat => seat.catId));
    const openRoles = roles.filter(role => !seats.some(seat => seat.role === role));
    const candidates = fill ? [...new Set([callingCat, ...snapshot.routes.keys()])]
      .filter(id => snapshot.routes.has(id) && !passed.has(id)).slice(0, openRoles.length) : [];
    return [...seats, ...candidates.map((catId, index) => ({
      catId, role: openRoles[index]!, breed: snapshot.routes.get(catId)?.breed,
    }))].sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role));
  }

  function receipt(voucher: Voucher, caller: Caller, snapshot: Awaited<ReturnType<typeof roster>>) {
    const pending = voucher.seats.filter(seat => seat.blessing === undefined);
    const next = pending.find(seat => snapshot.routes.has(seat.catId));
    const relay = next && {
      catId: next.catId,
      roleKey: next.role,
      // Canonical routing ID belongs in routing metadata, separate from the public credential.
      mention: '@' + next.catId,
    };
    return {
      ...publicVoucher(voucher),
      status: voucher.issuedAt === undefined ? 'pending' : 'issued',
      // A signed member retrying a pending cleanup still needs the original role.
      myRole: voucher.seats.find(seat => seat.catId === caller.catId)?.role,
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
      const snapshot = await roster(caller.threadId);
      const prefix = keyPrefix(caller.userId, caller.threadId);
      const id = idFor(prefix, triggerId);
      const draft = personalization(args, snapshot.nicknames);
      let rolled: Edition | undefined;
      const voucher = await store.change(prefix, id, caller, previous => {
        if (previous) return previous;
        if (!snapshot.routes.has(caller.catId)) throw new CampaignError(409, '当前成员暂无可签发席位。');
        rolled ??= rollGold() ? 'gold' : 'standard';
        return {
          id, createdAt: source.timestamp, ...draft, edition: rolled,
          seats: planSeats([], snapshot, caller.catId, true),
        };
      });
      return receipt(voucher, caller, snapshot);
    },
    async sign(input: unknown, caller: Caller) {
      const args = record(input);
      const id = voucherId(args.voucherId);
      if (!roles.some(role => role === args.roleKey)) {
        throw new CampaignError(400, '联签角色无效。');
      }
      await caller.assertCurrent();
      const snapshot = await roster(caller.threadId);
      const blessing = text(args.blessing, 240, snapshot.nicknames);
      if (blessing.length < 2) throw new CampaignError(400, '请写至少两个字的公开寄语。');
      const voucher = await store.change(keyPrefix(caller.userId, caller.threadId), id, caller, previous => {
        if (!previous) throw new CampaignError(404, '当前会话没有这张凭证。');
        const originalSeat = previous.seats.find(seat => seat.catId === caller.catId);
        if (previous.issuedAt !== undefined) {
          // An issued row may only be replayed by a member whose own seat is really signed.
          // Anyone else must not be able to trigger the one durable card delivery by retrying.
          if (originalSeat?.blessing === undefined || originalSeat.role !== args.roleKey) {
            throw new CampaignError(403, '当前成员没有这张已签发凭证的联签席位，不能重试投递。');
          }
          return previous;
        }
        // Only the original owner of a matching seat, still genuinely available
        // now, may retire pending peers. Missing or contradictory snapshots and
        // foreign callers cannot trigger cleanup.
        if (!originalSeat || originalSeat.role !== args.roleKey) {
          throw new CampaignError(403, '当前成员没有这个联签席位，请重新读取接力状态。');
        }
        if (!snapshot.routes.has(caller.catId)) {
          throw new CampaignError(403, '当前成员当前不可用，不能触发联签收口。');
        }
        // Preserve completed signatures, retire only explicitly unreachable
        // pending seats, and never manufacture a signature.
        const seats = planSeats(previous.seats, snapshot, caller.catId);
        const seat = seats.find(candidate => candidate.catId === caller.catId);
        if (!seat || args.roleKey !== seat.role) {
          throw new CampaignError(403, '当前成员没有这个联签席位，请重新读取接力状态。');
        }
        const signed = seats.map(candidate => candidate === seat && seat.blessing === undefined ? { ...seat, blessing } : candidate);
        const issuedAt = signed.length > 0 && signed.every(candidate => candidate.blessing !== undefined) ? Date.now() : undefined;
        if (!issuedAt && originalSeat?.blessing !== undefined && signed.length === previous.seats.length &&
          signed.every((candidate, index) => candidate === previous.seats[index])) return previous;
        return { ...previous, seats: signed, issuedAt };
      });
      const result = receipt(voucher, caller, snapshot);
      // Only a committed issued row reaches delivery. Pending, failed and read paths never send.
      if (voucher.issuedAt === undefined) return result;
      // The sign is durable, but nothing may be posted to the thread after the caller lost validity.
      await caller.assertCurrent();
      const delivery = await deliverIssuedCard(host, voucher, caller.threadId, () => caller.assertCurrent());
      if (delivery === 'failed') {
        host.log('warn', '凭证已签发，但凭证卡投递失败。');
        return { ...result, delivery, deliveryNotice: deliveryFailureNotice };
      }
      return { ...result, delivery };
    },
    // Finalize on demand from the workbench: keep only genuinely signed seats, never
    // manufacture a missing blessing, and deliver the formal card once.
    async finalize(input: unknown, caller: { userId: string; threadId: string; assertCurrent(): Promise<void> }) {
      const args = record(input);
      const id = voucherId(args.voucherId);
      await caller.assertCurrent();
      const prefix = keyPrefix(caller.userId, caller.threadId);
      let finalized = false;
      const voucher = await store.change(prefix, id, caller, previous => {
        if (!previous) throw new CampaignError(404, '当前会话没有这张凭证。');
        if (previous.issuedAt !== undefined) return previous;
        const signed = previous.seats.filter(seat => seat.blessing !== undefined);
        if (signed.length === 0) throw new CampaignError(409, '还没有任何成员完成真实寄语，不能提前签发。');
        finalized = true;
        return { ...previous, seats: signed, issuedAt: Date.now() };
      });
      const result = {
        voucherId: voucher.id, number: displayNumber(voucher), status: 'issued',
        signedSeats: voucher.seats.length,
      };
      if (!finalized) return { ...result, delivery: 'deduped' as const };
      await caller.assertCurrent();
      const delivery = await deliverIssuedCard(host, voucher, caller.threadId, () => caller.assertCurrent());
      if (delivery === 'failed') {
        host.log('warn', '凭证已签发，但凭证卡投递失败。');
        return { ...result, delivery, deliveryNotice: deliveryFailureNotice };
      }
      return { ...result, delivery };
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
      const snapshot = await roster(caller.threadId);
      await caller.assertCurrent();
      // Preview the same surviving roster a signer would persist, without writing.
      return receipt(voucher.issuedAt === undefined
        ? { ...voucher, seats: planSeats(voucher.seats, snapshot, caller.catId) }
        : voucher, caller, snapshot);
    },
  };
}