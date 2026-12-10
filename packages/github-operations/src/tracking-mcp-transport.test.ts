import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

for (const kind of ['registration', 'migration'] as const) test(`${kind}: real stdio MCP process invokes module action over HTTP and refreshes turn credentials`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracking-stdio-'));
  const credentials = join(dir, 'credentials.json');
  const calls: { invocation: string | string[] | undefined; body: unknown }[] = [];
  const http = createServer(async (request, response) => {
    assert.equal(request.url, '/api/plugin-runtime/action');
    assert.equal(request.headers['x-clowder-plugin-action-token'], 'activation');
    let text = ''; for await (const chunk of request) text += chunk;
    calls.push({ invocation: request.headers['x-invocation-id'], body: JSON.parse(text) });
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ result: { generation: 1 } }));
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address(); assert.ok(address && typeof address !== 'string');
  const client = new Client({ name: 'installed-transport-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./mcp-entrypoint.ts', import.meta.url))],
    cwd: fileURLToPath(new URL('../../../', import.meta.url)), stderr: 'inherit',
    env: { PATH: process.env.PATH ?? '', CAT_CAFE_API_URL: `http://127.0.0.1:${address.port}`,
      CAT_CAFE_CREDENTIAL_FILE: credentials, CLOWDER_PLUGIN_ACTION_TOKEN: 'activation',
      CLOWDER_PLUGIN_ACTION_PATH: '/api/plugin-runtime/action' },
  });
  try {
    await writeFile(credentials, JSON.stringify({ invocationId: 'first', callbackToken: 'token1' }));
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 12);
    const name = kind === 'registration' ? 'cat_cafe_register_pr_tracking' : 'github_bind_migrated_wait';
    const method = kind === 'registration' ? 'github.typed-wait.register-pr' : 'github.migration.bind-wait';
    const args = kind === 'registration' ? { registrationId: 'stable', repoFullName: 'owner/repo', prNumber: 1 }
      : { taskId: 'retained-original-task', expectedDigest: 'a'.repeat(64) };
    assert.equal((await client.callTool({ name, arguments: args })).isError, undefined);
    await writeFile(credentials, JSON.stringify({ invocationId: 'next', callbackToken: 'token2' }));
    assert.equal((await client.callTool({ name, arguments: args })).isError, undefined);
    assert.deepEqual(calls, [
      { invocation: 'first', body: { method, input: args } },
      { invocation: 'next', body: { method, input: args } },
    ]);
    await writeFile(credentials, '{}');
    assert.equal((await client.callTool({ name, arguments: args })).isError, true);
    assert.equal(calls.length, 2);
  } finally {
    await client.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(dir, { recursive: true });
  }
});


test('closing the MCP parent pipe cancels an active request and exits the Windows child', {
  skip: process.platform !== 'win32',
  timeout: 15_000,
}, async () => {
  const deadline = AbortSignal.timeout(8_000);
  const http = createServer((_request, _response) => { /* keep the callback pending until EOF */ });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../dist/mcp-entrypoint.js', import.meta.url)),
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: {
    PATH: process.env.PATH,
    CAT_CAFE_API_URL: `http://127.0.0.1:${address.port}`,
    CAT_CAFE_INVOCATION_ID: 'fixture',
    CAT_CAFE_CALLBACK_TOKEN: 'fixture-token',
    CLOWDER_PLUGIN_ACTION_TOKEN: 'fixture-activation',
    CLOWDER_PLUGIN_ACTION_PATH: '/api/plugin-runtime/action',
  } });
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, 'close');
  const send = (message: Record<string, unknown>) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  try {
    const initialResponse = once(lines, 'line', { signal: deadline });
    send({ id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'closing-parent', version: '1' },
    } });
    const [line] = await initialResponse;
    assert.equal(JSON.parse(line).id, 1);
    send({ method: 'notifications/initialized' });
    const started = once(http, 'request', { signal: deadline });
    send({ id: 2, method: 'tools/call', params: { name: 'cat_cafe_register_pr_tracking',
      arguments: { registrationId: 'stable', repoFullName: 'owner/repo', prNumber: 1 } } });
    await started;
    const stopped = once(child, 'exit', { signal: AbortSignal.timeout(2500) });
    child.stdin.end();
    assert.deepEqual(await stopped, [0, null]);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  }
});
