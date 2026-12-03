import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import type {
  ModuleActivation,
  ModuleHost,
  StorageHost,
  ThreadsHost,
  UsageFilter,
  UsageHost,
  UsageHostRow,
} from '../src/host.js';
import pluginEntry from '../src/index.js';
import { readUsageRecord } from '../src/model.js';
import { openUsageIndex } from '../src/store.js';
import { checkpointKey } from '../src/sync.js';

const manifest = parse(readFileSync(new URL('../plugin.yaml', import.meta.url), 'utf8'));
const INSTANCE = 'instance-usage-lens';
const OWNER = 'owner-1';
const BASE = Date.now() - 86_400_000;

type Entry = { revision: number; value: unknown };

function memoryStorage() {
  const entries = new Map<string, Entry>();
  let revision = 0;
  const storage = {
    entries,
    async get(key: string) {
      const entry = entries.get(key);
      return entry ? { revision: entry.revision, value: structuredClone(entry.value) } : undefined;
    },
    async list() {
      return Object.fromEntries(
        [...entries].map(([key, entry]) => [key, { revision: entry.revision, value: entry.value }]),
      );
    },
    async set(key: string, value: unknown) {
      revision += 1;
      entries.set(key, { revision, value });
      return { revision };
    },
    async compareAndSet(key: string, expected: number | null, value: unknown) {
      const current = entries.get(key);
      if ((current?.revision ?? null) !== expected) return { applied: false as const };
      revision += 1;
      entries.set(key, { revision, value });
      return { applied: true as const, revision };
    },
    async delete(key: string) {
      return { deleted: entries.delete(key) };
    },
  };
  return storage;
}

function row(overrides: Partial<UsageHostRow> = {}): UsageHostRow {
  return {
    invocationId: 'inv-1',
    threadId: 'thread-a',
    catId: 'codex',
    model: 'gpt-6.2-sol',
    provider: 'openai',
    carrier: 'native',
    intent: 'execute',
    status: 'succeeded',
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.01, costEstimated: false },
    recordedAt: BASE,
    ...overrides,
  };
}

type Page = { items: readonly UsageHostRow[]; nextCursor?: string };

/** Scripted Host: cursor → page, so tests can prove exactly which pages were read. */
class ScriptedUsage {
  readonly calls: UsageFilter[] = [];
  constructor(
    private readonly pages: ReadonlyMap<string, Page>,
    private readonly failOn?: (filter: UsageFilter) => Error | undefined,
  ) {}
  async listInvocations(filter: UsageFilter): Promise<Page> {
    this.calls.push({ ...filter });
    const failure = this.failOn?.(filter);
    if (failure) throw failure;
    const key = filter.cursor ?? ((filter.sinceMs ?? 0) > 0 ? 'incremental' : '');
    return this.pages.get(key) ?? { items: [] };
  }
}

/** Stateful Host: filters and paginates like the approved port (opaque offset cursor). */
class LiveUsage {
  readonly calls: UsageFilter[] = [];
  constructor(private readonly rows: readonly UsageHostRow[]) {}
  async listInvocations(filter: UsageFilter): Promise<Page> {
    this.calls.push({ ...filter });
    const since = filter.sinceMs ?? 0;
    const until = filter.untilMs ?? Number.MAX_SAFE_INTEGER;
    const offset = filter.cursor === undefined ? 0 : Number.parseInt(filter.cursor, 10);
    const matched = this.rows.filter((candidate) =>
      candidate.recordedAt >= since && candidate.recordedAt <= until &&
      (filter.threadId === undefined || candidate.threadId === filter.threadId) &&
      (filter.catId === undefined || candidate.catId === filter.catId));
    const limit = filter.limit ?? 100;
    const page = matched.slice(offset, offset + limit);
    const next = offset + limit < matched.length ? String(offset + limit) : undefined;
    return { items: page, ...(next ? { nextCursor: next } : {}) };
  }
}

class FakeThreads {
  readonly calls: (readonly string[])[] = [];
  fail = false;
  constructor(
    public visible: Set<string>,
    private readonly titles: Record<string, string> = {},
  ) {}
  async get() {
    return null;
  }
  async list(options?: { threadIds?: readonly string[] }) {
    if (this.fail) throw new Error('thread directory unavailable');
    const requested = options?.threadIds ?? [];
    this.calls.push(requested);
    return requested
      .filter((id) => this.visible.has(id))
      .map((id) => ({
        id,
        title: this.titles[id] ?? null,
        deepLinkUrl: `https://host/threads/${id}`,
        createdAt: 0,
        lastActiveAt: 0,
        preferredCats: [],
        featureRefs: [],
      }));
  }
}

type ThreadRow = {
  id: string;
  title: string | null;
  deepLinkUrl: string;
  createdAt: number;
  lastActiveAt: number;
  preferredCats: string[];
  featureRefs: string[];
};

/** Each list call is resolved by the next queued handler, so tests can interleave requests. */
class InterleavingThreads {
  readonly calls: (readonly string[])[] = [];
  private readonly queue: Array<() => Promise<ThreadRow[]>> = [];
  enqueue(handler: () => Promise<ThreadRow[]>): void {
    this.queue.push(handler);
  }
  async get() {
    return null;
  }
  async list(options?: { threadIds?: readonly string[] }) {
    this.calls.push(options?.threadIds ?? []);
    const handler = this.queue.shift();
    return handler ? handler() : [];
  }
}

