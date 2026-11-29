// Mirrors the Cat Café web tests at 04099914:
//   packages/web/src/components/reply-layers/__tests__/reply-output.test.ts
//   packages/web/src/components/__tests__/ChatMessage-process-talk.test.tsx
// with made-up text (this repository is public).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { splitReply, type SplitInput } from '../src/model/reply-split.ts';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const content = '查前。\n\n查后。\n\n回答😺。';
type Mutable = { -readonly [K in keyof SplitInput]: any };

/** A natively phased reply (the cat marked commentary and final itself). */
function native(): Mutable {
  const identity = { provider: 'codex', runtimeSessionId: 'native', turnId: 'turn', nativeId: 'x' };
  return {
    type: 'assistant',
    catId: 'codex61-sol',
    origin: 'stream',
    content,
    toolEvents: [
      { id: 'use', executionRef: 'child' },
      { id: 'result', executionRef: 'child' },
    ],
    extra: {
      stream: { invocationId: 'parent', turnInvocationId: 'child' },
      outputLayout: {
        v: 1,
        status: 'available',
        owner: { threadId: 'thread', catId: 'codex61-sol', turnInvocationId: 'child' },
        contentRevision: { length: content.length, sha256: sha(content) },
        runs: [
          { id: 'before', identity: { ...identity, nativeId: 'before' }, channel: 'commentary', complete: true, start: 0, end: 3, gluePrefixLength: 0 },
          { id: 'after', identity: { ...identity, nativeId: 'after' }, channel: 'commentary', complete: true, start: 3, end: 8, gluePrefixLength: 2 },
          { id: 'answer', identity: { ...identity, nativeId: 'answer' }, channel: 'final', complete: true, start: 8, end: content.length, gluePrefixLength: 2 },
        ],
        order: [
          { kind: 'run', runId: 'before' },
          { kind: 'tool', toolEventId: 'use', executionRef: 'child' },
          { kind: 'run', runId: 'after' },
          { kind: 'tool', toolEventId: 'result', executionRef: 'child' },
          { kind: 'run', runId: 'answer' },
        ],
      },
    },
  };
}

/** The same reply from a cat that does not mark its phases: the host's last-tool boundary. */
function boundary(): Mutable {
  const message = native();
  const layout = message.extra.outputLayout;
  message.catId = 'opus55';
  message.extra = {
    ...message.extra,
    outputLayout: {
      v: 1,
      status: 'available',
      basis: 'successful_turn_last_tool',
      owner: { ...layout.owner, catId: 'opus55' },
      contentRevision: layout.contentRevision,
      runs: layout.runs.map(({ id, channel, start, end, gluePrefixLength }: any) => ({ id, channel, start, end, gluePrefixLength })),
      order: layout.order,
    },
  };
  return message;
}

test('a natively phased reply splits by the cat’s own marking: earlier parts, then the final part', () => {
  assert.deepEqual(splitReply(native(), 'thread'), { text: '回答😺。', earlier: [{ text: '查前。' }, { text: '查后。' }] });
});

for (const [label, patch] of [
  ['callback', (m: Mutable) => (m.origin = 'callback')],
  ['explicit post', (m: Mutable) => (m.extra.isExplicitPost = true)],
  ['wrong child', (m: Mutable) => (m.extra.stream.turnInvocationId = 'other')],
  ['missing tool', (m: Mutable) => (m.toolEvents = m.toolEvents.slice(1))],
  ['other tool execution', (m: Mutable) => (m.toolEvents[0].executionRef = 'other')],
  ['changed same-length body', (m: Mutable) => (m.content = m.content.replace('查', '看'))],
  ['stale hash', (m: Mutable) => (m.extra.outputLayout.contentRevision.sha256 = 'a'.repeat(64))],
  ['forged glue', (m: Mutable) => (m.extra.outputLayout.runs[0].gluePrefixLength = 1)],
  ['content blocks', (m: Mutable) => (m.contentBlocks = [{ type: 'text', text: 'x' }])],
  ['not a cat reply', (m: Mutable) => (m.type = 'user')],
  ['unknown layout field', (m: Mutable) => (m.extra.outputLayout.extraField = true)],
  ['unavailable layout', (m: Mutable) => (m.extra.outputLayout = { ...m.extra.outputLayout, status: 'unavailable', reason: 'incomplete' })],
] as const) {
  test(`${label}: the whole body stays (no earlier parts)`, () => {
    const message = native();
    patch(message);
    assert.equal(splitReply(message, 'thread'), null);
  });
}

test('evidence for another thread cannot move text', () => {
  assert.equal(splitReply(native(), 'other'), null);
});

