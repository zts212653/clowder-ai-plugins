import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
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
    models: [{ value: 'opus', displayName: 'Opus', description: 'Protocol fixture', resolvedModel: 'claude-opus-4-6',
      supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] }],
    env: { ANTHROPIC_MODEL: 'env-model', CLAUDE_CODE_EFFORT_LEVEL: 'max' },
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
  assert.equal(modelsOnly.models[0].supportsEffort, false);
  assert.equal(modelsOnly.settings, undefined);
  const unavailable = await createClaudeSdkAdapter(() => { throw new Error('never-forward-failure'); }).actions.catalog(scope, context);
  assert.deepEqual(unavailable, { models: [], env: { ANTHROPIC_MODEL: 'env-model', CLAUDE_CODE_EFFORT_LEVEL: 'max' } });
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
