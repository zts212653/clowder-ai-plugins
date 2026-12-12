import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import plugin from '../src/index.mjs';
import { resolveCommandFile } from '../src/config.mjs';
import { createHarness, pidAlive, readJsonLines, waitFor } from './fixtures/harness.mjs';

const helper = fileURLToPath(new URL('../dist/native-helper.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/fake-codeagent-serve.mjs', import.meta.url));

const PLANS = {
  'serve-detect': 'detect',
  'serve-catalog': 'catalog',
  'serve-open': 'check',
  'serve-open-read-only': 'check',
  'serve-turn': 'turn',
  'serve-turn-read-only': 'turn',
  'serve-compact': 'compact',
  'local-history-list': 'history',
  'local-history-inspect': 'history',
};

async function activate(t, options = {}) {
  const activation = plugin.create().start();
  t.after(() => activation.stop());
  const harness = await createHarness(t, { helper, plans: PLANS, fixture, ...options });
  return Object.assign(harness, { actions: activation.actions, context: { nativeRuntime: harness.runtime } });
}

const scoped = (h, timeoutMs = 60_000) => ({ ...h.context, signal: AbortSignal.timeout(timeoutMs) });

test('a present CLI with a failing probe is unavailable, not absent', async (t) => {
  const h = await activate(t);
  const failed = join(h.root, 'broken-probe.mjs');
  await writeFile(failed, 'process.exitCode = 1;');
  h.launch.args = [failed];
  const result = await h.actions['codeagent.detect']({}, scoped(h));
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'codeagent_cli_unreachable');
});

test('standalone CodeAgent.exe is not its own IDE companion', async (t) => {
  const h = await activate(t);
  const exe = join(h.root, 'CodeAgent.exe');
  await writeFile(exe, '');
  assert.equal(resolveCommandFile(exe), exe);
  const resources = join(h.root, 'resources');
  await mkdir(resources);
  await writeFile(join(resources, 'app.asar'), '');
  assert.equal(resolveCommandFile(exe), '');
});

test('codeagent detect reports install, login and readiness from the native CLI', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  assert.deepEqual(await h.actions['codeagent.detect']({}, scoped(h, 30_000)), {
    status: 'login-required',
    version: '1.2616.0',
    supportsNativeTool: true,
  });

  await writeFile(
    join(h.profileHome, '.cac', 'settings.json'),
    JSON.stringify({ model: 'fixture-model', env: { ANTHROPIC_AUTH_TOKEN: 'fixture-token' } }),
  );
  assert.deepEqual(await h.actions['codeagent.detect']({}, scoped(h, 30_000)), {
    status: 'ready',
    version: '1.2616.0',
    supportsNativeTool: true,
    configuredModel: 'fixture-model',
  });
});

test('codeagent leaves a CLI-only installation to the CLI adapter', async (t) => {
  const h = await activate(t, { fixture: fileURLToPath(new URL('./fixtures/fake-codeagent-cli.mjs', import.meta.url)) });
  assert.deepEqual(await h.actions['codeagent.detect']({}, scoped(h)), {
    status: 'unavailable', reason: 'codeagent_serve_unsupported',
  });
});

test('codeagent detect reports not-installed for an absent executable', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  h.launch.command = join(h.root, 'missing-codeagent');
  assert.deepEqual(await h.actions['codeagent.detect']({}, scoped(h, 30_000)), {
    status: 'not-installed',
    reason: 'codeagent_binary_not_found',
  });
});

test('codeagent catalog uses live serve models and falls back to the local cache', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  assert.deepEqual(await h.actions['codeagent.catalog']({}, scoped(h)), {
    status: 'live',
    models: [{ value: 'fixture-provider/fixture-model', label: 'Fixture Model (Fixture Provider)' }],
  });

  h.env.FAKE_CODEAGENT_PROVIDERS_STATUS = '500';
  await writeFile(
    join(h.profileHome, '.cac.json'),
    JSON.stringify({ customModels: [{ id: 'cached-model', displayName: 'Cached Model' }] }),
  );
  assert.deepEqual(await h.actions['codeagent.catalog']({}, scoped(h)), {
    status: 'configured',
    models: [{ value: 'cached-model', label: 'Cached Model' }],
  });
});

