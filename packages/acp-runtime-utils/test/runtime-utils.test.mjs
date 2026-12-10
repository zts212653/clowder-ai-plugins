import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { readNdjson } from '../src/ndjson.mjs';
import { createAcpStdioRpc } from '../src/stdio-rpc.mjs';
import { projectAcpTools, projectAcpSplitToolUpdates } from '../src/tool-events.mjs';
import { projectAcpContextUsage } from '../src/usage.mjs';

test('ACP stdio preserves UTF-8 across chunk boundaries and reports only normalized errors', { timeout: 2_000 }, async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outbound = [];
  const notifications = [];
  const rpc = createAcpStdioRpc({
    stdout, stderr,
    async write(bytes) { outbound.push(JSON.parse(Buffer.from(bytes).toString())); },
  }, {
    closedMessage: 'ACP pipe closed',
    requestError: (_error, confirmed) => new Error(confirmed ? 'ACP rejected' : 'ACP reply invalid'),
    onPermission: (_id, _params, respond) => respond({ outcome: 'cancelled' }),
    onNotification: (method, params) => notifications.push([method, params]),
  });
  stderr.end('private diagnostics');
  const abort = new AbortController();
  const first = rpc.request('session/load', {}, abort.signal);
  abort.abort();
  await assert.rejects(first, { name: 'AbortError' });

  const second = rpc.request('session/new', { cwd: 'fixture' });
  const payload = Buffer.from([
    '{"id":1,"result":{"sessionId":"stale"}}',
    '{"id":"inbound","method":"session/request_permission","params":{}}',
    '{"method":"session/update","params":{"text":"回合"}}',
    '{"id":2,"result":{"sessionId":"fresh"}}',
    '',
  ].join('\n'));
  const split = payload.indexOf(Buffer.from('回')) + 1;
  stdout.write(payload.subarray(0, split));
  stdout.write(payload.subarray(split));
  assert.deepEqual(await second, { sessionId: 'fresh' });
  assert.deepEqual(notifications, [['session/update', { text: '回合' }]]);
  assert.deepEqual(outbound.at(-1), { jsonrpc: '2.0', id: 'inbound', result: { outcome: { outcome: 'cancelled' } } });

  const rejected = rpc.request('session/prompt', {});
  stdout.write('{"jsonrpc":"2.0","id":3,"error":{"message":"private diagnostics"}}\n');
  await assert.rejects(rejected, { message: 'ACP rejected' });
  const invalid = rpc.request('session/prompt', {});
  stdout.write('{"jsonrpc":"2.0","id":4,"result":null,"error":{"message":"private diagnostics"}}\n');
  await assert.rejects(invalid, { message: 'ACP reply invalid' });
  const pending = rpc.request('session/prompt', {});
  stdout.end();
  await assert.rejects(pending, { message: 'ACP pipe closed' });
});

test('ACP tool projections preserve terminal receipts and their output precedence', () => {
  const update = {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call',
    title: 'read',
    status: 'completed',
    rawInput: { path: 'note.txt' },
    rawOutput: 'raw',
    content: [{ content: { text: 'wrapped' } }, { text: 'text' }],
  };
  const calls = new Map();
  assert.deepEqual([...projectAcpTools(update, calls)], [
    { type: 'tool_call', callId: 'call', name: 'read', input: { path: 'note.txt' } },
    { type: 'tool_result', callId: 'call', status: 'ok', output: 'raw' },
  ]);
  assert.deepEqual([...projectAcpTools(update, calls)], []);
  assert.deepEqual([...projectAcpSplitToolUpdates(update, new Set())], [
    { type: 'tool_call', callId: 'call', name: 'read' },
    { type: 'tool_result', callId: 'call', status: 'ok', output: 'wrapped\ntext' },
  ]);
});

test('ACP context usage validates used and size independently', () => {
  assert.deepEqual(projectAcpContextUsage({ used: 0, size: 0 }), { contextUsedTokens: 0 });
  assert.deepEqual(projectAcpContextUsage({ used: -1, size: 32_000 }), { contextWindowSize: 32_000 });
  assert.deepEqual(projectAcpContextUsage({ used: 13, size: 32_000 }), {
    contextUsedTokens: 13, contextWindowSize: 32_000,
  });
});

test('native NDJSON counts wire bytes across chunks, including an unterminated last record', async () => {
  const bytes = Buffer.from('  \r\n{"text":"输入"}\r\n{"ok":true}');
  const chunks = [...bytes].map((byte) => Buffer.from([byte]));
  assert.deepEqual(await Array.fromAsync(readNdjson(chunks, 18)), [
    { text: '输入' },
    { ok: true },
  ]);
  await assert.rejects(Array.fromAsync(readNdjson(chunks, 16)), /record exceeds its byte limit/);
  const fragment = JSON.stringify({ text: 'x'.repeat(100_000) });
  assert.deepEqual(await Array.fromAsync(readNdjson([
    Buffer.from(fragment.slice(0, 37_000)),
    Buffer.from(fragment.slice(37_000, 90_000)),
    Buffer.from(fragment.slice(90_000) + '\n'),
  ])), [JSON.parse(fragment)]);
});
