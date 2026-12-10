import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runIsolatedText } from '../../src/sdk/isolated-text.mjs';
import { startBundledClaudeSdk } from './bundled-adapter.mjs';

const model = 'claude-sonnet-fixture';
const apiKey = 'fixture-secret-never-persist';
const input = { text: 'Reply with the approved summary only.', toolExecutionPolicy: 'none' };
const unavailable = { status: 'unavailable' };

test('logs only coarse local failure diagnostics and keeps the unavailable result public', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(apiKey, { status: 429 }));
  const context = { account: { apiKey, baseUrl: 'https://fixture.example.test', model }, signal: new AbortController().signal };
  assert.deepEqual(await runIsolatedText({ ...input, text: '' }, context), unavailable);
  assert.deepEqual(await runIsolatedText(input, context), unavailable);
  request.mock.mockImplementation(async () => Response.error());
  assert.deepEqual(await runIsolatedText(input, context), unavailable);
  request.mock.mockImplementation(async () => { throw new Error(apiKey); });
  assert.deepEqual(await runIsolatedText(input, context), unavailable);
  request.mock.mockImplementation(async () => new Response(apiKey));
  assert.deepEqual(await runIsolatedText(input, context), unavailable);
  assert.deepEqual(await runIsolatedText(input, { ...context, signal: AbortSignal.abort(new Error(apiKey)) }), unavailable);
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException(apiKey, 'TimeoutError')));
  assert.deepEqual(await runIsolatedText(input, context), unavailable);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['isolated-text-diagnostic invalid_input'],
    ['isolated-text-diagnostic http_error 429'],
    ['isolated-text-diagnostic invalid_response'],
    ['isolated-text-diagnostic request_failed'],
    ['isolated-text-diagnostic invalid_response'],
    ['isolated-text-diagnostic cancelled'],
    ['isolated-text-diagnostic timeout'],
  ]);
});

test('the declared SDK action issues one text-only Messages request in a permission-restricted process', { timeout: 10_000 }, async (t) => {
  const declaration = JSON.parse(await readFile(new URL('../../agent-adapter-v2.json', import.meta.url), 'utf8'));
  const entry = declaration.adapters.find((adapter) => adapter.id === 'claude-sdk');
  assert.ok(entry.operations.includes('runIsolatedText'));
  assert.equal(entry.capabilities.isolatedText, true);
  assert.deepEqual(entry.capabilities.isolatedTextAuth, { protocol: 'anthropic' });

  const requests = [];
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, method: request.method, headers: request.headers,
      body: JSON.parse(Buffer.concat(chunks)) });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ type: 'message', role: 'assistant', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'The approved summary.' }] }));
  });
  t.after(() => fixture.close());
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const baseUrl = 'http://127.0.0.1:' + fixture.address().port + '/gateway';
  const directory = await mkdtemp(join(tmpdir(), 'claude-sdk-isolated-text-'));
  t.after(() => rmdir(directory));
  const configured = process.env.CLOWDER_CLAUDE_SDK_TEST_BUNDLE;
  const entrypoint = configured
    ? pathToFileURL(configured) : new URL('../../dist/entrypoint.mjs', import.meta.url);
  const bootstrap = `
    const { default: plugin } = await import(${JSON.stringify(entrypoint.href)});
    const { actions, stop } = await plugin.create().start({});
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const { input, account } = JSON.parse(Buffer.concat(chunks));
    const result = await actions['claude-sdk.runIsolatedText'](input, { account, signal: new AbortController().signal });
    process.stdout.write(JSON.stringify(result));
    await stop();
  `;
  const worker = spawn(process.execPath, [
    '--permission',
    '--allow-fs-read=' + fileURLToPath(new URL('../../', entrypoint)),
    '--allow-fs-read=' + directory,
    '--input-type=module', '--eval', bootstrap,
  ], { cwd: directory, env: { HOME: directory, USERPROFILE: directory,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  worker.stdin.end(JSON.stringify({ input, account: { apiKey, baseUrl, model } }));
  const [exit, stdout, stderr] = await Promise.all([
    once(worker, 'exit'), Array.fromAsync(worker.stdout), Array.fromAsync(worker.stderr),
  ]);
  assert.equal(exit[0], 0, Buffer.concat(stderr).toString());
  assert.deepEqual(JSON.parse(Buffer.concat(stdout)), { status: 'completed', text: 'The approved summary.' });
  assert.deepEqual(await readdir(directory), []);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/gateway/v1/messages');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].headers['x-api-key'], apiKey);
  assert.equal(requests[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(requests[0].body.model, model);
  assert.deepEqual(requests[0].body.messages, [{ role: 'user', content: input.text }]);
  assert.equal(typeof requests[0].body.system, 'string');
  assert.ok(requests[0].body.max_tokens <= 4_096);
  assert.deepEqual(Object.keys(requests[0].body).sort(), ['max_tokens', 'messages', 'model', 'system']);
});

test('declines unbound or unsafe input and does not retry or follow redirects', { timeout: 10_000 }, async (t) => {
  const { actions, stop } = await startBundledClaudeSdk();
  t.after(stop);
  assert.equal(typeof actions.runIsolatedText, 'function');
  const requests = [];
  const fixture = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === '/redirect/v1/messages') {
      response.writeHead(307, { location: '/redirect-target' }).end();
    } else if (request.url === '/error/v1/messages') {
      response.writeHead(429).end(apiKey);
    } else if (request.url === '/large/v1/messages') {
      response.end(JSON.stringify({ type: 'message', role: 'assistant', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'é'.repeat(40_000) }] }));
    } else if (request.url === '/echo/v1/messages') {
      response.end(JSON.stringify({ type: 'message', role: 'assistant', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Credential: ' + request.headers['x-api-key'] }] }));
    } else if (request.url === '/disconnect/v1/messages') {
      request.socket.destroy();
    } else {
      response.end(JSON.stringify({ type: 'message', role: 'assistant', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', name: 'unexpected' }] }));
    }
  });
  t.after(() => fixture.close());
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const baseUrl = 'http://127.0.0.1:' + fixture.address().port;
  const account = { apiKey, baseUrl, model };
  const signal = new AbortController().signal;
  for (const invalid of [undefined, { ...account, apiKey: '' }, { ...account, model: '' },
    { ...account, baseUrl: 'http://remote.example.test' }, { ...account, baseUrl: baseUrl + '/?credential=untrusted' }]) {
    assert.deepEqual(await actions.runIsolatedText(input, { account: invalid, signal }), unavailable);
  }
  assert.deepEqual(await actions.runIsolatedText({ ...input, toolExecutionPolicy: 'read' }, { account, signal }), unavailable);
  assert.deepEqual(await actions.runIsolatedText({ ...input, text: 'é'.repeat(17_000) }, { account, signal }), unavailable);
  for (const path of ['redirect', 'error', 'large', 'echo', 'disconnect', 'tool']) {
    assert.deepEqual(await actions.runIsolatedText(input, { account: { ...account, baseUrl: baseUrl + '/' + path }, signal }), unavailable);
  }
  assert.deepEqual(await actions.runIsolatedText(input, { account, signal: AbortSignal.abort() }), unavailable);
  assert.deepEqual(requests, [
    '/redirect/v1/messages', '/error/v1/messages', '/large/v1/messages', '/echo/v1/messages', '/disconnect/v1/messages',
    '/tool/v1/messages',
  ]);
});
