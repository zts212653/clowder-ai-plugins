import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { setImmediate as yieldTest, setTimeout as waitTest } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { parse } from 'yaml';
import { type SessionInitResult, type TurnEndedPayload, type TurnInitPayload, type TurnInitResult, validateManifest } from '@clowder-ai/plugin-contract';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import { MEMORY_REQUIRED_OPERATIONS, MEMORY_SEARCH_OPERATIONS } from '@clowder-ai/plugin-memory-contract';
import { entityOutputSchemas } from '@clowder-ai/plugin-memory-contract/entity';
import { eventOutputSchemas } from '@clowder-ai/plugin-memory-contract/event';
import { memoryProjectIndexResponses } from '@clowder-ai/plugin-memory-contract/maintenance';
import { matterOutputSchemas } from '@clowder-ai/plugin-memory-contract/matter';
import { profileOutputSchemas } from '@clowder-ai/plugin-memory-contract/profile';
import { eventPageResultSchemas } from '@clowder-ai/plugin-memory-contract/proposals';

import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { projectInvocationCues } from '../src/cue/project-invocation-cues.js';
import { EntityRegistryStore, entitySourceRevision } from '../src/entity/EntityRegistry.js';
import type { EntityRecord } from '../src/entity/registry-types.js';
import type { MemoryHostPorts } from '../src/host-port.js';
import { openMemoryStorage } from '../dist/open-memory-storage.js';

const manifest = parse(await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8'));
let dataDir: string;
let evidencePath: string;

before(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'clowder-memory-module-'));
  evidencePath = join(dataDir, 'evidence.sqlite');
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${binding}`, import.meta.url));
  const db = new Database(evidencePath, { nativeBinding });
  db.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version VALUES (84);
    CREATE TABLE evidence_docs (
      anchor TEXT PRIMARY KEY, title TEXT, kind TEXT, collection_id TEXT, world_id TEXT, updated_at TEXT
    );
    CREATE TABLE edges (
      from_anchor TEXT, to_anchor TEXT, relation TEXT,
      traversal_count INTEGER, last_traversed_at TEXT
    );
  `);
  db.close();
});

after(() => {
  rmSync(join(dataDir, 'plugin-data'), { recursive: true, force: true });
  rmSync(evidencePath, { force: true });
  rmdirSync(dataDir);
});

function host(dataOverrides?: Partial<MemoryHostPorts['memoryData']>, ownerUserId = 'fixture-owner'): ModulePluginHostShape {
  return {
    pluginInstanceId: 'memory-instance',
    config: { get: async () => undefined },
    secrets: { get: async () => undefined },
    storage: {
      get: async () => undefined,
      list: async () => ({}),
      set: async () => ({ revision: 1 }),
      compareAndSet: async () => ({ applied: true, revision: 1 }),
      delete: async () => ({ deleted: false }),
    },
    tasks: {
      get: async () => null,
      list: async () => [],
      create: async () => {
        throw new Error('unused');
      },
      update: async () => null,
    },
    threads: {
      get: async () => null,
      list: async () => [],
      readMessages: async () => {
        throw new Error('unused');
      },
      getCats: async () => {
        throw new Error('unused');
      },
      create: async () => {
        throw new Error('unused');
      },
      update: async () => {
        throw new Error('unused');
      },
      addParticipants: async () => {
        throw new Error('unused');
      },
    },
    messaging: {
      get: async () => null,
      send: async () => {
        throw new Error('unused');
      },
      subscribe: async () => {
        throw new Error('unused');
      },
      unsubscribe: async () => {
        throw new Error('unused');
      },
    },
    streams: {
      read: async function* () {
        throw new Error('unused');
      },
    },
    external: { endpoint: 'http://127.0.0.1/unused', token: 'unused' },
    dataPath: join(dataDir, 'plugin-data'),
    log: () => undefined,
    memoryDatabase: { canonicalPath: evidencePath, storageFormat: 1 },
    memoryData: { dataDir, eventDbPath: ':memory:', ...dataOverrides },
    memorySource: {
      caller: async () => ({ userId: ownerUserId, viewer: { type: 'user' }, threadId: 'thread-1', invocationId: 'test' }),
      assertCurrent: async () => undefined,
      canReadThread: async () => true,
      readMessage: async () => null,
      currentTrigger: async () => ({ status: 'ordinary' }),
    },
  } as ModulePluginHostShape;
}

async function start(module = createMemoryPluginModule()) {
  return module.create(manifest).start(host());
}

async function startWithoutPorts(module = createMemoryPluginModule()) {
  const base = host();
  return module.create(manifest).start({ ...base, memorySource: undefined } as ModulePluginHostShape);
}

function privateKvHost(t: import('node:test').TestContext, overrides?: Partial<Pick<ModulePluginHostShape, 'members' | 'messaging'>>) {
  const installDir = mkdtempSync(join(tmpdir(), 'clowder-memory-kv-'));
  const base = host(undefined) as ModulePluginHostShape & MemoryHostPorts;
  let userId = 'fixture-owner';
  let threadId = 'thread-1';
  let current = true;
  const fixtureHost = {
    ...base,
    ...overrides,
    dataPath: installDir,
    memoryDatabase: { storageFormat: 1, canonicalPath: ':memory:', installPrivateSqlite: true },
    memoryData: { dataDir: installDir, eventDbPath: ':memory:', diaryOwnerUserId: 'fixture-owner' },
    threads: {
      ...base.threads,
      get: async (id: string) => {
        const createdBy = id === 'thread-1' ? 'fixture-owner' : id === 'thread-2' ? 'other-owner' : undefined;
        return createdBy ? {
          id, createdBy, deepLinkUrl: '', title: null, createdAt: 1, lastActiveAt: 1, preferredCats: [], featureRefs: [],
        } : null;
      },
    },
    memorySource: {
      ...base.memorySource,
      caller: async () => ({ userId, viewer: { type: 'user' as const }, threadId, invocationId: 'test' }),
      assertCurrent: async () => { if (!current) throw new Error('fixture invocation revoked'); },
    },
  } satisfies ModulePluginHostShape & MemoryHostPorts;
  let stopCurrent: (() => void | Promise<void>) | undefined;
  const stop = async () => {
    await stopCurrent?.();
    stopCurrent = undefined;
  };
  t.after(async () => {
    await stop();
    rmSync(installDir, { recursive: true, force: true });
  });
  return {
    async start() {
      const activation = await createMemoryPluginModule().create(manifest).start(fixtureHost);
      stopCurrent = () => activation.stop({ reason: 'test' });
      return activation;
    },
    stop,
    dataDir: installDir,
    snapshot: join(installDir, 'legacy-thread-kv.json'),
    setCaller(nextUser: string, nextThread: string) {
      userId = nextUser;
      threadId = nextThread;
    },
    revoke() { current = false; },
  };
}