function threadRow(id: string, title: string | null): ThreadRow {
  return {
    id,
    title,
    deepLinkUrl: `https://host/threads/${id}`,
    createdAt: 0,
    lastActiveAt: 0,
    preferredCats: [],
    featureRefs: [],
  };
}

function ownerContext(
  operation: 'read' | 'write',
  overrides: { instanceId?: string; contributionId?: string; declaredPath?: string; userId?: string } = {},
) {
  const instanceId = overrides.instanceId ?? INSTANCE;
  const userId = overrides.userId ?? OWNER;
  const method = operation === 'read' ? 'GET' : 'POST';
  return {
    kind: 'owner-http-request' as const,
    userId,
    pluginInstanceId: instanceId,
    operation,
    requestIdentity: {
      kind: 'owner_http' as const,
      requestId: 'request-1',
      transportRequestId: 'transport-1',
      pluginId: 'official.usage-lens',
      pluginInstanceId: instanceId,
      userId,
      contributionId: overrides.contributionId ?? 'usage-lens.api',
      method,
      declaredPath: overrides.declaredPath ?? 'api',
      path: overrides.declaredPath ?? 'api',
      bodyDigest: '',
      queryDigest: '',
    },
    signal: new AbortController().signal,
    async assertCurrent() {},
  };
}

function fakeHost(options: {
  dataPath: string;
  storage: StorageHost;
  usage?: UsageHost;
  threads?: ThreadsHost;
}): ModuleHost {
  return {
    pluginInstanceId: INSTANCE,
    dataPath: options.dataPath,
    storage: options.storage,
    threads: options.threads ?? new FakeThreads(new Set()),
    log: () => {},
    ...(options.usage === undefined ? {} : { usage: options.usage }),
  };
}

async function start(host: ModuleHost): Promise<ModuleActivation> {
  const definition = pluginEntry.create(manifest);
  return definition.start(host);
}

function get(activation: ModuleActivation, query: Record<string, string>, ownerId = OWNER) {
  return activation.actions['usage-lens.api']!(
    { request: { method: 'GET', path: 'api', query } },
    undefined,
    ownerContext('read', { userId: ownerId }),
  ) as Promise<{ status: number; body: string; headers: Record<string, string> }>;
}

function download(
  activation: ModuleActivation,
  path: string,
  query: Record<string, string>,
  ownerId = OWNER,
) {
  return activation.actions['usage-lens.api']!(
    { request: { method: 'GET', path, query } },
    undefined,
    ownerContext('read', { userId: ownerId }),
  ) as Promise<{ status: number; body: string; headers: Record<string, string> }>;
}

function post(activation: ModuleActivation, body: Record<string, unknown>, ownerId = OWNER) {
  return activation.actions['usage-lens.api']!(
    { request: { method: 'POST', path: 'api', query: {}, body } },
    undefined,
    ownerContext('write', { userId: ownerId }),
  ) as Promise<{ status: number; body: string }>;
}

function json(body: string): Record<string, any> {
  return JSON.parse(body);
}

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'usage-lens-'));
  // Best effort: a failed assertion can skip `stop()`, leaving the SQLite handle
  // open on Windows. Never let cleanup hide the real assertion failure.
  return run(dir).finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // The temp directory is disposable.
    }
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not reached');
}

test('pins the approved Host port and the three console entries', () => {
  assert.equal(manifest.pluginId, 'official.usage-lens');
  assert.equal(manifest.contractVersion, '0.4.0-candidate.0');
  assert.equal(manifest.runtime.transport, 'builtin');
  assert.equal(manifest.runtime.entrypoint, 'dist/index.js');
  const webhooks = manifest.contributions.filter((item: { type: string }) => item.type === 'webhook');
  assert.deepEqual(
    webhooks.map((item: { id: string; path: string; methods: string[]; action: { method: string } }) => [
      item.id,
      item.path,
      item.methods,
      item.action.method,
    ]),
    [
      ['usage-lens.api', 'api', ['GET', 'POST'], 'usage-lens.api'],
      ['usage-lens.download', 'api/:file', ['GET'], 'usage-lens.api'],
    ],
  );
  const feature = manifest.features.find((item: { id: string }) => item.id === 'usage-lens');
  assert.ok(feature);
  assert.deepEqual(feature.contributions, [
    { type: 'webhook', id: 'usage-lens.api' },
    { type: 'webhook', id: 'usage-lens.download' },
  ]);

  const pdl = parse(readFileSync(new URL('../console/pdl.yaml', import.meta.url), 'utf8'));
  assert.deepEqual(pdl.inserts.map((item: { anchor: string }) => item.anchor), [
    'nav.cafe',
    'panel.tools',
    'members.actions',
  ]);
  assert.deepEqual(pdl.inserts.map((item: { node: { open: { node: string } } }) => item.node.open.node), [
    'usageLens.page',
    'usageLens.beside',
    'usageLens.agents',
  ]);
  for (const [viewId, view] of Object.entries(pdl.views as Record<string, {
    sources?: Record<string, string>;
  }>)) {
    const request = view.sources?.lens;
    assert.ok(request, `${viewId} reads the lens source`);
    assert.ok(pdl.requests[request], `${viewId} request ${request} is declared`);
  }
  // The panel view is the only one bound to a conversation.
  assert.equal(pdl.requests.beside.query.threadId, 'host:currentThread.id');
  const besideBlocks = pdl.views['usageLens.beside'].blocks as Array<{ type: string; when?: unknown }>;
  assert.equal(besideBlocks.find((block) => block.type === 'kv')?.when, '$.lens.hasThread');
  assert.equal(
    besideBlocks.find((block) => block.type === 'list' && Array.isArray(block.when) === false)?.when,
    '$.lens.hasThread',
  );

  const zh = parse(readFileSync(new URL('../console/i18n/zh.yaml', import.meta.url), 'utf8'));
  const en = parse(readFileSync(new URL('../console/i18n/en.yaml', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  const missing = new Set<string>();
  const ns = pdl.ns as string;
  const checkTextKey = (raw: string) => {
    const key = raw.startsWith(`${ns}.`) ? raw.slice(ns.length + 1) : raw;
    if (!(key in zh)) missing.add(raw);
  };
  const scan = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(scan);
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (key === 't' && typeof child === 'string') checkTextKey(child);
        else scan(child);
      }
      return;
    }
    if (typeof value === 'string' && value.startsWith('t:')) checkTextKey(value.slice(2));
  };
  scan(pdl);
  assert.deepEqual([...missing], [], 'every PDL text key exists in the console translations');
});

