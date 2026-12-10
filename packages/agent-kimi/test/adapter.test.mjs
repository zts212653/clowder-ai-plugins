import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import worker from '../src/adapter.mjs';

const contextFor = (nativeRuntime) => ({ nativeRuntime, signal: new AbortController().signal });
const fixture = () => worker.create().start();
const record = (value) => ({ kind: 'record', value });
const exit = (code) => ({ kind: 'exit', code });
const identityFingerprint = createHash('sha256').update('identity').digest('hex').slice(0, 16);

test('catalog projects native model aliases, defaults and selected effort options', async () => {
  const { actions } = fixture();
  const context = contextFor({
    async readCatalog(signal) {
      assert.equal(signal, context.signal);
      return {
        config: { default_model: 'fast', default_thinking: true },
        rows: [
          { key: 'fast', fields: { default_effort: 'low', support_efforts: ['low'] } },
          { key: 'deep', fields: { 'overrides.default_effort': 'high', support_efforts: ['low', 'high'] } },
        ],
      };
    },
  });
  const catalog = await actions.catalog({ model: 'deep' }, context);
  assert.equal(catalog.status, 'configured');
  assert.deepEqual(catalog.models.map(({ value }) => value), ['fast', 'deep']);
  assert.equal(catalog.defaultModel, 'fast');
  assert.equal(catalog.defaultEffort, 'low');
  assert.equal(catalog.thinkingEnabled, true);
  assert.equal(catalog.selectedModel, 'deep');
  assert.equal(catalog.selectedEffort, 'high');
  assert.deepEqual(catalog.effortOptions, [{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }]);
  assert.equal((await actions.catalog({}, context)).selectedModel, 'fast');
  assert.equal((await actions.catalog({}, contextFor({ readCatalog: async () => ({ models: [] }) }))).status, 'unavailable');
  await assert.rejects(actions.catalog({}, contextFor({})), /catalog_unavailable/);
});

test('catalog distinguishes disabled thinking and unreported default effort for native aliases', async () => {
  const { actions } = fixture();
  const rows = [
    { key: 'native/known', fields: { support_efforts: ['low', 'high', 'max'], default_effort: 'max' } },
    { key: 'native/tier-unspecified', fields: { support_efforts: ['low', 'medium', 'high'] } },
    { key: 'native/no-tiers', fields: {} },
  ];
  const context = (enabled) => contextFor({
    readCatalog: async () => ({
      config: { default_model: 'native/tier-unspecified', 'thinking.enabled': enabled },
      rows,
    }),
  });
  const enabled = await actions.catalog({}, context(true));
  assert.equal(enabled.thinkingEnabled, true);
  assert.equal(enabled.models[0].defaultEffort, 'max');
  assert.equal(enabled.defaultModel, 'native/tier-unspecified');
  assert.equal(enabled.defaultEffort, undefined);
  assert.equal(enabled.selectedEffort, undefined);
  assert.deepEqual(enabled.models[2].efforts, []);
  const disabled = await actions.catalog({ model: 'native/known' }, context(false));
  assert.equal(disabled.thinkingEnabled, false);
  assert.equal(disabled.models[0].defaultEffort, undefined);
  assert.equal(disabled.selectedEffort, undefined);
});

test('reports missing Host grant and refuses unverified native resume', async () => {
  const { actions } = fixture();
  const detection = await actions.detect({});
  assert.equal(detection.status, 'unavailable');
  const input = { sessionId: 'host-1', instructions: 'identity', resume: { nativeSessionId: 'previous' } };
  const missing = await actions.openSession(input);
  assert.deepEqual(missing, { ok: false, code: 'failed', reason: 'native_runtime_port_unavailable' });
  const result = await actions.openSession(input, contextFor({
    prepare: async () => ({ nativeSessionId: 'different' }),
  }));
  assert.equal(result.code, 'resume_unavailable');
});

test('local history uses the authorized read-only scope', async () => {
  const { actions } = fixture();
  const entry = { clientId: 'kimi', sessionId: 'session-owned', firstPrompt: 'fixture', turnCount: null };
  const context = contextFor({
    localSessions: {
      async list(limit, signal) {
        assert.equal(limit, 2);
        assert.equal(signal, context.signal);
        return { sessions: [entry], limited: false };
      },
      async inspect(sessionId, signal) {
        assert.equal(sessionId, entry.sessionId);
        assert.equal(signal, context.signal);
        return entry;
      },
    },
  });
  assert.deepEqual(await actions.listLocalSessions({ limit: 2 }, context), { sessions: [entry], limited: false });
  assert.deepEqual(await actions.inspectLocalSession({ sessionId: entry.sessionId }, context), entry);
  await assert.rejects(actions.listLocalSessions({ limit: 2 }, contextFor({})), /unavailable/);
});

