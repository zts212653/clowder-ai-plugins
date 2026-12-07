/**
 * The host's shared home data (cat-cafe F124 data contract v1), computed once for the desktop and the
 * phone (protocol v1, "What the app shows"):
 *
 *   GET /api/home/constellation?limit=24
 *   200 { v: 1, generatedAt, stars: HomeStar[], waiting: HomeWaitingItem[], stale: HomeStaleItem[], allCount }
 *   POST /api/home/waiting/snooze { ids } → 200 { snoozedUntil }
 *   POST /api/home/stale/dismiss { ids, reason? } → 200 { dismissed }
 *
 * `stale` (the host's next home change; an older host leaves it out, read as none): items left waiting for
 * seven days, moved out of `waiting` (no item is in both), oldest first, each a waiting item plus
 * `staleSince`.
 *
 * The response is checked here, at the boundary: an entry that does not have the contract's shape is
 * left out, and a body that is not v1 is not used at all. The gateway keeps only the fields it shows;
 * the host's `score`, `nameSource`, `pinned` and `runningCount` are known better live (labels, runs).
 */

import { HOME_ROWS } from '../constants.js';
import type { StarWhy } from './protocol.js';

export interface StarWaiting {
  readonly count: number;
  readonly oldestAt: number;
}

export interface HomeKid {
  readonly threadId: string;
  readonly title: string;
  readonly lastActiveAt: number;
  readonly running: boolean;
  readonly waiting: boolean;
}

export interface HomeStar {
  readonly threadId: string;
  /** 1 is first. */
  readonly rank: number;
  /**
   * In home itself, as the host decides it (every pinned line plus the twelve best unpinned ones); null from a
   * host older than that field, and then the gateway's own rule applies (`isFolded`).
   */
  readonly onHome: boolean | null;
  /**
   * Its place within home, from 1, as the host orders it (construction plan item 15: what wants the owner,
   * then what runs, then what he has seen); null off home or from a host older than that field.
   */
  readonly homeOrder: number | null;
  /** Others wrote after the owner's read position, as the host keeps it; null from a host older than that field. */
  readonly unread: boolean | null;
  /** The short name the host's status cat wrote; null until it wrote one (the title stands in). */
  readonly name: string | null;
  /** The cat that spoke there last; null when the host does not know. */
  readonly leadCatId: string | null;
  /** When the owner last spoke there (the host's `ownerLastAt`). */
  readonly ownerLastAt: number | null;
  readonly lastActiveAt: number;
  readonly waiting: StarWaiting | null;
  /** Only the kinds this gateway knows; the others are dropped. */
  readonly why: readonly StarWhy[];
  /** The status cat's one line on where it stands (`writtenAt` is not shown). */
  readonly status: { readonly text: string; readonly asOf: number } | null;
  readonly kids: readonly HomeKid[];
}

export interface HomeWaitingItem {
  readonly id: string;
  readonly kind: 'mention' | 'approval';
  readonly threadId: string;
  readonly messageId: string;
  readonly catId: string | null;
  /** At most 40 characters. */
  readonly line: string;
  /** At most 600 characters. */
  readonly text: string;
  readonly at: number;
  /** How many messages the conversation had after this @, and when the last came (null: none). Optional. */
  readonly after?: WaitingAfter;
}

export interface WaitingAfter {
  readonly messages: number;
  readonly lastAt: number | null;
}

/** An item left waiting for seven days: it wakes no cat, and the owner clears it (「忽略」). */
export interface HomeStaleItem extends HomeWaitingItem {
  /** When it reached seven days. */
  readonly staleSince: number;
}

export interface HomeData {
  readonly generatedAt: number;
  readonly stars: readonly HomeStar[];
  readonly waiting: readonly HomeWaitingItem[];
  readonly stale: readonly HomeStaleItem[];
  readonly allCount: number;
}

const MAX_KIDS = 14;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const numberOrNull = (v: unknown): number | null => (isNumber(v) ? v : null);
const textOrNull = (v: unknown): string | null => (isText(v) ? v : null);
const present = <T>(v: T | null): v is T => v !== null;

function whyOf(v: unknown): StarWhy | null {
  if (!isObject(v)) return null;
  switch (v.kind) {
    case 'visits':
      return isNumber(v.days14) && isNumber(v.days60) ? { kind: 'visits', days14: v.days14, days60: v.days60 } : null;
    case 'rhythm':
      return isNumber(v.everyDays) && typeof v.due === 'boolean' ? { kind: 'rhythm', everyDays: v.everyDays, due: v.due } : null;
    case 'galaxy':
      return isNumber(v.activeKids14d) ? { kind: 'galaxy', activeKids14d: v.activeKids14d } : null;
    case 'waiting':
    case 'pinned':
      return { kind: v.kind };
    default:
      return null;
  }
}

function kidOf(v: unknown): HomeKid | null {
  if (!isObject(v) || !isText(v.threadId) || !isNumber(v.lastActiveAt)) return null;
  return {
    threadId: v.threadId,
    title: typeof v.title === 'string' ? v.title : '',
    lastActiveAt: v.lastActiveAt,
    running: v.running === true,
    waiting: v.waiting === true,
  };
}