test('follows an empty cursor page, resumes on the next request, and never duplicates a row', () =>
  withTempDir(async (dir) => {
    const pages = new Map<string, Page>([
      ['', { items: [row({ invocationId: 'inv-a' }), row({ invocationId: 'inv-b' })], nextCursor: 'page-2' }],
      ['page-2', { items: [], nextCursor: 'page-3' }],
      ['page-3', { items: [row({ invocationId: 'inv-c' })] }],
      ['incremental', { items: [] }],
    ]);
    const usage = new ScriptedUsage(pages);
    const storage = memoryStorage();
    const activation = await start(
      fakeHost({ dataPath: dir, storage, usage, threads: new FakeThreads(new Set(['thread-a'])) }),
    );

    const first = json((await post(activation, { action: 'sync' })).body);
    assert.equal(first.sync.state, 'ready');
    assert.equal(first.sync.pages, 3);
    assert.equal(first.sync.rowsSeen, 3);
    assert.equal(first.status.index.rows, 3);
    assert.equal(first.status.complete, true);
    // The empty page still carried a cursor and was followed.
    assert.deepEqual(usage.calls.map((call) => call.cursor ?? null), [null, 'page-2', 'page-3']);

    const second = json((await post(activation, { action: 'sync' })).body);
    assert.equal(second.sync.state, 'ready');
    assert.equal(second.sync.pages, 1);
    assert.equal(second.sync.rowsSeen, 0);
    assert.equal(second.status.index.rows, 3);
    const incremental = usage.calls.at(-1)!;
    assert.equal(incremental.cursor, undefined);
    assert.ok((incremental.sinceMs ?? 0) > 0, 'the incremental pass re-reads a recent overlap window');

    await activation.stop({ reason: 'test' });
  }));

test('resumes from the checkpointed cursor after a failed page instead of re-reading page one', () =>
  withTempDir(async (dir) => {
    const pages = new Map<string, Page>([
      ['', { items: [row({ invocationId: 'inv-a' }), row({ invocationId: 'inv-b' })], nextCursor: 'page-2' }],
      ['page-2', { items: [row({ invocationId: 'inv-c' })] }],
    ]);
    let failing = true;
    const usage = new ScriptedUsage(pages, (filter) =>
      failing && filter.cursor === 'page-2' ? new Error('host read failed') : undefined);
    const storage = memoryStorage();
    const activation = await start(
      fakeHost({ dataPath: dir, storage, usage, threads: new FakeThreads(new Set(['thread-a'])) }),
    );

    const failed = json((await post(activation, { action: 'sync' })).body);
    assert.equal(failed.sync.state, 'error');
    assert.equal(failed.status.index.rows, 2);
    const stored = storage.entries.get(checkpointKey(OWNER))?.value as { cursor?: string } | undefined;
    assert.equal(stored?.cursor, 'page-2');

    failing = false;
    usage.calls.length = 0;
    const resumed = json((await post(activation, { action: 'sync' })).body);
    assert.equal(resumed.sync.state, 'ready');
    assert.equal(resumed.status.index.rows, 3);
    assert.equal(usage.calls[0]?.cursor, 'page-2', 'the resumed pass starts at the stored cursor');

    await activation.stop({ reason: 'test' });
  }));

