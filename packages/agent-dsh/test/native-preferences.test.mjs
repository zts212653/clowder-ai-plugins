import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../src/index.mjs';

const defaultModel = JSON.stringify(['fixture', 'native-default']);
const overrideModel = JSON.stringify(['fixture', 'member-override']);
const hostSessionId = 'host-record';
const nativeSessionId = 'original-native';

function makeNative({ model = defaultModel, effort = 'high' } = {}) {
  const calls = [];
  const live = { model, effort };
  const describe = () => ({
    nativeSessionId,
    preferenceScope: 'a'.repeat(64),
    configOptions: [
      {
        id: 'model', category: 'model', currentValue: live.model,
        options: [{ group: 'fixture', options: [{ value: defaultModel }, { value: overrideModel }] }],
      },
      {
        id: 'reasoning_effort', category: 'thought_level', currentValue: live.effort,
        options: [{ value: 'low' }, { value: 'high' }],
      },
    ],
  });
  return {
    calls,
    context: {
      signal: new AbortController().signal,
      nativeRuntime: {
        acp: {
          async open({ hostSessionId: id, resumeNativeSessionId }) {
            assert.equal(id, hostSessionId);
            calls.push(['open', resumeNativeSessionId]);
            return { ok: true, nativeSessionId };
          },
          async readConfiguration(id) {
            assert.equal(id, hostSessionId);
            return describe();
          },
          async setConfiguration({ hostSessionId: id, configId, value }) {
            assert.equal(id, hostSessionId);
            calls.push(['configure', configId, value]);
            if (configId === 'model') {
              live.model = value;
              live.effort = 'high';
            } else {
              assert.equal(configId, 'reasoning_effort');
              live.effort = value;
            }
            return describe();
          },
          async *prompt({ hostSessionId: id }) {
            assert.equal(id, hostSessionId);
            calls.push(['prompt', nativeSessionId, live.model, live.effort]);
            yield {
              kind: 'update',
              update: {
                sessionId: nativeSessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } },
              },
            };
            yield { kind: 'terminal', stopReason: 'end_turn', finalResponse: true };
          },
        },
      },
    },
  };
}

async function runTurn(actions, context, preferences, invocationId) {
  const result = await Array.fromAsync(actions.startTurn({
    sessionId: hostSessionId, invocationId, prompt: 'request with saved DSH preferences', preferences,
  }, context));
  assert.deepEqual(result, [
    { type: 'output', text: 'reply' },
    { type: 'done', outcome: 'completed' },
  ]);
}

test('DSH applies saved preferences and cold-clears on the same original native session', async () => {
  const { calls, context } = makeNative();
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const host = { dataPath: directory.path };
  const initial = plugin.create().start(host);
  assert.equal((await initial.actions.openSession({ sessionId: hostSessionId, instructions: 'identity' }, context)).ok, true);
  await runTurn(initial.actions, context, { model: overrideModel, effort: 'low' }, 'initial');
  initial.stop();

  const restarted = plugin.create().start(host);
  assert.equal((await restarted.actions.openSession({
    sessionId: hostSessionId, instructions: 'identity', resume: { nativeSessionId, onUnavailable: 'fail' },
  }, context)).ok, true);
  await runTurn(restarted.actions, context, {}, 'cold');
  assert.deepEqual(calls, [
    ['open', undefined],
    ['configure', 'model', overrideModel],
    ['configure', 'reasoning_effort', 'low'],
    ['prompt', nativeSessionId, overrideModel, 'low'],
    ['open', nativeSessionId],
    ['configure', 'model', defaultModel],
    ['prompt', nativeSessionId, defaultModel, 'high'],
  ]);
});

test('DSH clears effort while retaining the already selected model', async () => {
  const { calls, context } = makeNative();
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  assert.equal((await actions.openSession({ sessionId: hostSessionId, instructions: 'identity' }, context)).ok, true);
  await runTurn(actions, context, { model: overrideModel, effort: 'low' }, 'set');
  await runTurn(actions, context, { model: overrideModel }, 'clear-effort');
  assert.deepEqual(calls, [
    ['open', undefined],
    ['configure', 'model', overrideModel],
    ['configure', 'reasoning_effort', 'low'],
    ['prompt', nativeSessionId, overrideModel, 'low'],
    ['configure', 'model', overrideModel],
    ['prompt', nativeSessionId, overrideModel, 'high'],
  ]);
});

test('DSH respects the unmodified native options of an existing legacy session', async () => {
  const { calls, context } = makeNative({ model: overrideModel, effort: 'low' });
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  assert.equal((await actions.openSession({
    sessionId: hostSessionId, instructions: 'identity', resume: { nativeSessionId, onUnavailable: 'fail' },
  }, context)).ok, true);
  await runTurn(actions, context, {}, 'legacy');
  assert.deepEqual(calls, [
    ['open', nativeSessionId],
    ['prompt', nativeSessionId, overrideModel, 'low'],
  ]);
});
test('DSH restores a legacy conversation to its original observed effort after an explicit override', async () => {
  const { calls, context } = makeNative({ model: overrideModel, effort: 'low' });
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const host = { dataPath: directory.path };
  const initial = plugin.create().start(host);
  const open = { sessionId: hostSessionId, instructions: 'identity', resume: { nativeSessionId, onUnavailable: 'fail' } };
  assert.equal((await initial.actions.openSession(open, context)).ok, true);
  await runTurn(initial.actions, context, { effort: 'high' }, 'explicit');
  initial.stop();

  const restarted = plugin.create().start(host);
  assert.equal((await restarted.actions.openSession(open, context)).ok, true);
  await runTurn(restarted.actions, context, {}, 'cleared');
  assert.deepEqual(calls, [
    ['open', nativeSessionId],
    ['configure', 'reasoning_effort', 'high'],
    ['prompt', nativeSessionId, overrideModel, 'high'],
    ['open', nativeSessionId],
    ['configure', 'reasoning_effort', 'low'],
    ['prompt', nativeSessionId, overrideModel, 'low'],
  ]);
});

test('DSH sends no prompt if its native model acknowledgement reports a different value', async () => {
  const { calls, context } = makeNative();
  const acp = context.nativeRuntime.acp;
  acp.setConfiguration = async ({ hostSessionId: id, configId, value }) => {
    calls.push(['unconfirmed', configId, value]);
    return acp.readConfiguration(id);
  };
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  assert.equal((await actions.openSession({ sessionId: hostSessionId, instructions: 'identity' }, context)).ok, true);
  await assert.rejects(
    Array.fromAsync(actions.startTurn({
      sessionId: hostSessionId, invocationId: 'unconfirmed', prompt: 'must not prompt',
      preferences: { model: overrideModel, effort: 'low' },
    }, context)),
    /did not confirm the model change/,
  );
  assert.deepEqual(calls, [['open', undefined], ['unconfirmed', 'model', overrideModel]]);
});
