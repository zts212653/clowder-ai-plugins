import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { fixtureRuntime, nativeId, open, startAdapter, turn } from './adapter-fixture.mjs';

test('actual Claude SDK uses Host stdio for a no-tools first turn and resumes with the native ID', { timeout: 15000 }, async (t) => {
  const { actions, context, children } = await fixtureRuntime(t);
  assert.equal(typeof actions.openSession, 'function', 'SDK candidate must expose the V2 session entry');
  assert.deepEqual(await actions.openSession(open, context), { ok: true, binding: { state: 'pending_first_input' } });
  const first = await Array.fromAsync(actions.startTurn(turn, context));
  assert.ok(first.some((event) => event.type === 'native_bound' && event.nativeSessionId === nativeId));
  assert.ok(first.some((event) => event.type === 'output' && event.text === 'external-runtime-used'));
  assert.deepEqual(first.at(-1), { type: 'done', outcome: 'completed', messageUsage: {
    inputTokens: 1, outputTokens: 1, durationMs: 1, durationApiMs: 0, numTurns: 1, costUsd: 0, costEstimated: false,
  } });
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

test('Claude SDK uses its native default system prompt when no role instructions were provided', { timeout: 15000 }, async (t) => {
  const { actions, context, children } = await fixtureRuntime(t);
  const { instructions: _, ...member } = open;
  assert.deepEqual(await actions.openSession(member, context), { ok: true, binding: { state: 'pending_first_input' } });
  const events = await Array.fromAsync(actions.startTurn(turn, context));
  assert.ok(events.some(({ type, text }) => type === 'output' && text === 'external-runtime-used'));
  assert.equal(events.at(-1)?.outcome, 'completed');
  assert.ok(!children[0].args.includes('--system-prompt'));
  assert.deepEqual(await actions.openSession({ ...member, instructions: '  ' }, context), {
    ok: true, binding: { state: 'bound', nativeSessionId: nativeId },
  });
  const retried = await Array.fromAsync(actions.startTurn({ ...turn, invocationId: 'turn-2' }, context));
  assert.ok(children[1].args.includes('--resume=' + nativeId));
  assert.equal(retried.at(-1)?.outcome, 'completed');
});

test('Claude SDK reports a denied native profile without attempting a turn or disclosing errors', async () => {
  const { createClaudeSdkAdapter } = await import('../../src/sdk/index.mjs');
  const { actions } = createClaudeSdkAdapter(() => assert.fail('No query may follow a rejected inspection'));
  const signal = new AbortController().signal;
  const context = {
    signal,
    nativeRuntime: {
      async prepare() { return { existingProfile: true }; },
      async openProcess({ planId }) {
        assert.equal(planId, 'sdk-native-open');
        throw new Error('Agent existing profile inspection rejected launch (profile_not_private)');
      },
    },
  };
  assert.deepEqual(await actions.openSession(open, context), {
    ok: false, code: 'failed', reason: 'The Claude SDK profile failed the local privacy check',
  });
  assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, context)), [
    { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_session_unavailable' },
  ]);
  context.nativeRuntime.prepare = async () => { throw new Error('test value from local launch environment'); };
  assert.deepEqual(await actions.openSession(open, context), {
    ok: false, code: 'failed', reason: 'Claude SDK native session preparation failed',
  });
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
  assert.deepEqual(await held.actions.openSession(open, held.context), {
    ok: false, code: 'session_busy', reason: 'Claude SDK session has an active turn',
  });
  assert.deepEqual(await held.actions.cancel({ ...turn, invocationId: 'wrong-turn' }), { ok: false, code: 'turn_ended' });
  assert.deepEqual(await held.actions.cancel(turn), { ok: true });
  const cancelled = await pending;
  assert.deepEqual(cancelled, [{ type: 'done', outcome: 'cancelled' }]);
  assert.equal(held.children[0].exitRead, true);
});