test('rejects an absent new agent file and resumes only the current verified identity', async () => {
  const { actions } = fixture();
  const input = { sessionId: 'host-1', instructions: 'identity' };
  const missing = await actions.openSession(input, contextFor({ prepare: async () => ({}) }));
  assert.equal(missing.ok, false);
  const resumeInput = { ...input, resume: { nativeSessionId: 'old' } };
  for (const [stored, identityStatus] of [[undefined, 'unverifiable'], ['another', 'stale']]) {
    const result = await actions.openSession(resumeInput, contextFor({
      prepare: async () => ({ nativeSessionId: 'old', sessionFingerprint: stored }),
    }));
    assert.equal(result.code, 'resume_unavailable');
    assert.equal(result.identityStatus, identityStatus);
  }
  const matched = await actions.openSession(resumeInput, contextFor({
    prepare: async () => ({ nativeSessionId: 'old', sessionFingerprint: identityFingerprint }),
  }));
  assert.deepEqual(matched, { ok: true, binding: { state: 'bound', nativeSessionId: 'old' } });
});

test('runs the scoped Host session and keeps the exact binding on subsequent turns', async () => {
  const { actions } = fixture();
  const launches = [];
  const bindings = [];
  const ctx = contextFor({
    inspect: async () => ({ status: 'ready', version: '0.38.0' }),
    prepare: async (request) => {
      assert.equal(request.instructions, 'identity');
      return { agentFile: 'host-managed-instructions.md' };
    },
    async recordSessionFingerprint(request) {
      bindings.push(request);
    },
    async *run(plan) {
      launches.push(plan);
      yield record({ role: 'assistant', content: 'fixture text', thinking: 'checking evidence', session_id: 'native-1',
        usage: { input_tokens: 8, output_tokens: 3 } });
      yield exit(0);
    },
  });
  assert.equal((await actions.detect({}, ctx)).version, '0.38.0');
  const opened = await actions.openSession({ sessionId: 'host-1', instructions: 'identity' }, ctx);
  assert.deepEqual(opened.binding, { state: 'pending_first_input' });
  const input = { sessionId: 'host-1', invocationId: 'turn-1', prompt: 'hello' };
  const first = await Array.fromAsync(actions.startTurn(input, ctx));
  assert.deepEqual(first, [
    { type: 'native_bound', nativeSessionId: 'native-1' },
    { type: 'thinking', text: 'checking evidence' },
    { type: 'output', text: 'fixture text' },
    { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 8, outputTokens: 3 } },
  ]);
  await Array.fromAsync(actions.startTurn({ ...input, invocationId: 'turn-2' }, ctx));
  assert.deepEqual(launches, [
    { hostSessionId: 'host-1', args: [] },
    { hostSessionId: 'host-1', args: [] },
  ]);
  assert.deepEqual(bindings, [{ hostSessionId: 'host-1', nativeSessionId: 'native-1', fingerprint: identityFingerprint }]);
  assert.deepEqual(await actions.release({ sessionId: 'host-1' }), { ok: true });
  await assert.rejects(Array.fromAsync(actions.startTurn(input, ctx)), /session unavailable/);
});