test('historical recall activates with 3,072 passages, stops during IPC, and resumes from durable progress', { timeout: 15000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'memory-recall-startup-'));
  const docsRoot = join(directory, 'docs');
  mkdirSync(docsRoot);
  const base = host() as ModulePluginHostShape & MemoryHostPorts;
  const fixture = {
    ...base,
    dataPath: directory,
    memoryDatabase: { storageFormat: 1 as const, canonicalPath: ':memory:', installPrivateSqlite: true as const },
    memoryData: {
      dataDir: directory,
      eventDbPath: ':memory:',
      projectIndex: { ownerUserId: 'fixture-owner', docsRoot, homeProjectPath: directory },
    },
  };
  let stop: (() => void | Promise<void>) | undefined;
  let closeProbe: (() => void) | undefined;
  t.after(async () => {
    await stop?.();
    closeProbe?.();
    rmSync(directory, { recursive: true, force: true });
  });
  const initial = await openMemoryStorage(fixture, directory);
  initial.db.transaction(() => {
    const addDoc = initial.db.prepare(
      "INSERT INTO evidence_docs(anchor,kind,title,status,summary,updated_at) VALUES (?,'thread',?,'active',?,'today')",
    );
    const addPassage = initial.db.prepare(
      "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES (?,?,?,'today')",
    );
    for (let thread = 0; thread < 3; thread++) {
      const anchor = 'thread-history-' + thread;
      addDoc.run(anchor, anchor, 'Historical summary');
      for (let message = 0; message < 1024; message++) {
        addPassage.run(anchor, 'msg-' + String(message).padStart(4, '0'), 'Historical passage');
      }
    }
  }).immediate();
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url));
  const path = initial.db.name;
  await initial.close();
  const probe = new Database(path, { readonly: true, nativeBinding });
  closeProbe = () => probe.close();
  const progress = () => probe.prepare<[], { complete: number; checked_passage: string }>(
    'SELECT complete, checked_passage FROM memory_thread_recall_scan',
  ).get();
  const batches: Array<{ threadId: string; messageIds: readonly string[] }> = [];
  let hold = true;
  let enter!: () => void;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { enter = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  const threads = {
    ...base.threads,
    historyVisibility: true,
    historyVisibilityBatch: true,
    async history(threadId: string, query: { kind: 'visibility'; messageIds: readonly string[] }) {
      assert.equal(query.kind, 'visibility');
      batches.push({ threadId, messageIds: query.messageIds });
      if (hold && batches.length === 2) {
        enter();
        await resume;
      }
      const states = Object.fromEntries(query.messageIds.map((messageId) => [messageId, 'published' as const]));
      return { kind: 'visibility' as const, states };
    },
  };
  const startFixture = async () => {
    const before = performance.now();
    const active = await createMemoryPluginModule().create(manifest).start({
      ...fixture, threads: threads as unknown as ModulePluginHostShape['threads'],
    });
    const elapsed = performance.now() - before;
    assert.ok(elapsed < 5000, 'activation took ' + elapsed + 'ms');
    return { active, elapsed };
  };
  const first = await startFixture();
  stop = () => first.active.stop({ reason: 'test' });
  const dispatch = first.active.actions['memory.dispatch']!;
  assert.deepEqual(await dispatch({ operation: 'entity.list', input: {} }), []);
  assert.equal((await dispatch({ operation: 'index.status', input: { generationId: 'g0' } }) as { passages_count: number }).passages_count, 3072);
  await blocked;
  assert.deepEqual(progress(), { complete: 0, checked_passage: 'msg-0127' });
  await stop();
  stop = undefined;
  hold = false;
  release();
  await yieldTest();
  assert.deepEqual(progress(), { complete: 0, checked_passage: 'msg-0127' });

  batches.length = 0;
  const second = await startFixture();
  stop = () => second.active.stop({ reason: 'test' });
  for (let attempt = 0; !progress()?.complete && attempt < 500; attempt++) await waitTest(5);
  assert.equal(progress()?.complete, 1);
  assert.equal(batches.length, 23);
  assert.equal(batches[0]?.messageIds[0], '0128');
  assert.ok(batches.every(({ messageIds }) => messageIds.length === 128));
  await stop();
  stop = undefined;
  batches.length = 0;
  const third = await startFixture();
  stop = () => third.active.stop({ reason: 'test' });
  await yieldTest();
  await yieldTest();
  await yieldTest();
  assert.deepEqual(batches, []);
  t.diagnostic(`activation: ${[first.elapsed, second.elapsed, third.elapsed].map((ms) => Math.round(ms)).join('/')}ms; restart: 23 IPC for 2,944 pending passages; completed restart: 0 IPC`);
});
test('manifest is a valid builtin module that declares its durable memory state', () => {
  const validation = validateManifest(manifest);
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
  assert.equal(manifest.runtime.transport, 'builtin');
  assert.equal(manifest.runtime.entrypoint, 'dist/plugin-entrypoint.js');
  const declared = new Set(manifest.data.map((entry: { name: string }) => entry.name));
  assert.ok(declared.has('memory-thread-kv'));
  assert.ok(declared.has('memory-evidence-index'));
});

test('memory.describe carries no business parameters and reports exactly the v1 contract', async (t) => {
  const active = await start();
  t.after(() => active.stop({ reason: 'test' }));
  const descriptor = (await active.actions['memory.describe']!({})) as {
    protocolMajor: number;
    operations: string[];
    storageFormat: number;
  };
  assert.deepEqual(descriptor, {
    protocolMajor: 1,
    operations: [
      ...MEMORY_REQUIRED_OPERATIONS,
      ...MEMORY_SEARCH_OPERATIONS,
      'search.callback_evidence',
      'memory.reflect',
      'index.status',
      'index.documents.commit',
      'index.documents.maintain',
      'recall.stats',
      'recall.tool_usage',
      'recall.metrics',
      'recall.metrics.cross_cat',
      'recall.timeline',
      'recall.event',
      'recall.candidate',
      'recall.persist',
      'recall.anchors',
      'recall.anchors.refresh',
      'cue.invocation',
      'cue.source_summary',
      'search.answer.write',
      ...Object.keys(memoryProjectIndexResponses),
      ...Object.keys(matterOutputSchemas),
      ...Object.keys(eventOutputSchemas),
      'event.read_usage',
      ...Object.keys(eventPageResultSchemas),
      'event.correction.get',
      'event.correction.decide',
      'event.correction.propose',
      'taste.proposal.get',
      'taste.proposal.preview',
      'taste.propose',
      'entity.proposal.decide',
      'entity.proposals.by_target',
      'entity.proposals.match',
      'entity.propose',
      'approvals.read',
      ...Object.keys(profileOutputSchemas),
      'profile.approveCapsule',
      'profile.approveCorpus',
      'profile.approvePrimer',
      ...Object.keys(entityOutputSchemas),
    ],
    storageFormat: 1,
    matterDescriptionRoles: true,
    entitySeedSync: true,
  });
});

test('cold Entity seeds journal once and never replace existing proposal provenance', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-entity-seed-boot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canonicalPath = join(root, 'evidence.sqlite');
  const original: EntityRecord = {
    entityId: 'concept:approved',
    type: 'concept',
    canonicalName: 'Owner-approved entity',
    aliases: ['owner-approved'],
    provenance: [{ source: 'historical seed' }, { source: 'proposal' }],
    updatedAt: '2026-11-30T00:00:00.000Z',
  };
  const newSeed: EntityRecord = {
    ...original,
    entityId: 'concept:new-seed',
    canonicalName: 'New seed',
    aliases: ['new-alias'],
    provenance: [{ source: 'fixture' }],
  };
  const base = host() as ModulePluginHostShape & MemoryHostPorts;
  const ports = { ...base, memoryDatabase: { canonicalPath, storageFormat: 1, allowProvision: true } as const };
  const storage = await openMemoryStorage(ports);
  const registry = new EntityRegistryStore(storage.db);
  registry.upsert([original], { source: 'proposal-approval' });
  const protectedRecord = registry.get(original.entityId);
  assert.ok(protectedRecord);
  await storage.close();
  const configured = {
    ...ports,
    memoryData: {
      ...ports.memoryData,
      entitySeeds: [{ ...newSeed, entityId: original.entityId }, newSeed],
    },
  };
  for (let run = 0; run < 2; run++) {
    const active = await createMemoryPluginModule().create(manifest).start(configured);
    try {
      const describe = await active.actions['memory.describe']!({}) as { entitySeedSync?: boolean };
      assert.equal(describe.entitySeedSync, true);
      const get = active.actions['memory.dispatch']!;
      const preserved = await get({ operation: 'entity.get', input: { entityId: original.entityId } });
      assert.deepEqual(preserved, { ...protectedRecord, revision: entitySourceRevision(protectedRecord) });
      const added = await get({ operation: 'entity.get', input: { entityId: newSeed.entityId } }) as EntityRecord;
      assert.equal(added.canonicalName, newSeed.canonicalName);
      assert.deepEqual(added.aliases, newSeed.aliases);
    } finally {
      await active.stop({ reason: 'seed boot test' });
    }
  }
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url));
  const read = new Database(canonicalPath, { readonly: true, nativeBinding });
  try {
    assert.deepEqual(read.prepare('SELECT entity_id, source FROM entity_revision_events ORDER BY revision_id').all(), [
      { entity_id: original.entityId, source: 'proposal-approval' },
      { entity_id: newSeed.entityId, source: 'seed-sync' },
    ]);
  } finally {
    read.close();
  }
});

