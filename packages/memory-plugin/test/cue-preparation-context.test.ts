import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { cueDrillResultSchema, cueOutcomeResultSchema, cuePrepareResultSchema } from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { loadMemoryVectorExtension } from '../dist/open-memory-storage.js';
import { EXPLICIT_APPROVED_TASTE_TRIGGERS } from '../src/cue/ExplicitApprovedTasteTriggerCatalog.js';
import { OwnerPreparationSources } from '../src/cue/preparation/OwnerPreparationSources.js';
import { createPublishedPreparationMessageSources } from '../src/cue/preparation/PublishedPreparationMessageSources.js';
import { CanonicalTasteMemoryCueSource } from '../src/cue/sources/TasteMemoryCueSource.js';
import { discoverKnowledge } from '../src/knowledge-discovery.js';
import { createCuePreparationContext } from '../src/operations/cue-preparation-context.js';
import { createCueTools, createPreparedCueTools } from '../src/operations/cue-tools.js';
import { createMatterService } from '../src/operations/matter.js';
import { TasteMemoryLifecycleStore } from '../src/taste/TasteMemoryLifecycleStore.js';

test('neutral Cue preparation proves the live origin, epoch and exact in-flight HTML output', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cue-neutral-context-'));
  const tastePath = join(directory, EXPLICIT_APPROVED_TASTE_TRIGGERS[0].sourcePath);
  mkdirSync(dirname(tastePath), { recursive: true });
  writeFileSync(tastePath, '---\nwhen: 2026-11-11\nquotes: ["approved"]\nscene: "test"\ntags: ["ELI5","HTML富文本","可视化优先"]\nprivacy: public\ncatId: reviewer\nproposalId: approved\n---\n');
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const actor: PluginActionContext = {
    userId: 'owner', threadId: 'thread', invocationId: 'turn', catId: 'reviewer', producerKind: 'invocation',
    ownerAuthProvenance: 'strict', originTriggerMessageId: 'trigger', async assertCurrent() {},
  };
  let visible = true;
  let messageOwner = actor.userId;
  const project = directory;
  let epoch = 2;
  let kinds: string[] = [];
  let delayed: Promise<null> | undefined;
  let reportActiveRead: (() => void) | undefined;
  const threads: Pick<PluginThreadHost, 'get' | 'scopedTimeline' | 'history' | 'activeInvocation'> = {
    scopedTimeline: true,
    async get(id) {
      assert.equal(id, actor.threadId);
      return { id, createdBy: actor.userId, projectRef: project, title: 'Thread', deepLinkUrl: '/thread/thread',
        createdAt: 0, lastActiveAt: 0, preferredCats: [], featureRefs: [] };
    },
    async history(threadId, request) {
      assert.equal(threadId, actor.threadId);
      assert.deepEqual(request, { kind: 'timeline', selection: { kind: 'exact', messageIds: ['trigger'] } });
      return { kind: 'timeline', access: 'allowed', threadTitle: null, messages: visible ? [{
        threadId, messageId: 'trigger', content: 'Explain ELI5', timestamp: 1, timelineOrderAt: 1,
        publiclyQuotable: true, attribution: { speaker: 'Owner' },
      }] : [null] };
    },
    async activeInvocation() {
      reportActiveRead?.();
      if (delayed) return delayed;
      return { contextEpoch: epoch, richBlockKinds: kinds };
    },
  };
  const context = createCuePreparationContext({
    ownerUserId: actor.userId,
    threads,
    messaging: {
      async get(id) {
        assert.equal(id, 'trigger');
        return { id, threadId: actor.threadId, userId: messageOwner, catId: null, content: 'Explain ELI5', mentions: [],
          timestamp: 1, sourceRevision: 'revision', deliveryStatus: 'delivered' };
      },
    },
  });
  const taste = new CanonicalTasteMemoryCueSource({ canonicalRoot: () => directory, approvalLockKey: () => directory },
    actor.userId, new TasteMemoryLifecycleStore(db));
  const tools = await createPreparedCueTools({ db, runWrite: async (work) => work() }, undefined, {
    preparationContext: context,
    sources: new OwnerPreparationSources({ taste }),
  });
  const prepare = (caller = actor, signal?: AbortSignal) => tools.dispatch({
    operation: 'cue.prepare', input: { activity: 'html', query: 'Explain ELI5' },
  }, signal, caller).then(cuePrepareResultSchema.parse);
  const drill = (handle: string, caller = actor) => tools.dispatch({
    operation: 'cue.drill', input: { handle, requestId: 'drill' },
  }, undefined, caller).then(cueDrillResultSchema.parse);
  const apply = (handle: string, caller = actor) => tools.dispatch({
    operation: 'cue.outcome', input: { handle, requestId: 'outcome', outcome: 'applied' },
  }, undefined, caller).then(cueOutcomeResultSchema.parse);
  const opportunities = db.prepare('SELECT context_epoch,source_message_id,project_path FROM memory_cue_preparation_opportunities');
  const marker = db.prepare("SELECT consumption_outcome FROM memory_cue_events WHERE axis='consumption' ORDER BY rowid");

  assert.equal((await prepare({ ...actor, ownerAuthProvenance: 'compatibility_fallback' })).status, 'not_available');
  messageOwner = 'other';
  assert.equal((await prepare()).status, 'not_available');
  messageOwner = actor.userId;
  visible = false;
  assert.equal((await prepare()).status, 'not_available');
  visible = true;
  epoch = 0;
  assert.equal((await prepare()).status, 'not_available');
  epoch = 2;
  const abort = new AbortController();
  const started = new Promise<void>((resolve) => { reportActiveRead = resolve; });
  let releaseRead!: () => void;
  delayed = new Promise((resolve) => { releaseRead = () => resolve(null); });
  const preparing = prepare(actor, abort.signal);
  await started;
  abort.abort();
  assert.equal((await preparing).status, 'cancelled');
  releaseRead();
  delayed = undefined;
  reportActiveRead = undefined;
  assert.deepEqual(opportunities.all(), []);

  const accepted = await prepare();
  assert.equal(accepted.status, 'ok');
  assert.equal(accepted.pointers.length, 1);
  assert.deepEqual(opportunities.all(), [{ context_epoch: 2, source_message_id: 'trigger', project_path: directory }]);
  const handle = accepted.pointers[0]!.readRef.handle;
  assert.equal((await drill(handle, { ...actor, invocationId: 'foreign-turn' })).status, 404);
  assert.equal((await drill(handle)).status, 'ok');
  assert.deepEqual(await apply(handle), { status: 409, error: 'application_evidence_required' });
  kinds = ['code', 'file'];
  assert.deepEqual(await apply(handle), { status: 409, error: 'application_evidence_required' });
  kinds = ['html_widget'];
  assert.equal((await apply(handle)).status, 'recorded');
  assert.deepEqual(marker.all(), [{ consumption_outcome: 'presented' }, { consumption_outcome: 'drilled' }, { consumption_outcome: 'applied' }]);

  epoch++;
  const nextActor = { ...actor, invocationId: 'next' };
  const next = await prepare(nextActor);
  const nextHandle = next.pointers[0]!.readRef.handle;
  epoch++;
  assert.equal((await drill(nextHandle, nextActor)).status, 404);
  assert.equal(db.prepare("SELECT count(*) FROM memory_cue_events WHERE invalidation_reason='scope_revoked'").pluck().get(), 1);
});