function starOf(v: unknown): HomeStar | null {
  if (!isObject(v) || !isText(v.threadId) || !isNumber(v.rank) || !isNumber(v.lastActiveAt)) return null;
  const waiting = isObject(v.waiting) && isNumber(v.waiting.count) && isNumber(v.waiting.oldestAt) && v.waiting.count > 0
    ? { count: v.waiting.count, oldestAt: v.waiting.oldestAt }
    : null;
  const status = isObject(v.status) && isText(v.status.text) && isNumber(v.status.asOf) ? { text: v.status.text, asOf: v.status.asOf } : null;
  return {
    threadId: v.threadId,
    rank: v.rank,
    onHome: typeof v.onHome === 'boolean' ? v.onHome : null,
    homeOrder: isNumber(v.homeOrder) ? v.homeOrder : null,
    unread: typeof v.unread === 'boolean' ? v.unread : null,
    name: textOrNull(v.name)?.trim() ?? null,
    leadCatId: textOrNull(v.leadCatId),
    ownerLastAt: numberOrNull(v.ownerLastAt),
    lastActiveAt: v.lastActiveAt,
    waiting,
    why: Array.isArray(v.why) ? v.why.map(whyOf).filter(present) : [],
    status,
    kids: Array.isArray(v.kids) ? v.kids.map(kidOf).filter(present).slice(0, MAX_KIDS) : [],
  };
}

function afterOf(v: unknown): WaitingAfter | null {
  if (!isObject(v) || !isNumber(v.messages) || (v.lastAt !== null && !isNumber(v.lastAt))) return null;
  return { messages: v.messages, lastAt: v.lastAt };
}

function waitingOf(v: unknown): HomeWaitingItem | null {
  if (!isObject(v) || !isText(v.id) || !isText(v.threadId) || !isText(v.messageId) || !isNumber(v.at)) return null;
  if (v.kind !== 'mention' && v.kind !== 'approval') return null;
  const after = afterOf(v.after);
  return {
    id: v.id,
    kind: v.kind,
    threadId: v.threadId,
    messageId: v.messageId,
    catId: textOrNull(v.catId),
    line: typeof v.line === 'string' ? v.line : '',
    text: typeof v.text === 'string' ? v.text : '',
    at: v.at,
    ...(after ? { after } : {}),
  };
}

function staleOf(v: unknown): HomeStaleItem | null {
  const item = waitingOf(v);
  const since = (v as Json | null)?.staleSince;
  return item && isNumber(since) ? { ...item, staleSince: since } : null;
}

/** The home data in a `GET /api/home/constellation` body; null when the body is not contract v1. */
export function parseHomeData(body: unknown): HomeData | null {
  if (!isObject(body) || body.v !== 1 || !isNumber(body.generatedAt) || !Array.isArray(body.stars) || !Array.isArray(body.waiting)) return null;
  return {
    generatedAt: body.generatedAt,
    stars: body.stars.map(starOf).filter(present),
    waiting: body.waiting.map(waitingOf).filter(present),
    stale: Array.isArray(body.stale) ? body.stale.map(staleOf).filter(present) : [],
    allCount: isNumber(body.allCount) ? body.allCount : 0,
  };
}

/** Past the first HOME_ROWS and not pinned to home: under "更多" on the list, the outer ring in the sky. */
export function isFolded(rank: number, homePinned: boolean): boolean {
  return rank > HOME_ROWS && !homePinned;
}

/**
 * Whether a star is folded (not a home row): the host's `onHome` decides, the one rule for the desktop and the
 * phone; a host older than that field leaves it out, and then `isFolded` does.
 */
export function foldedOf(star: Pick<HomeStar, 'rank' | 'onHome'>, homePinned: boolean): boolean {
  // Every pinned conversation is on the host's home; a pin the host has not ranked yet is too.
  return star.onHome === null ? isFolded(star.rank, homePinned) : !(star.onHome || homePinned);
}

/** The stars among the conversations the gateway lists, in host order (deleted and system threads are skipped). */
export function listedStars(data: HomeData | null, listed: ReadonlyMap<string, unknown>): HomeStar[] {
  return (data?.stars ?? []).filter((s) => listed.has(s.threadId));
}

/**
 * The copy without the given waiting items (Not now just went through on the host), so the next `home`
 * event already lacks them. Only what those items lit is recomputed from what is left: a moon whose
 * thread had one goes dark when nothing else waits there, and a star that owned one gets its own summary
 * again (and loses its waiting reason when none is left). Everything else stays as the host sent it: the
 * host may light a moon for a reason the copy does not show.
 */
export function withoutWaiting(data: HomeData, ids: ReadonlySet<string>): HomeData {
  const dropped = data.waiting.filter((w) => ids.has(w.id));
  if (!dropped.length) return data;
  const waiting = data.waiting.filter((w) => !ids.has(w.id));
  const emptied = new Set(dropped.map((w) => w.threadId));
  const left = (threadId: string) => waiting.filter((w) => w.threadId === threadId);
  const stars = data.stars.map((star) => {
    const kids = star.kids.map((k) => (emptied.has(k.threadId) && !left(k.threadId).length ? { ...k, waiting: false } : k));
    if (!emptied.has(star.threadId)) return { ...star, kids };
    const own = left(star.threadId);
    return {
      ...star,
      kids,
      waiting: own.length ? { count: own.length, oldestAt: Math.min(...own.map((w) => w.at)) } : null,
      why: own.length ? star.why : star.why.filter((w) => w.kind !== 'waiting'),
    };
  });
  return { ...data, stars, waiting };
}

/** The copy without the given stale items (「忽略」 just went through on the host). */
export function withoutStale(data: HomeData, ids: ReadonlySet<string>): HomeData {
  return data.stale.some((w) => ids.has(w.id)) ? { ...data, stale: data.stale.filter((w) => !ids.has(w.id)) } : data;
}
