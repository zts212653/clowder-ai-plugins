import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import plugin from '../../src/index.mjs';
import { createHarness, pidAlive, waitFor } from '../fixtures/harness.mjs';

const helper = fileURLToPath(new URL('../../dist/cli-helper.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/fake-codeagent-cli.mjs', import.meta.url));

const PLANS = {
  'cli-detect': 'detect',
  'cli-catalog': 'catalog',
  'cli-open': 'check',
  'cli-open-read-only': 'check',
  'cli-turn': 'turn',
  'cli-turn-read-only': 'turn',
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

const readArgs = async (file) =>
  (await readFile(file, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test('a present CLI with a failing probe is unavailable, not absent', async (t) => {
  const h = await activate(t);
  const failed = join(h.root, 'broken-probe.mjs');
  await writeFile(failed, 'process.exitCode = 1;');
  h.launch.args = [failed];
  const result = await h.actions['codeagent-cli.detect']({}, scoped(h));
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'codeagent_cli_unreachable');
});

test('a Node launcher without the client script is unavailable before it can consume conversation input', async (t) => {
  const h = await activate(t);
  for (const args of [[], ['-']]) {
    h.launch.args = args;
    const result = await h.actions['codeagent-cli.detect']({}, scoped(h));
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, 'codeagent_cli_entry_missing');
  }
});

test('codeagent-cli detect reports install and login state', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'login-required',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });

  await writeFile(
    join(h.profileHome, '.cac', '.credentials.json'),
    JSON.stringify({ oauthAccount: { email: 'fixture@example.invalid' } }),
  );
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'ready',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
});

test('a valid models -v response confirms CLI when a launcher rejects both metadata flags', async (t) => {
  const h = await activate(t);
  const client = join(h.root, 'catalog-only.mjs');
  await writeFile(client, "if (process.argv.slice(2).join(' ') === 'models -v') console.log(JSON.stringify([{id:'available'}])); else process.exitCode = 2;");
  h.launch.args = [client];
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h)), {
    status: 'login-required',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
  const catalog = await h.actions['codeagent-cli.catalog']({}, scoped(h));
  assert.equal(catalog.status, 'live');
  assert.deepEqual(catalog.models, [{ value: 'available', label: 'available' }]);
});

test('CLI catalog lists live models even when help omits models and the cache only knows the default', async (t) => {
  const models = Array.from({ length: 17 }, (_, i) => ({ value: 'model-' + i, label: 'Model ' + i }));
  const rows = [...models, { id: 'model-1' }, null, 'default', { value: '' }];
  const h = await activate(t, { env: { FAKE_CODEAGENT_MODELS: JSON.stringify(rows) } });
  await writeFile(join(h.profileHome, '.cac', 'settings.json'), JSON.stringify({ model: 'model-0' }));
  const result = await h.actions['codeagent-cli.catalog']({}, scoped(h));
  assert.equal(result.status, 'live');
  assert.deepEqual(result.models, models);
  assert.equal(result.defaultModel, 'model-0');
});

test('CLI catalog keeps the configured model when the client prints non-JSON output', async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_MODELS: 'unknown command' } });
  await writeFile(join(h.profileHome, '.cac', 'settings.json'), JSON.stringify({ model: 'cached' }));
  const result = await h.actions['codeagent-cli.catalog']({}, scoped(h));
  assert.equal(result.status, 'configured');
  assert.deepEqual(result.models, [{ value: 'cached', label: 'cached' }]);
});

test('codeagent-cli catalog falls back to the local model cache', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  await writeFile(
    join(h.profileHome, '.cac', 'settings.json'),
    JSON.stringify({ model: 'fixture-model' }),
  );
  assert.deepEqual(await h.actions['codeagent-cli.catalog']({}, scoped(h)), {
    status: 'configured',
    models: [{ value: 'fixture-model', label: 'fixture-model' }],
    defaultModel: 'fixture-model',
    defaultModelLabel: 'fixture-model',
    defaultModelSource: 'tool_config',
  });
});