test('storage drains an admitted write, then rejects writes submitted during shutdown', async () => {
  const memoryPorts = host() as unknown as Parameters<typeof openMemoryStorage>[0];
  const storage = await openMemoryStorage(memoryPorts);
  let completeWrite!: () => void;
  const write = storage.runWrite(() => new Promise<void>((resolve) => { completeWrite = resolve; }));
  await Promise.resolve();
  const stopping = storage.close();
  const late = assert.rejects(storage.runWrite(() => assert.fail('late write ran')), /memory_storage_closed/);
  completeWrite();
  await Promise.all([write, stopping, late]);
  assert.equal(storage.close(), stopping);
});

test('index status reads the selected generation and reports persisted vectors without a loaded extension', async (t) => {
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${binding}`, import.meta.url));
  const db = new Database(evidencePath, { nativeBinding });
  db.exec(`
    INSERT INTO evidence_docs (anchor, kind, updated_at)
    VALUES ('status-thread', 'thread', '2026-11-18'), ('status-lesson', 'lesson', '2026-11-19');
    INSERT INTO edges (from_anchor, to_anchor, relation) VALUES ('one', 'two', 'ref');
    CREATE TABLE evidence_passages (content TEXT);
    INSERT INTO evidence_passages VALUES ('old'), ('new');
    CREATE TABLE embedding_meta_g1 (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO embedding_meta_g1 VALUES ('embedding_model_id', 'model-b'),
      ('last_rebuild_at', '2026-11-17'), ('vector_invalidation_quarantined', '1');
    CREATE TABLE passage_vectors_g1_rowids (id INTEGER PRIMARY KEY);
    INSERT INTO passage_vectors_g1_rowids VALUES (1);
    CREATE TABLE evidence_vectors_g1_rowids (id INTEGER PRIMARY KEY);
    INSERT INTO evidence_vectors_g1_rowids VALUES (1), (2);
  `);
  db.close();

  const active = await start();
  t.after(() => active.stop({ reason: 'test' }));
  const dispatch = active.actions['memory.dispatch']!;
  const status = await dispatch({ operation: 'index.status', input: { generationId: 'g1' } });
  const expected = {
    docs_count: 2,
    threads_count: 1,
    passages_count: 2,
    edges_count: 1,
    vectors_count: 2,
    passage_vectors_count: 1,
    passageVectorsReadable: false,
    generationQuarantined: true,
    last_rebuild_at: '2026-11-17',
    last_document_updated_at: '2026-11-19',
    embedding_model: 'model-b',
    passage_warmup_active: false,
  };
  assert.deepEqual(status, expected);
  const previous = await dispatch({ operation: 'index.status', input: { generationId: 'g0' } });
  assert.deepEqual(previous, {
    ...expected,
    vectors_count: 0,
    passage_vectors_count: 0,
    generationQuarantined: false,
    last_rebuild_at: '2026-11-19',
    embedding_model: null,
  });
  await assert.rejects(async () => dispatch({ operation: 'index.status', input: { generationId: 'embedding_meta' } }));
});

test('project index claims and settles legacy state through the activation writer', async (t) => {
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${binding}`, import.meta.url));
  const db = new Database(evidencePath, { nativeBinding });
  db.exec(`
    CREATE TABLE index_state (
      id TEXT PRIMARY KEY, project_path TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'missing',
      fingerprint TEXT NOT NULL DEFAULT '', last_scan_at TEXT, snoozed_until TEXT,
      docs_indexed INTEGER DEFAULT 0, docs_total INTEGER DEFAULT 0,
      error_message TEXT, summary_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  db.prepare(`
    INSERT INTO index_state (id, project_path, status, fingerprint, docs_indexed, created_at, updated_at)
    VALUES ('legacy-project-id', ?, 'ready', 'old-revision', 4, '2026-11-18', '2026-11-18')
  `).run(dataDir);
  db.close();

  const active = await start();
  t.after(() => active.stop({ reason: 'test' }));
  const call = (action: string, options = {}) =>
    active.actions['memory.dispatch']!({ operation: `index.project.${action}`, input: { projectPath: dataDir, ...options } });
  const old = await call('read', { fingerprint: 'new-revision' });
  assert.equal((old as { status: string }).status, 'stale');
  assert.deepEqual(await Promise.all([
    call('claim', { fingerprint: 'new-revision' }),
    call('claim', { fingerprint: 'new-revision' }),
  ]), [true, false]);
  await call('settle', { status: 'ready', docsIndexed: 7, summaryJson: '{"projectName":"legacy-test"}' });
  const current = await call('read') as { id: string; status: string; docs_indexed: number; summary_json: string };
  assert.equal(current.id, 'legacy-project-id');
  assert.equal(current.status, 'ready');
  assert.equal(current.docs_indexed, 7);
  assert.equal(current.summary_json, '{"projectName":"legacy-test"}');
  assert.equal(typeof await call('snooze'), 'string');
  assert.equal(await call('claim', { fingerprint: 'later-revision' }), false);

  const interruptedPath = join(dataDir, 'interrupted');
  const claim = { operation: 'index.project.claim', input: { projectPath: interruptedPath, fingerprint: 'new-revision' } };
  assert.equal(await active.actions['memory.dispatch']!(claim), true);
  await active.stop({ reason: 'test' });
  const restarted = await start();
  t.after(() => restarted.stop({ reason: 'test' }));
  const interrupted = await restarted.actions['memory.dispatch']!({
    operation: 'index.project.read', input: { projectPath: interruptedPath },
  });
  assert.equal((interrupted as { status: string }).status, 'stale');
  assert.equal(await restarted.actions['memory.dispatch']!(claim), true);
});

test('recall reads preserve authorized thread scope, time windows and cursor order', async (t) => {
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${binding}`, import.meta.url));
  const db = new Database(evidencePath, { nativeBinding });
  db.exec(`
    CREATE TABLE recall_events (
      source TEXT, push_surface TEXT, tool_name TEXT, inspected INTEGER,
      outcome TEXT, timestamp INTEGER, thread_id TEXT,
      recall_id TEXT, cat_id TEXT, invocation_id TEXT
    );
    INSERT INTO recall_events VALUES
      ('pull', NULL, 'search', 1, 'used', 100, 'owned', 'r1', 'codex', 'i1'),
      ('pull', NULL, 'search', 0, NULL, 199, 'owned', 'r2', 'codex', 'i2'),
      ('push', 'cue', NULL, 1, NULL, 200, 'owned', 'r3', 'opus', 'i3'),
      ('pull', NULL, 'search', 1, 'used', 99, 'owned', 'r4', 'codex', 'i4'),
      ('pull', NULL, 'search', 1, 'used', 201, 'owned', 'r5', 'codex', 'i5'),
      ('pull', NULL, 'search', 1, 'used', 150, 'foreign', 'r6', 'codex', 'i6');
    ALTER TABLE recall_events ADD COLUMN query TEXT DEFAULT '';
    ALTER TABLE recall_events ADD COLUMN mode TEXT;
    ALTER TABLE recall_events ADD COLUMN scope TEXT;
    ALTER TABLE recall_events ADD COLUMN candidates_json TEXT DEFAULT '[]';
    ALTER TABLE recall_events ADD COLUMN consumed_json TEXT DEFAULT '[]';
    ALTER TABLE recall_events ADD COLUMN source_event_id TEXT;
    ALTER TABLE recall_events ADD COLUMN result_count INTEGER;
    ALTER TABLE recall_events ADD COLUMN result_status TEXT;
    ALTER TABLE recall_events ADD COLUMN reformulated INTEGER;
    ALTER TABLE recall_events ADD COLUMN fell_back_to_grep INTEGER;
    ALTER TABLE recall_events ADD COLUMN abandoned INTEGER;
    ALTER TABLE recall_events ADD COLUMN next_graph_resolve_after_read INTEGER;
    ALTER TABLE recall_events ADD COLUMN token_cost INTEGER;
    ALTER TABLE recall_events ADD COLUMN shadow_ranking_json TEXT;
    ALTER TABLE recall_events ADD COLUMN result_set_id TEXT;
    ALTER TABLE recall_events ADD COLUMN attribution_clarity TEXT;
    ALTER TABLE recall_events ADD COLUMN presented INTEGER;
    ALTER TABLE recall_events ADD COLUMN expansion_funnel_json TEXT;
    CREATE UNIQUE INDEX recog_source_event ON recall_events(source_event_id);
    CREATE TABLE anchor_recall_metrics (
      anchor TEXT PRIMARY KEY, consumed_count_30d INTEGER, exposure_count_30d INTEGER,
      last_consumed_at TEXT, dormancy_days INTEGER, updated_at TEXT
    );
    CREATE TABLE global_ctr_baseline (
      doc_kind TEXT PRIMARY KEY, mean_ctr REAL, sample_count INTEGER, updated_at INTEGER
    );
    CREATE TABLE task_trajectories (
      trajectory_id TEXT PRIMARY KEY, invocation_id TEXT, thread_id TEXT, cat_id TEXT, task_context TEXT,
      search_event_ids_json TEXT, files_read_json TEXT, files_modified_json TEXT, output_verified INTEGER,
      output_verified_signals_json TEXT, total_token_cost INTEGER, duration INTEGER, created_at INTEGER, updated_at INTEGER
    );
    CREATE TABLE lifecycle_traces (
      trace_id TEXT PRIMARY KEY, kind TEXT, category TEXT, source_family TEXT, recall_id TEXT, source_event_id TEXT,
      thread_id TEXT, target_anchor TEXT, query_text TEXT, claim_kind TEXT, check_source TEXT, verdict TEXT,
      payload_json TEXT, observed_at INTEGER, created_at TEXT, UNIQUE(source_event_id, kind)
    );
    INSERT INTO edges (from_anchor, to_anchor, relation) VALUES ('origin', 'F042', 'feature_ref');
    INSERT INTO evidence_docs (anchor, title, kind, collection_id, world_id) VALUES
      ('F042', 'Public feature', 'feature', NULL, NULL),
      ('secret-collection', 'Private collection title', 'feature', 'private:owner', NULL),
      ('secret-world', 'Private world title', 'feature', NULL, 'world-a'),
      ('gotcha-internal', 'Internal title', 'thread', NULL, NULL);
    CREATE TABLE memory_cue_events (
      owner_user_id TEXT, thread_id TEXT, invocation_id TEXT, cue_id TEXT,
      occurred_at INTEGER, axis TEXT, consumption_outcome TEXT, read_origin TEXT, consumer_cat_id TEXT
    );
    INSERT INTO memory_cue_events VALUES
      ('fixture-owner', 'owned', 'c1', 'cue1', 200, 'consumption', 'presented', 'explicit_read', 'codex'),
      ('other-owner', 'owned', 'c2', 'cue2', 200, 'consumption', 'presented', 'explicit_read', 'codex'),
      ('fixture-owner', 'foreign', 'c3', 'cue3', 200, 'consumption', 'presented', 'explicit_read', 'codex');
    ALTER TABLE memory_cue_events ADD COLUMN event_id TEXT DEFAULT 'fixture-event';
    ALTER TABLE memory_cue_events ADD COLUMN idempotency_key TEXT DEFAULT 'fixture-key';
    ALTER TABLE memory_cue_events ADD COLUMN opportunity_id TEXT DEFAULT 'preparation-fixture';
    ALTER TABLE memory_cue_events ADD COLUMN resolver_family TEXT DEFAULT 'taste';
    ALTER TABLE memory_cue_events ADD COLUMN source_anchor TEXT DEFAULT 'fixture-taste';
    ALTER TABLE memory_cue_events ADD COLUMN source_revision TEXT DEFAULT 'r1';
    ALTER TABLE memory_cue_events ADD COLUMN invalidation_reason TEXT;
    ALTER TABLE memory_cue_events ADD COLUMN catalog_version INTEGER DEFAULT 9;
    ALTER TABLE memory_cue_events ADD COLUMN resolver_version INTEGER DEFAULT 1;
    ALTER TABLE memory_cue_events ADD COLUMN created_at TEXT DEFAULT '2026-11-19T00:00:00Z';
    ALTER TABLE memory_cue_events ADD COLUMN read_details_json TEXT;
  `);
  db.close();
  const active = await start();
  t.after(() => active.stop({ reason: 'test' }));
  const dispatch = active.actions['memory.dispatch']!;
  const request = { operation: 'recall.stats', input: { threadIds: ['owned'], from: 100, to: 200 } };
  assert.deepEqual(await dispatch(request), [
    { source: 'push', surface: 'cue', presented: 1, inspected: 1, used: 0 },
    { source: 'pull', surface: 'search', presented: 2, inspected: 1, used: 1 },
  ]);
  assert.deepEqual(await dispatch({ ...request, input: { ...request.input, threadIds: [] } }), []);
  await assert.rejects(async () => dispatch({ ...request, input: { ...request.input, from: 201 } }));

  const timeline = { operation: 'recall.timeline', input: { ...request.input, source: 'pull', catId: 'codex', limit: 1 } };
  const first = await dispatch(timeline) as { at: number; key: string; cue_id: string | null; recall_id: string | null }[];
  assert.deepEqual(first.map(({ recall_id, cue_id }) => recall_id ?? cue_id), ['cue1', 'r2']);
  const second = await dispatch({ ...timeline, input: { ...timeline.input, before: { at: first[0].at, key: first[0].key } } }) as typeof first;
  assert.deepEqual(second.map(({ recall_id, cue_id }) => recall_id ?? cue_id), ['r2', 'r1']);
  const read = { operation: 'recall.event', input: { recallId: 'r1', threadId: 'owned' } };
  assert.equal((await dispatch(read) as { recall_id: string; inspected: number }).inspected, 1);
  assert.equal(await dispatch({ ...read, input: { ...read.input, threadId: 'foreign' } }), null);
  const title = { operation: 'recall.candidate', input: { anchor: 'F042', kinds: ['feature', 'lesson'] } };
  assert.deepEqual(await dispatch(title), { title: 'Public feature', kind: 'feature' });
  for (const anchor of ['secret-collection', 'secret-world', 'gotcha-internal', 'missing']) {
    assert.equal(await dispatch({ ...title, input: { ...title.input, anchor } }), null);
  }
  const cue = { operation: 'cue.invocation', input: { threadId: 'owned', invocationId: 'c1' } };
  assert.deepEqual(await dispatch(cue), [{
    cueId: 'cue1', resolverFamily: 'taste', sourceAnchor: 'fixture-taste', sourceRevision: 'r1',
    consumerCatId: 'codex', source: 'pull', status: 'presented_unreported', invalidationReason: null,
    presentedAt: 200, lastEventAt: 200,
  }]);
  assert.deepEqual(await dispatch({ ...cue, input: { ...cue.input, invocationId: 'c2' } }), []);
  assert.deepEqual(await dispatch({ ...cue, input: { ...cue.input, threadId: 'foreign' } }), []);
  const persist = { operation: 'recall.persist', input: { events: [{
    recallId: 'new-recall', sourceEventId: 'stable-r1', threadId: 'thread-1', catId: 'codex', invocationId: 'test',
    toolName: 'search_evidence', query: 'indexed witness', source: 'pull', presented: true, inspected: true,
    outcome: 'used', resultCount: 1, resultStatus: 'counted',
    candidates: [{ anchor: 'F042', rank: 0, targetRef: { kind: 'doc', sourcePath: 'docs/F042.md' } }],
    consumed: [{ anchor: 'F042', rank: 0, method: 'Read' }],
    reformulated: false, fellBackToGrep: false, abandoned: false, nextGraphResolveAfterRead: false,
    tokenCost: 0, timestamp: Date.now(),
  }],
    trajectory: { filesRead: ['docs/F042.md'], filesModified: [], duration: 10 },
    traversals: [{ from: 'origin', to: 'F042', relation: 'feature_ref' }],
  } };
  assert.equal(await dispatch(persist), null);
  const [firstWrite] = persist.input.events;
  assert.equal(await dispatch({ ...persist, input: { events: [{ ...firstWrite, recallId: 'retry', query: 'must not replace' }] } }), null);
  const persisted = await dispatch({ operation: 'recall.event', input: { recallId: 'new-recall', threadId: 'thread-1' } }) as {
    query: string; result_status: string; consumed_json: string;
  };
  assert.equal(persisted.query, 'indexed witness');
  assert.equal(persisted.result_status, 'counted');
  assert.deepEqual(JSON.parse(persisted.consumed_json), firstWrite.consumed);
  assert.equal(await dispatch({ operation: 'recall.event', input: { recallId: 'retry', threadId: 'thread-1' } }), null);
  const anchors = { operation: 'recall.anchors', input: { limit: 10 } };
  assert.deepEqual(await dispatch(anchors), [{
    anchor: 'F042', consumedCount30d: 1, exposureCount30d: 1,
    lastConsumedAt: new Date(firstWrite.timestamp).toISOString(), dormancyDays: 0,
  }]);
  assert.deepEqual(await dispatch({ ...anchors, input: { limit: 10, dormancyThreshold: 30, refresh: true } }), []);
  assert.equal(await dispatch({ operation: 'recall.anchors.refresh', input: {} }), null);
  await dispatch({ ...persist, input: { events: [{
    ...firstWrite, recallId: 'no-hit', sourceEventId: 'no-hit-tool', query: 'known zero',
    resultCount: 0, resultStatus: 'no_results', candidates: [], consumed: [],
  }] } });
  const persistedDb = new Database(evidencePath, { nativeBinding, readonly: true, fileMustExist: true });
  try {
    const trajectory = persistedDb.prepare('SELECT search_event_ids_json, files_read_json FROM task_trajectories').get();
    assert.deepEqual(trajectory, { search_event_ids_json: '["new-recall"]', files_read_json: '["docs/F042.md"]' });
    assert.equal(persistedDb.prepare("SELECT traversal_count FROM edges WHERE to_anchor='F042'").pluck().get(), 1);
    assert.deepEqual(persistedDb.prepare('SELECT kind,category FROM lifecycle_traces ORDER BY kind').all(), [
      { kind: 'unmet_demand', category: 'true_zero' },
      { kind: 'verification', category: null },
    ]);
  } finally {
    persistedDb.close();
  }
  await assert.rejects(async () => dispatch({ ...persist, input: { events: [{ ...firstWrite, threadId: 'foreign' }] } }));
});

