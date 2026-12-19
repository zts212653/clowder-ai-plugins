import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../src/adapter.mjs';
import { dshStdioFixture, textUpdate } from './dsh-stdio-fixture.mjs';

const defaultModel = JSON.stringify(['fixture', 'native-default']);
const overrideModel = JSON.stringify(['fixture', 'member-override']);
const hostSessionId = 'host-record';
const nativeSessionId = 'original-native';

function makeNative({ model = defaultModel, effort = 'high', confirmConfiguration = true, originalPreferences } = {}) {
  const calls = [];
  const live = { model, effort };
  const describe = () => ({
    sessionId: nativeSessionId,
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
  const open = ({ params, reply }) => {
    calls.push(['open', params.sessionId]);
    reply(describe());
  };
  const { context } = dshStdioFixture({
    nativeId: nativeSessionId,
    originalPreferences,
    prepare: ({ hostSessionId: id }) => assert.equal(id, hostSessionId),
    methods: {
      'session/new': open,
      'session/resume': open,
      'session/set_config_option': ({ params, reply }) => {
        const { sessionId, configId, value } = params;
        assert.equal(sessionId, nativeSessionId);
        calls.push([confirmConfiguration ? 'configure' : 'unconfirmed', configId, value]);
        if (confirmConfiguration && configId === 'model') {
          live.model = value;
          live.effort = 'high';
        } else if (confirmConfiguration) {
          assert.equal(configId, 'reasoning_effort');
          live.effort = value;
        }
        reply(describe());
      },
      'session/prompt': ({ params, update, reply }) => {
        assert.equal(params.sessionId, nativeSessionId);
        calls.push(['prompt', nativeSessionId, live.model, live.effort]);
        update(textUpdate('reply'));
        reply({ stopReason: 'end_turn' });
      },
    },
  });
  return { calls, context };
}

async function runTurn(actions, context, preferences, invocationId, runtimeModel) {
  const result = await Array.fromAsync(actions.startTurn({
    sessionId: hostSessionId, invocationId, prompt: 'request with saved DSH preferences', preferences,
    acceptsRuntimeModelEvidence: true,
  }, context));
  assert.deepEqual(result, [
    { type: 'output', text: 'reply' },
    { type: 'done', outcome: 'completed', nativeTurnEvidence: { nativeSessionId, runtimeModel } },
  ]);
}

test('DSH applies saved preferences and cold-clears on the same original native session', async () => {
  const { calls, context } = makeNative();
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const host = { dataPath: directory.path };
  const initial = plugin.create().start(host);
  assert.equal((await initial.actions.openSession({ sessionId: hostSessionId, instructions: 'identity' }, context)).ok, true);
  await runTurn(initial.actions, context, { model: overrideModel, effort: 'low' }, 'initial', overrideModel);
  await initial.stop();

  const restarted = plugin.create().start(host);
  assert.equal((await restarted.actions.openSession({
    sessionId: hostSessionId, instructions: 'identity', resume: { nativeSessionId, onUnavailable: 'fail' },
  }, context)).ok, true);
  await runTurn(restarted.actions, context, {}, 'cold', defaultModel);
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
  await runTurn(actions, context, { model: overrideModel, effort: 'low' }, 'set', overrideModel);
  await runTurn(actions, context, { model: overrideModel }, 'clear-effort', overrideModel);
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
  await runTurn(actions, context, {}, 'legacy', overrideModel);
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
  await runTurn(initial.actions, context, { effort: 'high' }, 'explicit', overrideModel);
  await initial.stop();

  const restarted = plugin.create().start(host);
  assert.equal((await restarted.actions.openSession(open, context)).ok, true);
  await runTurn(restarted.actions, context, {}, 'cleared', overrideModel);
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
  const { calls, context } = makeNative({ confirmConfiguration: false });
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

test('DSH clears an imported override with the original legacy preferences and exact admitted native ID', async () => {
  const { calls, context } = makeNative({
    model: overrideModel,
    effort: 'high',
    originalPreferences: {
      provenance: 'legacy_record', modelOverridden: true, effortOverridden: true,
      baseline: { model: defaultModel, effort: 'low', modelEfforts: [] },
    },
  });
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  assert.equal((await actions.openSession({
    sessionId: hostSessionId, instructions: 'identity', resume: { nativeSessionId, onUnavailable: 'fail' },
  }, context)).ok, true);
  await runTurn(actions, context, {}, 'legacy-clear', defaultModel);
  assert.deepEqual(calls, [
    ['open', nativeSessionId],
    ['configure', 'model', defaultModel],
    ['configure', 'reasoning_effort', 'low'],
    ['prompt', nativeSessionId, defaultModel, 'low'],
  ]);
});

test('DSH resets the already selected model using its verified launch default', async () => {
  const { calls, context } = makeNative({
    model: defaultModel,
    effort: 'low',
    originalPreferences: { provenance: 'verified_native_defaults', model: defaultModel },
  });
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  assert.equal((await actions.openSession({
    sessionId: hostSessionId, instructions: 'identity', resume: { nativeSessionId, onUnavailable: 'fail' },
  }, context)).ok, true);
  await runTurn(actions, context, {}, 'native-default', defaultModel);
  assert.deepEqual(calls, [
    ['open', nativeSessionId],
    ['configure', 'model', defaultModel],
    ['prompt', nativeSessionId, defaultModel, 'high'],
  ]);
});

test('DSH refuses to clear an unverified pre-upgrade choice without preferences and never probes a new session', async () => {
  const { calls, context } = makeNative({ originalPreferences: { provenance: 'unverified' } });
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const { actions } = plugin.create().start({ dataPath: directory.path });
  assert.equal((await actions.openSession({
    sessionId: hostSessionId, instructions: 'identity', resume: { nativeSessionId, onUnavailable: 'fail' },
  }, context)).ok, true);
  await assert.rejects(
    Array.fromAsync(actions.startTurn({
      sessionId: hostSessionId, invocationId: 'unknown', prompt: 'must stay local', preferences: {},
    }, context)),
    /dsh_native_defaults_unavailable/,
  );
  assert.deepEqual(calls, [['open', nativeSessionId]]);
});

test('DSH can cold-open a new Worker conversation which had no model or effort overrides', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'dsh-preference-test-'));
  const host = { dataPath: directory.path };
  const initial = plugin.create().start(host);
  const first = makeNative({ model: defaultModel, effort: 'low' });
  const open = { sessionId: hostSessionId, instructions: 'identity' };
  assert.equal((await initial.actions.openSession(open, first.context)).ok, true);
  await runTurn(initial.actions, first.context, undefined, 'initial', defaultModel);
  await initial.stop();

  const restored = makeNative({ model: defaultModel, effort: 'low', originalPreferences: { provenance: 'unverified' } });
  const restarted = plugin.create().start(host);
  assert.equal((await restarted.actions.openSession({ ...open, resume: { nativeSessionId } }, restored.context)).ok, true);
  await runTurn(restarted.actions, restored.context, {}, 'cold-clear', defaultModel);
  assert.deepEqual(restored.calls, [['open', nativeSessionId], ['prompt', nativeSessionId, defaultModel, 'low']]);
});
