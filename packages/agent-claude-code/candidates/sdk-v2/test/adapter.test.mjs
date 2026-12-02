import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const fixture = process.env.CLOWDER_CLAUDE_SDK_TEST_FIXTURE;
assert.ok(fixture, 'Set CLOWDER_CLAUDE_SDK_TEST_FIXTURE to the Host fake-claude-sdk-external.cjs');
const bundled = process.env.CLOWDER_CLAUDE_SDK_TEST_BUNDLE;
const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';

async function startAdapter() {
  if (bundled) {
    const { default: plugin } = await import(pathToFileURL(bundled).href);
    return plugin.create().start();
  }
  const sdkPath = process.env.CLOWDER_CLAUDE_SDK_TEST_ENTRY;
  const sdkUrl = sdkPath ? pathToFileURL(sdkPath).href : import.meta.resolve('@anthropic-ai/claude-agent-sdk');
  assert.equal(JSON.parse(readFileSync(new URL('./package.json', sdkUrl), 'utf8')).version, '0.3.285');
  const { query } = await import(sdkUrl);
  const { createClaudeSdkAdapter } = await import('../src/index.mjs');
  return createClaudeSdkAdapter(query);
}

async function fixtureRuntime(t, hold = false, failFirstResult = false) {
  const children = [];
  const submitted = Promise.withResolvers();
  const controller = new AbortController();
  t.after(() => { for (const { child } of children) child.kill(); });
  const context = {
    signal: controller.signal,
    nativeRuntime: {
      async openProcess({ hostSessionId, args }) {
        assert.equal(hostSessionId, 'host-session');
        const child = spawn(process.execPath, [fixture, ...args], { stdio: 'pipe', env: {}, windowsHide: true });
        const exited = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        });
        const record = { child, args, exitRead: false };
        children.push(record);
        const stdout = failFirstResult ? (async function* () {
          let first = true;
          for await (const line of createInterface({ input: child.stdout })) {
            const frame = JSON.parse(line);
            if (first && frame.type === 'result') {
              first = false;
              frame.is_error = true;
            }
            yield Buffer.from(JSON.stringify(frame) + '\n');
          }
        })() : child.stdout;
        return {
          stdout,
          stderr: child.stderr,
          async write(chunk) {
            if (hold && Buffer.from(chunk).toString('utf8').startsWith('{"type":"user"')) {
              submitted.resolve();
              return;
            }
            await new Promise((resolve, reject) => child.stdin.write(chunk, (error) => error ? reject(error) : resolve()));
          },
          async endInput() { child.stdin.end(); },
          exit: Readable.from((async function* () {
            const result = await exited;
            record.exitRead = true;
            yield result;
          })()),
          async terminate() { child.kill(); },
        };
      },
    },
  };
  const { actions, stop } = await startAdapter();
  if (stop) t.after(stop);
  return { context, controller, submitted: submitted.promise, actions, children };
}

const open = { sessionId: 'host-session', cwd: process.cwd(), instructions: 'Fixture identity', model: 'fixture' };
const turn = { sessionId: open.sessionId, invocationId: 'turn-1', prompt: 'hello' };

test('actual Claude SDK uses Host stdio for a no-tools first turn and resumes with the native ID', { timeout: 15000 }, async (t) => {
  const { actions, context, children } = await fixtureRuntime(t);
  assert.equal(typeof actions.openSession, 'function', 'SDK candidate must expose the V2 session entry');
  assert.deepEqual(await actions.openSession(open, context), { ok: true, binding: { state: 'pending_first_input' } });
  const first = await Array.fromAsync(actions.startTurn(turn, context));
  assert.ok(first.some((event) => event.type === 'native_bound' && event.nativeSessionId === nativeId));
  assert.ok(first.some((event) => event.type === 'output' && event.text === 'external-runtime-used'));
  assert.deepEqual(first.at(-1), { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 1, outputTokens: 1 } });
  assert.equal(children[0].args[children[0].args.indexOf('--tools') + 1], '');
  assert.equal(children[0].exitRead, true);
  assert.deepEqual(await actions.release(open), { ok: true });

  assert.deepEqual(await actions.openSession({ ...open, resume: { nativeSessionId: nativeId } }, context), {
    ok: true, binding: { state: 'bound', nativeSessionId: nativeId },
  });
  const second = await Array.fromAsync(actions.startTurn({ ...turn, invocationId: 'turn-2' }, context));
  assert.deepEqual(children[1].args.filter((arg) => arg.startsWith('--resume=')), [`--resume=${nativeId}`]);
  assert.equal(second.at(-1).outcome, 'completed');
  assert.equal(children[1].exitRead, true);
});