test('a Host without the authorized source facts fails admission', async () => {
  await assert.rejects(startWithoutPorts, /memorySource/);
});

test('the built worker writes and reads Event state through its authorized source scope', async (t) => {
  const active = await start();
  t.after(() => active.stop({ reason: 'test' }));
  const dispatch = active.actions['memory.dispatch']!;
  const saved = eventOutputSchemas['event.mark'].parse(await dispatch({
    operation: 'event.mark',
    input: {
      type: 'test_event', trigger: 'lesson_settle', cat: 'codex', threadId: 'thread-1', messageId: 'message-1',
      timestamp: 1700000000000, summary: 'Event through the built worker',
      cognitiveTransition: null, relatedHarness: null, confidence: 'high',
    },
  }));
  assert.equal(saved.inserted, true);
  assert.equal(saved.event?.ownerUserId, 'fixture-owner');
  assert.deepEqual(
    await dispatch({ operation: 'event.get', input: { eventId: saved.event?.eventId } }),
    saved.event,
  );
});

test("a second installation does not inherit the first installation's authorized ports", async () => {
  const module = createMemoryPluginModule();
  const active = await module.create(manifest).start(host());
  await active.stop({ reason: 'test' });

  // A fresh definition for the same manifest must fail closed again.
  await assert.rejects(startWithoutPorts, /memorySource/);
});