test('replays a committed page when the checkpoint write fails without duplicating rows', () =>
  withTempDir(async (dir) => {
    const pages = new Map<string, Page>([
      ['', { items: [row({ invocationId: 'inv-a' }), row({ invocationId: 'inv-b' })], nextCursor: 'page-2' }],
      ['page-2', { items: [row({ invocationId: 'inv-c' })] }],
    ]);
    const inner = memoryStorage();
    // Pass 1 writes the fresh position; pass 2 is the post-commit page cursor.
    let checkpointWrites = 0;
    const storage: StorageHost = {
      ...inner,
      async compareAndSet(key, expectedRevision, value) {
        if (key === checkpointKey(OWNER)) {
          checkpointWrites += 1;
          if (checkpointWrites === 2) throw new Error('storage unavailable');
        }
        return inner.compareAndSet(key, expectedRevision, value);
      },
    };
    const usage = new ScriptedUsage(pages);
    const activation = await start(
      fakeHost({ dataPath: dir, storage, usage, threads: new FakeThreads(new Set(['thread-a'])) }),
    );

    const failed = json((await post(activation, { action: 'sync' })).body);
    assert.equal(failed.sync.state, 'error');
    assert.equal(failed.status.index.rows, 2, 'the first page was committed before the checkpoint failed');
    const stored = inner.entries.get(checkpointKey(OWNER))?.value as { cursor?: string } | undefined;
    assert.equal(stored?.cursor, undefined, 'the failed write left the start position, not a page cursor');

    usage.calls.length = 0;
    const replayed = json((await post(activation, { action: 'sync' })).body);
    assert.equal(replayed.sync.state, 'ready');
    assert.equal(replayed.status.index.rows, 3);
    assert.equal(usage.calls[0]?.cursor, undefined, 'without a checkpoint the pass starts over');

    await activation.stop({ reason: 'test' });
  }));

test('an older Host without the usage reader reports an unavailable panel instead of guessing', () =>
  withTempDir(async (dir) => {
    const activation = await start(fakeHost({ dataPath: dir, storage: memoryStorage() }));

    const rows = await get(activation, { view: 'rows' });
    assert.equal(rows.status, 200);
    const body = json(rows.body);
    assert.equal(body.available, false);
    assert.equal(body.state, 'unavailable');
    assert.equal(body.reason, 'host-usage-unavailable');

    const status = json((await get(activation, { view: 'status' })).body);
    assert.equal(status.available, false);
    assert.equal(status.unavailable, true);

    const synced = json((await post(activation, { action: 'sync' })).body);
    assert.equal(synced.available, false);

    await activation.stop({ reason: 'test' });
  }));

test('a revoked conversation disappears from rows, aggregates and CSV even though the index keeps it', () =>
  withTempDir(async (dir) => {
    const usage = new LiveUsage([
      row({ invocationId: 'inv-a', threadId: 'thread-a', recordedAt: BASE }),
      row({ invocationId: 'inv-b', threadId: 'thread-b', recordedAt: BASE + 1 }),
    ]);
    const threads = new FakeThreads(new Set(['thread-a', 'thread-b']), {
      'thread-a': 'Conversation A',
      'thread-b': 'Conversation B',
    });
    const activation = await start(fakeHost({ dataPath: dir, storage: memoryStorage(), usage, threads }));

    const before = json((await get(activation, { view: 'rows' })).body);
    assert.equal(before.total, 2);
    assert.equal(before.complete, true);
    const summaryBefore = json((await get(activation, { view: 'summary' })).body);
    assert.equal(summaryBefore.index.rows, 2);

    threads.visible = new Set(['thread-a']);
    const after = json((await get(activation, { view: 'rows' })).body);
    assert.equal(after.total, 1);
    assert.equal(after.items[0].threadId, 'thread-a');

    const summaryAfter = json((await get(activation, { view: 'summary' })).body);
    assert.equal(summaryAfter.index.rows, 1);
    assert.equal(summaryAfter.index.threads, 1);

    const agents = json((await get(activation, { view: 'agents' })).body);
    assert.equal(agents.total, 1);

    const csv = await get(activation, { view: 'csv' });
    assert.ok(csv.body.includes('thread-a'));
    assert.equal(csv.body.includes('thread-b'), false, 'CSV uses the same visible scope');

    await activation.stop({ reason: 'test' });
  }));

test('one owner partition cannot read another owner materialized rows', () =>
  withTempDir(async (dir) => {
    const storage = memoryStorage();
    const first = await start(fakeHost({
      dataPath: dir,
      storage,
      usage: new LiveUsage([row({ invocationId: 'inv-owner-1', threadId: 'thread-a' })]),
      threads: new FakeThreads(new Set(['thread-a'])),
    }));
    const ownerOne = json((await get(first, { view: 'rows' })).body);
    assert.equal(ownerOne.total, 1);
    // Even a thread directory that still exposes thread-a cannot reveal owner-1 rows.
    await first.stop({ reason: 'test' });

    const second = await start(fakeHost({
      dataPath: dir,
      storage,
      usage: new LiveUsage([]),
      threads: new FakeThreads(new Set(['thread-a'])),
    }));
    const ownerTwo = json((await get(second, { view: 'rows' }, 'owner-2')).body);
    assert.equal(ownerTwo.total, 0);
    assert.equal(ownerTwo.index.rows, 0);

    await second.stop({ reason: 'test' });
  }));

