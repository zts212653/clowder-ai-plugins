import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';
import bundle from '../src/index.mjs';

const artifact = process.env.OPENCODE_PACKAGE_DIR;
const read = (file) =>
  readFile(artifact ? join(resolve(artifact), file) : new URL(`../${file}`, import.meta.url), 'utf8');

test('OpenCode package declares ACP and CLI in one agent-adapter package', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const adapter = JSON.parse(await read('agent-adapter-v2.json'));
  const manifest = await read('plugin.yaml');
  assert.equal(pkg.name, '@clowder-ai/agent-opencode');
  assert.match(manifest, /pluginId:\s*official\.agent-opencode/);
  assert.equal(adapter.protocolVersion, 2);
  assert.deepEqual(adapter.adapters.map(({ id, carriers }) => [id, carriers]), [
    ['opencode', ['acp']],
    ['opencode-run-json', ['cli']],
  ]);
  for (const adapterEntry of adapter.adapters) {
    assert.deepEqual(adapterEntry.operations, [
      'describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'catalog',
      ...(adapterEntry.carriers.includes('acp') ? ['fork', 'compact'] : []),
      'listLocalSessions', 'inspectLocalSession',
    ]);
  }
});

test('OpenCode ACP and CLI expose the same admitted local history actions', async () => {
  const { actions, stop } = bundle.create().start();
  assert.equal(actions['opencode.fork'], undefined, 'native fork is reserved to an authorized Host control port');
  const signal = new AbortController().signal;
  const metadata = {
    sessionId: 'ses_native', clientId: 'opencode', projectPath: 'G:/synthetic-workspace',
    firstPrompt: 'original', lastActivityAt: 10, turnCount: 1,
  };
  const context = {
    signal,
    nativeRuntime: {
      async readCatalog(received) {
        assert.equal(received, signal);
        return { models: [{ id: 'localproof/fixture' }] };
      },
      localSessions: {
        async list(limit, received) {
          assert.equal(limit, 10);
          assert.equal(received, signal);
          return { sessions: [metadata], limited: false };
        },
        async inspect(sessionId, received) {
          assert.equal(sessionId, metadata.sessionId);
          assert.equal(received, signal);
          return metadata;
        },
      },
    },
  };
  for (const carrier of ['opencode', 'opencode-run-json']) {
    assert.deepEqual(await actions[carrier + '.catalog']({}, context), {
      status: 'live', models: [{ value: 'localproof/fixture', label: 'localproof/fixture' }],
    });
    assert.deepEqual(await actions[carrier + '.listLocalSessions']({ limit: 10 }, context), {
      sessions: [metadata], limited: false,
    });
    assert.deepEqual(await actions[carrier + '.inspectLocalSession']({ sessionId: metadata.sessionId }, context), metadata);
    assert.throws(() => actions[carrier + '.inspectLocalSession']({ sessionId: metadata.sessionId }, { signal }),
      /native history unavailable/);
  }
  await stop();
});

test('OpenCode ACP compaction pairs only current successful native markers inside its scoped control', async () => {
  const { actions, stop } = bundle.create().start();
  const signal = new AbortController().signal;
  const markers = [
    { status: 'completed', messageId: 'replayed' },
    { status: 'started', messageId: 'failed' },
    { status: 'failed', messageId: 'failed' },
    { status: 'completed', messageId: 'failed' },
    { status: 'started', messageId: 'current' },
    { status: 'completed', messageId: 'replayed' },
    { status: 'completed', messageId: 'current' },
  ];
  const compact = actions['opencode.compact'];
  await assert.rejects(compact({ sessionId: 'ses_native' }, { signal }), /unavailable/);
  const result = await compact({ sessionId: 'ses_native' }, {
    signal,
    nativeRuntime: {
      async executeControl(received, observe) {
        assert.equal(received, signal);
        return markers.map(observe);
      },
    },
  });
  assert.deepEqual(result, [false, false, false, false, false, false, true]);
  await stop();
});

test('OpenCode ACP adapter handles openSession, tool events, text output, cancel, and release', async () => {
  const { actions } = plugin.create().start();
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      inspect: async () => ({ status: 'ready', version: '2.4.4' }),
      acp: {
        open: async () => ({ ok: true, nativeSessionId: 'oc-session-1' }),
        async *prompt() {
          yield {
            kind: 'update',
            update: {
              sessionId: 'oc-session-1',
              update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file', rawInput: { path: 'a.txt' } },
            },
          };
          yield {
            kind: 'update',
            update: {
              sessionId: 'oc-session-1',
              update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: 'ok' },
            },
          };
          yield {
            kind: 'update',
            update: {
              sessionId: 'oc-session-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
            },
          };
          yield {
            kind: 'update',
            update: {
              sessionId: 'oc-session-1',
              update: { sessionUpdate: 'usage_update', used: 38, size: 16000, cost: { amount: 0.015, currency: 'USD' } },
            },
          };
          yield {
            kind: 'terminal', finalResponse: true, stopReason: 'end_turn',
            usage: { inputTokens: 25, outputTokens: 8, totalTokens: 38, cachedReadTokens: 5 },
          };
        },
        release: async () => {},
      },
    },
  };
  assert.equal((await actions.detect({}, context)).version, '2.4.4');
  const open = await actions.openSession({ sessionId: 's1', instructions: 'sys' }, context);
  assert.deepEqual(open, { ok: true, binding: { state: 'bound', nativeSessionId: 'oc-session-1' } });
  const events = await Array.fromAsync(actions.startTurn({ sessionId: 's1', invocationId: 'inv-1', prompt: 'hi' }, context));
  assert.deepEqual(events, [
    { type: 'tool_call', callId: 'tc-1', name: 'read_file', input: { path: 'a.txt' } },
    { type: 'tool_result', callId: 'tc-1', status: 'ok', output: 'ok' },
    { type: 'output', text: 'done' },
    { type: 'done', outcome: 'completed', messageUsage: {
      inputTokens: 30, outputTokens: 8, totalTokens: 38, cacheReadTokens: 5,
      lastTurnInputTokens: 30, contextUsedTokens: 38, contextWindowSize: 16000, costUsd: 0.015,
    } },
  ]);
  assert.deepEqual(await actions.release({ sessionId: 's1' }, context), { ok: true });
});