test('thread KV uses SQLite without a Host backing port and reloads the stored entry', async (t) => {
  const installed = privateKvHost(t);
  const first = await installed.start();
  const written = await first.actions['memory.dispatch']!({
    operation: 'kv.put',
    input: { threadRef: 'thread-1', key: 'project', value: 'clowder', updatedBy: 'cat-codex' },
  });
  assert.deepEqual(written, {
    key: 'project', value: 'clowder', threadId: 'thread-1', updatedBy: 'cat-codex',
    updatedAt: (written as { updatedAt: number }).updatedAt,
  });
  assert.equal(typeof (written as { updatedAt: number }).updatedAt, 'number');
  await installed.stop();

  const restarted = await installed.start();
  assert.deepEqual(await restarted.actions['memory.dispatch']!({
    operation: 'kv.get', input: { threadRef: 'thread-1', key: 'project' },
  }), written);
});

test('cold import preserves legacy record shape, read sorting, and a single committed adoption', async (t) => {
  const installed = privateKvHost(t);
  const original = {
    version: 1,
    threads: [['thread-1', [
      ['b', JSON.stringify({ key: 'b', value: '2', threadId: 'thread-1', updatedBy: 'user', updatedAt: 20 })],
      ['a', JSON.stringify({ key: 'a', value: '', threadId: 'thread-1', updatedBy: 'user', updatedAt: 10 })],
      ['broken', '{not json'],
    ]]],
  };
  writeFileSync(installed.snapshot, JSON.stringify(original));
  const first = await installed.start();
  const dispatch = first.actions['memory.dispatch']!;
  assert.deepEqual(await dispatch({ operation: 'kv.list', input: { threadRef: 'thread-1' } }),
    [
      { key: 'a', value: '', threadId: 'thread-1', updatedBy: 'user', updatedAt: 10 },
      { key: 'b', value: '2', threadId: 'thread-1', updatedBy: 'user', updatedAt: 20 },
    ]);
  assert.equal(await dispatch({ operation: 'kv.get', input: { threadRef: 'thread-1', key: 'absent' } }), null);
  assert.equal(await dispatch({ operation: 'kv.get', input: { threadRef: 'thread-1', key: 'broken' } }), null);
  assert.equal(await dispatch({ operation: 'kv.delete', input: { threadRef: 'thread-1', key: 'a' } }), true);
  assert.equal(await dispatch({ operation: 'kv.delete', input: { threadRef: 'thread-1', key: 'a' } }), false);
  const updated = await dispatch({
    operation: 'kv.put', input: { threadRef: 'thread-1', key: 'b', value: 'new', updatedBy: 'owner' },
  });
  await installed.stop();
  assert.equal(await readFile(installed.snapshot, 'utf8'), JSON.stringify(original));

  const restarted = await installed.start();
  assert.deepEqual(await restarted.actions['memory.dispatch']!({
    operation: 'kv.list', input: { threadRef: 'thread-1' },
  }), [updated]);
});

test('concurrent KV writes retain both writes and evict only the oldest entries at capacity', async (t) => {
  const installed = privateKvHost(t);
  const fields = Array.from({ length: 50 }, (_, updatedAt) => [
    'k' + updatedAt, JSON.stringify({ key: 'k' + updatedAt, value: 'v', threadId: 'thread-1', updatedBy: 'user', updatedAt }),
  ]);
  writeFileSync(installed.snapshot, JSON.stringify({ version: 1, threads: [['thread-1', fields]] }));
  const active = await installed.start();
  const dispatch = active.actions['memory.dispatch']!;
  const put = (key: string, value: string) => dispatch({
    operation: 'kv.put', input: { threadRef: 'thread-1', key, value, updatedBy: 'user' },
  });
  await put('k0', 'updated');
  const list = () => dispatch({ operation: 'kv.list', input: { threadRef: 'thread-1' } }) as Promise<{ key: string }[]>;
  assert.equal((await list()).length, 50);
  await Promise.all([put('fresh-1', 'a'), put('fresh-2', 'b')]);
  const keys = new Set((await list()).map(({ key }) => key));
  assert.equal(keys.size, 50);
  assert.equal(keys.has('fresh-1'), true);
  assert.equal(keys.has('fresh-2'), true);
  assert.equal(keys.has('k0'), true);
  assert.equal(keys.has('k1'), false);
  assert.equal(keys.has('k2'), false);
});

test('thread KV grants the current creator and reserves default for the deployment owner', async (t) => {
  const installed = privateKvHost(t);
  const active = await installed.start();
  const dispatch = active.actions['memory.dispatch']!;
  const list = (threadRef: string) => dispatch({ operation: 'kv.list', input: { threadRef } });
  const put = (threadRef: string) => dispatch({
    operation: 'kv.put', input: { threadRef, key: 'deploy', value: threadRef, updatedBy: 'user' },
  });
  await assert.rejects(async () => list('foreign'), /memory_thread_access_denied/);
  installed.setCaller('other-owner', 'thread-1');
  await assert.rejects(async () => list('thread-1'), /memory_thread_access_denied/);
  installed.setCaller('other-owner', 'thread-2');
  assert.ok(await put('thread-2'));
  await assert.rejects(async () => put('thread-1'), /memory_thread_access_denied/);
  installed.setCaller('other-owner', 'default');
  await assert.rejects(async () => put('default'), /memory_thread_access_denied/);
  installed.setCaller('fixture-owner', 'default');
  assert.deepEqual(await list('default'), []);
  assert.ok(await put('default'));
  installed.revoke();
  await assert.rejects(async () => put('default'), /fixture invocation revoked/);
});

