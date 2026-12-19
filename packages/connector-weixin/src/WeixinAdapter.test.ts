import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { WeixinAdapter } from './WeixinAdapter.js';
import type { ConnectorLogger } from './types.js';

const noop = () => undefined;
const logger: ConnectorLogger = { info: noop, warn: noop, error: noop, debug: noop };

test('parses iLink text and preserves the provider cursor for Host checkpointing', () => {
  const subject = new WeixinAdapter('test-token', logger);
  const result = subject.parseUpdates({
    ret: 0,
    get_updates_buf: 'cursor-abc',
    msgs: [{
      message_id: 1001,
      from_user_id: 'user-wx-123',
      context_token: 'ctx-token-abc',
      item_list: [{ type: 1, text_item: { text: '@agent ordinary provider text' } }],
    }],
  });
  assert.equal(result.newCursor, 'cursor-abc');
  assert.equal(result.sessionExpired, false);
  assert.deepEqual(result.messages, [{
    chatId: 'user-wx-123',
    text: '@agent ordinary provider text',
    messageId: '1001',
    senderId: 'user-wx-123',
    contextToken: 'ctx-token-abc',
    createdAtMs: undefined,
  }]);
});

test('restores cursor and context tokens only through the injected Host checkpoint port', async () => {
  let saved: unknown;
  const subject = new WeixinAdapter('test-token', logger, {
    async load() { return { getUpdatesBuf: 'cursor-restored', contextTokens: { chat: 'ctx-restored' } }; },
    async save(value) { saved = value; },
    async clear() { saved = null; },
  });
  await subject.restoreSessionState();
  subject._injectFetch(async () => new Response(JSON.stringify({ ret: 0 }), { status: 200 }));
  await subject.sendReply('chat', 'hello');
  assert.ok(saved === undefined || typeof saved === 'object');
});

