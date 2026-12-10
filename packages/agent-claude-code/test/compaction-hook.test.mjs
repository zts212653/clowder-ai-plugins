import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { printEnvironment, printSettings } from '../src/print-profile.mjs';

test('signed compaction settings invoke both bounded callbacks from an external workspace', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'claude-packaged-hook-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const seen = [];
  const server = createServer(async (request, response) => {
    const chunks = await Array.fromAsync(request);
    seen.push({
      method: request.method,
      url: request.url,
      carrier: request.headers['x-clowder-compaction-carrier'],
      id: request.headers['x-invocation-id'],
      authenticated: request.headers['x-callback-token'] === 'fixture-token-private',
      body: Buffer.concat(chunks).toString(),
    });
    response.end(JSON.stringify(request.method === 'POST' ? { contextEpoch: { status: 'observed' } }
      : { postCompact: { status: 'projected', contextPacket: 'fixture cold packet' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const script = fileURLToPath(new URL('../assets/compaction-hook.mjs', import.meta.url));
  const credentialFile = join(workspace, 'fixture.json');
  await writeFile(credentialFile, JSON.stringify({ invocationId: 'fixture-turn', callbackToken: 'fixture-token-private' }));
  const compactionHook = { script, apiUrl: 'http://127.0.0.1:' + server.address().port, productName: 'Fixture' };
  const launch = { compactionHook, credentialFile, invocationId: 'fixture-turn', hostHome: workspace, accountMode: 'native' };
  const settings = JSON.parse(await printSettings(launch, []));
  assert.match(settings.hooks.PreCompact[0].hooks[0].command, /compaction-hook\.mjs' pre$/);
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /compaction-hook\.mjs' post$/);
  assert.equal(settings.disableAllHooks, undefined);
  assert.equal(JSON.parse(await printSettings({ ...launch, readOnly: true }, [])).hooks, undefined);

  async function invoke(phase, overrides) {
    const child = spawn(process.execPath, [script, phase], {
      cwd: workspace, env: { ...printEnvironment(launch, process.env), ...overrides },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stdin.end(JSON.stringify({ session_id: 'fixture/id', trigger: 'manual' }));
    const [[code], stdout, stderr] = await Promise.all([
      once(child, 'close'), Array.fromAsync(child.stdout), Array.fromAsync(child.stderr),
    ]);
    return { code, text: Buffer.concat(stdout).toString(), error: Buffer.concat(stderr).toString() };
  }
  assert.match((await invoke('pre')).text, /Fixture recorded this invocation context compaction/);
  assert.match((await invoke('post')).text, /fixture cold packet/);
  const stale = await invoke('post', { CAT_CAFE_INVOCATION_ID: 'old-turn' });
  assert.equal(stale.code, 1);
  assert.doesNotMatch(stale.error, /fixture-token-private/);
  assert.deepEqual(seen, [
    {
      method: 'POST', url: '/api/sessions/seal', carrier: 'f296-node-v1', id: 'fixture-turn',
      authenticated: true, body: '{"cliSessionId":"fixture/id","reason":"claude-code-compact-manual"}',
    },
    {
      method: 'GET', url: '/api/sessions/latest-digest?cliSessionId=fixture%2Fid', carrier: 'f296-node-v1',
      id: 'fixture-turn', authenticated: true, body: '',
    },
  ]);
});