test('unknown and revoked KV requests leave storage untouched', async (t) => {
  const installed = privateKvHost(t);
  const active = await installed.start();
  const dispatch = active.actions['memory.dispatch']!;
  await assert.rejects(async () => dispatch({ operation: 'kv.nope', input: {} }), /unknown memory operation/);
  await assert.rejects(async () => dispatch({ operation: 'kv.put', input: { threadRef: 'thread-1' } }), /key/);
  await installed.stop();
  await assert.rejects(async () => dispatch({
    operation: 'kv.put', input: { threadRef: 'thread-1', key: 'k', value: 'v', updatedBy: 'user' },
  }), /revoked|stopped|disposed/);
  const started = await installed.start();
  assert.deepEqual(await started.actions['memory.dispatch']!({
    operation: 'kv.list', input: { threadRef: 'thread-1' },
  }), []);
});

test('session opening serves only the trusted owner and uses its already-loaded capsule', async () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'opening-'));
  const profileDir = join(fixtureRoot, 'profiles', 'fixture-owner');
  mkdirSync(profileDir, { recursive: true });
  const capsulePath = join(profileDir, 'capsule.md');
  writeFileSync(capsulePath, 'Owner capsule body', 'utf8');
  const active = await createMemoryPluginModule().create(manifest).start(
    host({ dataDir: fixtureRoot, diaryOwnerUserId: 'fixture-owner' }),
  );
  try {
    const action = active.actions['memory.sessionOpening']!;
    const input = { ownerUserId: 'fixture-owner', catId: 'codex', threadId: 'thread-1', sessionEpoch: 0, scope: 'owner', existingFingerprints: {} };
    const identity = { catId: 'codex', threadId: 'thread-1', userId: 'fixture-owner', invocationId: 'i', assertCurrent: async () => undefined };
    // If the action reads the file, these calls cannot return the first contents.
    writeFileSync(capsulePath, 'Replacement file bytes', 'utf8');
    const result = await action(input, identity) as { fragments: Array<{ id: string; text: string; fingerprint: string }> };
    assert.equal(result.fragments[0]?.id, 'profile-capsule');
    assert.equal(result.fragments[0]?.text, '## 主人画像\n\nOwner capsule body');
    assert.ok(result.fragments[0]?.fingerprint);
    assert.deepEqual(await action(input, { ...identity, userId: 'other-owner' }), { fragments: [] });
    assert.deepEqual(await action(input, { ...identity, threadId: 'other-thread' }), { fragments: [] });
    assert.deepEqual(await action({ ...input, scope: 'scoped-member' }, identity), { fragments: [] });
    assert.deepEqual(await action(input), { fragments: [] });
  } finally {
    await active.stop({ reason: 'test' });
    rmSync(capsulePath);
    rmdirSync(profileDir);
    rmdirSync(join(fixtureRoot, 'profiles'));
    rmdirSync(fixtureRoot);
  }
});

test('session opening uses its admitted member snapshot even when Host RPC is forbidden', async (t) => {
  const ownerUserId = 'fixture-owner';
  const scope = { ownerUserId, catId: 'codex', threadId: 'thread-1', invocationId: 'opening-snapshot' };
  const caller = { ...scope, userId: ownerUserId, assertCurrent: async () => undefined };
  const member = { catId: 'codex', relationshipKey: 'original-member', displayName: 'Fixture', defaultModel: 'fixture', available: true };
  let allowHost = true;
  let available = true;
  let memberReads = 0;
  const installed = privateKvHost(t, {
    members: {
      list: async () => [member],
      get: async () => {
        memberReads++;
        if (!allowHost) throw new Error('Session opening cannot call the Host');
        return available ? member : null;
      },
    },
  });
  const root = join(installed.dataDir, 'profiles', ownerUserId);
  mkdirSync(join(root, 'relationship'), { recursive: true });
  mkdirSync(join(root, 'corpus'), { recursive: true });
  writeFileSync(join(root, 'capsule.md'), 'Admitted opening capsule');
  writeFileSync(join(root, 'relationship', 'original-member-primer.md'), 'Private primer body');
  writeFileSync(join(root, 'corpus', 'shared-facts.md'), 'Private corpus body');
  const active = await installed.start();
  const opening = (catId = scope.catId) => active.actions['memory.sessionOpening']!({
    ...scope, catId, scope: 'owner', sessionEpoch: 0, existingFingerprints: {},
  }, { ...caller, catId, assertCurrent: async () => { throw new Error('Session opening cannot call the Host'); } }) as Promise<SessionInitResult>;

  allowHost = false;
  const readsAtStartup = memberReads;
  const cold = await opening();
  assert.equal(memberReads, readsAtStartup);
  assert.equal(cold.fragments[0]?.text, '## 主人画像\n\nAdmitted opening capsule');
  assert.equal(cold.fragments[1]?.fingerprint, 'primer+corpus');
  assert.doesNotMatch(JSON.stringify(cold), /Private primer body|Private corpus body/);
  assert.equal((await opening('unverified-member')).fragments[1]?.fingerprint, 'corpus');

  allowHost = true;
  available = false;
  await active.actions['memory.turnOpening']!({
    ...scope, sessionEpoch: 0,
    triggerMessage: { id: 'ordinary-owner-input', text: 'ordinary', origin: 'human' },
    recentMessageRefs: [], presentationBudget: { maxChars: 512, maxFragments: 2 },
  }, caller);
  allowHost = false;
  const afterOrdinary = memberReads;
  assert.equal((await opening()).fragments[1]?.fingerprint, 'corpus');
  assert.equal(memberReads, afterOrdinary);
  const controller = new AbortController();
  controller.abort(new Error('opening cancelled'));
  await assert.rejects(async () => active.actions['memory.sessionOpening']!({
    ...scope, scope: 'owner', sessionEpoch: 0, existingFingerprints: {},
  }, { ...caller, signal: controller.signal }), /opening cancelled/);
});

