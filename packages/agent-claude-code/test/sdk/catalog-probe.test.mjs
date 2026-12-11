import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseClaudeStableVersion, runClaudeCatalog } from '../../src/sdk/declared-catalog.mjs';
import { readClaudeSdkCatalog } from '../../src/sdk/catalog-probe.mjs';
import { createClaudeSdkAdapter } from '../../src/sdk/index.mjs';

const sdkPath = process.env.CLOWDER_CLAUDE_SDK_TEST_ENTRY;
const sdkUrl = sdkPath ? pathToFileURL(sdkPath).href : import.meta.resolve('@anthropic-ai/claude-agent-sdk');
assert.equal(JSON.parse(readFileSync(new URL('./package.json', sdkUrl), 'utf8')).version, '0.3.285');
const { query } = await import(sdkUrl);
const scope = { requestId: 'catalog-fixture', cwd: process.cwd(),
  environmentDefaults: { model: 'env-model', effort: 'max', SYNTHETIC_AUTH: 'never-forward-token' } };
const model = { value: 'opus', displayName: 'Opus', description: 'Protocol fixture', resolvedModel: 'claude-opus-4-6',
  supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'], credential: 'never-forward-provider' };

test('catalog rejects missing scope and process grant before any configuration read', async () => {
  const unexpected = () => assert.fail('invalid catalog scope must not cross the SDK boundary');
  const context = { signal: new AbortController().signal, nativeRuntime: { openProcess: unexpected } };
  await assert.rejects(readClaudeSdkCatalog(unexpected, { ...scope, cwd: '../outside' }, context),
    /catalog.*unavailable/i);
  await assert.rejects(readClaudeSdkCatalog(unexpected, scope, { signal: context.signal }),
    /catalog.*unavailable/i);
});

test('the activated adapter uses the locked SDK through the approved process and only returns catalog fields', { timeout: 10_000 }, async () => {
  const stdout = new PassThrough();
  const exited = Promise.withResolvers();
  const frames = [];
  let stopped = false;
  let calls = 0;
  let pending = '';
  const context = { signal: new AbortController().signal, nativeRuntime: {
    async openProcess({ hostSessionId, args }) {
      calls++;
      assert.equal(hostSessionId, scope.requestId);
      assert.deepEqual(args, [
        '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--tools', '',
        '--setting-sources=', '--strict-mcp-config', '--permission-mode', 'plan',
        '--no-session-persistence',
      ]);
      return {
        stdout,
        stderr: Readable.from([Buffer.from('never-forward-stderr')]),
        async write(chunk) {
          const lines = (pending + Buffer.from(chunk).toString()).split('\n');
          pending = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const frame = JSON.parse(line);
            frames.push(frame);
            assert.equal(frame.type, 'control_request');
            assert.equal(frame.request.subtype, 'initialize');
            stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
              response: { commands: [], models: [model], account: { token: 'never-forward-account' }, output_style: 'default' },
            } }) + '\n');
          }
        },
        async endInput() {},
        exit: (async function* () { yield await exited.promise; })(),
        async terminate() { stopped = true; stdout.end(); exited.resolve({ code: 0, signal: null }); },
      };
    },
  } };
  const adapter = createClaudeSdkAdapter(query);
  const response = await adapter.actions.catalog(scope, context);
  assert.equal(calls, 1);
  assert.equal(stopped, true);
  assert.deepEqual(frames.map((frame) => frame.request.subtype), ['initialize']);
  assert.deepEqual(response, {
    status: 'live',
    models: [{ value: 'opus', label: 'Opus', description: 'Protocol fixture', resolvedModel: 'claude-opus-4-6',
      efforts: ['low', 'medium', 'high', 'max'].map((value) => ({ value, label: value })) }],
    defaultModel: 'env-model', defaultModelLabel: 'env-model', defaultModelSource: 'tool_config',
    defaultEffort: 'max', defaultEffortLabel: 'max', defaultEffortSource: 'tool_config',
    selectedModel: 'env-model', selectedEffort: 'max', selectedEffortLabel: 'max',
    selectedEffortSource: 'tool_config',
  });
  assert.ok(!JSON.stringify(response).includes('never-forward'));
});

