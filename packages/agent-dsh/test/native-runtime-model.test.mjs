import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../src/adapter.mjs';
import { dshStdioFixture, textUpdate } from './dsh-stdio-fixture.mjs';

const modelA = JSON.stringify(['fixture', 'native-default']);
const modelB = JSON.stringify(['fixture', 'member-override']);
const nativeId = 'original-native';
const hostSessionId = 'host-record';

function makeNative({ id = nativeId, model = modelA, effort = 'high', omitModel = false, confirmConfiguration = true, onPrompt, onConfigure } = {}) {
  const calls = [];
  const live = { model, effort };
  const describe = () => ({
    sessionId: id,
    configOptions: [
      ...(omitModel ? [] : [{
        id: 'model', category: 'model', currentValue: live.model,
        options: [{ group: 'fixture', options: [{ value: modelA }, { value: modelB }] }],
      }]),
      {
        id: 'reasoning_effort', category: 'thought_level', currentValue: live.effort,
        options: [{ value: 'low' }, { value: 'high' }],
      },
    ],
  });
  const open = ({ params, reply }) => {
    calls.push(['open', params?.sessionId]);
    reply(describe());
  };
  const { context } = dshStdioFixture({
    nativeId: id,
    methods: {
      'session/new': open,
      'session/resume': open,
      'session/set_config_option': ({ params, reply }) => {
        calls.push(['configure', params.configId, params.value]);
        if (confirmConfiguration && params.configId === 'model') {
          live.model = params.value;
          live.effort = 'high';
        } else if (confirmConfiguration) {
          live.effort = params.value;
        }
        onConfigure?.({ configId: params.configId, live });
        reply(describe());
      },
      'session/prompt': ({ update, reply }) => {
        calls.push(['prompt', id, live.model, live.effort]);
        if (onPrompt) return onPrompt({ update, reply, live });
        update(textUpdate('reply'));
        reply({ stopReason: 'end_turn' });
      },
    },
  });
  return { calls, context, live };
}

async function openSession(actions, context) {
  const result = await actions.openSession({
    sessionId: hostSessionId, instructions: 'identity',
    resume: { nativeSessionId: nativeId, onUnavailable: 'fail' },
  }, context);
  assert.equal(result.ok, true);
}

function startTurn(actions, context, { preferences, acceptsRuntimeModelEvidence, invocationId = 'turn' } = {}) {
  return Array.fromAsync(actions.startTurn({
    sessionId: hostSessionId, invocationId, prompt: 'request',
    ...(preferences === undefined ? {} : { preferences }),
    ...(acceptsRuntimeModelEvidence === undefined ? {} : { acceptsRuntimeModelEvidence }),
  }, context));
}

const output = { type: 'output', text: 'reply' };
const done = (fields = {}) => ({ type: 'done', outcome: 'completed', ...fields });
const accepted = (sessionId, runtimeModel) => done({
  nativeTurnEvidence: { nativeSessionId: sessionId, runtimeModel },
});

test('DSH adds runtime evidence only when the current turn negotiates it', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context, calls } = makeNative();
  await openSession(actions, context);
  const events = await startTurn(actions, context, {
    preferences: { model: modelB, effort: 'low' }, acceptsRuntimeModelEvidence: true,
  });
  assert.deepEqual(events, [output, accepted(nativeId, modelB)]);
  assert.deepEqual(calls.at(-1), ['prompt', nativeId, modelB, 'low']);
});

test('DSH never infers negotiation from a truthy non-boolean flag', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context } = makeNative({ model: modelB });
  await openSession(actions, context);
  const flags = [undefined, false, 1, 'true', {}, []];
  for (const [index, flag] of flags.entries()) {
    const events = await startTurn(actions, context, {
      preferences: {}, invocationId: `flag-${index}`,
      ...(flag === undefined ? {} : { acceptsRuntimeModelEvidence: flag }),
    });
    assert.deepEqual(events, [output, done()], String(flag));
  }
});

