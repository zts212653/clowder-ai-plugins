import assert from 'node:assert/strict';
import test from 'node:test';

import { messageSearchResponseSchema, type MessagePassageCandidate } from '@clowder-ai/plugin-memory-contract/search';
import Database from 'better-sqlite3';

import { dispatchMessageSearch } from '../src/message-search/dispatch.js';

function evidence() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE evidence_docs(anchor TEXT PRIMARY KEY, kind TEXT NOT NULL);
    CREATE TABLE evidence_passages(doc_anchor TEXT, passage_id TEXT, content TEXT, speaker TEXT, created_at TEXT,
      UNIQUE(doc_anchor, passage_id));
    CREATE TABLE message_recall_index_suppressions(doc_anchor TEXT, passage_id TEXT);
    CREATE VIRTUAL TABLE passage_fts USING fts5(content, content=evidence_passages, content_rowid=rowid);
    CREATE TRIGGER evidence_passages_ai AFTER INSERT ON evidence_passages BEGIN
      INSERT INTO passage_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    INSERT INTO evidence_docs VALUES ('thread-owned', 'thread'), ('thread-private', 'thread');
    INSERT INTO evidence_passages VALUES
      ('thread-owned', 'msg-visible', '明天我们会去体检预订办公室。', 'codex', '2026-12-08T01:02:03.004Z'),
      ('thread-owned', 'msg-trigger', '这个问题问体检预订。', 'codex', '2026-12-08T01:02:03.004Z'),
      ('thread-owned', 'msg-old', '旧体检预订内容。', 'codex', '2026-12-08T01:02:03.004Z'),
      ('thread-private', 'msg-private', '其他账户的体检预订。', 'codex', '2026-12-08T01:02:03.004Z');
    INSERT INTO message_recall_index_suppressions VALUES ('thread-owned', 'msg-old');
  `);
  return db;
}

function canonical(candidate: MessagePassageCandidate, revision = 'r1') {
  const { threadId, messageId, content, match } = candidate;
  return {
    threadId, messageId, candidate, contentRevision: revision,
    result: {
      threadId, messageId, threadTitle: candidate.suppressThreadTitle ? 'protected title' : threadId,
      speaker: 'codex',
      timestamp: Date.parse('2026-12-08T01:02:03.004Z'),
      timelineOrderAt: Date.parse('2026-12-08T01:02:03.004Z'),
      snippet: { text: content, start: 0, end: content.length, source: 'body' as const },
      highlights: [], match, contentRevision: revision, publiclyQuotable: true,
    },
  };
}

const search = { operation: 'search.messages', input: { query: '体检预订', mode: 'hybrid', dateTo: '2026-12-08' } };
const decisionSource = {
  status: 'decided' as const, conclusion: 'Approved', featureId: 'F188',
  documentPath: 'docs/features/F188.md', documentRevision: 'test', line: 5,
};

test('message search binds the admitted thread/source, recovers CJK substrings and returns fresh durable rows', async (t) => {
  const db = evidence();
  t.after(() => db.close());
  let waves = 0;
  const response = await dispatchMessageSearch(db, {
    async admitMessageSearch() {
      return { threadIds: ['owned'], excludedSource: { threadId: 'owned', messageId: 'trigger' } };
    },
    async projectMessageSearchCandidates({ query, candidates }) {
      assert.equal(query, '体检预订');
      waves++;
      assert.deepEqual(candidates.map(({ threadId, messageId, suppressThreadTitle }) => ({ threadId, messageId, suppressThreadTitle })),
        [{ threadId: 'owned', messageId: 'visible', suppressThreadTitle: true }]);
      return candidates.map((candidate) => canonical(candidate));
    },
    async lookupMessageSearchDecisions({ coordinates }) {
      assert.deepEqual(coordinates, [{ threadId: 'owned', messageId: 'visible' }]);
      return { status: 'ready', revision: 'main-test', facts: [[decisionSource]] };
    },
    async assertCurrent() {},
  }, undefined, search);
  assert.equal(waves, 2);
  assert.equal(response.meta.degradeReason, 'passage_embedding_unavailable');
  assert.equal(response.meta.effectiveMode, 'lexical');
  assert.equal(response.meta.response.serializedChars, JSON.stringify(response).length);
  assert.deepEqual(response.results[0]?.decisionSources, [decisionSource]);
  assert.equal(response.results[0]?.threadTitle, 'protected title');
  assert.equal(response.results.length, 1);
  assert.ok(messageSearchResponseSchema.safeParse(response).success);
});

test('message search skips the result when the final source version changes or the caller loses admission', async (t) => {
  const db = evidence();
  t.after(() => db.close());
  const controller = new AbortController();
  let revision = 0;
  const source = {
    async admitMessageSearch() {
      return { threadIds: ['owned'], excludedSource: { threadId: 'owned', messageId: 'trigger' } };
    },
    async projectMessageSearchCandidates({ candidates }: { candidates: MessagePassageCandidate[] }) {
      return candidates.map((candidate) => canonical(candidate, 'r' + String(++revision)));
    },
    async assertCurrent() {},
  };
  const result = await dispatchMessageSearch(db, source, undefined, search);
  assert.deepEqual(result.results, []);
  controller.abort(new Error('owner request revoked'));
  await assert.rejects(dispatchMessageSearch(db, source, undefined, search, controller.signal), /owner request revoked/);
});
