/** The host's shapes the store takes in, and the records it keeps (plain data, no state). */

import type { QuietGroup, RunningExecution } from '../model/quiet-view.js';

export interface UpstreamThread {
  readonly id: string;
  readonly title?: string | null;
  readonly parentThreadId?: string | null;
  readonly pinned?: boolean;
  readonly lastActiveAt?: number;
  readonly createdAt?: number;
  readonly participants?: readonly string[];
  readonly preferredCats?: readonly string[];
  readonly unreadCount?: number;
  /** Ids of the owner's labels on this thread; missing means none. */
  readonly labels?: readonly string[];
  /** How the thread shows tool output: the web's per-thread setting, also the phone's process view. Missing means `global`. */
  readonly bubbleCli?: 'global' | 'expanded' | 'collapsed';
  readonly deletedAt?: number | null;
  readonly systemKind?: unknown;
  readonly connectorHubState?: unknown;
}

export interface ThreadRecord {
  readonly id: string;
  readonly title: string | null;
  readonly parentId: string | null;
  readonly pinned: boolean;
  readonly lastActiveAt: number;
  readonly createdAt: number;
  readonly catHints: readonly string[];
  readonly labels: readonly string[];
  /** The host's `bubbleCli` (null when unset); `expanded` is the phone's `detail` process view. */
  readonly bubbleCli: string | null;
  unread: number;
}

export interface UpstreamCat {
  readonly id: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly nickname?: string;
  readonly variantLabel?: string;
  readonly defaultModel?: string;
  readonly breedId?: string;
  readonly breedDisplayName?: string;
  readonly roleDescription?: string;
  readonly avatar?: string;
  /** The handles the host routes to this cat (`@…`). */
  readonly mentionPatterns?: readonly string[];
  readonly roster?: { readonly available?: boolean; readonly lead?: boolean } | null;
}

export interface CatInfo {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly nickname?: string;
  readonly model: string | null;
  readonly defaultModel: string | null;
  readonly breedId?: string;
  readonly breedDisplayName?: string;
  readonly roleDescription?: string;
  readonly avatar: string | null;
  readonly mentionPatterns: readonly string[];
  /** The roster's `available`; undefined when the host gave none. */
  readonly available?: boolean;
  readonly isLead: boolean;
}

export interface UpstreamGroup {
  readonly id: string;
  readonly name?: string;
  readonly threadIds?: readonly string[];
}

export interface GroupRecord extends QuietGroup {
  readonly name: string | null;
}

export interface ExecutionRecord extends RunningExecution {
  readonly invocationId: string | null;
  readonly cancelable: boolean;
}

export interface UpstreamExecution {
  readonly executionId?: string;
  readonly turnInvocationId?: string;
  readonly threadId?: string;
  readonly catId?: string;
  readonly startedAt?: number;
  readonly cancelability?: { readonly state?: string };
}

/** Whether a thread belongs on any phone list at all. */
export function isListedThread(t: UpstreamThread): boolean {
  return !t.deletedAt && !t.systemKind && !t.connectorHubState && typeof t.id === 'string';
}

export function toThreadRecord(t: UpstreamThread, previous?: ThreadRecord): ThreadRecord {
  const hints = [...(t.preferredCats ?? []), ...(t.participants ?? [])].filter((v, i, a) => a.indexOf(v) === i);
  return {
    id: t.id,
    title: t.title ?? previous?.title ?? null,
    parentId: t.parentThreadId ?? previous?.parentId ?? null,
    pinned: t.pinned ?? previous?.pinned ?? false,
    lastActiveAt: t.lastActiveAt ?? previous?.lastActiveAt ?? 0,
    createdAt: t.createdAt ?? previous?.createdAt ?? 0,
    catHints: hints.length ? hints : (previous?.catHints ?? []),
    labels: Array.isArray(t.labels) ? t.labels.filter((id): id is string => typeof id === 'string') : [],
    bubbleCli: typeof t.bubbleCli === 'string' ? t.bubbleCli : null,
    unread: t.unreadCount ?? previous?.unread ?? 0,
  };
}

export function toCatInfo(c: UpstreamCat): CatInfo {
  const nickname = c.nickname?.trim() || undefined;
  const displayName = c.displayName?.trim() || c.name?.trim() || c.id;
  const breedId = c.breedId?.trim() || undefined;
  const breedDisplayName = c.breedDisplayName?.trim() || undefined;
  const roleDescription = c.roleDescription?.trim() || undefined;
  return {
    id: c.id,
    name: nickname || displayName,
    displayName,
    ...(nickname ? { nickname } : {}),
    model: c.variantLabel?.trim() || null,
    defaultModel: c.defaultModel?.trim() || null,
    ...(breedId ? { breedId } : {}),
    ...(breedDisplayName ? { breedDisplayName } : {}),
    ...(roleDescription ? { roleDescription } : {}),
    avatar: c.avatar?.trim() || null,
    mentionPatterns: Array.isArray(c.mentionPatterns) ? c.mentionPatterns.filter((p): p is string => typeof p === 'string' && p.length > 0) : [],
    ...(typeof c.roster?.available === 'boolean' ? { available: c.roster.available } : {}),
    isLead: c.roster?.lead === true,
  };
}

export function toExecutionRecord(e: UpstreamExecution): ExecutionRecord | null {
  if (!e.executionId || !e.threadId || !e.catId) return null;
  return {
    executionId: e.executionId,
    threadId: e.threadId,
    catId: e.catId,
    startedAt: e.startedAt ?? 0,
    invocationId: e.turnInvocationId ?? null,
    cancelable: e.cancelability?.state === 'cancelable',
  };
}
