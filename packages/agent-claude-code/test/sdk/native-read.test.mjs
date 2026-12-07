import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { startBundledClaudeSdk } from './bundled-adapter.mjs';
const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
const open = { sessionId: 'host', cwd: new URL('..', import.meta.url).pathname, instructions: 'Test role', model: 'fixture' };
const initial = { sessionId: open.sessionId, invocationId: 'turn', prompt: 'hello' };

async function fixture() {
  const launches = [];
  const { actions } = await startBundledClaudeSdk();
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      async openProcess({ hostSessionId, args }) {
        assert.equal(hostSessionId, open.sessionId);
        const record = { args, exitRead: false };
        launches.push(record);
        const stdout = new PassThrough();
        const finished = Promise.withResolvers();
        const send = (frame) => stdout.write(JSON.stringify(frame) + '\n');
        const sendEvent = (frame) => send({ ...frame, session_id: nativeId });
        const end = () => {
          stdout.end();
          finished.resolve({ code: 0, signal: null });
        };
        return {
          stdout,
          stderr: Readable.from([]),
          async write(bytes) {
            for (const line of Buffer.from(bytes).toString().trim().split('\n').filter(Boolean)) {
              const frame = JSON.parse(line);
              if (frame.type === 'control_request') {
                send({ type: 'control_response', response: {
                  subtype: 'success', request_id: frame.request_id,
                  response: { commands: [], models: [], account: {}, output_style: 'default' },
                } });
              } else if (frame.type === 'user') {
                record.input = frame.message;
                sendEvent({ type: 'system', subtype: 'init' });
                sendEvent({ type: 'system', subtype: 'session_state_changed', state: 'running' });
                if (args[args.indexOf('--tools') + 1] === 'Read') {
                  sendEvent({ type: 'assistant', message: {
                    id: 'assistant-tool', role: 'assistant', content: [
                      { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'fixture-only.txt' } },
                    ],
                  } });
                  sendEvent({ type: 'user', message: { role: 'user', content: [
                    { type: 'tool_result', tool_use_id: 'read-1', content: 'RAW_FILE_CONTENT', is_error: false },
                  ] } });
                }
                sendEvent({ type: 'assistant', message: {
                  id: 'assistant-text', role: 'assistant', content: [{ type: 'text', text: 'fixture-turn-finished' }],
                } });
                sendEvent({ type: 'result', subtype: 'success', is_error: false,
                  duration_ms: 1, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0,
                  usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: [frame.uuid], queued_turn_count: 0 });
                sendEvent({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
              }
            }
          },
          async endInput() { end(); },
          exit: Readable.from((async function* () {
            const result = await finished.promise;
            record.exitRead = true;
            yield result;
          })()),
          async terminate() { end(); },
        };
      },
    },
  };
  return { actions, context, launches };
}

test('locked SDK asks for only Read in ordinary mode and relates tool result to its call without projecting file data',
  { timeout: 10000 }, async () => {
    const { actions, context, launches } = await fixture();
    await actions.openSession(open, context);
    const first = await Array.fromAsync(actions.startTurn({ ...initial, nativeToolMode: 'native-read' }, context));
    assert.deepEqual(first, [
      { type: 'native_bound', nativeSessionId: nativeId },
      { type: 'tool_call', callId: 'read-1', name: 'Read' },
      { type: 'tool_result', callId: 'read-1', status: 'ok' },
      { type: 'output', text: 'fixture-turn-finished' },
      { type: 'done', outcome: 'completed', messageUsage: {
        inputTokens: 1, outputTokens: 1, durationMs: 1, durationApiMs: 0, numTurns: 1, costUsd: 0, costEstimated: false,
      } },
    ]);
    const { args, exitRead } = launches[0];
    assert.equal(args[args.indexOf('--tools') + 1], 'Read');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
    assert.equal(args.some((arg) => /allowedTools|bypassPermissions|dangerously-skip-permissions/i.test(arg)), false);
    assert.equal(exitRead, true);
    await actions.release(open);
    await actions.openSession({ ...open, resume: { nativeSessionId: nativeId } }, context);
    const second = await Array.fromAsync(actions.startTurn({ ...initial, invocationId: 'next' }, context));
    assert.equal(second.some(({ type }) => type.startsWith('tool_')), false);
    assert.equal(second.at(-1).outcome, 'completed');
    const resumed = launches[1].args;
    assert.ok(resumed.includes('--resume=' + nativeId));
    assert.equal(resumed[resumed.indexOf('--tools') + 1], '');
    assert.equal(resumed[resumed.indexOf('--permission-mode') + 1], 'plan');
  });

test('unsupported native tool mode rejects before calling the Host process', { timeout: 10000 }, async () => {
  const { actions, context, launches } = await fixture();
  await actions.openSession(open, context);
  const events = await Array.fromAsync(actions.startTurn({ ...initial, nativeToolMode: 'bypass' }, context));
  assert.deepEqual(events, [{ type: 'done', outcome: 'failed', errorCode: 'claude_sdk_tool_mode_unsupported' }]);
  assert.equal(launches.length, 0);
});

test('locked SDK forwards an authorized image as Anthropic base64 content', { timeout: 10000 }, async () => {
  const { actions, context, launches } = await fixture();
  const image = {
    type: 'image',
    source: {
      type: 'base64',
      media_type: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    },
  };
  await actions.openSession(open, context);
  const events = await Array.fromAsync(actions.startTurn({ ...initial, imageBlocks: [image] }, context));
  assert.equal(events.at(-1).outcome, 'completed');
  assert.deepEqual(launches[0].input, { role: 'user', content: [{ type: 'text', text: initial.prompt }, image] });
  await actions.release(open);
  await actions.openSession(open, context);
  const attachmentOnly = await Array.fromAsync(actions.startTurn({ ...initial, prompt: '', imageBlocks: [image] }, context));
  assert.equal(attachmentOnly.at(-1).outcome, 'completed');
  assert.deepEqual(launches[1].input, { role: 'user', content: [image] });
});