test('a failed visibility revalidation withholds everything instead of serving stale rows', () =>
  withTempDir(async (dir) => {
    const threads = new FakeThreads(new Set(['thread-a']), { 'thread-a': 'Conversation A' });
    const activation = await start(fakeHost({
      dataPath: dir,
      storage: memoryStorage(),
      usage: new LiveUsage([row({ invocationId: 'inv-a', threadId: 'thread-a' })]),
      threads,
    }));

    threads.fail = true;
    const rows = json((await get(activation, { view: 'rows' })).body);
    assert.equal(rows.state, 'visibility-unavailable');
    assert.equal(rows.visibilityUnavailable, true);
    assert.deepEqual(rows.items, []);
    assert.equal(rows.index, null);

    const summary = json((await get(activation, { view: 'summary' })).body);
    assert.equal(summary.state, 'visibility-unavailable');
    assert.equal(summary.index, null);

    const csv = await get(activation, { view: 'csv' });
    assert.equal(csv.status, 503);
    assert.equal(csv.body.includes('inv-a'), false);

    await activation.stop({ reason: 'test' });
  }));

test('a recreated index ignores the old incremental checkpoint and backfills the history', () =>
  withTempDir(async (dir) => {
    const storage = memoryStorage();
    const rows = [
      row({ invocationId: 'inv-day-1', threadId: 'thread-a', recordedAt: BASE }),
      row({ invocationId: 'inv-day-2', threadId: 'thread-a', recordedAt: BASE + 86_400_000 }),
    ];
    const threads = new FakeThreads(new Set(['thread-a']));
    const firstUsage = new LiveUsage(rows);
    const first = await start(fakeHost({ dataPath: join(dir, 'first'), storage, usage: firstUsage, threads }));
    const before = json((await get(first, { view: 'rows' })).body);
    assert.equal(before.total, 2);
    await first.stop({ reason: 'test' });

    const rebuiltUsage = new LiveUsage(rows);
    const rebuilt = await start(fakeHost({ dataPath: join(dir, 'rebuilt'), storage, usage: rebuiltUsage, threads }));
    const after = json((await get(rebuilt, { view: 'rows' })).body);
    assert.equal(after.total, 2, 'a new database starts with a full pass');
    assert.equal(after.index.rows, 2);
    assert.equal(rebuiltUsage.calls[0]?.sinceMs, 0);
    assert.equal(rebuiltUsage.calls[0]?.cursor, undefined);

    await rebuilt.stop({ reason: 'test' });
  }));

test('the beside view is scoped to the current conversation and says so without one', () =>
  withTempDir(async (dir) => {
    const usage = new LiveUsage([
      row({ invocationId: 'inv-a', threadId: 'thread-a', recordedAt: BASE }),
      row({ invocationId: 'inv-b', threadId: 'thread-b', recordedAt: BASE + 1, catId: 'claude' }),
    ]);
    const activation = await start(fakeHost({
      dataPath: dir,
      storage: memoryStorage(),
      usage,
      threads: new FakeThreads(new Set(['thread-a', 'thread-b'])),
    }));

    const beside = json((await get(activation, { view: 'beside', threadId: 'thread-a' })).body);
    assert.equal(beside.hasThread, true);
    assert.equal(beside.index.rows, 1);
    assert.deepEqual(beside.agents.map((item: { key: string }) => item.key), ['codex']);
    assert.deepEqual(beside.recent.map((item: { invocationId: string }) => item.invocationId), ['inv-a']);

    const unbound = json((await get(activation, { view: 'beside' })).body);
    assert.equal(unbound.state, 'empty');
    assert.equal(unbound.noThread, true);
    assert.equal(unbound.hasThread, false);
    // No conversation context means no totals at all, not a global roll-up.
    assert.equal(unbound.index, null);
    assert.deepEqual(unbound.agents, []);
    assert.deepEqual(unbound.recent, []);

    await activation.stop({ reason: 'test' });
  }));

test('two overlapping visibility scopes stay isolated per request', () =>
  withTempDir(async (dir) => {
    const index = openUsageIndex(join(dir, 'usage-index.sqlite'));
    try {
      const records = [
        readUsageRecord(row({ invocationId: 'inv-a', threadId: 'thread-a' })),
        readUsageRecord(row({ invocationId: 'inv-b', threadId: 'thread-b' })),
      ].filter((record) => record !== null);
      index.upsert('owner-1', records);
      const query = { limit: 10, offset: 0 };
      const both = index.beginVisibilityScope(['thread-a', 'thread-b']);
      try {
        const onlyA = index.beginVisibilityScope(['thread-a']);
        assert.equal(index.listRows('owner-1', both, query).total, 2);
        assert.equal(index.listRows('owner-1', onlyA, query).total, 1);
        // A later scope never rewrites an earlier request's authorization set.
        assert.equal(index.listRows('owner-1', both, query).total, 2);
        index.endVisibilityScope(onlyA);
        assert.equal(index.listRows('owner-1', both, query).total, 2);
      } finally {
        index.endVisibilityScope(both);
      }
      const empty = index.beginVisibilityScope([]);
      try {
        assert.equal(index.listRows('owner-1', empty, query).total, 0);
      } finally {
        index.endVisibilityScope(empty);
      }
    } finally {
      index.close();
    }
  }));