test('prepared message evidence uses exact live published cross-thread sources and revokes corrected or hidden text', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const scope = { ownerUserId: 'owner', threadId: 'origin', invocationId: 'turn' };
  const binding = { scope, sourceMessageId: 'trigger' };
  const published = new Map([['trigger', 'needle trigger'], ['corrected', 'corrected current body'], ['visible', 'needle original body']]);
  for (const threadId of ['origin', 'other', 'foreign']) {
    db.prepare(`INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES (?,'thread','active',?,?)`)
      .run('thread-' + threadId, threadId, '2026-12-10');
  }
  for (const [threadId, messageId, content] of [
    ['origin', 'trigger', 'needle trigger'], ['other', 'visible', 'needle original body'],
    ['other', 'corrected', 'needle old body'], ['other', 'hidden', 'needle hidden body'], ['foreign', 'foreign', 'needle foreign body'],
  ]) {
    db.prepare(`INSERT INTO evidence_passages(doc_anchor,passage_id,content,position,created_at) VALUES (?,?,?,0,?)`)
      .run('thread-' + threadId, 'msg-' + messageId, content, '2026-12-10');
  }
  db.exec("INSERT INTO passage_fts(passage_fts) VALUES('rebuild')");
  const attempted: string[] = [];
  const source = createPublishedPreparationMessageSources(db, {
    async list({ threadIds } = {}) {
      return threadIds?.filter((id) => id !== 'foreign').map((id) => ({
        id, createdBy: 'owner', title: id, deepLinkUrl: '/threads/' + id, createdAt: 0, lastActiveAt: 0,
        preferredCats: [], featureRefs: [],
      })) ?? [];
    },
  }, {
    async readPublished(ref) {
      assert.ok('messageId' in ref);
      attempted.push(ref.messageId);
      const content = published.get(ref.messageId);
      return content ? {
        id: ref.messageId, threadId: ref.threadId, userId: 'owner', catId: null, content, mentions: [],
        timestamp: 1, sourceRevision: 'source', publication: {
          explicitPost: false, timelineOrderAt: 1, threadTitle: ref.threadId, sourceDigest: 'digest',
          attribution: { speaker: 'Owner' },
        },
      } : null;
    },
  }, async () => {}, undefined);
  assert.ok(source);
  const signal = new AbortController().signal;
  const found = await discoverKnowledge('needle', {
    sources: [source.discoverySource({ query: 'needle', signal, binding })], limit: 4, signal,
  });
  assert.deepEqual(found.items.map(({ threadId, messageId }) => [threadId, messageId]), [['other', 'visible']]);
  assert.ok(!attempted.includes('foreign'));
  assert.ok(!attempted.includes('trigger'));
  const live = found.items[0]!;
  const current = await source.resolveNavigationReference(live, binding);
  assert.equal(current?.message?.content, 'needle original body');
  assert.equal(current?.updated, false);
  db.exec(`INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at)
    VALUES ('thread-other','msg-visible','recall','committed','2026-12-10')`);
  assert.equal(await source.resolveNavigationReference(live, binding), null);
  published.delete('visible');
  assert.equal(await source.resolveNavigationReference(live, binding), null);
});