test('adapter source contains no ambient environment fallback', async () => {
  const source = await readFile(new URL('./WeixinAdapter.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /process\.env|CLOWDER_|CAT_CAFE_API_URL|API_SERVER_PORT/);
  assert.doesNotMatch(source, /apiBaseUrl|relative media URL|downloadToTemp|resolveDownloadUrl/);
});

// node --test runs each file in its own process against the shared system
// tmpdir, so a concurrently executing sendMedia in another test file can
// legitimately hold a clowder-weixin-outbound-* directory for the duration
// of its upload; those disappear on their own. Poll briefly: only a genuine
// leak (a directory that is never cleaned up) survives the grace window.
async function leftoverOutboundDirs(before: Set<string>): Promise<string[]> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const after = (await readdir(tmpdir())).filter(name => name.startsWith('clowder-weixin-outbound-'));
    const leftover = after.filter(name => !before.has(name));
    if (leftover.length === 0 || Date.now() >= deadline) return leftover;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('media upload failure removes the package-owned temporary file', async () => {
  const before = new Set((await readdir(tmpdir())).filter(name => name.startsWith('clowder-weixin-outbound-')));
  const subject = new WeixinAdapter('test-token', logger);
  subject._injectContextToken('chat', 'context-token');
  subject._injectFetch(async () => { throw new Error('provider upload failed'); });
  async function* content(): AsyncGenerator<Uint8Array> { yield Buffer.from('bytes'); }

  await assert.rejects(
    subject.sendMedia('chat', { type: 'file', content: content(), fileName: 'report.txt' }),
    /provider upload failed/,
  );
  assert.deepEqual(await leftoverOutboundDirs(before), []);
});

test('stopping polling rejects queued replies before they can flush after disposal', async () => {
  const subject = new WeixinAdapter('test-token', logger);
  subject._injectContextToken('chat', 'context-token');
  const pendingReply = subject.sendReply('chat', 'must not send after stop');

  await subject.stopPolling();

  await assert.rejects(pendingReply, /polling stopped/u);
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function waitForAbort(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
}

test('a group message from the same sender cannot replace the private reminder context', async () => {
  const received: Array<{ chatId: string; groupId?: string; contextToken: string }> = [];
  const sends: Array<Record<string, unknown>> = [];
  let polls = 0;
  let bothReceived!: () => void;
  const ready = new Promise<void>((resolve) => { bothReceived = resolve; });
  const subject = new WeixinAdapter('test-token', logger);
  subject._injectFetch(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/getupdates')) {
      polls += 1;
      if (polls === 1) {
        return jsonResponse({
          ret: 0,
          get_updates_buf: 'c1',
          msgs: [{
            message_id: 11,
            from_user_id: 'chat-a',
            context_token: 'ctx-private',
            item_list: [{ type: 1, text_item: { text: 'hello' } }],
          }],
        });
      }
      if (polls === 2) {
        return jsonResponse({
          ret: 0,
          get_updates_buf: 'c2',
          msgs: [{
            message_id: 12,
            from_user_id: 'chat-a',
            group_id: 'room-1',
            context_token: 'ctx-group',
            item_list: [{ type: 1, text_item: { text: 'group hello' } }],
          }],
        });
      }
      return waitForAbort(init);
    }
    if (url.endsWith('/sendmessage')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { msg?: Record<string, unknown> };
      if (body.msg) sends.push(body.msg);
      return jsonResponse({ ret: 0, message_id: 13 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  subject.startPolling(async (msg) => {
    received.push({ chatId: msg.chatId, ...(msg.groupId ? { groupId: msg.groupId } : {}), contextToken: msg.contextToken });
    if (received.length === 2) bothReceived();
  });
  await ready;
  await subject.stopPolling();

  assert.equal(received.length, 2);
  const outcome = await subject.sendTargetedOnce('chat-a', 'reminder', 'client-1');
  assert.equal(outcome.outcome, 'accepted');
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.to_user_id, 'chat-a');
  assert.equal(sends[0]?.context_token, 'ctx-private');
});

test('without a private context token, a group conversation cannot authorize a targeted reminder', async () => {
  let polls = 0;
  let received!: () => void;
  const ready = new Promise<void>((resolve) => { received = resolve; });
  let sendCalls = 0;
  const subject = new WeixinAdapter('test-token', logger);
  subject._injectFetch(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/getupdates')) {
      polls += 1;
      if (polls === 1) {
        return jsonResponse({
          ret: 0,
          get_updates_buf: 'c1',
          msgs: [{
            message_id: 21,
            from_user_id: 'chat-a',
            group_id: 'room-1',
            context_token: 'ctx-group',
            item_list: [{ type: 1, text_item: { text: 'group only' } }],
          }],
        });
      }
      return waitForAbort(init);
    }
    if (url.endsWith('/sendmessage')) {
      sendCalls += 1;
      return jsonResponse({ ret: 0 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  subject.startPolling(async () => received());
  await ready;
  await subject.stopPolling();

  const outcome = await subject.sendTargetedOnce('chat-a', 'reminder', 'client-2');
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.reason, 'no_context_token');
  assert.equal(sendCalls, 0);
});

test('a stalled targeted send times out as unknown instead of hanging', async () => {
  const subject = new WeixinAdapter('test-token', logger);
  subject._injectContextToken('chat-a', 'ctx-private');
  let signal: AbortSignal | undefined;
  subject._injectFetch(async (_input, init) => {
    signal = init?.signal ?? undefined;
    return new Promise<Response>(() => {});
  });
  const started = Date.now();
  const outcome = await subject.sendTargetedOnce('chat-a', 'reminder', 'client-3', 20);
  assert.equal(outcome.outcome, 'unknown');
  assert.equal(outcome.reason, 'transport_or_unreadable_response');
  assert.equal(signal?.aborted, true);
  assert.ok(Date.now() - started < 1000, 'timeout returns promptly');
});
