import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import plugin from '../src/adapter.mjs';
import { fixturePrintPort } from './print-port-fixture.mjs';

const executable = process.env.CLOWDER_CLAUDE_CANDIDATE_EXECUTABLE;
const nativeId = 'd430167d-c10d-4364-9fce-1466017536e7';

test('Claude Code requires a scoped identity file, native binding and successful result', async () => {
  const { actions } = plugin.create().start();
  const session = { sessionId: 'fixture', instructions: 'fixture role' };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: fixturePrintPort(undefined, 'unavailable'),
  };
  assert.equal((await actions.openSession(session, context)).code, 'failed');
  assert.equal((await actions.openSession({ ...session, resume: { nativeSessionId: nativeId } }, context)).code, 'resume_unavailable');
  context.nativeRuntime.identity = 'ready';
  assert.equal((await actions.openSession(session, context)).ok, true);
  context.nativeRuntime.run = async function* () {
    yield { kind: 'record', value: { type: 'system', subtype: 'init', session_id: nativeId } };
    yield { kind: 'exit', code: 0 };
  };
  assert.deepEqual(
    await Array.fromAsync(actions.startTurn({ sessionId: session.sessionId, invocationId: 'one', prompt: 'fixture prompt' }, context)),
    [{ type: 'native_bound', nativeSessionId: nativeId }, { type: 'done', outcome: 'failed' }],
  );
});

test('Claude CLI only classifies a differing saved identity as stale', async () => {
  const { actions } = plugin.create().start();
  const input = { sessionId: 'resume', instructions: 'fixture role', resume: { nativeSessionId: nativeId } };
  const context = { signal: new AbortController().signal, nativeRuntime: fixturePrintPort(undefined, 'unavailable') };
  assert.equal((await actions.openSession(input, context)).identityStatus, undefined);
  context.nativeRuntime.identity = 'stale';
  assert.deepEqual(await actions.openSession(input, context), {
    ok: false, code: 'resume_unavailable', reason: 'Claude Code identity changed', identityStatus: 'stale',
  });
  context.nativeRuntime.identity = 'ready';
  assert.deepEqual(await actions.openSession(input, context), {
    ok: true, binding: { state: 'bound', nativeSessionId: nativeId },
  });
});

test('Claude CLI reports total input, last primary message usage and the observed context window', async () => {
  const { actions } = plugin.create().start();
  const session = { sessionId: 'usage', instructions: 'fixture role' };
  const model = 'claude-opus-4-6';
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: fixturePrintPort(),
  };
  const message = (id, usage, parent = null) => ({
    type: 'stream_event',
    parent_tool_use_id: parent,
    event: { type: 'message_start', message: { id, model, usage } },
  });
  assert.equal((await actions.openSession(session, context)).ok, true);
  for (const [startUsage, deltaUsage, expectedLast] of [
    [{ input_tokens: 4, cache_read_input_tokens: 6, cache_creation_input_tokens: 8 }, { output_tokens: 77 }, 18],
    [undefined, { input_tokens: 12 }, 12],
    [undefined, { output_tokens: 77 }, undefined],
  ]) {
    context.nativeRuntime.run = async function* () {
      for (const value of [
        { type: 'system', subtype: 'init', session_id: nativeId },
        message('primary-first', { input_tokens: 500 }),
        message('primary-final', startUsage),
        { type: 'stream_event', event: { type: 'message_delta', usage: deltaUsage } },
        message('child', { input_tokens: 999 }, 'tool-1'),
        {
          type: 'result', subtype: 'success', total_cost_usd: 0.05, duration_ms: 34, duration_api_ms: 29, num_turns: 2,
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 },
          model_usage: { other: { context_window: 1000 }, [model]: { context_window: 200000 } },
        },
      ]) yield { kind: 'record', value };
      yield { kind: 'exit', code: 0 };
    };
    const events = await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'turn', prompt: 'prompt' }, context));
    assert.deepEqual(events.at(-1).messageUsage, {
      inputTokens: 60, outputTokens: 5, cacheReadTokens: 20, cacheCreationTokens: 30,
      contextWindowSize: 200000, costUsd: 0.05, costEstimated: false, durationMs: 34, durationApiMs: 29, numTurns: 2,
      ...(expectedLast === undefined ? {} : { lastTurnInputTokens: expectedLast, contextUsedTokens: expectedLast }),
    });
  }
});

