import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { runAgyNativeProcess } from '../src/native-process.mjs';
import adapter from '../src/adapter.mjs';
import manifest from '../agent-adapter-v2.json' with { type: 'json' };

const expected = {
  agentName: 'cat-cafe-host-fixture',
  cwd: 'fixture-workspace',
  model: 'fixture-model',
  permissionMode: 'request-review',
  nativeSessionId: 'fixture-native',
};
const init = {
  event: 'init',
  conversation_id: expected.nativeSessionId,
  init: {
    agent: expected.agentName,
    cwd: expected.cwd,
    model: expected.model,
    permission_mode: expected.permissionMode,
    tools: ['read_file', 'future_file_tool'],
  },
};
const result = {
  event: 'result',
  result: { conversation_id: expected.nativeSessionId, response: '回话', status: 'SUCCESS' },
};

test('read-only CLI open selects a signed plan with the same policy', async (t) => {
  const runtime = {
    async prepare() { return { readOnly: true }; },
    async openProcess({ planId }) {
      const declared = manifest.adapters[0].launchPlan.find(({ id }) => id === planId);
      assert.equal(declared?.mode, 'read_only');
      assert.equal(declared?.action, 'openSession');
      return {
        stdout: [Buffer.from(JSON.stringify({ event: 'binding' }) + '\n')],
        stderr: [], exit: [{ code: 0 }], async terminate() {},
      };
    },
  };
  const { openSession } = adapter.create().start().actions;
  assert.deepEqual(await openSession(
    { sessionId: 'fixture-host', instructions: 'Identity' },
    { signal: t.signal, nativeRuntime: runtime },
  ), { ok: true, binding: { state: 'pending_first_input' } });
});

test('planned AGY waits for init, sends the authorised input, and reads the same conversation through process exit', async (t) => {
  const frozen = '{"user":"固定输入"}\n';
  const child = spawn(process.execPath, ['-e', `
    process.stdout.write(${JSON.stringify(JSON.stringify(init) + '\r\n')});
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { input += chunk; });
    process.stdin.on('end', () => {
      if (input !== ${JSON.stringify(frozen)}) { process.exitCode = 1; return; }
      const result = Buffer.from(${JSON.stringify(JSON.stringify(result))});
      const split = result.indexOf(Buffer.from('回')) + 1;
      process.stdout.write(result.subarray(0, split));
      setImmediate(() => process.stdout.write(result.subarray(split)));
    });
  `], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let writes = 0;
  const host = {
    stdout: child.stdout,
    stderr: child.stderr,
    exit: (async function* () {
      const [code, signal] = await closed;
      yield { code, signal };
    })(),
    async writeFrozenInput() {
      assert.equal(writes++, 0);
      child.stdin.write(frozen);
    },
    async endInput() { child.stdin.end(); },
    async terminate() {
      child.kill();
      await closed;
    },
  };
  assert.deepEqual(await Array.fromAsync(runAgyNativeProcess(host, expected, AbortSignal.timeout(5_000))), [
    { kind: 'record', value: init },
    { kind: 'record', value: result },
    { kind: 'exit', code: 0 },
  ]);
  assert.equal(writes, 1);
});

test('planned AGY cancellation before init releases the opened child without sending input', async () => {
  const entered = Promise.withResolvers();
  const retired = Promise.withResolvers();
  const controller = new AbortController();
  let terminates = 0;
  const child = {
    stdout: (async function* () {
      entered.resolve();
      await retired.promise;
    })(),
    stderr: [],
    exit: (async function* () {
      await retired.promise;
      yield { code: null, signal: 'SIGTERM' };
    })(),
    async writeFrozenInput() { assert.fail('cancellation cannot send the first input'); },
    async endInput() { assert.fail('cancellation cannot acknowledge the first input'); },
    async terminate() {
      terminates++;
      retired.resolve();
    },
  };
  const records = Array.fromAsync(runAgyNativeProcess(child, expected, controller.signal));
  await entered.promise;
  controller.abort();
  assert.deepEqual(await records, [{ kind: 'exit', code: null }]);
  assert.equal(terminates, 1);
});

for (const [name, frames, writes] of [
  ['foreign resume', [{ ...init, conversation_id: 'foreign' }], 0],
  ['foreign agent', [{ ...init, init: { ...init.init, agent: 'foreign' } }], 0],
  ['foreign workspace', [{ ...init, init: { ...init.init, cwd: 'foreign' } }], 0],
  ['foreign model', [{ ...init, init: { ...init.init, model: 'foreign' } }], 0],
  ['foreign permission', [{ ...init, init: { ...init.init, permission_mode: 'always-proceed' } }], 0],
  ['empty tool name', [{ ...init, init: { ...init.init, tools: [''] } }], 0],
  ['result before init', [result], 0],
  ['second init', [init, init], 1],
  ['foreign result', [init, { ...result, result: { ...result.result, conversation_id: 'foreign' } }], 1],
]) {
  test(`planned AGY rejects ${name} and retires the process`, async () => {
    let sent = 0;
    let retired = false;
    const child = {
      stdout: frames.map((frame) => Buffer.from(JSON.stringify(frame) + '\n')),
      stderr: [],
      exit: [],
      async writeFrozenInput() { sent++; },
      async endInput() {},
      async terminate() { retired = true; },
    };
    await assert.rejects(Array.fromAsync(runAgyNativeProcess(child, expected, new AbortController().signal)),
      /AGY native (init disagrees|event lacks)/);
    assert.equal(sent, writes);
    assert.equal(retired, true);
  });
}