test('an in-flight older snapshot cannot widen a concurrent request visibility scope', () =>
  withTempDir(async (dir) => {
    const inner = memoryStorage();
    let blockNextCheckpoint = false;
    let checkpointBlocked = false;
    let releaseCheckpoint!: () => void;
    const checkpointGate = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    const storage: StorageHost = {
      ...inner,
      async get(key) {
        if (blockNextCheckpoint && key.startsWith('usage-lens:checkpoint:')) {
          blockNextCheckpoint = false;
          checkpointBlocked = true;
          await checkpointGate;
        }
        return inner.get(key);
      },
    };
    const threads = new InterleavingThreads();
    let releasePanel!: () => void;
    const panelGate = new Promise<void>((resolve) => {
      releasePanel = resolve;
    });
    threads.enqueue(async () => {
      await panelGate;
      return [threadRow('thread-a', 'Conversation A'), threadRow('thread-b', 'Conversation B')];
    });
    const activation = await start(fakeHost({
      dataPath: dir,
      storage,
      usage: new LiveUsage([
        row({ invocationId: 'inv-a', threadId: 'thread-a', recordedAt: BASE }),
        row({ invocationId: 'inv-b', threadId: 'thread-b', recordedAt: BASE + 1 }),
      ]),
      threads,
    }));

    // The panel read captures A/B and parks inside its Host visibility query.
    const panel = get(activation, { view: 'rows' });
    await waitFor(() => threads.calls.length === 1);

    // The CSV read revalidates to A only, then parks right before it reads data.
    threads.enqueue(async () => {
      queueMicrotask(() => {
        blockNextCheckpoint = true;
      });
      return [threadRow('thread-a', 'Conversation A')];
    });
    const csvPromise = get(activation, { view: 'csv' });
    await waitFor(() => checkpointBlocked);

    // The older panel snapshot comes back with A/B while the CSV is parked.
    releasePanel();
    const panelBody = json((await panel).body);
    assert.ok(panelBody.total >= 1);

    releaseCheckpoint();
    const csv = await csvPromise;
    assert.ok(csv.body.includes('inv-a'));
    assert.equal(csv.body.includes('inv-b'), false, 'a concurrent request keeps its own scope');

    await activation.stop({ reason: 'test' });
  }));

test('status does not certify a replaced empty index as complete', () =>
  withTempDir(async (dir) => {
    const storage = memoryStorage();
    const rows = [
      row({ invocationId: 'inv-1', threadId: 'thread-a', recordedAt: BASE }),
      row({ invocationId: 'inv-2', threadId: 'thread-a', recordedAt: BASE + 1 }),
    ];
    const threads = new FakeThreads(new Set(['thread-a']));
    const first = await start(fakeHost({ dataPath: join(dir, 'first'), storage, usage: new LiveUsage(rows), threads }));
    const before = json((await get(first, { view: 'rows' })).body);
    assert.equal(before.complete, true);
    await first.stop({ reason: 'test' });

    const rebuilt = await start(fakeHost({ dataPath: join(dir, 'rebuilt'), storage, usage: new LiveUsage(rows), threads }));
    const status = json((await get(rebuilt, { view: 'status' })).body);
    assert.equal(status.complete, false, 'a checkpoint from another index generation cannot certify this one');
    assert.equal(status.state, 'partial');
    assert.equal(status.index.rows, 0);

    const after = json((await get(rebuilt, { view: 'rows' })).body);
    assert.equal(after.total, 2);
    assert.equal(after.complete, true);

    await rebuilt.stop({ reason: 'test' });
  }));

test('a download whose content grew after preflight corrects its filename', () =>
  withTempDir(async (dir) => {
    const rows = [row({ invocationId: 'seed', threadId: 'thread-a', recordedAt: BASE })];
    const usage = new LiveUsage(rows);
    const threads = new FakeThreads(new Set(['thread-a']));
    const activation = await start(fakeHost({ dataPath: dir, storage: memoryStorage(), usage, threads }));

    // The preflight sees one row, so its link carries no -partial flag.
    const preflight = json((await get(activation, {
      view: 'csv',
      origin: 'https://host.example',
    })).body);
    assert.equal(preflight.args.url.includes('-partial.csv'), false);
    const file = new URL(preflight.args.url).pathname.split('/').pop()!;
    assert.match(file, /^usage-lens-\d{12}\.csv$/u);

    // Usage grows after the preflight; the download must not keep the stale name.
    rows.push(...Array.from({ length: 8_000 }, (_, index) =>
      row({
        invocationId: `growth-${String(index).padStart(4, '0')}`,
        threadId: 'thread-a',
        recordedAt: BASE + 2 + index,
        model: 'a-very-long-model-identifier-that-adds-byte-pressure',
      })));
    const synced = json((await post(activation, { action: 'sync', maxPages: 200 })).body);
    assert.equal(synced.sync.hasMore, false);

    const first = await download(activation, `api/${file}`, { view: 'csv' });
    assert.equal(first.status, 302);
    assert.match(first.headers['location']!, /-partial\.csv\?/u);

    const location = new URL(first.headers['location']!, 'http://host.example');
    const correctedFile = location.pathname.split('/').pop()!;
    const correctedQuery = Object.fromEntries(location.searchParams);
    const served = await download(activation, `api/${correctedFile}`, correctedQuery);
    assert.equal(served.status, 200);
    assert.equal(served.headers['content-type'], 'application/octet-stream');
    assert.equal(Number(served.headers['content-length']), Buffer.byteLength(served.body, 'utf8'));
    assert.ok(Buffer.byteLength(served.body, 'utf8') <= 1024 * 1024);
    assert.ok(served.body.includes('growth-'));
    const servedRows = served.body.split('\r\n').length - 2;
    assert.ok(servedRows < 8_001, `served ${servedRows} rows without truncating`);

    // The same corrected URL rechecks current visibility on every read.
    threads.visible.delete('thread-a');
    const revoked = await download(activation, `api/${correctedFile}`, correctedQuery);
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.includes('growth-'), false);

    await activation.stop({ reason: 'test' });
  }));