test('Claude CLI reports only an owned native compaction boundary', async () => {
  const { actions } = plugin.create().start();
  const session = { sessionId: 'compact', instructions: 'fixture role' };
  const eventId = '15465c48-3612-434c-8aa9-33d926bfb33f';
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: fixturePrintPort(async function* () {
        yield { kind: 'record', value: { type: 'system', subtype: 'init', session_id: nativeId } };
        yield { kind: 'record', value: { type: 'system', subtype: 'compact_boundary', uuid: eventId } };
        yield { kind: 'record', value: { type: 'system', subtype: 'compact_boundary', uuid: 'malformed', session_id: nativeId } };
        yield { kind: 'record', value: { type: 'system', subtype: 'compact_boundary', uuid: eventId, session_id: nativeId } };
        yield { kind: 'record', value: { type: 'result', subtype: 'success' } };
        yield { kind: 'exit', code: 0 };
    }),
  };
  assert.equal((await actions.openSession(session, context)).ok, true);
  const events = await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'turn', prompt: 'compact fixture' }, context));
  assert.deepEqual(events.filter(({ type }) => type === 'compaction_observed'), [{
    type: 'compaction_observed',
    observation: { eventId, runtimeSessionId: nativeId, evidenceRef: 'claude-compact-boundary:' + eventId },
  }]);
});

test('Claude CLI only publishes explicitly tagged assistant narration', async () => {
  const { actions } = plugin.create().start();
  const session = { sessionId: 'narration', instructions: 'fixture role' };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: fixturePrintPort(async function* () {
        yield { kind: 'record', value: { type: 'system', subtype: 'init', session_id: nativeId } };
        yield { kind: 'record', value: {
          type: 'assistant',
          narration_block_indexes: [1, 1, '0', 8, 3],
          message: { content: [
            { type: 'thinking', thinking: 'private must not appear' },
            { type: 'thinking', thinking: 'public narration' },
            { type: 'text', text: 'authored reply' },
            { type: 'redacted_thinking', data: 'opaque must not appear' },
          ] },
        } };
        yield { kind: 'record', value: { type: 'assistant', message: { content: [
          { type: 'thinking', thinking: 'unmarked must not appear' },
        ] } } };
        yield { kind: 'record', value: { type: 'result', subtype: 'success' } };
        yield { kind: 'exit', code: 0 };
    }),
  };
  assert.equal((await actions.openSession(session, context)).ok, true);
  assert.deepEqual(await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'turn', prompt: 'prompt' }, context)), [
    { type: 'native_bound', nativeSessionId: nativeId },
    { type: 'provider_summary', text: 'public narration' },
    { type: 'output', text: 'authored reply' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('Claude CLI fails only the terminal unmarked thinking-only turn with an empty success result', async (t) => {
  const thinking = { type: 'thinking', thinking: 'synthetic reasoning' };
  const assistant = (content, indexes) => ({
    type: 'assistant', message: { content }, narration_block_indexes: indexes,
  });
  const tool = assistant([{ type: 'tool_use', id: 'tool-1', name: 'Read' }]);
  const cases = [
    ['terminal private thinking', [tool, assistant([thinking])], '', 'failed'],
    ['thinking before a tool', [assistant([thinking]), tool], '', 'completed'],
    ['explicit public summary', [assistant([thinking], [0])], '', 'completed'],
    ['streaming text with a final assistant frame', [
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'reply' } } },
      assistant([{ type: 'text', text: 'reply' }]),
    ], '', 'completed'],
    ['explicit empty text', [assistant([thinking, { type: 'text', text: '' }])], '', 'completed'],
    ['normal empty result without an assistant', [], '', 'completed'],
    ['native returned text at completion', [assistant([thinking])], 'answer', 'completed'],
  ];
  for (const [name, frames, result, outcome] of cases) {
    await t.test(name, async () => {
      const { actions } = plugin.create().start();
      const session = { sessionId: 'terminal-fixture', instructions: 'fixture role' };
      const context = {
        signal: new AbortController().signal,
        nativeRuntime: fixturePrintPort(async function* () {
            yield { kind: 'record', value: { type: 'system', subtype: 'init', session_id: nativeId } };
            for (const value of frames) yield { kind: 'record', value };
            yield { kind: 'record', value: { type: 'result', subtype: 'success', result } };
            yield { kind: 'exit', code: 0 };
        }),
      };
      assert.equal((await actions.openSession(session, context)).ok, true);
      const events = await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'turn', prompt: 'prompt' }, context));
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal(events.at(-1)?.outcome, outcome);
      const errors = events.filter(({ type }) => type === 'error');
      if (outcome === 'failed') {
        assert.equal(errors.length, 1);
        assert.match(errors[0].message, /^malformed_toolcall:/);
        assert.equal(errors[0].disposition, 'terminal');
      } else assert.deepEqual(errors, []);
    });
  }
});