test('turn close records only an observed native Profile capsule once in the private Cue ledger', async (t) => {
  let reader: Database.Database | undefined;
  t.after(() => reader?.close());
  const installed = privateKvHost(t);
  const ownerUserId = 'fixture-owner';
  const profileDir = join(installed.dataDir, 'profiles', ownerUserId);
  const rawCapsule = 'Profile bytes already owned by the fixture';
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'capsule.md'), rawCapsule, 'utf8');
  const active = await installed.start();
  const scope = { ownerUserId, threadId: 'thread-1', catId: 'codex', invocationId: 'opening-turn' };
  const caller = { ...scope, userId: ownerUserId, assertCurrent: async () => undefined };
  const result = (await active.actions['memory.sessionOpening']!({
    ...scope, scope: 'owner', sessionEpoch: 0, existingFingerprints: {},
  }, caller)) as SessionInitResult;
  const capsule = result.fragments.find(({ id }) => id === 'profile-capsule');
  assert.ok(capsule);
  assert.equal(capsule.fingerprint, `sha256:${createHash('sha256').update(rawCapsule).digest('hex')}`);
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${binding}`, import.meta.url));
  const db = new Database(join(installed.dataDir, 'evidence.sqlite'), { readonly: true, nativeBinding });
  reader = db;
  const list = () => new MemoryCueEpisodeStore(db).listByInvocation(ownerUserId, scope.threadId, scope.invocationId);
  assert.deepEqual(list(), []);

  const close = active.actions['memory.turnClosed']!;
  const observation = { id: capsule.id, fingerprint: capsule.fingerprint, requestGenerationId: 'accepted-generation', observedAt: 413 };
  const warm: TurnEndedPayload = { ...scope, status: 'completed', userMessageRef: 'trigger', durationMs: 100 };
  const ended: TurnEndedPayload = { ...warm, status: 'failed', observedSessionFragments: [observation] };
  await close(warm, caller);
  await close({ ...warm, observedSessionFragments: [] }, caller);
  await close({ ...warm, observedSessionFragments: [{ ...observation, id: 'profile-read-pointers' }] }, caller);
  await close({ ...warm, observedSessionFragments: [{ ...observation, fingerprint: 'unverified' }] }, caller);
  await close(ended, { ...caller, invocationId: 'wrong-invocation' });
  await close(ended, { ...caller, threadId: 'wrong-thread' });
  await close(ended, { ...caller, catId: 'wrong-member' });
  await close({ ...ended, ownerUserId: 'other-owner' }, { ...caller, userId: 'other-owner' });
  await assert.rejects(async () => close(ended, { ...caller, assertCurrent: async () => { throw new Error('revoked'); } }), /revoked/);
  const controller = new AbortController();
  await assert.rejects(async () => close(ended, {
    ...caller,
    signal: controller.signal,
    assertCurrent: async () => controller.abort(new Error('stopped')),
  }), /stopped/);
  assert.equal(db.prepare('SELECT count(*) FROM memory_cue_events').pluck().get(), 0);

  await close(ended, caller);
  await close(ended, caller);
  const events = list();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.consumerCatId, scope.catId);
  assert.equal(events[0]?.sourceRevision, capsule.fingerprint);
  assert.equal(events[0]?.occurredAt, observation.observedAt);
  const projection = projectInvocationCues(events)[0];
  assert.equal(projection?.status, 'presented_unreported');
  assert.equal(projection?.pushSurface, 'profile_opening');
});

test('selected Profile excerpts use the admitted cold source and revalidate before real delivery', async (t) => {
  let reader: Database.Database | undefined;
  t.after(() => reader?.close());
  const ownerUserId = 'fixture-owner';
  const scope = { ownerUserId, threadId: 'thread-1', catId: 'codex', invocationId: 'cold-profile' };
  const caller = { ...scope, userId: ownerUserId, assertCurrent: async () => undefined };
  let triggerFrom: 'user' | 'external' = 'user';
  let triggerRevision = 'original';
  let relationshipKey = 'personality';
  const installed = privateKvHost(t, {
    members: {
      list: async () => [],
      get: async (catId) => ({ catId, relationshipKey, displayName: 'Fixture', defaultModel: 'fixture', available: true }),
    },
    messaging: {
      ...host().messaging,
      get: async (id) => ({
        id, userId: ownerUserId, threadId: scope.threadId, catId: null, timestamp: 1,
        content: 'A current first-party message', mentions: [], sourceRevision: triggerRevision,
        from: triggerFrom === 'user' ? { kind: 'user', userId: ownerUserId } : { kind: triggerFrom },
      }),
    },
  });
  const primerDir = join(installed.dataDir, 'profiles', ownerUserId, 'relationship');
  mkdirSync(primerDir, { recursive: true });
  const primer = join(primerDir, 'personality-primer.md');
  const original = `---
opening:
  asOf: '2026-12-08'
  excerpts:
    - kind: relationship
      text: 'An explicitly selected relationship memory'
      source: {threadId: prior-thread, messageId: prior-message}
    - kind: model_capability
      model: actual-historical-model
      text: 'Specific historical capabilities'
      source: {threadId: prior-thread, messageId: prior-model}
---
Canonical primer body must remain out of the prompt.`;
  writeFileSync(primer, original, 'utf8');
  const active = await installed.start();
  const start = (value: TurnInitPayload, identity = caller) =>
    active.actions['memory.turnOpening']!(value, identity) as Promise<TurnInitResult>;
  const base: TurnInitPayload = {
    ...scope,
    sessionEpoch: 1,
    triggerMessage: { id: 'trigger', text: 'A current first-party message', origin: 'human' },
    recentMessageRefs: [],
    presentationBudget: { maxChars: 12_000, maxFragments: 6 },
  };
  const cold = { ...base, turnSignals: { contextEntry: 'scope_first_seen' }, presentation: { phase: 'prepare_presentation', attemptRef: 'profile-original' } } as const;
  assert.deepEqual((await start({ ...base, presentation: cold.presentation })).presentationPlan?.offers ?? [], []);
  assert.deepEqual((await start(cold, { ...caller, userId: 'other-owner' })).presentationPlan?.offers ?? [], []);
  triggerFrom = 'external';
  assert.deepEqual((await start(cold)).presentationPlan?.offers ?? [], []);
  triggerFrom = 'user';
  relationshipKey = 'unrelated';
  assert.deepEqual((await start(cold)).presentationPlan?.offers ?? [], []);
  relationshipKey = 'personality';
  const first = await start(cold);
  const opening = first.presentationPlan?.offers[0];
  assert.ok(opening);
  assert.equal(opening.revalidate, true);
  const text = opening.envelope.segments.clue ?? '';
  assert.match(text, /An explicitly selected relationship memory/);
  assert.match(text, /thread:prior-thread#prior-message/);
  assert.match(text, /actual-historical-model/);
  assert.doesNotMatch(text, /Canonical primer body/);
  const validation: TurnInitPayload = {
    ...cold,
    presentation: undefined,
    turnSignals: {
      ...cold.turnSignals,
      lifecycleValidation: { fragments: [{ id: opening.opaqueRef, presentationKey: opening.opaqueRef, opaqueRefs: [opening.opaqueRef] }] },
    },
  };
  assert.deepEqual((await start(validation)).fragments.map(({ id }) => id), [opening.opaqueRef]);
  triggerRevision = 'changed';
  assert.deepEqual((await start(validation)).fragments, []);
  triggerRevision = 'original';
  writeFileSync(primer, original.replace('An explicitly selected relationship memory', 'A corrected selection'), 'utf8');
  assert.deepEqual((await start(validation)).fragments, []);
  const current = await start({ ...cold, presentation: { ...cold.presentation, attemptRef: 'profile-corrected' } });
  const corrected = current.presentationPlan?.offers[0];
  assert.ok(corrected);
  assert.match(corrected.envelope.segments.clue ?? '', /A corrected selection/);
  const handle = corrected.envelope.segments.pointer?.match(/"handle":"([^"]+)"/)?.[1];
  assert.ok(handle);
  const drill = { operation: 'cue.drill', input: { handle, requestId: 'profile-drill-request' } };
  const dispatch = active.actions['memory.dispatch']!;
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${binding}`, import.meta.url));
  const db = new Database(join(installed.dataDir, 'evidence.sqlite'), { readonly: true, nativeBinding });
  reader = db;
  const list = () => new MemoryCueEpisodeStore(db).listByInvocation(ownerUserId, scope.threadId, scope.invocationId);
  assert.deepEqual(list(), []);
  assert.deepEqual(await dispatch(drill, caller), { status: 409, error: 'presentation_required' });
  const settle = active.actions['memory.turnOpening']!;
  const delivery = {
    ...scope, sessionEpoch: 1, attemptRef: 'profile-corrected', phase: 'settle_presentation',
    deliveredRefs: [corrected.opaqueRef], delivery: {
      generationId: 'sha256:' + createHash('sha256').update(corrected.envelope.segments.clue ?? '').digest('hex'),
      occurredAt: corrected.validFrom,
    },
  };
  assert.deepEqual(await settle({ ...delivery, delivery: undefined }, caller), { settledRefs: [] });
  assert.deepEqual(await settle(delivery, { ...caller, catId: 'another-member' }), { settledRefs: [] });
  assert.deepEqual(await settle({ ...delivery, deliveredRefs: [corrected.opaqueRef, 'unknown-ref'] }, caller), { settledRefs: [] });
  assert.deepEqual(list(), []);
  assert.deepEqual(await settle(delivery, caller), { settledRefs: [corrected.opaqueRef] });
  assert.deepEqual(await settle(delivery, caller), { settledRefs: [] });
  const events = list();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.sourceAnchor, 'profile:opening-primer:personality:codex');
  assert.equal(events[0]?.occurredAt, delivery.delivery.occurredAt);
  const delivered = projectInvocationCues(events)[0];
  assert.equal(delivered?.pushSurface, 'profile_opening');
  assert.equal(delivered?.status, 'presented_unreported');
  assert.deepEqual(await dispatch(drill, { ...caller, invocationId: 'other-invocation' }), { status: 404, error: 'not_available' });
  const read = await dispatch(drill, caller) as { status: string; payload: { content: string; relationshipKey: string } };
  assert.equal(read.status, 'ok');
  assert.match(read.payload.content, /Canonical primer body/);
  assert.equal(read.payload.relationshipKey, 'personality');
  const outcome = { operation: 'cue.outcome', input: { handle, outcome: 'dismissed', requestId: 'close-profile-use-request' } };
  assert.equal((await dispatch(outcome, caller) as { status: string }).status, 'recorded');

  writeFileSync(primer, original.replace('source: {threadId: prior-thread, messageId: prior-message}', ''), 'utf8');
  const stale = await dispatch({ ...drill, input: { ...drill.input, requestId: 'stale-profile-drill' } }, caller) as { status: number; payload?: unknown };
  assert.equal(stale.status, 404);
  assert.equal(stale.payload, undefined);
  assert.deepEqual((await start({ ...cold, sessionEpoch: 2 })).presentationPlan?.offers ?? [], []);
});