test('a redirected plain name upgrades again when the final bytes are partial', () =>
  withTempDir(async (dir) => {
    const filler = 'x'.repeat(100);
    const rows = Array.from({ length: 500 }, (_, index) =>
      row({
        invocationId: `small-${String(index).padStart(4, '0')}`,
        threadId: 'thread-a',
        recordedAt: BASE + index,
        model: filler,
      }));
    const usage = new LiveUsage(rows);
    const threads = new FakeThreads(new Set(['thread-a']));
    const activation = await start(fakeHost({ dataPath: dir, storage: memoryStorage(), usage, threads }));

    // The incomplete backfill still names a truthful -partial export.
    const preflight = json((await get(activation, {
      view: 'csv',
      origin: 'https://host.example',
    })).body);
    assert.ok(preflight.args.url.includes('-partial.csv'));
    const partialFile = new URL(preflight.args.url).pathname.split('/').pop()!;

    // Once the backfill completes, these 100 rows fit the 1 MiB budget.
    const done = json((await post(activation, { action: 'sync', maxPages: 50 })).body);
    assert.equal(done.sync.hasMore, false);
    const staleClick = await download(activation, `api/${partialFile}`, { view: 'csv' });
    assert.equal(staleClick.status, 302);
    const plain = new URL(staleClick.headers['location']!, 'http://host.example');
    assert.equal(plain.pathname.endsWith('-partial.csv'), false);
    assert.equal(plain.searchParams.get('redirected'), '1');

    // Usage grows after the redirect; the redirected hop must upgrade again.
    rows.push(...Array.from({ length: 9_000 }, (_, index) =>
      row({
        invocationId: `growth-${String(index).padStart(4, '0')}`,
        threadId: 'thread-a',
        recordedAt: BASE + 200 + index,
        model: filler,
      })));
    const resynced = json((await post(activation, { action: 'resync', maxPages: 60 })).body);
    assert.equal(resynced.sync.hasMore, false);

    const plainFile = plain.pathname.split('/').pop()!;
    const plainQuery = Object.fromEntries(plain.searchParams);
    const second = await download(activation, `api/${plainFile}`, plainQuery);
    // Even on the redirected hop, an unlabeled truncated export must upgrade.
    assert.equal(second.status, 302);
    const corrected = new URL(second.headers['location']!, 'http://host.example');
    const correctedFile = corrected.pathname.split('/').pop()!;
    assert.ok(correctedFile.endsWith('-partial.csv'));

    const served = await download(
      activation,
      `api/${correctedFile}`,
      Object.fromEntries(corrected.searchParams),
    );
    assert.equal(served.status, 200);
    assert.equal(served.headers['content-type'], 'application/octet-stream');
    assert.equal(Number(served.headers['content-length']), Buffer.byteLength(served.body, 'utf8'));
    assert.ok(Buffer.byteLength(served.body, 'utf8') <= 1024 * 1024);

    threads.visible.delete('thread-a');
    const revoked = await download(
      activation,
      `api/${correctedFile}`,
      Object.fromEntries(corrected.searchParams),
    );
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.includes('small-'), false);

    await activation.stop({ reason: 'test' });
  }));

test('exact, estimated and unknown cost stay in separate totals and stay consistent in CSV', () =>
  withTempDir(async (dir) => {
    const usage = new LiveUsage([
      row({ invocationId: 'exact', recordedAt: BASE, usage: { totalTokens: 10, costUsd: 0.01, costEstimated: false } }),
      row({ invocationId: 'estimated', recordedAt: BASE + 1, usage: { totalTokens: 20, costUsd: 0.02, costEstimated: true } }),
      row({ invocationId: 'unknown', recordedAt: BASE + 2, usage: { totalTokens: 30, costUsd: 0.04 } }),
    ]);
    const activation = await start(fakeHost({
      dataPath: dir,
      storage: memoryStorage(),
      usage,
      threads: new FakeThreads(new Set(['thread-a'])),
    }));

    const summary = json((await get(activation, { view: 'summary' })).body);
    assert.equal(summary.index.exactCostUsd, 0.01);
    assert.equal(summary.index.estimatedCostUsd, 0.02);
    assert.equal(summary.index.unknownCostUsd, 0.04);

    const agents = json((await get(activation, { view: 'agents' })).body);
    assert.equal(agents.items[0].exactCostUsd, 0.01);
    assert.equal(agents.items[0].estimatedCostUsd, 0.02);
    assert.equal(agents.items[0].unknownCostUsd, 0.04);

    const rows = json((await get(activation, { view: 'rows' })).body);
    const byId = Object.fromEntries(rows.items.map((item: { invocationId: string }) => [item.invocationId, item]));
    assert.equal(byId.exact.costKind, 'exact');
    assert.equal(byId.exact.display.cost, '$0.0100');
    assert.equal(byId.estimated.costKind, 'estimated');
    assert.equal(byId.estimated.display.cost, '≈$0.0200');
    assert.equal(byId.unknown.costKind, 'unknown');
    assert.equal(byId.unknown.display.cost, '$0.0400?');

    const csv = await get(activation, { view: 'csv' });
    assert.ok(csv.body.includes(',exact,'));
    assert.ok(csv.body.includes(',estimated,'));
    assert.ok(csv.body.includes(',unknown,'));

    await activation.stop({ reason: 'test' });
  }));