test('the print Worker interprets native resume hints before publishing a binding and projects tool output', async () => {
  const { actions } = fixture();
  const nativeSessionId = '0082d805-2250-498d-9550-293108e62992';
  const bindings = [];
  const ctx = contextFor({
    prepare: async () => ({ agentFile: 'identity.md' }),
    async recordSessionFingerprint(binding) {
      bindings.push(binding);
    },
    async *run() {
      yield record({ role: 'user', session_id: '11111111-1111-1111-1111-111111111111' });
      yield record({ line: `To resume this session: kimi -r ${nativeSessionId}` });
      yield record({ role: 'meta', type: 'session.resume_hint', sessionId: nativeSessionId });
      yield record({
        role: 'assistant',
        content: ['first', { content: 'second' }],
        reasoning_content: 'private evidence check',
        tool_calls: [
          { function: { name: 'check', arguments: '{"value":1}' } },
          { function: { name: 'record', arguments: '{broken' } },
        ],
        stats: { input_tokens: 17, output_tokens: 4, cached_input_tokens: 8, context_window: 128 },
      });
      yield exit(0);
    },
  });
  await actions.openSession({ sessionId: 'host-1', instructions: 'identity' }, ctx);
  const turn = actions.startTurn({ sessionId: 'host-1', invocationId: 'turn-1', prompt: 'hello' }, ctx);
  assert.deepEqual((await turn.next()).value, { type: 'native_bound', nativeSessionId });
  assert.deepEqual(bindings, [{ hostSessionId: 'host-1', nativeSessionId, fingerprint: identityFingerprint }]);
  assert.deepEqual(await Array.fromAsync(turn), [
    { type: 'thinking', text: 'private evidence check' },
    { type: 'output', text: 'first\nsecond' },
    { type: 'tool_call', callId: 'tool-1', name: 'check', input: { value: 1 } },
    { type: 'tool_call', callId: 'tool-2', name: 'record', input: { raw: '{broken' } },
    { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 17, outputTokens: 4, cacheReadTokens: 8, contextWindowSize: 128 } },
  ]);
  assert.equal(bindings.length, 1);
});

test('cancels the expected turn and drains its exit outcome', async () => {
  const { actions } = fixture();
  const ctx = contextFor({
    prepare: async () => ({ nativeSessionId: 'prior', sessionFingerprint: identityFingerprint }),
    async *run(_plan, signal) {
      yield record({ role: 'assistant', content: 'before cancellation', session_id: 'prior' });
      assert.equal(signal.aborted, true);
      yield record({ role: 'assistant', content: 'late text', session_id: 'prior' });
      yield exit(0);
    },
  });
  const input = { sessionId: 'host-1', invocationId: 'active', prompt: 'hello' };
  await actions.openSession({ sessionId: 'host-1', instructions: 'identity', resume: { nativeSessionId: 'prior' } }, ctx);
  const turn = actions.startTurn(input, ctx);
  assert.equal((await turn.next()).value.text, 'before cancellation');
  assert.equal(actions.cancel({ ...input, invocationId: 'stale' }).code, 'turn_ended');
  assert.deepEqual(actions.cancel(input), { ok: true });
  assert.deepEqual((await turn.next()).value, { type: 'done', outcome: 'cancelled' });
  await turn.return();
});

test('reads quota from the scoped terminal and normalizes percentage direction', async () => {
  const observedAt = Date.parse('2026-11-27T00:00:00Z');
  const captures = [];
  const ctx = contextFor({
    terminal: {
      capture: async (request) => {
        captures.push(request);
        return { observedAt, output: '5h limit 25% used\r\nweekly limit 90% left' };
      },
    },
  });
  const { actions } = fixture();
  const result = await actions.quota({}, ctx);
  assert.deepEqual(captures, [{ submit: '/usage' }]);
  assert.equal(result.source, 'native-command');
  assert.equal(result.observedAt, observedAt);
  assert.deepEqual(result.windows.map(({ id, used }) => [id, used]), [
    ['kimi-rate-limit', 0.25], ['kimi-weekly', 0.1],
  ]);
});

test('publishes a fresh ACP native binding before the first response', async () => {
  const { actions } = fixture();
  const input = { sessionId: 'host', instructions: 'identity' };
  const ctx = contextFor({
    acp: {
      async open() {
        return { ok: true, nativeSessionId: 'native-1' };
      },
      async *prompt() {
        yield {
          kind: 'update',
          update: { sessionId: 'native-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
        };
        yield { kind: 'terminal', stopReason: 'end_turn', finalResponse: true };
      },
    },
  });
  assert.deepEqual(await actions.openSession(input, ctx), {
    ok: true, binding: { state: 'bound', nativeSessionId: 'native-1' },
  });
  const turn = { sessionId: 'host', invocationId: 'first', prompt: 'hello' };
  const binding = { type: 'native_bound', nativeSessionId: 'native-1' };
  const cancelled = new AbortController();
  const interrupted = actions.startTurn({ ...turn, invocationId: 'cancelled' }, { ...ctx, signal: cancelled.signal });
  assert.deepEqual(await interrupted.next(), { value: binding, done: false });
  cancelled.abort();
  assert.deepEqual(await Array.fromAsync(interrupted), [{ type: 'done', outcome: 'cancelled' }]);
  const reply = [{ type: 'output', text: 'ok' }, { type: 'done', outcome: 'completed' }];
  assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, ctx)), [
    binding,
    ...reply,
  ]);
  assert.deepEqual(await Array.fromAsync(actions.startTurn({ ...turn, invocationId: 'second' }, ctx)), reply);
});

