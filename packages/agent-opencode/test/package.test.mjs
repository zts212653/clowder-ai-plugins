import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';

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
  assert.deepEqual(adapter.adapters[0].operations, ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release']);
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
          yield { kind: 'terminal', finalResponse: true, stopReason: 'end_turn' };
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
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(await actions.release({ sessionId: 's1' }, context), { ok: true });
});