test('CSV applies the same entity filters as the list and the download link carries them', () =>
  withTempDir(async (dir) => {
    const usage = new LiveUsage([
      row({ invocationId: 'inv-a', threadId: 'thread-a', recordedAt: BASE }),
      row({ invocationId: 'inv-b', threadId: 'thread-b', recordedAt: BASE + 1 }),
    ]);
    const activation = await start(fakeHost({
      dataPath: dir,
      storage: memoryStorage(),
      usage,
      threads: new FakeThreads(new Set(['thread-a', 'thread-b'])),
    }));

    const rows = json((await get(activation, { view: 'rows', threadId: 'thread-a' })).body);
    assert.equal(rows.total, 1);
    assert.equal(rows.items[0].threadId, 'thread-a');

    const csv = await get(activation, { view: 'csv', threadId: 'thread-a' });
    assert.ok(csv.body.includes('inv-a'));
    assert.equal(csv.body.includes('inv-b'), false, 'CSV cannot widen the list filter');

    const action = json((await get(activation, {
      view: 'csv',
      threadId: 'thread-a',
      origin: 'https://host.example',
    })).body);
    assert.equal(action.act, 'openUrl');
    assert.match(action.args.url, /\/api\/usage-lens-\d{12}\.csv\?/);
    assert.ok(action.args.url.includes('threadId=thread-a'));

    await activation.stop({ reason: 'test' });
  }));

test('a bounded backfill reports partial results and export range until it completes', () =>
  withTempDir(async (dir) => {
    const rows = Array.from({ length: 2_001 }, (_, index) =>
      row({ invocationId: `inv-${String(index).padStart(4, '0')}`, threadId: 'thread-a', recordedAt: BASE + index }));
    const activation = await start(fakeHost({
      dataPath: dir,
      storage: memoryStorage(),
      usage: new LiveUsage(rows),
      threads: new FakeThreads(new Set(['thread-a'])),
    }));

    const partial = json((await get(activation, { view: 'rows', limit: '10' })).body);
    assert.equal(partial.state, 'partial');
    assert.equal(partial.partial, true);
    assert.equal(partial.complete, false);
    assert.equal(partial.index.rows, 400);
    assert.equal(partial.total, 400);
    assert.equal(partial.sync.hasMore, true);

    const csv = await get(activation, { view: 'csv' });
    assert.equal(csv.headers['content-type'], 'application/octet-stream');
    assert.ok(Buffer.byteLength(csv.body, 'utf8') <= 1024 * 1024);
    const partialExport = json((await get(activation, {
      view: 'csv',
      origin: 'https://host.example',
    })).body);
    // A capped or not-yet-covered export says so in the downloaded filename.
    assert.ok(partialExport.args.url.includes('-partial.csv'));

    const finished = json((await post(activation, { action: 'sync', maxPages: 50 })).body);
    assert.equal(finished.sync.state, 'ready', JSON.stringify(finished.sync));
    assert.equal(finished.sync.hasMore, false);
    assert.equal(finished.status.index.rows, 2_001);
    assert.equal(finished.status.complete, true);

    const ready = json((await get(activation, { view: 'rows', limit: '10' })).body);
    assert.equal(ready.state, 'ready');
    assert.equal(ready.complete, true);
    assert.equal(ready.total, 2_001);
    assert.equal(ready.index.rows, 2_001);

    const completeCsv = await get(activation, { view: 'csv' });
    assert.equal(completeCsv.headers['content-type'], 'application/octet-stream');
    const completeExport = json((await get(activation, {
      view: 'csv',
      origin: 'https://host.example',
    })).body);
    assert.equal(completeExport.args.url.includes('-partial.csv'), false);

    await activation.stop({ reason: 'test' });
  }));

test('owner HTTP requests are the only callers; a read cannot be served as a write', () =>
  withTempDir(async (dir) => {
    const activation = await start(fakeHost({
      dataPath: dir,
      storage: memoryStorage(),
      usage: new LiveUsage([row()]),
      threads: new FakeThreads(new Set(['thread-a'])),
    }));

    // Without Host-verified owner HTTP facts the handler refuses even though the
    // SDK wrapper admits a context-free call for tool entrypoints.
    const anonymous = await activation.actions['usage-lens.api']!({
      request: { method: 'GET', path: 'api', query: {} },
    }) as { status: number };
    assert.equal(anonymous.status, 403);

    const wrongOperation = await activation.actions['usage-lens.api']!(
      { request: { method: 'GET', path: 'api', query: {} } },
      undefined,
      ownerContext('write'),
    ) as { status: number };
    assert.equal(wrongOperation.status, 403);

    await activation.stop({ reason: 'test' });
  }));