test('scoped Kimi ACP keeps the verified ID and never falls back to print', async () => {
  const { actions } = fixture();
  const opens = [];
  const released = [];
  const input = { sessionId: 'host', instructions: 'identity', resume: { nativeSessionId: 'native-1' } };
  const ctx = contextFor({
    acp: {
      async open(scope) {
        opens.push(scope);
        return { ok: true, nativeSessionId: 'native-1' };
      },
      async *prompt() {
        yield {
          kind: 'update',
          update: { sessionId: 'native-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
        };
        yield { kind: 'terminal', stopReason: 'end_turn', finalResponse: true };
      },
      async release(id) { released.push(id); },
    },
  });
  assert.deepEqual(await actions.openSession(input, ctx), {
    ok: true, binding: { state: 'bound', nativeSessionId: 'native-1' },
  });
  assert.deepEqual(opens, [{ hostSessionId: 'host', resumeNativeSessionId: 'native-1' }]);
  const turn = { sessionId: 'host', invocationId: 'turn', prompt: 'write' };
  assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, ctx)), [
    { type: 'output', text: 'ok' }, { type: 'done', outcome: 'completed' },
  ]);
  await assert.rejects(Array.fromAsync(actions.startTurn(turn, contextFor({ run: () => {} }))), /session unavailable/);
  await actions.release(input, ctx);
  assert.deepEqual(released, ['host']);
});

test('Kimi ACP settles only context usage reported for the bound native conversation', async () => {
  const { actions } = fixture();
  const usage = (used, size) => ({ sessionUpdate: 'usage_update', used, size });
  const reply = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } };
  let updates = [
    usage(30, 200_000),
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking' } },
    reply,
    usage(85, 200_000),
    usage(-1, 0),
  ];
  let reportedSession = 'native-1';
  const ctx = contextFor({
    acp: {
      async open() { return { ok: true, nativeSessionId: 'native-1' }; },
      async *prompt() {
        for (const update of updates)
          yield { kind: 'update', update: { sessionId: reportedSession, update } };
        yield { kind: 'terminal', stopReason: 'end_turn', finalResponse: true };
      },
    },
  });
  const session = { sessionId: 'host', instructions: 'identity' };
  await actions.openSession(session, ctx);
  assert.deepEqual(await Array.fromAsync(actions.startTurn({ sessionId: 'host', invocationId: 'usage', prompt: 'hello' }, ctx)), [
    { type: 'native_bound', nativeSessionId: 'native-1' },
    { type: 'thinking', text: 'checking' },
    { type: 'output', text: 'answer' },
    { type: 'done', outcome: 'completed', messageUsage: { contextUsedTokens: 85, contextWindowSize: 200_000 } },
  ]);

  // Missing or unusable current-turn usage stays unknown even after a previous reading.
  updates = [usage(42, 0), reply];
  assert.deepEqual(await Array.fromAsync(actions.startTurn({ sessionId: 'host', invocationId: 'no-usage', prompt: 'again' }, ctx)), [
    { type: 'output', text: 'answer' },
    { type: 'done', outcome: 'completed' },
  ]);

  reportedSession = 'foreign-native';
  updates = [usage(42, 200_000)];
  await assert.rejects(
    Array.fromAsync(actions.startTurn({ sessionId: 'host', invocationId: 'foreign', prompt: 'again' }, ctx)),
    /Unexpected Kimi ACP session/,
  );
});

test('existing print history stays on print when a workspace carrier has no matching binding', async () => {
  const { actions } = fixture();
  const ctx = contextFor({
    acp: { open: async () => ({ ok: false, code: 'resume_unavailable' }) },
    prepare: async () => ({ nativeSessionId: 'native-1', sessionFingerprint: identityFingerprint }),
  });
  assert.deepEqual(await actions.openSession({
    sessionId: 'host', instructions: 'identity', resume: { nativeSessionId: 'native-1' },
  }, ctx), { ok: true, binding: { state: 'bound', nativeSessionId: 'native-1' } });

  const unverified = contextFor({
    acp: ctx.nativeRuntime.acp,
    prepare: async () => ({}),
  });
  const rejected = await actions.openSession({
    sessionId: 'another-host', instructions: 'identity', resume: { nativeSessionId: 'other' },
  }, unverified);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'failed');
});