test('codeagent-cli openSession binds, resumes and rejects unavailable transcripts', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h);
  assert.deepEqual(
    await h.actions['codeagent-cli.openSession']({ sessionId: 'fresh', instructions: 'fixture identity' }, context),
    { ok: true, binding: { state: 'pending_first_input' } },
  );

  const nativeId = 'fixture-cli-resume-1';
  await mkdir(join(h.profileHome, '.cac', 'projects', 'fixture-project'), { recursive: true });
  await writeFile(join(h.profileHome, '.cac', 'projects', 'fixture-project', `${nativeId}.jsonl`), '');
  assert.deepEqual(
    await h.actions['codeagent-cli.openSession'](
      { sessionId: 'resume', instructions: 'fixture identity', resume: { nativeSessionId: nativeId } },
      context,
    ),
    { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } },
  );

  const missing = await h.actions['codeagent-cli.openSession'](
    { sessionId: 'missing', instructions: 'fixture identity', resume: { nativeSessionId: 'fixture-cli-missing' } },
    context,
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'resume_unavailable');
});

test('codeagent-cli startTurn builds print mode flags and streams records', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: {
      FAKE_CODEAGENT_CLI_EXPECT_MCP: '["fixture-mcp"]',
      FAKE_CODEAGENT_CLI_EXPECT_APPEND: 'fixture identity\n\nfixture system',
      FAKE_CODEAGENT_CLI_EXPECT_ADD_DIR: '1',
    },
    launch: {
      systemPrompt: 'fixture system',
      mcpConfiguration: { mcpServers: { 'fixture-mcp': { command: 'fixture-command' } } },
    },
  });
  const imagePath = join(h.root, 'fixture.png');
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  h.launch.messageImagePaths = [imagePath];
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'args.log');

  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'turn', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'turn', invocationId: 'inv-1', prompt: 'Identity: fixture\nfixture prompt' },
      context,
    ),
  );
  assert.equal(events[0].type, 'native_bound');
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
        inputTokens: 10,
        lastTurnInputTokens: 10,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheCreationTokens: 2,
        numTurns: 1,
      },
    },
  ]);
  assert.deepEqual(h.recorded[0], {
    nativeInstructions: 'fixture identity',
    appendInstructions: 'fixture system',
    promptSuffix: `\n\n[Local image path: ${imagePath}]`,
    declaredServerNames: ['fixture-mcp'],
  });

  const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--include-partial-messages'));
  assert.ok(args.includes('--disable-update'));
  assert.ok(args.includes('--skip-safe-check'));
  assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), [
    '--permission-mode',
    'bypassPermissions',
  ]);
  assert.ok(args.includes('--mcp-config'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--append-system-prompt-file'));
  assert.deepEqual(args.slice(args.indexOf('--add-dir'), args.indexOf('--add-dir') + 2), [
    '--add-dir',
    h.root,
  ]);
});

test('codeagent-cli read-only turns restrict tools and skip MCP', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    readOnly: true,
    env: {
      FAKE_CODEAGENT_CLI_EXPECT_READONLY: '1',
      FAKE_CODEAGENT_CLI_EXPECT_APPEND: 'fixture identity',
    },
  });
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'args.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'ro', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'ro', invocationId: 'inv-ro', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(events.at(-1).outcome, 'completed');
  assert.deepEqual(h.recorded[0], {
    nativeInstructions: 'fixture identity',
    declaredServerNames: [],
  });

  const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  const modeAt = args.indexOf('--permission-mode');
  assert.deepEqual(args.slice(modeAt, modeAt + 2), ['--permission-mode', 'plan']);
  const toolsAt = args.indexOf('--tools');
  assert.deepEqual(args.slice(toolsAt, toolsAt + 2), ['--tools', '']);
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args.includes('--mcp-config'), false);
});