test('claude SDK mismatch never publishes text and Stop settles after the child exits', { timeout: 15000 }, async (t) => {
  const mismatch = await fixtureRuntime(t);
  const wrongId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ef';
  await mismatch.actions.openSession({ ...open, resume: { nativeSessionId: wrongId } }, mismatch.context);
  const failed = await Array.fromAsync(mismatch.actions.startTurn(turn, mismatch.context));
  assert.equal(failed.some((event) => event.type === 'output'), false);
  assert.equal(failed.at(-1).outcome, 'failed');
  assert.equal(mismatch.children[0].exitRead, true);

  const held = await fixtureRuntime(t, true);
  await held.actions.openSession(open, held.context);
  const pending = Array.fromAsync(held.actions.startTurn(turn, held.context));
  await held.submitted;
  assert.deepEqual(await held.actions.cancel({ ...turn, invocationId: 'wrong-turn' }), { ok: false, code: 'turn_ended' });
  assert.deepEqual(await held.actions.cancel(turn), { ok: true });
  const cancelled = await pending;
  assert.deepEqual(cancelled, [{ type: 'done', outcome: 'cancelled' }]);
  assert.equal(held.children[0].exitRead, true);
});

test('Host cancellation before the first turn prevents launch', async (t) => {
  const { actions, context, controller, children } = await fixtureRuntime(t);
  const noGrant = { signal: context.signal };
  assert.deepEqual(await actions.openSession(open, noGrant), { ok: true, binding: { state: 'pending_first_input' } });
  assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, noGrant)), [{
    type: 'done', outcome: 'failed', errorCode: 'claude_sdk_session_unavailable',
  }]);
  controller.abort();
  assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, context)), [{ type: 'done', outcome: 'cancelled' }]);
  assert.equal(children.length, 0);
});

test('detection uses the read-only Host inspection port', async () => {
  const { createClaudeSdkAdapter } = await import('../src/index.mjs');
  const adapter = createClaudeSdkAdapter(() => { assert.fail('Detection must not start an SDK query'); });
  const signal = new AbortController().signal;
  assert.deepEqual(await adapter.actions.detect({}, { signal, nativeRuntime: {} }), { status: 'unavailable' });
  assert.deepEqual(await adapter.actions.detect({}, {
    signal,
    nativeRuntime: {
      async inspect(actualSignal) {
        assert.equal(actualSignal, signal);
        return { status: 'login-required' };
      },
    },
  }), { status: 'login-required' });
});


test('the SDK candidate appends to the exact active query and emits one native read receipt', { timeout: 15000 }, async (t) => {
  const { actions, context, children } = await fixtureRuntime(t);
  await actions.openSession(open, context);
  const events = actions.startTurn(turn, context);
  assert.deepEqual((await events.next()).value, { type: 'native_bound', nativeSessionId: nativeId });
  const append = { ...turn, deliveryId: 'fixture-delivery', text: 'supplement', messageIds: ['fixture-message'] };
  assert.deepEqual(actions.describe().input, { readReceipt: true });
  assert.deepEqual(await actions.input({ ...append, invocationId: 'wrong' }), { status: 'turn_ended' });
  assert.deepEqual(await actions.input({ ...append, force: true }), { status: 'unsupported' });
  assert.deepEqual(await actions.input(append), { status: 'accepted' });
  assert.deepEqual(await actions.input(append), { status: 'accepted' });
  assert.deepEqual(await actions.input({ ...append, text: 'conflicting' }), {
    status: 'rejected', reason: 'invalid_input',
  });
  const tail = await Array.fromAsync(events);
  assert.equal(tail.filter(({ type }) => type === 'output').length, 2);
  assert.deepEqual(tail.filter(({ type }) => type === 'input_read'), [
    { type: 'input_read', deliveryId: append.deliveryId },
  ]);
  assert.deepEqual(tail.at(-1), {
    type: 'done', outcome: 'completed', messageUsage: { inputTokens: 2, outputTokens: 2 },
  });
  assert.equal(children.length, 1);
  assert.equal(children[0].exitRead, true);
  assert.deepEqual(await actions.input(append), { status: 'turn_ended' });
});


test('later success cannot erase a failed Claude SDK result in the same query', { timeout: 15000 }, async (t) => {
  const { actions, context } = await fixtureRuntime(t, false, true);
  await actions.openSession(open, context);
  const events = actions.startTurn(turn, context);
  assert.equal((await events.next()).value.type, 'native_bound');
  assert.deepEqual(await actions.input({ ...turn, deliveryId: 'second', text: 'another input', messageIds: [] }), {
    status: 'accepted',
  });
  const tail = await Array.fromAsync(events);
  assert.equal(tail.filter(({ type }) => type === 'output').length, 2);
  assert.equal(tail.at(-1).outcome, 'failed');
});