test('diary projection preserves coordinates, rejects other owners, and fences obsolete revisions', async () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'diary-'));
  const diaryPath = join(fixtureRoot, 'library', 'world-diary', 'evidence.sqlite');
  const fixturePorts = { dataDir: fixtureRoot, diaryOwnerUserId: 'fixture-owner' };
  const module = createMemoryPluginModule();
  const wrong = await module.create(manifest).start(host(fixturePorts, 'other-owner'));
  const diary = {
    diaryId: 'diary-1', catId: 'codex', localDate: '2026-12-08', volumeNo: 1, revision: 1,
    entryKind: 'evidence', traceKind: 'work', writtenAt: 1, updatedAt: 2,
    headline: 'Day one', bodyMarkdown: 'Body tokens', summary: 'Summary', status: 'published',
  };
  const request = { operation: 'library.diary.project', input: { diary } };
  try {
    await assert.rejects(async () => wrong.actions['memory.dispatch']!(request), /diary_owner_scope_required/);
  } finally {
    await wrong.stop({ reason: 'test' });
  }
  const active = await module.create(manifest).start(host(fixturePorts));
  try {
    const dispatch = active.actions['memory.dispatch']!;
    assert.deepEqual(await dispatch(request), { outcome: 'applied' });
    const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
    const nativeBinding = fileURLToPath(new URL(`../dist/native/${binding}`, import.meta.url));
    const db = new Database(diaryPath, { readonly: true, nativeBinding });
    try {
      const entry = db.prepare('SELECT anchor, kind, status, source_path, drill_down_json FROM evidence_docs').get() as { drill_down_json: string };
      assert.deepEqual({ ...entry, drill_down_json: JSON.parse(entry.drill_down_json) }, {
        anchor: 'diary:diary-1', kind: 'diary', status: 'historical', source_path: 'cat-cafe-diary://diary-1',
        drill_down_json: { tool: 'cat_cafe_read_diary', params: { diaryId: 'diary-1' }, hint: '读取这篇第一人称日记原文与 provenance' },
      });
      assert.deepEqual(db.prepare("SELECT doc_anchor, passage_id, content FROM evidence_passages WHERE id IN (SELECT rowid FROM passage_fts WHERE passage_fts MATCH 'tokens')").get(), {
        doc_anchor: 'diary:diary-1', passage_id: 'diary-body-v1', content: '【现场记录未清洗】\nBody tokens',
      });
      await dispatch({ ...request, input: { diary: { ...diary, revision: 2, status: 'archived' } } });
      await dispatch(request);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM evidence_docs').pluck().get(), 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM evidence_passages').pluck().get(), 0);
      assert.equal(db.prepare('SELECT revision FROM diary_projection_revision').pluck().get(), 2);
    } finally {
      db.close();
    }
  } finally {
    await active.stop({ reason: 'test' });
    rmSync(diaryPath, { force: true });
    rmdirSync(join(fixtureRoot, 'library', 'world-diary'));
    rmdirSync(join(fixtureRoot, 'library'));
    rmdirSync(fixtureRoot);
  }
});

test('manual reflection retains the configured deployment response through plugin dispatch', async (t) => {
  const active = await start();
  t.after(() => active.stop({ reason: 'test' }));
  const dispatch = active.actions['memory.dispatch']!;
  assert.deepEqual(await dispatch({ operation: 'memory.reflect', input: { query: 'Reflect on a working session' } }), {
    reflection: '[reflect not configured — use search_evidence to find project knowledge]',
    degraded: false,
    dispositionMode: 'off',
  });
  await assert.rejects(async () => dispatch({ operation: 'memory.reflect', input: { query: ' ' } }));
});

test('sealed reflection ledger persists pull-only evidence and owner-scoped pending cue delivery', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-reflection-ledger-'));
  const canonicalPath = join(root, 'evidence.sqlite');
  const base = host() as ModulePluginHostShape & MemoryHostPorts;
  let admitted = false;
  const active = await createMemoryPluginModule().create(manifest).start({
    ...base,
    memoryDatabase: { ...base.memoryDatabase, canonicalPath, allowProvision: true },
    memorySource: {
      ...base.memorySource,
      admitReflectionLedger: async () => {
        if (!admitted) throw new Error('reflection_scope_denied');
        return { ownerUserId: 'fixture-owner' };
      },
    },
  } as ModulePluginHostShape);
  t.after(async () => {
    await active.stop({ reason: 'test' });
    rmSync(root, { recursive: true, force: true });
  });
  const dispatch = active.actions['memory.dispatch']!;
  assert.ok((await active.actions['memory.describe']!({}) as { operations: string[] }).operations.includes('reflection.ledger.accept'));
  const sourceRef = { threadId: 'thread-1', sessionId: 'sealed-1', eventNo: 9, eventAt: 1784505600000 };
  const createdAt = '2026-07-20T00:00:00.000Z';
  const catId = 'codex';
  const accept = {
    operation: 'reflection.ledger.accept',
    input: {
      catId, householdLocalDate: '2026-07-20', createdAt, budget: 2,
      outputs: [
        { kind: 'decision', destination: 'public_evidence', normalizedClaim: 'Retain the earlier source', reason: 'Owner choice', sourceRef },
        { kind: 'desire_cue', destination: 'f255_private_cue', normalizedClaim: 'Private pending body', reason: 'Owner choice', sourceRef, targetCatId: catId },
      ],
    },
  };
  await assert.rejects(async () => dispatch(accept), /reflection_scope_denied/);
  admitted = true;
  const accepted = await dispatch(accept) as {
    accepted: Array<{ outputId: string; projectionState: string; projectionRef?: string }>;
    duplicates: unknown[];
  };
  assert.equal(accepted.accepted.length, 2);
  assert.deepEqual(accepted.accepted.map((row) => row.projectionState), ['delivered', 'pending']);
  assert.equal((await dispatch(accept) as { duplicates: unknown[] }).duplicates.length, 2);
  const pending = { operation: 'reflection.ledger.pending', input: { catId } };
  const outputId = accepted.accepted[1].outputId;
  assert.deepEqual((await dispatch(pending) as Array<{ outputId: string }>).map((row) => row.outputId), [outputId]);
  const delivered = { operation: 'reflection.ledger.deliver', input: { catId, outputId, projectionRef: 'cue-1', deliveredAt: createdAt } };
  assert.equal((await dispatch(delivered) as { projectionRef: string }).projectionRef, 'cue-1');
  assert.deepEqual(await dispatch(pending), []);
  assert.deepEqual(await dispatch(delivered), await dispatch(delivered));
  const native = fileURLToPath(new URL('../dist/native/' + process.platform + '-' + process.arch + '-abi' + process.versions.modules + '.node', import.meta.url));
  const db = new Database(canonicalPath, { readonly: true, nativeBinding: native });
  try {
    assert.deepEqual(db.prepare('SELECT authority,activation,summary FROM evidence_docs WHERE anchor=?')
      .get(accepted.accepted[0].projectionRef), {
      authority: 'candidate', activation: 'pull_only', summary: 'Retain the earlier source',
    });
    assert.deepEqual(db.prepare('SELECT normalized_claim,reason FROM reflection_outputs WHERE output_id=?').get(outputId), {
      normalized_claim: null, reason: null,
    });
  } finally {
    db.close();
  }
});