test('codeagent openSession binds, resumes and rejects unavailable native sessions', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h);
  assert.deepEqual(
    await h.actions['codeagent.openSession']({ sessionId: 'fresh', instructions: 'fixture identity' }, context),
    { ok: true, binding: { state: 'pending_first_input' } },
  );

  const nativeId = 'fixture-resume-1234';
  await mkdir(join(h.profileHome, '.cac', 'projects', 'fixture-project'), { recursive: true });
  await writeFile(join(h.profileHome, '.cac', 'projects', 'fixture-project', `${nativeId}.jsonl`), '');
  assert.deepEqual(
    await h.actions['codeagent.openSession'](
      { sessionId: 'resume', instructions: 'fixture identity', resume: { nativeSessionId: nativeId } },
      context,
    ),
    { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } },
  );

  const missing = await h.actions['codeagent.openSession'](
    { sessionId: 'missing', instructions: 'fixture identity', resume: { nativeSessionId: 'fixture-missing-9999' } },
    context,
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'resume_unavailable');

  assert.deepEqual(
    await h.actions['codeagent.openSession'](
      { sessionId: 'malformed', instructions: 'fixture identity', resume: { nativeSessionId: 'not a session' } },
      context,
    ),
    { ok: false, code: 'resume_unavailable', reason: 'Invalid CodeAgent session ID' },
  );
});

test('codeagent startTurn streams text, thinking, tools and usage with shadow-home MCP', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: {
      FAKE_CODEAGENT_EXPECT_MCP: '["fixture-mcp"]',
      FAKE_CODEAGENT_EXPECT_APPEND: 'fixture identity\n\nfixture system',
      FAKE_CODEAGENT_EXPECT_IMAGES: '1',
      FAKE_CODEAGENT_EXPECT_PERMISSION_MODE: 'bypassPermissions',
    },
    launch: {
      model: 'fixture-provider/fixture-model',
      systemPrompt: 'fixture system',
      mcpConfiguration: { mcpServers: { 'fixture-mcp': { command: 'fixture-command' } } },
    },
  });
  const imagePath = join(h.root, 'fixture.png');
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  h.launch.messageImagePaths = [imagePath];
  h.env.FAKE_CODEAGENT_PID_LOG = join(h.root, 'serve-pids.log');

  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent.openSession']({ sessionId: 'turn', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent.startTurn']({ sessionId: 'turn', invocationId: 'inv-1', prompt: 'fixture prompt' }, context),
  );
  assert.equal(events[0].type, 'native_bound');
  assert.match(events[0].nativeSessionId, /^fixture-/);
  assert.deepEqual(events.slice(1), [
    { type: 'thinking', text: 'considering' },
    { type: 'output', text: 'fixture ' },
    { type: 'output', text: 'answer' },
    { type: 'tool_call', callId: 'call-1', name: 'Read', input: { file_path: 'fixture.txt' } },
    { type: 'tool_result', callId: 'call-1', status: 'ok', output: 'tool output' },
    {
      type: 'done',
      outcome: 'completed',
      messageUsage: {
        inputTokens: 8,
        lastTurnInputTokens: 8,
        outputTokens: 7,
        totalTokens: 15,
        cacheReadTokens: 3,
        cacheCreationTokens: 2,
      },
    },
  ]);
  assert.deepEqual(h.recorded[0], {
    nativeInstructions: 'fixture identity',
    appendInstructions: 'fixture system',
    declaredServerNames: ['fixture-mcp'],
  });

  const pids = (await readFile(h.env.FAKE_CODEAGENT_PID_LOG, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map(Number);
  assert.ok(pids.length >= 1);
  assert.ok(
    await waitFor(() => pids.every((pid) => !pidAlive(pid)), { timeoutMs: 10_000 }),
    'serve process tree survived the turn',
  );
});