test('a cat that does not mark its phases: a finished successful turn splits at its last tool', () => {
  assert.deepEqual(splitReply(boundary(), 'thread'), { text: '回答😺。', earlier: [{ text: '查前。' }, { text: '查后。' }] });
  const completed = boundary();
  completed.lifecycle = { kind: 'response', status: 'completed', invocationId: 'child' };
  assert.deepEqual(splitReply(completed, 'thread')?.earlier.length, 2);
});

test('old replies, unfinished or failed turns and changed bodies keep their full text', () => {
  const old = boundary();
  delete old.extra.outputLayout;
  assert.equal(splitReply(old, 'thread'), null);
  const changed = boundary();
  changed.content += ' changed';
  assert.equal(splitReply(changed, 'thread'), null);
  for (const status of ['processing', 'failed', 'canceled']) {
    const unfinished = boundary();
    unfinished.lifecycle = { kind: 'response', status, invocationId: 'child' };
    assert.equal(splitReply(unfinished, 'thread'), null, status);
  }
  const streaming = boundary();
  streaming.isDraft = true;
  assert.equal(splitReply(streaming, 'thread'), null);
});

test('the boundary is only accepted when every run before the last tool is commentary and after it final', () => {
  const message = boundary();
  message.extra.outputLayout.runs[1].channel = 'final';
  assert.equal(splitReply(message, 'thread'), null);
});

test('a cat-marked reply is split even while the turn is unfinished (the setting never changes native phases)', () => {
  const message = native();
  message.lifecycle = { kind: 'response', status: 'processing', invocationId: 'child' };
  assert.deepEqual(splitReply(message, 'thread')?.earlier.length, 2);
});

test('a short early note before the tools folds; the answer after them stays (process-talk case)', () => {
  const early = '示例：不用你做什么，已经交给原来的猫。';
  const answer = '示例：两件事现在都接上了。';
  const body = `${early}\n\n${answer}`;
  const message: Mutable = {
    type: 'assistant',
    catId: 'opus',
    origin: 'stream',
    content: body,
    toolEvents: [
      { id: 'read', executionRef: 'turn-1' },
      { id: 'result', executionRef: 'turn-1' },
    ],
    extra: {
      stream: { invocationId: 'parent-1', turnInvocationId: 'turn-1' },
      outputLayout: {
        v: 1,
        status: 'available',
        basis: 'successful_turn_last_tool',
        owner: { threadId: 'thread-1', catId: 'opus', turnInvocationId: 'turn-1' },
        contentRevision: { length: body.length, sha256: sha(body) },
        runs: [
          { id: 'early', channel: 'commentary', start: 0, end: early.length, gluePrefixLength: 0 },
          { id: 'answer', channel: 'final', start: early.length, end: body.length, gluePrefixLength: 2 },
        ],
        order: [
          { kind: 'run', runId: 'early' },
          { kind: 'tool', toolEventId: 'read', executionRef: 'turn-1' },
          { kind: 'tool', toolEventId: 'result', executionRef: 'turn-1' },
          { kind: 'run', runId: 'answer' },
        ],
      },
    },
  };
  assert.deepEqual(splitReply(message, 'thread-1'), { text: answer, earlier: [{ text: early }] });
});

test('a host signature tail is part of the final text, never an earlier part', () => {
  const suffix = '\n\n[示例猫/demo-model🐾]';
  const message = native();
  const start = message.content.length;
  message.content += suffix;
  message.extra.outputLayout.contentRevision = { length: message.content.length, sha256: sha(message.content) };
  message.extra.outputLayout.hostTail = {
    kind: 'cat_signature',
    producer: 'codex_stream_finalizer',
    basis: 'runtime_canonical',
    start,
    end: message.content.length,
    gluePrefixLength: 2,
  };
  assert.deepEqual(splitReply(message, 'thread'), { text: `回答😺。${suffix}`, earlier: [{ text: '查前。' }, { text: '查后。' }] });
  message.content = message.content.replace('\n\n[示例猫', 'xx[示例猫');
  message.extra.outputLayout.contentRevision.sha256 = sha(message.content);
  assert.equal(splitReply(message, 'thread'), null);
});

test('an empty commentary run is not an earlier part', () => {
  const body = '\n\n回答。';
  const message = native();
  message.content = body;
  message.extra.outputLayout = {
    ...message.extra.outputLayout,
    contentRevision: { length: body.length, sha256: sha(body) },
    runs: [
      { ...message.extra.outputLayout.runs[0], start: 0, end: 2, gluePrefixLength: 2 },
      { ...message.extra.outputLayout.runs[2], start: 2, end: body.length, gluePrefixLength: 0 },
    ],
    order: [
      { kind: 'run', runId: 'before' },
      { kind: 'tool', toolEventId: 'use', executionRef: 'child' },
      { kind: 'tool', toolEventId: 'result', executionRef: 'child' },
      { kind: 'run', runId: 'answer' },
    ],
  };
  assert.deepEqual(splitReply(message, 'thread'), { text: '回答。', earlier: [] });
});
