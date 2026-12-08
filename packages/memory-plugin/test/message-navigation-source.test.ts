import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import type {
  MemoryMessageNavigationPort,
  MessageNavigationSourceInput,
} from '@clowder-ai/plugin-memory-contract/search';
import Database from 'better-sqlite3';

import { dispatchMessageNavigationSource } from '../src/message-search/navigation-source.js';

const coordinate = { threadId: 'owner-thread', messageId: 'original' };

function fixture(t: { after(fn: () => void): void }) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE evidence_docs(anchor TEXT PRIMARY KEY, kind TEXT NOT NULL);' +
      'CREATE TABLE evidence_passages(doc_anchor TEXT, passage_id TEXT, content TEXT, UNIQUE(doc_anchor, passage_id));' +
      'CREATE TABLE message_recall_index_suppressions(doc_anchor TEXT, passage_id TEXT);' +
      "INSERT INTO evidence_docs VALUES ('thread-owner-thread', 'thread');" +
      "INSERT INTO evidence_passages VALUES ('thread-owner-thread', 'msg-original', 'indexed body');",
  );
  const texts = new Map([
    ['original', 'indexed body'],
    ['one', 'readable successor'],
    ['other', 'wrong thread'],
  ]);
  const calls: string[] = [];
  const source: MemoryMessageNavigationPort = {
    async admitNavigationThread() {
      calls.push('admit');
      return { status: 'allowed' };
    },
    async projectNavigationMessage({ threadId, messageId, includeBody }) {
      calls.push('read:' + messageId + ':' + includeBody);
      const content = texts.get(messageId);
      if (!content) return null;
      const contentRevision = createHash('sha256').update(content).digest('hex');
      return {
        contentRevision,
        ...(includeBody
          ? {
              message: {
                threadId: messageId === 'other' ? 'other-thread' : threadId,
                messageId,
                contentRevision,
                content,
                speaker: 'user',
                timestamp: 10,
                truncated: false,
              },
            }
          : {}),
      };
    },
    async listNavigationFollowers({ limit }) {
      calls.push('following:' + limit);
      return limit ? ['one', 'hidden', 'other'] : [];
    },
  };
  const run = (input: MessageNavigationSourceInput, signal?: AbortSignal) =>
    dispatchMessageNavigationSource(
      db,
      source,
      async () => {
        calls.push('current');
      },
      {
        operation: 'search.navigation_source',
        input,
      },
      signal,
    );
  return { db, source, texts, calls, run };
}

test('source navigation keeps thread returns and checks current index bytes before reporting an edited target', async (t) => {
  const { db, source, texts, calls, run } = fixture(t);
  const threadOnly = { threadId: coordinate.threadId };
  assert.deepEqual(await run(threadOnly), { status: 'available', target: threadOnly, updated: false });
  assert.deepEqual(calls, ['admit', 'current']);
  const first = await run(coordinate);
  assert.equal(first.status, 'available');
  if (first.status !== 'available') return;
  assert.equal(first.message, undefined);
  assert.equal(first.updated, false);
  texts.set('original', 'updated body');
  assert.deepEqual(await run(coordinate), { status: 'missing' });
  db.prepare('UPDATE evidence_passages SET content=?').run('updated body');
  const updated = await run({ ...coordinate, contentRevision: first.target.contentRevision });
  assert.equal(updated.status, 'available');
  if (updated.status !== 'available') return;
  assert.equal(updated.updated, true);
  assert.equal(updated.target.contentRevision, createHash('sha256').update('updated body').digest('hex'));
  db.prepare('INSERT INTO message_recall_index_suppressions VALUES (?, ?)').run('thread-owner-thread', 'msg-original');
  assert.deepEqual(await run(coordinate), { status: 'missing' });
  source.admitNavigationThread = async () => ({ status: 'forbidden' });
  assert.deepEqual(await run(threadOnly), { status: 'forbidden' });
});

test('context keeps only current same-thread source bodies and supports the empty context request', async (t) => {
  const { run } = fixture(t);
  const context = await run({ ...coordinate, contextCount: 3 });
  assert.equal(context.status, 'available');
  if (context.status !== 'available') return;
  assert.equal(context.message?.content, 'indexed body');
  assert.deepEqual(
    context.following?.map(({ messageId }) => messageId),
    ['one'],
  );
  const empty = await run({ ...coordinate, contextCount: 0 });
  assert.equal(empty.status, 'available');
  if (empty.status === 'available') assert.deepEqual(empty.following, []);
});

test('context detects changed source bytes and thread revocation during the follower read', async (t) => {
  const { source, texts, run } = fixture(t);
  source.listNavigationFollowers = async () => {
    texts.set('original', 'different canonical bytes');
    return ['one'];
  };
  assert.deepEqual(await run({ ...coordinate, contextCount: 1 }), { status: 'missing' });
  texts.set('original', 'indexed body');
  source.listNavigationFollowers = async () => {
    source.admitNavigationThread = async () => ({ status: 'forbidden' });
    return ['one'];
  };
  assert.deepEqual(await run({ ...coordinate, contextCount: 1 }), { status: 'forbidden' });
});

test('caller cancellation stops waiting for incomplete canonical context and cannot publish bodies', async (t) => {
  const { source, calls, run } = fixture(t);
  const controller = new AbortController();
  source.listNavigationFollowers = async () => {
    controller.abort(new DOMException('Browser disconnected', 'AbortError'));
    return new Promise(() => undefined);
  };
  await assert.rejects(run({ ...coordinate, contextCount: 1 }, controller.signal), { name: 'AbortError' });
  assert.deepEqual(calls, ['admit', 'read:original:false']);
});