test('only the CLI controls model capabilities, and an unavailable CLI stays unavailable', async () => {
  const context = { signal: new AbortController().signal, nativeRuntime: {
    openProcess: () => assert.fail('this isolated seam does not open a child'),
  } };
  const positive = ({ options }) => {
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.env, {});
    assert.deepEqual(options.tools, []);
    assert.equal(options.persistSession, false);
    return { supportedModels: async () => [{ ...model, supportsEffort: false }], close() {} };
  };
  const modelsOnly = await createClaudeSdkAdapter(positive).actions.catalog(scope, context);
  assert.deepEqual(modelsOnly.models[0].efforts, []);
  assert.equal(modelsOnly.settings, undefined);
  const unavailable = await createClaudeSdkAdapter(() => { throw new Error('never-forward-failure'); }).actions.catalog(scope, context);
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.message, 'discovery_failed');
  assert.deepEqual(unavailable.models, []);
  assert.equal(unavailable.defaultModel, 'env-model');
});

test('catalog projects aliases, 1m, scoped effort defaults and explicit auto without a model request', async () => {
  const sonnet = { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5', supportsEffort: true,
    supportedEffortLevels: ['low', 'xhigh', 'xhigh', 'not-an-effort'] };
  const haiku = { value: 'haiku', supportsEffort: false };
  const queryFixture = () => ({ supportedModels: async () => [model, sonnet, haiku, { value: 'custom' }], close() {} });
  const context = { signal: new AbortController().signal, nativeRuntime: {
    openProcess: () => assert.fail('pure metadata fixture cannot launch a process'),
  } };
  const adapter = createClaudeSdkAdapter(queryFixture);
  const input = {
    cwd: scope.cwd, requestId: scope.requestId, requestedModel: 'sonnet',
    settings: [
      { model: 'opus[1M]', modelSettings: { 'claude-opus-4-6': { effortLevel: 'max' } } },
      { modelSettings: { 'claude-sonnet-5': { effortLevel: 'xhigh' } }, effortLevel: 'medium' },
      { effortLevel: 'low', env: { SECRET: 'never-forward-setting' } },
    ],
  };
  const result = await adapter.actions.catalog(input, context);
  assert.equal(result.status, 'live');
  assert.equal(result.defaultModel, 'opus[1M]');
  assert.equal(result.defaultModelLabel, 'Opus');
  assert.equal(result.defaultEffort, 'max');
  assert.equal(result.defaultEffortSource, 'tool_config');
  assert.equal(result.selectedModel, 'sonnet');
  assert.equal(result.selectedEffort, 'xhigh');
  assert.deepEqual(result.models[1].efforts, [{ value: 'low', label: 'low' }, { value: 'xhigh', label: 'xhigh' }]);
  assert.deepEqual(result.models[2].efforts, []);
  assert.equal(result.models[3].efforts, undefined);
  assert.ok(!JSON.stringify(result).includes('never-forward'));
  const overridden = await adapter.actions.catalog({
    ...input, environmentDefaults: { model: 'sonnet[1m]', effort: 'auto' },
  }, context);
  assert.equal(overridden.defaultModel, 'sonnet[1m]');
  assert.equal(overridden.defaultModelLabel, 'Sonnet');
  assert.equal(overridden.defaultEffort, 'auto');
  assert.equal(overridden.selectedEffort, 'auto');
  const noDefaults = await adapter.actions.catalog({ cwd: scope.cwd, requestId: scope.requestId }, context);
  assert.equal(noDefaults.defaultModel, undefined);
  assert.equal(noDefaults.defaultModelLabel, undefined);
});
test('CLI initialization exit returns no models or settings', { timeout: 5_000 }, async () => {
  const exited = Promise.withResolvers();
  const stdout = new PassThrough();
  let calls = 0;
  const context = { signal: new AbortController().signal, nativeRuntime: {
    async openProcess() {
      calls++;
      return {
        stdout, stderr: Readable.from([]),
        async write() { stdout.end(); exited.resolve({ code: 1, signal: null }); },
        async endInput() {},
        exit: (async function* () { yield await exited.promise; })(),
        async terminate() { stdout.end(); exited.resolve({ code: 1, signal: null }); },
      };
    },
  } };
  const response = await readClaudeSdkCatalog(query, scope, context);
  assert.equal(calls, 1);
  assert.equal(response.status, 'unavailable');
  assert.deepEqual(response.models, []);
  assert.equal(response.settings, undefined);
});

