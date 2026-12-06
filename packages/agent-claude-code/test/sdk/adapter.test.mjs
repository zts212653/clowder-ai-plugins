import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startBundledClaudeSdk } from './bundled-adapter.mjs';

const fixture = process.env.CLOWDER_CLAUDE_SDK_TEST_FIXTURE ?? fileURLToPath(new URL('./stdio-fixture.cjs', import.meta.url));
const bundled = process.env.CLOWDER_CLAUDE_SDK_TEST_BUNDLE;
const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';

async function startAdapter() {
  if (bundled) return startBundledClaudeSdk(bundled);
  const sdkPath = process.env.CLOWDER_CLAUDE_SDK_TEST_ENTRY;
  const sdkUrl = sdkPath ? pathToFileURL(sdkPath).href : import.meta.resolve('@anthropic-ai/claude-agent-sdk');
  assert.equal(JSON.parse(readFileSync(new URL('./package.json', sdkUrl), 'utf8')).version, '0.3.285');
  const { query } = await import(sdkUrl);
  const { createClaudeSdkAdapter } = await import('../../src/sdk/index.mjs');
  return createClaudeSdkAdapter(query);
}

async function fixtureRuntime(t, { hold = false, firstResultError, assistantFrame } = {}) {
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
        const record = { child, args, exitRead: false, written: [] };
        children.push(record);
        const stdout = firstResultError || assistantFrame ? (async function* () {
          let first = true;
          for await (const line of createInterface({ input: child.stdout })) {
            const frame = JSON.parse(line);
            if (firstResultError && first && frame.type === 'result') {
              first = false;
              frame.is_error = true;
              frame.terminal_reason = firstResultError;
            }
            if (frame.type === 'assistant' && assistantFrame) {
              const injected = {
                ...frame,
                ...assistantFrame,
                message: {
                  ...frame.message,
                  ...assistantFrame.message,
                  id: 'synthetic-fixture-error',
                  content: [{ type: 'text', text: 'private synthetic failure' }],
                },
              };
              yield Buffer.from(JSON.stringify(injected) + '\n');
            }
            yield Buffer.from(JSON.stringify(frame) + '\n');
          }
        })() : child.stdout;
        return {
          stdout,
          stderr: child.stderr,
          async write(chunk) {
            const payload = Buffer.from(chunk).toString('utf8');
            record.written.push(...payload.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)));
            if (hold && payload.startsWith('{"type":"user"')) {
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

test('actual Claude SDK publishes only the explicitly tagged assistant narration', { timeout: 15000 }, async (t) => {
  const { actions, context } = await fixtureRuntime(t);
  assert.equal((await actions.openSession(open, context)).ok, true);
  const items = await Array.fromAsync(actions.startTurn({ ...turn, prompt: 'public narration fixture' }, context));
  assert.deepEqual(items.filter(({ type }) => type === 'provider_summary' || type === 'output'), [
    { type: 'provider_summary', text: 'sdk public narration' },
    { type: 'output', text: '\n\nexternal-runtime-used' },
  ]);
  assert.equal(items.at(-1)?.outcome, 'completed');
  assert.doesNotMatch(JSON.stringify(items), /must not appear/);
});

test('the SDK preserves a final line-start handoff and resets the message boundary on the next invocation', { timeout: 15000 }, async (t) => {
  const { actions, context } = await fixtureRuntime(t);
  for (const invocationId of ['first-boundary', 'second-boundary']) {
    assert.equal((await actions.openSession(open, context)).ok, true);
    const items = await Array.fromAsync(actions.startTurn({ ...turn, invocationId, prompt: 'handoff boundary fixture' }, context));
    assert.deepEqual(items.filter(({ type }) => type === 'output').map(({ text }) => text), [
      'progress', '\n\n@codex\nplease continue',
    ]);
    assert.equal(items.at(-1)?.outcome, 'completed');
    assert.deepEqual(await actions.release(open), { ok: true });
  }
});

test('claude SDK mismatch never publishes text and Stop settles after the child exits', { timeout: 15000 }, async (t) => {
  const mismatch = await fixtureRuntime(t);
  const wrongId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ef';
  await mismatch.actions.openSession({ ...open, resume: { nativeSessionId: wrongId } }, mismatch.context);
  const failed = await Array.fromAsync(mismatch.actions.startTurn(turn, mismatch.context));
  assert.equal(failed.some((event) => event.type === 'output'), false);
  assert.equal(failed.at(-1).outcome, 'failed');
  assert.equal(mismatch.children[0].exitRead, true);

  const held = await fixtureRuntime(t, { hold: true });
  await held.actions.openSession(open, held.context);
  const pending = Array.fromAsync(held.actions.startTurn(turn, held.context));
  await held.submitted;
  assert.deepEqual(await held.actions.cancel({ ...turn, invocationId: 'wrong-turn' }), { ok: false, code: 'turn_ended' });
  assert.deepEqual(await held.actions.cancel(turn), { ok: true });
  const cancelled = await pending;
  assert.deepEqual(cancelled, [{ type: 'done', outcome: 'cancelled' }]);
  assert.equal(held.children[0].exitRead, true);
});

test('Claude SDK drains reports before native idle and treats early stream closure as a failure', { timeout: 15000 }, async (t) => {
  for (const scenario of ['level-first', 'edge-first', 'disconnect']) {
    const { actions, context, children } = await fixtureRuntime(t);
    assert.equal((await actions.openSession(open, context)).ok, true);
    const events = await Array.fromAsync(actions.startTurn({ ...turn, prompt: 'background-' + scenario }, context));
    assert.equal(children.length, 1, scenario);
    assert.equal(children[0].exitRead, true, scenario);
    assert.deepEqual(events.filter(({ type }) => type === 'output').map(({ text }) => text),
      scenario === 'disconnect' ? ['external-runtime-used'] : ['external-runtime-used', '\n\nparent collected the report']);
    assert.equal(events.filter(({ type }) => type === 'done').length, 1, scenario);
    assert.equal(events.at(-1)?.outcome, scenario === 'disconnect' ? 'failed' : 'completed', scenario);
  }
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
  const { createClaudeSdkAdapter } = await import('../../src/sdk/index.mjs');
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
  assert.deepEqual(actions.describe().input, { steer: true, readReceipt: true });
  assert.deepEqual(await actions.input({ ...append, invocationId: 'wrong' }), { status: 'turn_ended' });
  assert.deepEqual(await actions.input({ ...append, images: ['fixture.png'] }), { status: 'unsupported' });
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
  const { actions, context } = await fixtureRuntime(t, { firstResultError: 'api_error' });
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

test('synthetic SDK assistants never become authored output, and the result still owns settlement', async (t) => {
  for (const [assistantFrame, firstResultError] of [
    [{ is_api_error_message: true }, 'api_error'],
    [{ message: { model: '<synthetic>' } }, undefined],
  ]) {
    const { actions, context } = await fixtureRuntime(t, { assistantFrame, firstResultError });
    assert.equal((await actions.openSession(open, context)).ok, true);
    const events = await Array.fromAsync(actions.startTurn(turn, context));
    assert.deepEqual(events.map(({ type }) => type), firstResultError
      ? ['native_bound', 'output', 'error', 'done']
      : ['native_bound', 'output', 'done']);
    assert.equal(events[1].text, 'external-runtime-used');
    if (firstResultError) assert.equal(events[2].code, 'claude_sdk_api_error');
    assert.equal(events.at(-1).outcome, firstResultError ? 'failed' : 'completed');
  }
});

test('forced Claude SDK input interrupts the exact query once before sending the supplement', { timeout: 15000 }, async (t) => {
  const { actions, context, children } = await fixtureRuntime(t, { firstResultError: 'aborted_streaming' });
  await actions.openSession(open, context);
  const events = actions.startTurn(turn, context);
  assert.equal((await events.next()).value.type, 'native_bound');
  const steer = { ...turn, deliveryId: 'force-delivery', text: 'Interrupt to append', messageIds: [], force: true };
  assert.deepEqual(actions.describe().input, { steer: true, readReceipt: true });
  assert.deepEqual(await Promise.all([actions.input(steer, context), actions.input(steer, context)]), [
    { status: 'accepted' }, { status: 'accepted' },
  ]);
  assert.deepEqual(await actions.input({ ...steer, force: false }, context), {
    status: 'rejected', reason: 'invalid_input',
  });
  const tail = await Array.fromAsync(events);
  assert.equal(tail.filter(({ type, deliveryId }) => type === 'input_read' && deliveryId === steer.deliveryId).length, 1);
  assert.equal(tail.at(-1).outcome, 'completed');
  const { written } = children[0];
  const interrupts = written.filter(({ request }) => request?.subtype === 'interrupt');
  assert.equal(interrupts.length, 1);
  const supplement = written.filter(({ type, message }) => type === 'user' && message.content[0].text === steer.text);
  assert.equal(supplement.length, 1);
  assert.ok(written.indexOf(supplement[0]) > written.indexOf(interrupts[0]));
});

test('a queued Claude input that survives force still reports its own aborted result', { timeout: 15000 }, async (t) => {
  const { actions, stop } = await startAdapter();
  const stdout = new PassThrough();
  const exited = Promise.withResolvers();
  const ordinarySent = Promise.withResolvers();
  const inputIds = [];
  let interrupts = 0;
  const end = async () => {
    if (!stdout.writableEnded) stdout.end();
    exited.resolve({ code: 0, signal: null });
  };
  t.after(async () => {
    await end();
    await stop?.();
  });

  const send = (event) => stdout.write(`${JSON.stringify(event)}\n`);
  const init = () => send({ type: 'system', subtype: 'init', session_id: nativeId, model: 'fixture', tools: [],
    capabilities: ['interrupt_receipt_v1'] });
  const result = (id, aborted, queuedTurnCount) => send({
    type: 'result', subtype: aborted ? 'error_during_execution' : 'success', session_id: nativeId,
    terminal_reason: aborted ? 'aborted_streaming' : 'completed', is_error: aborted,
    ...(aborted ? { errors: ['Fixture streaming aborted'] } : {}),
    user_message_uuids: [id], queued_turn_count: queuedTurnCount,
    result: '', duration_ms: 1, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      async openProcess() {
        return {
          stdout,
          stderr: Readable.from([]),
          exit: Readable.from((async function* () { yield await exited.promise; })()),
          async write(chunk) {
            for (const line of Buffer.from(chunk).toString('utf8').trim().split('\n')) {
              const frame = JSON.parse(line);
              if (frame.type === 'control_request') {
                if (frame.request.subtype === 'interrupt') interrupts += 1;
                send({ type: 'control_response', response: {
                  subtype: 'success', request_id: frame.request_id,
                  response: frame.request.subtype === 'interrupt'
                    ? { still_queued: [inputIds[1]] }
                    : { commands: [], models: [], account: {}, output_style: 'default' },
                } });
              } else if (frame.type === 'user') {
                inputIds.push(frame.uuid);
                if (inputIds.length === 1) init();
                if (inputIds.length === 2) ordinarySent.resolve();
                if (inputIds.length === 3) {
                  result(inputIds[0], true, 2);
                  init();
                  result(inputIds[1], true, 1);
                  init();
                  send({ type: 'assistant', session_id: nativeId, user_message_uuids: [inputIds[2]], message: {
                    id: 'forced-output', role: 'assistant', content: [{ type: 'text', text: 'forced continuation' }],
                  } });
                  result(inputIds[2], false, 0);
                  send({ type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: nativeId });
                }
              }
            }
          },
          endInput: end,
          terminate: end,
        };
      },
    },
  };

  await actions.openSession(open, context);
  const events = actions.startTurn(turn, context);
  assert.equal((await events.next()).value.type, 'native_bound');
  assert.deepEqual(await actions.input({ ...turn, deliveryId: 'ordinary', text: 'already queued' }, context), {
    status: 'accepted',
  });
  await ordinarySent.promise;
  assert.deepEqual(await actions.input({ ...turn, deliveryId: 'forced', text: 'separate force', force: true }, context), {
    status: 'accepted',
  });
  const tail = await Array.fromAsync(events);
  assert.equal(interrupts, 1);
  assert.equal(new Set(inputIds).size, 3);
  assert.ok(tail.some(({ type, deliveryId }) => type === 'input_read' && deliveryId === 'forced'), JSON.stringify(tail));
  assert.ok(tail.some(({ type, text }) => type === 'output' && text === 'forced continuation'), JSON.stringify(tail));
  assert.equal(tail.at(-1).outcome, 'failed');
});
