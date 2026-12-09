import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  type MemoryThreadOverviewPort,
  memoryThreadOverviewReadResultSchema,
  memoryThreadOverviewResolveResultSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';
import { dispatchThreadOverview } from '../src/operations/thread-overview.js';

const overview = 'A staged rollout has an owner checkpoint. （来源：old#proof）';
const revision = createHash('sha256').update(overview).digest('hex');

function fixture(t: { after: (callback: () => void) => void }) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  db.prepare(
    "INSERT INTO evidence_docs(anchor,kind,title,status,summary,updated_at) VALUES ('thread-old','thread','Old thread','active',?,'today')",
  ).run(overview);
  db.prepare(
    "INSERT INTO thread_curation_state(owner_user_id,thread_id,provider_identity,summary_revision,directory_line) VALUES ('owner','old','curator',?,'Owner rollout')",
  ).run(revision);

  let opening = 'What is the rollout plan?';
  let sourcesReadable = true;
  let changed = () => {};
  const prompts: string[] = [];
  const native: MemoryThreadOverviewPort = {
    async readOpening() {
      return { id: 'trigger', heading: '[message trigger]', parts: [{ heading: '[Body author user]', text: opening }] };
    },
    async listReadableThreads() {
      return [
        { threadId: 'active', title: 'Active' },
        { threadId: 'old', title: 'Old' },
        { threadId: 'other', title: 'Other' },
      ];
    },
    async readThread({ threadId }) {
      return ['old', 'other'].includes(threadId) ? { threadId, title: threadId === 'old' ? 'Old' : 'Other' } : null;
    },
    async readRecentMessages({ threadId }) {
      assert.equal(threadId, 'other');
      return {
        allCurationReadable: true,
        rows: [{ messageId: 'fallback', speaker: 'user', text: 'Regenerable source.', consumerReadable: true }],
      };
    },
    async hasReadableSources(input) {
      assert.deepEqual(input, { threadId: 'old', messageIds: ['proof'] });
      return sourcesReadable;
    },
    async invokeNative({ prompt }) {
      prompts.push(prompt);
      if (prompts.length === 2) changed();
      return {
        success: true,
        modelId: 'fixture',
        elapsedMs: 0,
        text:
          prompts.length === 1
            ? JSON.stringify({
                related: [
                  { threadId: 'old', reason: 'same rollout' },
                  { threadId: 'unauthorized', reason: 'must ignore' },
                ],
              })
            : JSON.stringify({
                backgrounds: [{ threadId: 'old', background: 'Check the owner checkpoint.', sourceIds: ['old#proof'] }],
              }),
      };
    },
  };
  const source = {
    async caller() {
      return {
        userId: 'owner',
        viewer: { type: 'cat' as const, catId: 'cat' },
        threadId: 'active',
        triggerMessageId: 'trigger',
        invocationId: 'active-invocation',
      };
    },
    async assertCurrent() {},
  };
  const dispatch = (request: unknown) => dispatchThreadOverview(db, source, native, request);
  return {
    prompts,
    db,
    native,
    resolve: () =>
      dispatch({ operation: 'cue.thread_overview.resolve', input: {} }).then(
        memoryThreadOverviewResolveResultSchema.parse,
      ),
    read: (threadId: string, expectedRevision: string) =>
      dispatch({ operation: 'cue.thread_overview.read', input: { threadId, expectedRevision } }).then(
        memoryThreadOverviewReadResultSchema.parse,
      ),
    change: (callback: () => void) => {
      changed = callback;
    },
    amendOpening: () => {
      opening = 'Different source after native latency.';
    },
    revoke: () => {
      sourcesReadable = false;
    },
  };
}

test('F321 builds the complete admitted directory, performs two native rounds, and filters unknown sources', async (t) => {
  const f = fixture(t);
  const result = await f.resolve();
  assert.equal(result.status, 'ready');
  assert.equal(result.records.length, 1);
  assert.deepEqual(result.records[0]?.sourceIds, ['proof']);
  assert.equal(result.records[0]?.overview.revision, revision);
  assert.equal(result.records[0]?.overview.legacy, false);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[0] ?? '', /old\tOwner rollout/);
  assert.match(f.prompts[0] ?? '', /other\tOther/);
  assert.ok(!f.prompts[0]?.includes('active\tActive'));
  assert.match(f.prompts[1] ?? '', /owner checkpoint/);
  assert.deepEqual(await f.read('old', '0'.repeat(64)), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
});

test('F321 rejects an amended exact opening and revocation after the native read', async (t) => {
  const opening = fixture(t);
  opening.change(opening.amendOpening);
  assert.deepEqual(await opening.resolve(), { status: 'not_available', records: [] });

  const source = fixture(t);
  source.change(source.revoke);
  assert.deepEqual(await source.resolve(), { status: 'ready', records: [] });
  assert.deepEqual(await source.read('old', revision), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });
});

test('F321 preserves legacy fallback citations and recall suppression fences', async (t) => {
  const f = fixture(t);
  const fallbackSummary = 'Regenerable source. （来源：other#fallback）';
  const fallback = await f.read('other', createHash('sha256').update(fallbackSummary).digest('hex'));
  assert.equal(fallback.status, 'ok');
  if (fallback.status === 'ok') {
    assert.equal(fallback.payload.legacy, true);
    assert.deepEqual(fallback.payload.sources, [{ threadId: 'other', messageId: 'fallback' }]);
    assert.equal(fallback.payload.summary, fallbackSummary);
  }
  f.db
    .prepare(
      "INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at) VALUES ('thread-old','msg-proof','recall','prepared','today')",
    )
    .run();
  assert.deepEqual(await f.read('old', revision), { status: 'not_available', invalidationReason: 'source_forgotten' });
});