test('codeagent-cli trims flags missing from the 1.2605 help output', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: { FAKE_CODEAGENT_CLI_LEGACY: '1' },
    launch: { systemPrompt: 'fixture system' },
  });
  h.env.FAKE_CODEAGENT_CLI_VERSION = '1.2605.0';
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'args.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'legacy', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'legacy', invocationId: 'inv-legacy', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(events[0].type, 'native_bound');
  assert.deepEqual(events.slice(1, 5), [
    { type: 'output', text: 'fixture answer' },
    { type: 'tool_call', callId: 'call-1', name: 'Read', input: { file_path: 'fixture.txt' } },
    { type: 'tool_result', callId: 'call-1', status: 'ok', output: 'tool output' },
    {
      type: 'done',
      outcome: 'completed',
      messageUsage: {
        inputTokens: 10,
        lastTurnInputTokens: 10,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheCreationTokens: 2,
        numTurns: 1,
      },
    },
  ]);

  const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  for (const dropped of ['--include-partial-messages', '--disable-update', '--skip-safe-check']) {
    assert.equal(args.includes(dropped), false, `${dropped} should be filtered out`);
  }
  assert.ok(args.includes('--append-system-prompt-file'));
});

test('codeagent-cli degrades to plain text when the build ignores stream-json', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_CLI_PLAIN: '1', FAKE_CODEAGENT_CLI_LEGACY: '1' } });
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'plain', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'plain', invocationId: 'inv-plain', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.deepEqual(events, [
    { type: 'output', text: 'legacy plain answer\n' },
    { type: 'output', text: 'second line\n' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('CLI keeps extension diagnostics out of chat and identifies incomplete turns', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  for (const [failure, code] of [
    ['extension', 'codeagent_extension_unavailable'],
    ['truncated', 'codeagent_cli_missing_result'],
    ['exit', 'codeagent_cli_exit'],
    ['warning', null],
  ]) {
    h.env.FAKE_CODEAGENT_CLI_FAILURE = failure;
    const sessionId = 'case-' + failure;
    const opened = await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture' }, context);
    assert.equal(opened.ok, true);
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn']({ sessionId, invocationId: 'turn-' + failure, prompt: 'fixture' }, context),
    );
    assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-detail|fixture-package|npm 插件/);
    const errors = events.filter((event) => event.type === 'error');
    assert.deepEqual(errors.map((event) => event.code), code ? [code] : []);
    assert.equal(events.at(-1).outcome, code ? 'failed' : 'completed');
    if (code) {
      assert.equal(errors[0].disposition, 'terminal');
      assert.ok(errors[0].message.length);
      assert.equal(events.at(-1).errorCode, code);
    }
    if (failure === 'exit') assert.match(errors[0].message, /7/);
    if (failure === 'warning') assert.ok(events.some((event) => event.type === 'tool_result'));
  }
});

test('codeagent-cli cancel aborts the helper process tree', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: { FAKE_CODEAGENT_CLI_SLOW: '1' },
  });
  h.env.FAKE_CODEAGENT_CLI_PID_LOG = join(h.root, 'cli-pids.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'cancel', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = h.actions['codeagent-cli.startTurn'](
    { sessionId: 'cancel', invocationId: 'inv-cancel', prompt: 'fixture prompt' },
    context,
  );
  assert.equal((await events.next()).value.type, 'native_bound');
  assert.deepEqual(await events.next(), { value: { type: 'output', text: 'slow ' }, done: false });
  assert.deepEqual(await h.actions['codeagent-cli.cancel']({ sessionId: 'cancel', invocationId: 'inv-cancel' }), {
    ok: true,
  });
  const rest = await Array.fromAsync(events);
  assert.deepEqual(rest.at(-1), { type: 'done', outcome: 'cancelled' });

  const pids = (await readFile(h.env.FAKE_CODEAGENT_CLI_PID_LOG, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map(Number);
  assert.ok(pids.length >= 1);
  assert.ok(await waitFor(() => pids.every((pid) => !pidAlive(pid)), { timeoutMs: 10_000 }), 'CLI child survived');
});