test('Claude SDK Stop suppresses a delayed result that echoes the primary input UUID', async () => {
  const { createClaudeSdkAdapter } = await import('../../src/sdk/index.mjs');
  const controller = new AbortController();
  const { actions } = createClaudeSdkAdapter(({ prompt, options }) => ({
    async *[Symbol.asyncIterator]() {
      const { value: input } = await prompt[Symbol.asyncIterator]().next();
      yield { type: 'system', subtype: 'init', session_id: nativeId };
      assert.equal(options.abortController.signal.aborted, true);
      yield {
        type: 'result', subtype: 'error_during_execution', terminal_reason: 'aborted_streaming',
        is_error: true, session_id: nativeId, user_message_uuids: [input.uuid],
      };
    },
    close() {},
  }));
  const context = { signal: controller.signal, nativeRuntime: { openProcess() { assert.fail('unexpected native spawn'); } } };
  assert.equal(actions.openSession(open, context).ok, true);
  const events = actions.startTurn({ ...turn, initialDeliveryId: 'initial-fixture' }, context);
  assert.equal((await events.next()).value.type, 'native_bound');
  controller.abort();
  assert.deepEqual(await Array.fromAsync(events), [{ type: 'done', outcome: 'cancelled' }]);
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

test('detection uses the read-only Host inspection port', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-sdk-detect-'));
  const previous = process.env;
  process.env = { ...previous, CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: home, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '',
    ANTHROPIC_MODEL: '', CLAUDE_CODE_EFFORT_LEVEL: '' };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const { createClaudeSdkAdapter } = await import('../../src/sdk/index.mjs');
  const adapter = createClaudeSdkAdapter(() => { assert.fail('Detection must not start an SDK query'); });
  const signal = new AbortController().signal;
  assert.deepEqual(await adapter.actions.detect({}, { signal, nativeRuntime: {} }), { status: 'unavailable' });
  const context = {
    signal,
    nativeRuntime: {
      async inspect(actualSignal) {
        assert.equal(actualSignal, signal);
        return { status: 'login-required' };
      },
    },
  };
  const unready = await adapter.actions.detect({}, context);
  assert.equal(unready.status, 'login-required');
  assert.equal(unready.requiresExplicitModel, true);
  assert.equal(unready.requiresSetup, true);
  assert.equal(unready.setupTarget, 'inline');
  assert.ok(unready.setupHint.includes('claude login'));
  process.env.ANTHROPIC_AUTH_TOKEN = 'fake-gateway-token';
  const custom = await adapter.actions.detect({}, context);
  assert.equal(custom.status, 'ready', 'a configured custom provider is a usable local route');
  assert.equal(custom.configurationMode, 'custom');
  assert.equal(custom.requiresExplicitModel, true);
  assert.equal(custom.requiresSetup, false);
  assert.equal(custom.defaultCarrier, 'cli');
  assert.deepEqual(custom.supportedCarriers, ['sdk', 'cli']);
  assert.deepEqual(custom.supportsNativeTool, { sdk: false, cli: true });
  assert.match(custom.setupHint, /托管 API Key/);
  process.env.ANTHROPIC_AUTH_TOKEN = '';
  await writeFile(join(home, '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh' },
  }));
  const native = await adapter.actions.detect({}, context);
  assert.equal(native.status, 'ready');
  assert.equal(native.defaultCarrier, 'sdk');
  assert.deepEqual(native.supportsNativeTool, { sdk: true, cli: true });
});


