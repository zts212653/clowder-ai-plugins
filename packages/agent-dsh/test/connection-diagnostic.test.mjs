import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('../src/native-helper.mjs', import.meta.url));
const model = '["fixture-provider","fixture-model"]';

for (const [check, cause, expected] of [
  ['setup', 'success', { outcome: 'passed', sessionId: 'native-fixture' }],
  ['member', 'success', { outcome: 'passed', sessionId: 'native-fixture' }],
  ['member', 'schema', { outcome: 'failed', reasonCode: 'tool_schema_rejected' }],
  ['setup', 'credentials', { outcome: 'failed', reasonCode: 'dsh_setup_credential_missing' }],
  ['setup', 'read-only', { outcome: 'failed', reasonCode: 'dsh_setup_auth_refresh_required' }],
]) {
  test('signed DSH diagnostic ' + check + ' ' + cause, async (t) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-diagnostic-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const entry = join(root, 'dsh', 'lib', 'bin.js');
    const secretHook = join(root, 'secret-dsh-plugin.mjs');
    const input = join(root, 'input.json');
    const transcript = join(root, 'receipt.json');
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(join(root, 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0-rc.2', type: 'module' }));
    await writeFile(secretHook, 'export {};');
    await writeFile(entry, `
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin });
const send = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const cause = ${JSON.stringify(cause)};
const patch = JSON.parse(readFileSync(process.argv.at(-1), 'utf8'));
const trace = { patch, permission: null, methods: [], servers: null, credential: process.env.FIXTURE_API_KEY };
let promptId;
const values = [{ id: 'model', currentValue: ${JSON.stringify(model)}, options: [{ value: ${JSON.stringify(model)} }] },
  { id: 'reasoning_effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }];
input.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.id === 'permission' && !frame.method) {
    trace.permission = frame.result.outcome;
    writeFileSync(${JSON.stringify(transcript)}, JSON.stringify(trace));
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  trace.methods.push(frame.method);
  if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
  if (frame.method === 'session/new') {
    trace.servers = frame.params.mcpServers;
    send({ id: frame.id, result: { sessionId: 'native-fixture', configOptions: values } });
  }
  if (frame.method === 'session/set_config_option') {
    values[1].currentValue = frame.params.value;
    send({ id: frame.id, result: { configOptions: values } });
  }
  if (frame.method !== 'session/prompt') return;
  const issue = {
    schema: { message: 'Invalid schema for function fixture' },
    credentials: { message: 'llm-deepseek: no API key for provider route "fixture"; store FIXTURE_API_KEY through the credentials service' },
    'read-only': { message: 'Credential store modify failed' },
  }[cause];
  if (issue) {
    send({ id: frame.id, error: { code: -32603, ...issue } });
    return;
  }
  promptId = frame.id;
  send({ id: 'permission', method: 'session/request_permission',
    params: { sessionId: 'native-fixture', options: [{ optionId: 'yes', kind: 'allow_once' }] } });
  const reply = 'DSH_CONNECTION_OK';
  send({ method: 'session/update', params: { sessionId: 'native-fixture', update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply },
  } } });
});
`);
    const servers = check === 'member' ? [{ name: 'definitions-only', command: process.execPath, args: [], env: [] }] : [];
    await writeFile(input, JSON.stringify({
      runHome: root, secretHook,
      startup: {
        args: [entry, '--profile', 'acp'], env: { DSH_HOME: root }, credentialNames: { FIXTURE_API_KEY: 'AGENT_ADAPTER_SLOT_0' },
        recipe: { command: await realpath(process.execPath), cwd: root, check, servers, preferences: { model, effort: 'high' } },
      },
    }));
    const result = await run(process.execPath, [helper, 'diagnostic'], {
      env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: input, AGENT_ADAPTER_SLOT_0: 'synthetic-slot-value' },
      timeout: 10_000, windowsHide: true,
    });
    assert.deepEqual(JSON.parse(result.stdout), expected);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-slot-value/);
    if (cause !== 'success') return;
    const receipt = JSON.parse(await readFile(transcript, 'utf8'));
    assert.equal(receipt.patch[0].insert[0].name, pathToFileURL(secretHook).href);
    assert.deepEqual(receipt.patch[2].config, { provider: 'fixture-provider', model: 'fixture-model' });
    assert.ok(receipt.patch[2].inject.includes('catCafeSecretContent'));
    assert.ok(receipt.patch[2].inject.includes('clowderConnectionCheckReady'));
    const guard = await import(receipt.patch[1].insert[0].name);
    let verdict;
    guard.apply({ tools: { guard: (rule) => { verdict = rule(); } }, provide() {} });
    assert.equal(verdict, 'clowder_connection_check_tools_disabled');
    assert.deepEqual(receipt.permission, { outcome: 'cancelled' });
    assert.deepEqual(receipt.servers, servers);
    assert.deepEqual(receipt.methods, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);
    assert.equal(receipt.credential, 'synthetic-slot-value');
  });
}
