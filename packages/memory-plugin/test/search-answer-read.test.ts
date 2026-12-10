import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { answerDigest, writeSearchAnswer } from '@clowder-ai/plugin-memory-contract/search-answer';
import type { PluginPublishedMessage } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { type AnswerReadMessaging, dispatchSearchAnswerRead } from '../src/operations/search-answer-read.js';

const text = 'source fixture';
const revision = createHash('sha256').update(text).digest('hex');
const expectedReadRefs = [
  { kind: 'message', threadId: 'source', messageId: 'source-message', expectedRevision: revision },
];
const row = {
  threadId: 'source',
  messageId: 'source-message',
  threadTitle: 'source',
  speaker: 'user',
  timestamp: 1000,
  timelineOrderAt: 1000,
  snippet: { text, start: 0, end: text.length, source: 'body' },
  highlights: [],
  match: 'lexical',
  contentRevision: revision,
  publiclyQuotable: true,
};
const saved = {
  searchId: 'search',
  query: 'source',
  results: [row],
  meta: {
    scope: 'global',
    sort: 'relevance',
    requestedMode: 'lexical',
    effectiveMode: 'lexical',
    degraded: false,
    hasMore: false,
    partial: false,
    candidateLimit: 20,
    semanticCandidatesLimited: false,
    sourceCoverage: 'unknown',
    freshness: 'unknown',
    resultKind: 'sources',
    response: { budgetChars: 24_000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
  },
};
const responseJson = JSON.stringify(saved);

function fixture(t: { after: (callback: () => void) => void }) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  db.exec(
    "INSERT INTO evidence_docs (anchor,kind,status,title,updated_at) VALUES ('thread-source','thread','active','Source','now')",
  );
  db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES ('thread-source','msg-source-message',?,'now')",
  ).run(text);
  t.after(() => db.close());
  const receipt = writeSearchAnswer(db, 'owner', {
    kind: 'claim',
    producer: { kind: 'invocation', id: 'proposal-invocation', catId: 'cat' },
    operationId: 'answer',
    targetThreadId: 'birth',
    requestDigest: '0'.repeat(64),
    initial: { state: 'prepared', responseJson },
  });
  if (receipt.status !== 'claimed') assert.fail();
  const { ref } = receipt;
  writeSearchAnswer(db, 'owner', { kind: 'bind', ref, messageId: 'original', blockId: 'original-block' });
  let callerId = 'owner';
  let privateOwnerAccess = true;

  const publishedMessage = (id: string, threadId: string): PluginPublishedMessage => ({
    id,
    threadId,
    userId: 'owner',
    catId: null,
    content: text,
    mentions: [],
    timestamp: 1000,
    sourceRevision: 'other',
    publication: {
      explicitPost: true,
      timelineOrderAt: 1000,
      threadTitle: threadId,
      sourceDigest: 'other',
      attribution: { speaker: 'user' },
    },
  });
  const card = (id: 'original' | 'forwarded') => {
    const direct = id === 'original';
    const message = publishedMessage(id, direct ? 'birth' : 'destination');
    return {
      ...message,
      publication: {
        ...message.publication,
        richAttachments: [
          {
            pluginId: 'official.memory',
            blockId: direct ? 'original-block' : 'forward-block',
            reference: ref,
            referenceRevision: answerDigest(saved),
            ...(direct ? {} : { sourceMessageId: 'original' }),
          },
        ],
      },
    };
  };
  const messaging: AnswerReadMessaging = {
    async get(id) {
      return id === 'original' || id === 'forwarded' ? card(id) : null;
    },
    async readPublished(reference) {
      if (!('messageId' in reference)) return null;
      const { threadId, messageId } = reference;
      if (
        (messageId === 'original' && threadId === 'birth') ||
        (messageId === 'forwarded' && threadId === 'destination')
      ) {
        return card(messageId);
      }
      return threadId === 'source' && messageId === 'source-message' ? publishedMessage(messageId, threadId) : null;
    },
  };
  const call = (forwarded = false, signal?: AbortSignal) =>
    dispatchSearchAnswerRead(
      db,
      {
        async caller() {
          return {
            userId: callerId,
            privateOwnerAccess,
            viewer: { type: 'user' },
            invocationId: 'view',
            threadId: 'destination',
          };
        },
        async assertCurrent() {},
      },
      messaging,
      {
        operation: 'search.answer.read',
        input: forwarded
          ? { messageId: 'forwarded', blockId: 'forward-block' }
          : { messageId: 'original', blockId: 'original-block' },
      },
      signal,
    );
  return {
    ref,
    db,
    call,
    messaging,
    foreign: () => {
      callerId = 'other';
    },
    deny: () => {
      privateOwnerAccess = false;
    },
  };
}

test('search answer reopens direct and forwarded immutable snapshots and rechecks the original', async (t) => {
  const { call, messaging, ref } = fixture(t);
  for (const forwarded of [false, true]) {
    const output = await call(forwarded);
    if (output.status !== 'available') assert.fail();
    assert.equal(output.publicationRef, ref);
    assert.deepEqual(JSON.parse(output.responseJson).results, [row]);
    assert.deepEqual(output.readRefs, expectedReadRefs);
  }
  const reopen = messaging.readPublished;
  messaging.readPublished = (ref) =>
    'messageId' in ref && ref.messageId === 'original' ? Promise.resolve(null) : reopen(ref);
  assert.deepEqual(await call(true), { status: 'unavailable' });
});

test('search answer rejects different owners, digest drift, and a fully withdrawn source set', async (t) => {
  const f = fixture(t);
  const reopen = f.messaging.readPublished;
  f.messaging.readPublished = (ref) => (ref.threadId === 'source' ? Promise.resolve(null) : reopen(ref));
  assert.deepEqual(await f.call(), { status: 'unavailable' });
  f.db.prepare('UPDATE message_search_answer_publications SET response_json=?').run('{"results":[{}]}');
  f.messaging.readPublished = (ref) =>
    ref.threadId === 'source' ? assert.fail('invalid saved digest read a source') : reopen(ref);
  assert.deepEqual(await f.call(), { status: 'unavailable' });
  f.foreign();
  f.db.prepare('UPDATE message_search_answer_publications SET response_json=?').run(responseJson);
  assert.deepEqual(await f.call(), { status: 'unavailable' });
  f.deny();
  f.messaging.get = async () => assert.fail('a non-direct caller was projected');
  assert.deepEqual(await f.call(), { status: 'unavailable' });
});

test('search answer discards a withdrawn binding and cancels a stalled canonical read', async (t) => {
  const { call, messaging } = fixture(t);
  let withdrawn = false;
  const reopen = messaging.readPublished;
  messaging.readPublished = (ref) => {
    if (ref.threadId === 'source') withdrawn = true;
    else if (withdrawn) return Promise.resolve(null);
    return reopen(ref);
  };
  assert.deepEqual(await call(), { status: 'unavailable' });
  const controller = new AbortController();
  messaging.readPublished = (ref) =>
    ref.threadId !== 'source'
      ? reopen(ref)
      : new Promise(() => {
          setImmediate(() => controller.abort(new Error('client disconnected')));
        });
  await assert.rejects(call(false, controller.signal), /client disconnected/);
});