test('actual Claude Code prints and resumes with its original ID, history and system identity', {
  skip: !executable,
  timeout: 60_000,
}, async (t) => {
  const parent = await realpath(tmpdir());
  const home = await mkdtemp(join(parent, 'claude-adapter-loopback-'));
  t.after(async () => {
    assert.equal(dirname(home), parent);
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  });
  const handled = [];
  const server = createServer(async (request, response) => {
    const chunks = await Array.fromAsync(request);
    if (request.url?.endsWith('/count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ input_tokens: 12 }));
      return;
    }
    if (!request.url?.includes('/v1/messages')) {
      response.writeHead(404);
      response.end();
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    handled.push(body);
    const text = 'loopback-claude-reply-' + handled.length;
    const usage = { input_tokens: 12, output_tokens: 4 };
    const message = {
      id: 'msg_fixture_' + handled.length,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    };
    if (!body.stream) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ...message, stop_reason: 'end_turn', content: [{ type: 'text', text }] }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ]) {
      response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    }
    response.end();
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    PATH: process.env.PATH ?? '',
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: home,
    TMP: home,
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    ANTHROPIC_API_KEY: 'test-only-not-a-provider-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port,
    NO_PROXY: '127.0.0.1',
  };
  const role = { instructions: 'CLAUDE_IDENTITY_FIXTURE', model: 'claude-sonnet-4-6' };
  const launches = new Map([['fresh', { prompt: 'CLAUDE_FIRST_FIXTURE' }]]);
  const helper = fileURLToPath(new URL('../src/print-helper.mjs', import.meta.url));
  const { actions } = plugin.create().start();
  const context = {
    signal: AbortSignal.timeout(50_000),
    nativeRuntime: {
      async prepare() { return { readOnly: false }; },
      async recordPreparedInput({ nativeInstructions }) { assert.equal(nativeInstructions, role.instructions); },
      async openProcess({ hostSessionId, planId }, signal) {
        const runHome = await mkdtemp(join(home, 'run-'));
        const inputFile = join(runHome, 'input.json');
        const input = launches.get(hostSessionId);
        await writeFile(inputFile, JSON.stringify({
          ...role, ...input, accountMode: 'api_key', workspace: home, profileHome: home, runHome,
          command: executable, args: [],
        }));
        const child = spawn(process.execPath, [helper, planId === 'print-open' ? 'open' : 'turn'], {
          cwd: home, env: { ...env, AGENT_ADAPTER_INPUT_FILE: inputFile },
          windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal,
        });
        const exited = once(child, 'close');
        void exited.catch(() => {});
        const stderr = Array.fromAsync(child.stderr);
        return {
          stdout: child.stdout, stderr: [],
          exit: (async function* () {
            const [code, signal] = await exited;
            if (code !== 0) t.diagnostic(Buffer.concat(await stderr).toString().slice(0, 1000));
            yield { code, signal };
          })(),
          async writeFrozenInput() { child.stdin.write(JSON.stringify({ text: input.prompt }) + '\n'); },
          async endInput() { child.stdin.end(); },
          async terminate() { await exited; },
        };
      },
    },
  };
  assert.equal((await actions.openSession({ ...role, sessionId: 'fresh' }, context)).ok, true);
  const first = await Array.fromAsync(
    actions.startTurn({ sessionId: 'fresh', invocationId: 'first', prompt: 'CLAUDE_FIRST_FIXTURE' }, context),
  );
  assert.equal(first.at(-1)?.outcome, 'completed', JSON.stringify(first));
  assert.match(first[0].nativeSessionId, /^[0-9a-f-]{36}$/i);
  assert.ok(first.some(({ text }) => text === 'loopback-claude-reply-1'));
  assert.equal(first.at(-1).messageUsage?.outputTokens, 4);
  const { nativeSessionId } = first[0];
  actions.release({ sessionId: 'fresh' });
  launches.set('resumed', { prompt: 'CLAUDE_SECOND_FIXTURE', nativeSessionId });
  assert.deepEqual(
    await actions.openSession({ ...role, sessionId: 'resumed', resume: { nativeSessionId } }, context),
    { ok: true, binding: { state: 'bound', nativeSessionId } },
  );
  const resumed = await Array.fromAsync(
    actions.startTurn({ sessionId: 'resumed', invocationId: 'second', prompt: 'CLAUDE_SECOND_FIXTURE' }, context),
  );
  assert.equal(resumed.at(-1)?.outcome, 'completed', JSON.stringify(resumed));
  assert.ok(resumed.some(({ text }) => text === 'loopback-claude-reply-2'));
  assert.equal(handled.length, 2);
  assert.match(JSON.stringify(handled[1].system), /CLAUDE_IDENTITY_FIXTURE/);
  assert.doesNotMatch(JSON.stringify(handled[1].messages), /CLAUDE_IDENTITY_FIXTURE/);
  assert.match(JSON.stringify(handled[1].messages), /CLAUDE_FIRST_FIXTURE/);
  assert.match(JSON.stringify(handled[1].messages), /loopback-claude-reply-1/);
  assert.match(JSON.stringify(handled[1].messages), /CLAUDE_SECOND_FIXTURE/);
});