test('planned detection parses claude --version in-process and classifies its failures', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-sdk-version-'));
  const previous = process.env;
  process.env = { ...previous, CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: home, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '',
    ANTHROPIC_MODEL: '', CLAUDE_CODE_EFFORT_LEVEL: '' };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const { createClaudeSdkAdapter } = await import('../../src/sdk/index.mjs');
  const adapter = createClaudeSdkAdapter(() => { assert.fail('Detection must not start an SDK query'); });
  const signal = new AbortController().signal;
  const planned = (stdout, code = 0, failure, stderr) => ({
    signal,
    nativeRuntime: {
      inspect() { assert.fail('planned detection must use the declared process'); },
      async openProcess({ hostSessionId, planId }) {
        assert.equal(hostSessionId, 'detect-fixture');
        assert.equal(planId, 'sdk-detect');
        if (failure) throw failure;
        return {
          stdout: Readable.from([Buffer.from(stdout)]),
          ...(stderr ? { stderr } : {}),
          async endInput() {},
          exit: Readable.from([{ code, signal: null }]),
          async terminate() {},
        };
      },
    },
  });
  const input = { requestId: 'detect-fixture', planId: 'sdk-detect' };
  let stderrDrained = false;
  const noisyStderr = (async function* () {
    yield Buffer.from('diagnostic warning on stderr\n');
    stderrDrained = true;
  })();
  const ready = await adapter.actions.detect(input, planned('2.1.334 (Claude Code)\r\n', 0, undefined, noisyStderr));
  assert.equal(stderrDrained, true);
  assert.equal(ready.status, 'login-required');
  assert.equal(ready.version, '2.1.334');
  assert.equal(ready.requiresExplicitModel, true);
  assert.equal(ready.requiresSetup, true);
  assert.equal(ready.setupTarget, 'inline');
  assert.ok(ready.setupHint);
  const colored = await adapter.actions.detect(input, planned('\x1b[32m2.1.345 (Claude Code)\x1b[0m\r\n'));
  assert.equal(colored.version, '2.1.345');
  const stderr = Readable.from([Buffer.from('2.1.345 (Claude Code)\r\n')]);
  assert.equal((await adapter.actions.detect(input, planned('', 0, undefined, stderr))).version, '2.1.345');
  assert.deepEqual(await adapter.actions.detect(input, planned('2.1.333 (Claude Code)\n')), {
    status: 'unavailable', reason: 'claude_v2_native_executable_unavailable',
  });
  assert.deepEqual(await adapter.actions.detect(input, planned('2.1.334 (Claude Code)\n', 1)), {
    status: 'unavailable', reason: 'claude_v2_native_executable_unavailable',
  });
  await writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture' } }));
  const cliOnly = await adapter.actions.detect(input, planned('2.1.333 (Claude Code)\n'));
  assert.equal(cliOnly.status, 'ready');
  assert.equal(cliOnly.defaultCarrier, 'cli');
  assert.deepEqual(cliOnly.supportedCarriers, ['cli']);
  assert.equal(cliOnly.supportsNativeTool.sdk, false);
  const missing = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
  assert.deepEqual(await adapter.actions.detect(input, planned('', 0, missing)), {
    status: 'unavailable', reason: 'claude_v2_native_executable_unavailable',
  });
});

test('the SDK candidate appends to the exact active query and emits one native read receipt', { timeout: 15000 }, async (t) => {
  const { actions, context, children } = await fixtureRuntime(t);
  await actions.openSession(open, context);
  const events = actions.startTurn(turn, context);
  assert.deepEqual((await events.next()).value, { type: 'native_bound', nativeSessionId: nativeId });
  const append = { ...turn, deliveryId: 'fixture-delivery', text: 'supplement', messageIds: ['fixture-message'] };
  assert.deepEqual(actions.describe().input, { steer: true, readReceipt: true, inspect: true });
  assert.equal(await actions.inspectInput(append), 'not_accepted');
  assert.deepEqual(await actions.input({ ...append, invocationId: 'wrong' }), { status: 'turn_ended' });
  assert.deepEqual(await actions.input({ ...append, images: ['fixture.png'] }), {
    status: 'rejected', reason: 'invalid_input',
  });
  assert.deepEqual(await actions.input(append), { status: 'accepted' });
  assert.deepEqual(await actions.input(append), { status: 'accepted' });
  assert.equal(await actions.inspectInput(append), 'unknown');
  assert.deepEqual(await actions.input({ ...append, text: 'conflicting' }), {
    status: 'rejected', reason: 'invalid_input',
  });
  const tail = [];
  for await (const event of events) {
    tail.push(event);
    if (event.type === 'input_read') assert.equal(await actions.inspectInput(append), 'accepted');
  }
  assert.equal(tail.filter(({ type }) => type === 'output').length, 2);
  assert.deepEqual(tail.filter(({ type }) => type === 'input_read'), [
    { type: 'input_read', deliveryId: append.deliveryId },
  ]);
  assert.deepEqual(tail.at(-1), {
    type: 'done', outcome: 'completed', messageUsage: {
      inputTokens: 2, outputTokens: 2, durationMs: 2, durationApiMs: 0, numTurns: 2, costUsd: 0, costEstimated: false,
    },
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
  assert.deepEqual(actions.describe().input, { steer: true, readReceipt: true, inspect: true });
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
