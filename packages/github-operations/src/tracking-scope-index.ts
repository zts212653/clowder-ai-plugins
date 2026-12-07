import { createHash } from 'node:crypto';
import type { PluginStorageHost, PluginStorageLexProjection } from '@clowder-ai/plugin-sdk';

export const TRACKING_SCOPE_SCHEMA = 'github-tracking-scope-v1';
export const TRACKING_SCOPE_PREFIXES = ['github.typed-wait.v1.', 'github.migrated-issue.v1.'] as const;
const readinessReasons = new Set(['missing_state', 'build_changed', 'source_changed', 'projection_missing']);

export class TrackingScopeIndexNotReadyError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    const safeReason = readinessReasons.has(reason) ? reason : 'unknown';
    super(`Tracking scope index is not_ready: ${safeReason}; source records retained`);
    this.reason = safeReason;
  }
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function trackingScopeTask(value: unknown): Record<string, unknown> {
  const row = object(value);
  return object(object(row._migratedIssueRecoveryCorruption ?? row).task);
}
export const trackingScopePrefix = (userId: string, catId: string, threadId?: string) =>
  `u:${hash(userId)}:c:${hash(catId)}:${threadId === undefined ? 'all:' : `t:${hash(threadId)}:`}`;
export const trackingUnattributedPrefix = (userId: string) => `u:${hash(userId)}:unattributed:`;
export const trackingSubjectPrefix = (subject: string, owner: { userId: string; catId: string; threadId: string }) =>
  `u:${hash(owner.userId)}:s:${hash(subject)}:c:${hash(owner.catId)}:t:${hash(owner.threadId)}:typed:`;

/** Digests encode routes. Authenticated caller binding and source verification enforce access. */
export function trackingScopeProjection(value: unknown, sourceKey: string): PluginStorageLexProjection {
  const task = trackingScopeTask(value);
  if (!text(task.userId)) return { schema: TRACKING_SCOPE_SCHEMA, keys: [] };
  const prefix = TRACKING_SCOPE_PREFIXES.find(candidate => sourceKey.startsWith(candidate));
  const validKey = prefix && text(task.id) && sourceKey === prefix + hash(task.id);
  if (!validKey || !text(task.ownerCatId) || !text(task.threadId))
    return { schema: TRACKING_SCOPE_SCHEMA, keys: [trackingUnattributedPrefix(task.userId)] };
  const keys = [trackingScopePrefix(task.userId, task.ownerCatId), trackingScopePrefix(task.userId, task.ownerCatId, task.threadId)];
  if (prefix === TRACKING_SCOPE_PREFIXES[0] && text(task.subjectKey))
    keys.push(trackingSubjectPrefix(task.subjectKey, { userId: task.userId, catId: task.ownerCatId, threadId: task.threadId }));
  return { schema: TRACKING_SCOPE_SCHEMA, keys };
}

export function trackingScopeCapability(storage: PluginStorageHost): boolean {
  return !!(storage.queryByLexPrefix && storage.rebuildLexIndex);
}

/** Startup/recovery only: invalidation never turns a due read into a recurring census. */
export async function trackingScopeNeedsBackfill(storage: PluginStorageHost): Promise<boolean> {
  if (!trackingScopeCapability(storage)) return false;
  const page = await storage.queryByLexPrefix!({ schema: TRACKING_SCOPE_SCHEMA, prefix: 'probe:', limit: 1 });
  return page.status === 'not_ready' && page.reason !== 'building';
}

/** Startup/explicit recovery only. A read never performs this derived-data census. */
export async function prepareTrackingScope(storage: PluginStorageHost): Promise<void> {
  if (!trackingScopeCapability(storage)) return;
  if ((await storage.queryByLexPrefix!({ schema: TRACKING_SCOPE_SCHEMA, prefix: 'probe:', limit: 1 })).status === 'ready') return;
  for (;;) {
    const page = await storage.rebuildLexIndex!({ schema: TRACKING_SCOPE_SCHEMA, prefixes: TRACKING_SCOPE_PREFIXES });
    if (page.status === 'ready') return;
    if (page.status === 'not_ready') throw new TrackingScopeIndexNotReadyError(page.reason);
  }
}