test('Claude Code streams tool_use, tool_result, and result errors cleanly', async () => {
  const { actions } = plugin.create().start();
  const session = { sessionId: 'tools-1', instructions: 'fixture role' };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: fixturePrintPort(async function* () {
        for (const value of [
          { type: 'system', subtype: 'init', session_id: nativeId },
          {
            type: 'assistant',
            session_id: nativeId,
            message: {
              content: [
                { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'README.md' } },
              ],
            },
          },
          {
            type: 'user',
            session_id: nativeId,
            message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'hello world' }] },
          },
          {
            type: 'assistant',
            session_id: nativeId,
            message: { content: [{ type: 'text', text: 'Done reading.' }] },
          },
          { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } },
        ])
          yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
    }),
  };
  assert.equal((await actions.openSession(session, context)).ok, true);
  const events = await Array.fromAsync(actions.startTurn({ sessionId: session.sessionId, invocationId: 'inv-1', prompt: 'hi' }, context));
  assert.deepEqual(
    events.map((e) => e.type),
    ['native_bound', 'tool_call', 'tool_result', 'output', 'done'],
  );
  assert.equal(events[1].name, 'Read');
  assert.equal(events[2].status, 'ok');
  assert.equal(events[3].text, 'Done reading.');
  assert.equal(events[4].outcome, 'completed');
});