test('SDK composition opens prepared project evidence from private generation metadata without a second embedding', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cue-sdk-composed-'));
  const docsRoot = join(directory, 'docs');
  const projectFile = join(docsRoot, 'features', 'F123.md');
  const tastePath = join(directory, EXPLICIT_APPROVED_TASTE_TRIGGERS[0].sourcePath);
  mkdirSync(dirname(projectFile), { recursive: true });
  mkdirSync(dirname(tastePath), { recursive: true });
  const document = '# HTML Explain ELI5\nExample project note from the current source.\n';
  writeFileSync(projectFile, document);
  writeFileSync(tastePath, '---\nwhen: 2026-11-11\nquotes: ["approved"]\nscene: "test"\ntags: ["ELI5","HTML富文本","可视化优先"]\nprivacy: public\ncatId: reviewer\nproposalId: approved\n---\n');
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.ok(loadMemoryVectorExtension(db));
  db.exec(`
    CREATE VIRTUAL TABLE evidence_vectors USING vec0(anchor TEXT PRIMARY KEY, embedding float[2]);
    CREATE VIRTUAL TABLE passage_vectors USING vec0(passage_key TEXT PRIMARY KEY, embedding float[2]);
    CREATE TABLE document_vector_sources(anchor TEXT PRIMARY KEY, source_hash TEXT NOT NULL);
    INSERT INTO embedding_meta(key,value) VALUES
      ('embedding_model_id','test'),('embedding_model_rev','test'),('embedding_dim','2');
  `);
  const hash = createHash('sha256').update(document).digest('hex');
  db.prepare(`INSERT INTO evidence_docs(anchor,kind,status,title,summary,source_path,source_hash,updated_at)
    VALUES ('F123','feature','active','HTML Explain ELI5','Example project note','features/F123.md',?,'2026-12-10')`).run(hash);
  db.prepare("INSERT INTO document_vector_sources VALUES ('F123',?)").run(hash);
  db.prepare("INSERT INTO evidence_vectors(anchor,embedding) VALUES ('F123',?)").run(Float32Array.from([1, 0]));
  db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
  const actor: PluginActionContext = {
    userId: 'owner', threadId: 'thread', invocationId: 'turn', catId: 'reviewer', producerKind: 'invocation',
    ownerAuthProvenance: 'strict', originTriggerMessageId: 'trigger', async assertCurrent() {},
  };
  const storage = { db, runWrite: async <T>(work: () => T | Promise<T>) => work() };
  const matter = createMatterService(storage, {
    async canReadThread() { return false; }, async readMessage() { return null; },
    async currentTrigger() { return { status: 'ordinary' }; }, async assertCurrent() {},
  });
  const embeddingQueries: string[] = [];
  const tools = await createCueTools(storage, {
    memoryData: { dataDir: directory, eventDbPath: ':memory:', tasteProjectRoot: directory, tasteOwnerUserId: actor.userId,
      projectIndex: { ownerUserId: actor.userId, homeProjectPath: directory, docsRoot } },
    memorySource: {
      async assertCurrent() { return assert.fail('legacy currentness must not run'); },
      async caller() { return assert.fail('legacy caller must not run'); },
    },
    memoryEmbedding: {
      async embedQuery(query) {
        embeddingQueries.push(query);
        return { vector: [1, 0], model: { modelId: 'test', modelRev: 'test', dim: 2, generationId: 'g0' } };
      },
    },
    threads: {
      scopedTimeline: true,
      async activeInvocation() { return { contextEpoch: 1, richBlockKinds: [] }; },
      async get(id) { return { id, createdBy: actor.userId, projectRef: directory, title: 'Thread',
        deepLinkUrl: '/thread/thread', createdAt: 0, lastActiveAt: 0, preferredCats: [], featureRefs: [] }; },
      async list() { return []; },
      async history(threadId) { return { kind: 'timeline', access: 'allowed', threadTitle: null, messages: [{
        threadId, messageId: 'trigger', content: 'Explain ELI5', timestamp: 1, timelineOrderAt: 1,
        publiclyQuotable: true, attribution: { speaker: 'Owner' },
      }] }; },
    },
    messaging: {
      async get(id) { return { id, threadId: actor.threadId, userId: actor.userId, catId: null,
        content: 'Explain ELI5', mentions: [], timestamp: 1, sourceRevision: 'revision', deliveryStatus: 'delivered' }; },
      async readPublished() { return null; },
    },
  }, matter, { useSdkPreparation: true });
  assert.ok(tools?.preparationReady);
  const prepared = cuePrepareResultSchema.parse(await tools.dispatch({
    operation: 'cue.prepare', input: { activity: 'html', query: 'Explain ELI5' },
  }, undefined, actor));
  assert.equal(prepared.status, 'ok');
  const project = prepared.pointers.find(({ source }) => source.anchor.startsWith('project-collection:'));
  assert.ok(project);
  const drill = async (requestId: string) => cueDrillResultSchema.parse(await tools.dispatch({
    operation: 'cue.drill', input: { handle: project.readRef.handle, requestId },
  }, undefined, actor));
  const opened = await drill('fresh');
  assert.equal(opened.status, 'ok');
  assert.match(JSON.stringify(opened.payload), /Example project note from the current source/);
  assert.ok(embeddingQueries.length);
  assert.ok(embeddingQueries.every((query) => query === 'html Explain ELI5'));
  const prior = embeddingQueries.length;
  db.exec("INSERT INTO embedding_meta VALUES ('vector_invalidation_quarantined','1')");
  assert.equal((await drill('retired')).status, 404);
  assert.equal(embeddingQueries.length, prior);
});