test('activation cancellation drains the probe child before discarding the result', { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const opened = Promise.withResolvers();
  const exit = Promise.withResolvers();
  let stopped = false;
  const response = readClaudeSdkCatalog(({ options }) => {
    options.spawnClaudeCodeProcess({ args: [], signal: options.abortController.signal });
    return { supportedModels: () => new Promise(() => {}), close() {} };
  }, scope, { signal: controller.signal, nativeRuntime: {
    async openProcess() {
      opened.resolve();
      return { stdout: Readable.from([]), stderr: Readable.from([]),
        async write() {}, async endInput() {},
        exit: (async function* () { yield await exit.promise; })(),
        async terminate() { stopped = true; exit.resolve({ code: null, signal: 'SIGTERM' }); },
      };
    },
  } });
  const rejected = assert.rejects(response, /catalog request ended/i);
  await opened.promise;
  controller.abort();
  await rejected;
  assert.ok(stopped);
});

test('the signed catalog helper runs one tool-free CLI and projects only bounded display settings', { timeout: 15_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-catalog-helper-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const userProfile = join(root, 'user');
  const runHome = join(root, 'private');
  await mkdir(join(workspace, '.claude'), { recursive: true });
  await mkdir(userProfile);
  await mkdir(runHome);
  await writeFile(join(workspace, '.claude/settings.local.json'), JSON.stringify({
    model: 'opus',
    effortLevel: 'high',
    env: { ANTHROPIC_API_KEY: 'fixture-local-secret' },
    hooks: { disabled: false },
  }));
  await writeFile(join(userProfile, 'settings.json'), JSON.stringify({
    model: 'different', effortLevel: 'low',
  }));
  const receipt = join(root, 'calls.ndjson');
  const executable = join(root, 'cli-fixture.mjs');
  await writeFile(executable, [
    'import {createInterface} from "node:readline";',
    'import {appendFileSync} from "node:fs";',
    'const record = (value) => appendFileSync(' + JSON.stringify(receipt) + ', JSON.stringify(value) + "\\n");',
    'record({args:process.argv.slice(2),cwd:process.cwd(),home:process.env.CLAUDE_CONFIG_DIR});',
    'for await (const line of createInterface(process.stdin)) {',
    ' const frame=JSON.parse(line); record({type:frame.type,subtype:frame.request?.subtype});',
    ' if(frame.type!=="control_request" || frame.request.subtype!=="initialize") process.exit(5);',
    ' console.log(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:frame.request_id,response:' +
      JSON.stringify({ commands: [], models: [model], account: {}, output_style: 'default' }) + '}}));',
    '}',
  ].join('\n'));
  const result = await runClaudeCatalog({
    command: process.execPath,
    args: [executable],
    workspace,
    runHome,
    hostHome: root,
    nativeEnvironment: { CLAUDE_CONFIG_DIR: userProfile },
  }, query);
  assert.equal(result.status, 'live');
  assert.equal(result.defaultModel, 'opus');
  assert.equal(result.defaultEffort, 'high');
  assert.doesNotMatch(JSON.stringify(result), /fixture-local-secret|never-forward/);
  const calls = (await readFile(receipt, 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.deepEqual(calls, [{
    args: [
      '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--tools', '',
      '--setting-sources=', '--strict-mcp-config', '--permission-mode', 'plan', '--no-session-persistence',
    ],
    cwd: runHome,
    home: runHome,
  }, {
    type: 'control_request',
    subtype: 'initialize',
  }]);
});

test('the signed version helper accepts the fixed Claude stable banners only', () => {
  for (const version of ['2.1.334', '2.1.337', '2.10.0', '3.0.0'])
    assert.equal(parseClaudeStableVersion(version + ' (Claude Code)\r\n'), version);
  for (const banner of ['v24.16.0', '2.1.333 (Claude Code)', '2.1.337-beta.1 (Claude Code)',
    '2.01.337 (Claude Code)', 'trace 2.1.337 (Claude Code)', '2.1.337 (Claude Code) surprise'])
    assert.equal(parseClaudeStableVersion(banner), undefined);
  assert.equal(parseClaudeStableVersion('2.1.334 (Claude Code)', 335), undefined);
  assert.equal(parseClaudeStableVersion('2.1.335 (Claude Code)', 335), '2.1.335');
});
