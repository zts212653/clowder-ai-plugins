import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { MemorySearchAnswerReadPort } from '@clowder-ai/plugin-memory-contract/search';
import { answerDigest, writeSearchAnswer } from '@clowder-ai/plugin-memory-contract/search-answer';
import Database from 'better-sqlite3';
import { dispatchSearchAnswerRead } from '../src/operations/search-answer-read.js';

const snapshot = JSON.stringify({ results: [{ threadId: 'source', messageId: 'source-message' }] });
const expectedReadRefs = [
  {
    kind: 'message' as const,
    threadId: 'source',
    messageId: 'source-message',
    expectedRevision: 'same-source-revision',
  },
];

function fixture(t: { after: (callback: () => void) => void }) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const result = writeSearchAnswer(db, 'owner', {
    kind: 'claim',
    producer: { kind: 'invocation', id: 'proposal-invocation', catId: 'cat' },
    operationId: 'answer',
    targetThreadId: 'birth',
    requestDigest: '0'.repeat(64),
    initial: { state: 'prepared', responseJson: snapshot },
  });
  if (result.status !== 'claimed') assert.fail();
  const { ref } = result;
  writeSearchAnswer(db, 'owner', { kind: 'bind', ref, messageId: 'original', blockId: 'original-block' });
  let callerId = 'owner';
  let privateOwnerAccess = true;
  const call = (port: MemorySearchAnswerReadPort, forwarded = false, signal?: AbortSignal) =>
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
      port,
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
    foreign: () => {
      callerId = 'other';
    },
    deny: () => {
      privateOwnerAccess = false;
    },
    binding: { publicationRef: ref, responseDigest: answerDigest(JSON.parse(snapshot)) },
  };
}

test('search answer direct and forwarded bindings prove the exact immutable saved snapshot', async (t) => {
  const { call, binding, ref } = fixture(t);
  const views = { direct: 0, forwarded: 0 };
  const port: MemorySearchAnswerReadPort = {
    async admitAnswerCard(input) {
      const direct = input.messageId === 'original';
      if (direct) views.direct++;
      else views.forwarded++;
      return {
        ...binding,
        threadId: direct ? 'birth' : 'destination',
        ...(direct ? {} : { forwardedFromMessageId: 'original' }),
      };
    },
    async proveAnswerSnapshot(input) {
      assert.equal(input.publicationRef, ref);
      assert.equal(input.boundMessageId, 'original');
      assert.equal(input.boundBlockId, 'original-block');
      assert.equal(input.targetThreadId, 'birth');
      assert.equal(input.responseJson, snapshot);
      return {
        status: 'verified',
        responseJson: snapshot,
        changedSources: 0,
        decisionUpdated: false,
        readRefs: expectedReadRefs,
      };
    },
  };
  for (const forwarded of [false, true]) {
    const output = await call(port, forwarded);
    assert.equal(output.status, 'available');
    if (output.status === 'available') {
      assert.equal(output.publicationRef, ref);
      assert.equal(output.responseJson, snapshot);
      assert.deepEqual(output.readRefs, expectedReadRefs);
    }
  }
  assert.deepEqual(views, { direct: 2, forwarded: 2 });
});

test('search answer rejects different owners, digest drift, and a fully withdrawn source set', async (t) => {
  const owner = fixture(t);
  const port: MemorySearchAnswerReadPort = {
    async admitAnswerCard() {
      return { ...owner.binding, threadId: 'birth' };
    },
    async proveAnswerSnapshot() {
      return { status: 'verified', responseJson: '{"results":[]}', changedSources: 1, decisionUpdated: false };
    },
  };
  assert.deepEqual(await owner.call(port), { status: 'unavailable' });
  owner.db.prepare('UPDATE message_search_answer_publications SET response_json=?').run('{"results":[{}]}');
  port.proveAnswerSnapshot = async () => assert.fail('invalid saved digest was passed to Host');
  assert.deepEqual(await owner.call(port), { status: 'unavailable' });
  owner.foreign();
  owner.db.prepare('UPDATE message_search_answer_publications SET response_json=?').run(snapshot);
  assert.deepEqual(await owner.call(port), { status: 'unavailable' });
  owner.deny();
  port.admitAnswerCard = async () => assert.fail('a non-direct caller was projected');
  assert.deepEqual(await owner.call(port), { status: 'unavailable' });
});

test('search answer discards evidence after its immutable binding is withdrawn and cancels a stalled proof', async (t) => {
  const { call, binding } = fixture(t);
  let withdrawn = false;
  const port: MemorySearchAnswerReadPort = {
    async admitAnswerCard() {
      return withdrawn ? null : { ...binding, threadId: 'birth' };
    },
    async proveAnswerSnapshot() {
      withdrawn = true;
      return {
        status: 'verified',
        responseJson: snapshot,
        changedSources: 0,
        decisionUpdated: false,
        readRefs: expectedReadRefs,
      };
    },
  };
  assert.deepEqual(await call(port), { status: 'unavailable' });
  withdrawn = false;
  const controller = new AbortController();
  port.proveAnswerSnapshot = () =>
    new Promise(() => {
      setImmediate(() => controller.abort(new Error('client disconnected')));
    });
  await assert.rejects(call(port, false, controller.signal), /client disconnected/);
});