test('DSH scopes runtime evidence to the turn that negotiated it', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context } = makeNative({ model: modelB });
  await openSession(actions, context);
  assert.deepEqual(await startTurn(actions, context, {
    preferences: {}, acceptsRuntimeModelEvidence: true, invocationId: 'negotiated',
  }), [output, accepted(nativeId, modelB)]);
  assert.deepEqual(await startTurn(actions, context, {
    preferences: {}, invocationId: 'plain',
  }), [output, done()]);
  assert.deepEqual(await startTurn(actions, context, {
    preferences: {}, acceptsRuntimeModelEvidence: true, invocationId: 'negotiated-again',
  }), [output, accepted(nativeId, modelB)]);
});

test('DSH does not reuse runtime evidence on a negotiated turn that never reads configuration', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context } = makeNative({ model: modelB });
  await openSession(actions, context);
  assert.deepEqual(await startTurn(actions, context, {
    preferences: {}, acceptsRuntimeModelEvidence: true, invocationId: 'confirms-configuration',
  }), [output, accepted(nativeId, modelB)]);
  assert.deepEqual(await startTurn(actions, context, {
    acceptsRuntimeModelEvidence: true, invocationId: 'no-configuration-read',
  }), [output, done()]);
});

test('DSH carries real model evidence on a negotiated turn that also uses tools', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context } = makeNative({
    model: modelB,
    onPrompt: ({ update, reply }) => {
      update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'read_file', rawInput: { path: 'notes.txt' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed', rawOutput: 'fixtures' });
      update(textUpdate('reply'));
      reply({ stopReason: 'end_turn' });
    },
  });
  await openSession(actions, context);
  const events = await startTurn(actions, context, { preferences: {}, acceptsRuntimeModelEvidence: true });
  assert.deepEqual(events, [
    { type: 'tool_call', callId: 'read', name: 'read_file', input: { path: 'notes.txt' } },
    { type: 'tool_result', callId: 'read', status: 'ok', output: 'fixtures' },
    output,
    accepted(nativeId, modelB),
  ]);
});

test('DSH does not carry runtime evidence on a failed negotiated turn', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context } = makeNative({
    model: modelB,
    onPrompt: ({ update, reply }) => {
      update(textUpdate('partial'));
      reply({ stopReason: 'future_stop_reason' });
    },
  });
  await openSession(actions, context);
  assert.deepEqual(await startTurn(actions, context, { preferences: {}, acceptsRuntimeModelEvidence: true }),
    [{ type: 'output', text: 'partial' }, { type: 'done', outcome: 'failed' }]);
});

test('DSH omits runtime evidence when the negotiated turn has no confirmed model', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context } = makeNative({ omitModel: true });
  await openSession(actions, context);
  assert.deepEqual(await startTurn(actions, context, { preferences: {}, acceptsRuntimeModelEvidence: true }),
    [output, done()]);
});

test('DSH stops a negotiated turn when the model confirmation is missing', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context, calls } = makeNative({ confirmConfiguration: false });
  await openSession(actions, context);
  await assert.rejects(
    startTurn(actions, context, {
      preferences: { model: modelB, effort: 'low' }, acceptsRuntimeModelEvidence: true,
    }),
    /did not confirm the model change/,
  );
  assert.equal(calls.some(([kind]) => kind === 'prompt'), false);
});

test('DSH accepts only a plain bounded confirmed runtime model', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-runtime-model-'));
  const invalid = ['', '   ', 'unknown', 'UNKNOWN', 'UnKnOwN', 'a\u007fb', 'a\u0085b', 'x'.repeat(513)];
  for (const [index, model] of invalid.entries()) {
    const { actions } = plugin.create().start({ dataPath: directory.path });
    const { context } = makeNative({ model });
    await openSession(actions, context);
    assert.deepEqual(await startTurn(actions, context, {
      preferences: {}, acceptsRuntimeModelEvidence: true, invocationId: `invalid-${index}`,
    }), [output, done()], JSON.stringify(model));
  }
  const boundary = 'x'.repeat(512);
  const { actions } = plugin.create().start({ dataPath: directory.path });
  const { context } = makeNative({ model: boundary });
  await openSession(actions, context);
  assert.deepEqual(await startTurn(actions, context, {
    preferences: {}, acceptsRuntimeModelEvidence: true, invocationId: 'boundary',
  }), [output, accepted(nativeId, boundary)]);
});