test('codeagent startTurn keeps read-only turns isolated from MCP and write tools', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    readOnly: true,
    env: {
      FAKE_CODEAGENT_EXPECT_READONLY: '1',
      FAKE_CODEAGENT_EXPECT_MCP: '[]',
      FAKE_CODEAGENT_EXPECT_APPEND: 'fixture identity',
      FAKE_CODEAGENT_EXPECT_PERMISSION_MODE: 'plan',
    },
    launch: { mcpConfiguration: { mcpServers: { 'fixture-mcp': { command: 'fixture-command' } } } },
  });
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent.openSession']({ sessionId: 'ro', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent.startTurn']({ sessionId: 'ro', invocationId: 'inv-ro', prompt: 'fixture prompt' }, context),
  );
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).outcome, 'completed');
  assert.deepEqual(h.recorded[0], {
    nativeInstructions: 'fixture identity',
    declaredServerNames: [],
  });
});

test('codeagent approval bridge allows and rejects native permission requests', { timeout: 120_000 }, async (t) => {
  const requests = [];
  let decision = { decisionId: 'allow_once' };
  const bridge = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const text = JSON.stringify(decision);
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      response.end(text);
    });
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  t.after(() => bridge.close());
  const port = bridge.address().port;

  const run = async (name, picked) => {
    decision = picked;
    const h = await activate(t, { env: { FAKE_CODEAGENT_PERMISSION: '1' } });
    h.env.FAKE_CODEAGENT_PERMISSION_LOG = join(h.root, 'permissions.log');
    h.launch.executionPreferences = { workspaceWriteApproval: 'ask_user' };
    h.launch.approvalBridgeFile = join(h.root, 'bridge.json');
    await writeFile(
      h.launch.approvalBridgeFile,
      JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'bridge-token' }),
    );
    const context = scoped(h);
    assert.equal(
      (await h.actions['codeagent.openSession']({ sessionId: name, instructions: 'fixture identity' }, context)).ok,
      true,
    );
    const events = await Array.fromAsync(
      h.actions['codeagent.startTurn']({ sessionId: name, invocationId: `inv-${name}`, prompt: 'fixture prompt' }, context),
    );
    assert.equal(events.at(-1).outcome, 'completed');
    return readJsonLines(h.env.FAKE_CODEAGENT_PERMISSION_LOG);
  };

  assert.deepEqual(await run('allow', { decisionId: 'allow_once' }), [{ id: 'perm-1', reply: 'once' }]);
  assert.deepEqual(await run('reject', { approved: false, reason: 'denied by fixture' }), [
    { id: 'perm-1', reply: 'reject', message: 'denied by fixture' },
  ]);
  assert.equal(requests[0].callId, 'call-perm');
  assert.equal(requests[0].token, 'bridge-token');
  assert.ok(typeof requests[0].conversationId === 'string' && requests[0].conversationId.length > 0);
});

test('codeagent cancel forwards to the native abort endpoint and ends cancelled', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_SLOW: '1' } });
  h.env.FAKE_CODEAGENT_ABORT_LOG = join(h.root, 'abort.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent.openSession']({ sessionId: 'cancel', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = h.actions['codeagent.startTurn'](
    { sessionId: 'cancel', invocationId: 'inv-cancel', prompt: 'fixture prompt' },
    context,
  );
  assert.equal((await events.next()).value.type, 'native_bound');
  await events.next();
  assert.deepEqual(await h.actions['codeagent.cancel']({ sessionId: 'cancel', invocationId: 'inv-cancel' }), {
    ok: true,
  });
  const rest = await Array.fromAsync(events);
  assert.equal(rest.at(-1).type, 'done');
  assert.equal(rest.at(-1).outcome, 'cancelled');
  assert.ok(
    await waitFor(async () => (await readJsonLines(h.env.FAKE_CODEAGENT_ABORT_LOG)).length === 1, {
      timeoutMs: 5_000,
    }),
    'native abort endpoint was not called',
  );
});

