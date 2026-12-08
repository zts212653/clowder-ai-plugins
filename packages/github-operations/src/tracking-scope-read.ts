import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FeatureContext, PluginActionContext, PluginStorageHost } from '@clowder-ai/plugin-sdk';
import { object, projectStatus, statusMetadata } from './tracking-status-projection.js';
import { TRACKING_SCOPE_PREFIXES, TRACKING_SCOPE_SCHEMA, trackingScopePrefix, trackingScopeProjection,
  trackingScopeTask, trackingUnattributedPrefix } from './tracking-scope-index.js';

export interface TrackingScopeQuery {
  view: 'tracking' | 'recovery' | 'diagnostics'; catId?: string; threadId?: string; subjectKey?: string;
  taskId?: string; registrationId?: string; repo?: string; needsAttention: boolean; limit: number;
}
const cursorSchema = z.object({ v: z.literal(2), query: z.string(), version: z.string(),
  host: z.string().optional(), after: z.string().optional() }).strict();
type Cursor = z.infer<typeof cursorSchema>;

/** null chooses the pre-existing bounded scan. This reader performs zero business or index writes. */
export async function readTrackingScope(storage: PluginStorageHost, secrets: FeatureContext['secrets'],
  query: TrackingScopeQuery, cursor: string | undefined, caller?: PluginActionContext) {
  if (query.view !== 'tracking' || !query.catId || query.subjectKey || query.taskId || query.registrationId) return null;
  if (!caller?.userId || typeof caller.assertCurrent !== 'function')
    throw new TypeError('Authenticated caller required for tracking scope enumeration');
  const digest = createHash('sha256').update(JSON.stringify({ ...query, userId: caller.userId })).digest('hex');
  let position: Cursor | undefined;
  if (cursor) {
    let value: unknown;
    try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
    catch { throw new TypeError('Invalid tracking cursor'); }
    if (object(value).v !== 2) return null; // Continue an already-issued bounded scan cursor.
    position = cursorSchema.parse(value);
    if (position.query !== digest) throw new TypeError('Invalid tracking cursor or changed query; restart without cursor');
  }
  const empty = () => ({ tracking: [] as Record<string, unknown>[], diagnostics: [] as Record<string, unknown>[],
    recoveryOwners: { typed: [] as Record<string, unknown>[], collection: [] as Record<string, unknown>[],
      migratedIssues: [] as Record<string, unknown>[], journal: { readiness: 'not_inspected', entries: [] as Record<string, unknown>[] } } });
  const restart = async () => {
    await caller.assertCurrent();
    return { data: { ...empty(), page: { view: query.view, limit: query.limit, returned: 0, hasMore: false,
      nextCursor: null, remaining: null, stopReason: 'version_changed', complete: false, completeness: 'restart_required',
      consistency: 'membership_fenced', scanCalls: 0, examined: 0, unattributed: 0, detail: 'bounded_status', maxResponseBytes: 65_536 } } };
  };
  if (!storage.queryByLexPrefix) return position ? restart() : null;
  await caller.assertCurrent();
  const prefix = trackingScopePrefix(caller.userId, query.catId, query.threadId);
  const page = await storage.queryByLexPrefix({ schema: TRACKING_SCOPE_SCHEMA, prefix, limit: query.limit,
    ...(position?.host ? { cursor: position.host } : {}) });
  await caller.assertCurrent();
  if (page.status === 'changed') return restart();
  if (page.status !== 'ready') return position ? restart() : null;
  if (position && position.version !== page.version) return restart();
  const unowned = await storage.queryByLexPrefix({ schema: TRACKING_SCOPE_SCHEMA,
    prefix: trackingUnattributedPrefix(caller.userId), limit: 1 });
  await caller.assertCurrent();
  if (unowned.status !== 'ready' || unowned.version !== page.version) return restart();
  for (const [key, entry] of Object.entries(unowned.entries)) {
    if (trackingScopeTask(entry.value).userId !== caller.userId
      || !trackingScopeProjection(entry.value, key).keys.includes(trackingUnattributedPrefix(caller.userId)))
      return position ? restart() : null;
  }
  const data = empty();
  let examined = 0, returned = 0, bytes = 0, after = position?.after;
  let nextHost = page.nextCursor, nextAfter: string | undefined, byteBudget = false;
  for (const [key, entry] of Object.entries(page.entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (after && key <= after) continue;
    examined++;
    const source = key.startsWith(TRACKING_SCOPE_PREFIXES[0]) ? 'typed'
      : key.startsWith(TRACKING_SCOPE_PREFIXES[1]) ? 'migratedIssues' : undefined;
    const task = trackingScopeTask(entry.value);
    if (!source || task.userId !== caller.userId || task.ownerCatId !== query.catId
      || query.threadId !== undefined && task.threadId !== query.threadId
      || !trackingScopeProjection(entry.value, key).keys.includes(prefix))
      return position ? restart() : null;
    const meta = await statusMetadata(storage, source, entry.value);
    const repo = typeof meta.subject === 'string' ? meta.subject.toLowerCase().match(/^(?:pr|issue):([^#]+)#/)?.[1] : undefined;
    if (query.repo && repo !== query.repo || query.needsAttention && !meta.needsAttention) { after = key; continue; }
    const item = await projectStatus(source, key, entry, secrets);
    const size = Buffer.byteLength(JSON.stringify(item));
    if (bytes + size > 60_000) { nextHost = position?.host ?? null; nextAfter = after; byteBudget = true; break; }
    if (item.tracking) data.tracking.push(item.tracking);
    if (item.recovery) data.recoveryOwners[source].push(item.recovery);
    returned++; bytes += size; after = key;
  }
  const nextCursor = nextHost || byteBudget ? Buffer.from(JSON.stringify({ v: 2, query: digest, version: page.version,
    ...(nextHost ? { host: nextHost } : {}), ...(nextAfter ? { after: nextAfter } : {}) })).toString('base64url') : null;
  await caller.assertCurrent();
  return { data: { ...data, page: { view: query.view, limit: query.limit, returned,
    hasMore: nextCursor !== null, nextCursor, remaining: null, stopReason: byteBudget ? 'byte_budget' : nextCursor ? 'limit' : 'complete',
    complete: nextCursor === null, completeness: 'authoritative_scope', consistency: 'membership_fenced', version: page.version,
    scopeTotal: page.total, scanCalls: 0, examined, unattributed: unowned.total,
    unattributedOwnership: { sameTenantMissingRoute: unowned.total, missingUser: 'hidden_unattributable' },
    detail: 'bounded_status', maxResponseBytes: 65_536 } } };
}