test('codeagent retries without thinking when the native server rejects thinking_config', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: { FAKE_CODEAGENT_REJECT_THINKING: '1' },
    launch: { executionPreferences: { effort: 'high' } },
  });
  h.env.FAKE_CODEAGENT_PROMPT_LOG = join(h.root, 'prompts.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent.openSession']({ sessionId: 'thinking', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent.startTurn'](
      { sessionId: 'thinking', invocationId: 'inv-thinking', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(events.at(-1).outcome, 'completed');
  const prompts = await readJsonLines(h.env.FAKE_CODEAGENT_PROMPT_LOG);
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[0].thinking_config, { type: 'enabled', budget_tokens: 20000 });
  assert.equal(Object.hasOwn(prompts[1], 'thinking_config'), false);
});

test('codeagent compact calls summarize and publishes the native marker', { timeout: 120_000 }, async (t) => {
  const nativeId = 'fixture-compact-1234';
  const h = await activate(t, {
    env: { FAKE_CODEAGENT_SESSION_IDS: nativeId },
    launch: { nativeSessionId: nativeId },
  });
  h.env.FAKE_CODEAGENT_SUMMARIZE_LOG = join(h.root, 'summarize.log');
  const observed = await h.actions['codeagent.compact']({ sessionId: 'compact' }, scoped(h));
  assert.deepEqual(observed, {
    eventId: 'codeagent_serve:compact:fixture-compact-marker',
    runtimeSessionId: 'compact',
    evidenceRef: 'codeagent/serve/compact/fixture-compact-marker',
  });
  assert.deepEqual(h.compaction, observed);
  assert.deepEqual(await readJsonLines(h.env.FAKE_CODEAGENT_SUMMARIZE_LOG), [
    { providerID: 'fixture-provider', modelID: 'fixture-model' },
  ]);
});

test('codeagent recovers a completed turn from the JSONL transcript after SSE drops', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_DISCONNECT: '1' } });
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent.openSession']({ sessionId: 'drop', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent.startTurn']({ sessionId: 'drop', invocationId: 'inv-drop', prompt: 'fixture prompt' }, context),
  );
  assert.equal(events[0].type, 'native_bound');
  assert.deepEqual(events.slice(1), [
    { type: 'output', text: 'recovered fixture answer' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('codeagent local history actions read the native helper', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  await mkdir(join(h.profileHome, '.cac', 'projects', 'fixture-project'), { recursive: true });
  await writeFile(
    join(h.profileHome, '.cac', 'history.jsonl'),
    JSON.stringify({ sessionId: 'fixture-history-1', project: h.workspace, timestamp: 10, display: 'hello' }) + '\n',
  );
  await writeFile(
    join(h.profileHome, '.cac', 'projects', 'fixture-project', 'fixture-history-1.jsonl'),
    [
      JSON.stringify({ type: 'user', cwd: h.workspace, message: { content: 'hello' } }),
      JSON.stringify({
        type: 'assistant',
        cwd: h.workspace,
        message: { content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' },
      }),
    ].join('\n') + '\n',
  );

  h.launch.localSession = { limit: 5 };
  assert.deepEqual(await h.actions['codeagent.listLocalSessions']({ sessionId: 'history', limit: 5 }, scoped(h, 30_000)), {
    sessions: [
      {
        sessionId: 'fixture-history-1',
        clientId: 'acp',
        projectPath: h.workspace,
        firstPrompt: 'hello',
        recentPrompt: 'hello',
        lastActivityAt: 10,
        turnCount: null,
      },
    ],
    limited: false,
  });

  h.launch.localSession = { sessionId: 'fixture-history-1', workspace: h.workspace };
  const inspected = await h.actions['codeagent.inspectLocalSession']({ sessionId: 'history' }, scoped(h, 30_000));
  assert.equal(inspected.sessionId, 'fixture-history-1');
  assert.equal(inspected.clientId, 'acp');
  assert.equal(inspected.historyFile, 'projects/fixture-project/fixture-history-1.jsonl');
});
