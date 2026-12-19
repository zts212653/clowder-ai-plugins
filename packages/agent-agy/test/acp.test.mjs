import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';
import { agyAcpCollabRequestServer, isAgyCollabSchemaRead, selectAgyAcpMcpServers } from '../src/native-acp-helper.mjs';

test('default OAuth ACP only receives the Host-managed collab service', () => {
  const collab = { name: 'cat-cafe-collab', type: 'http' };
  const foreign = { name: 'workspace-script', command: 'node' };
  const acpMcpServers = [collab, foreign];
  assert.deepEqual(selectAgyAcpMcpServers({ acpMcpServers }, true), []);
  assert.deepEqual(selectAgyAcpMcpServers({ acpMcpServers, hostManagedCollab: true }, true), [collab]);
  assert.deepEqual(selectAgyAcpMcpServers({ acpMcpServers, hostManagedCollab: true, readOnly: true }, true), []);
  assert.deepEqual(selectAgyAcpMcpServers({ acpMcpServers }, false), acpMcpServers);
});

test('default ACP can read the generated collab schema, including AGY’s Windows path spelling', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agy-acp-schema-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, '.gemini', 'antigravity-cli', 'mcp');
  const collab = join(root, 'cat-cafe-collab');
  const other = join(root, 'other-server');
  await mkdir(collab, { recursive: true });
  await mkdir(other);
  const schema = join(collab, 'plugin_list_tools.json');
  const otherSchema = join(other, 'plugin_list_tools.json');
  await writeFile(schema, '{}');
  await writeFile(otherSchema, '{}');
  assert.equal(isAgyCollabSchemaRead(home, schema), true);
  if (process.platform === 'win32') assert.equal(isAgyCollabSchemaRead(home, '/' + schema.replaceAll('\\', '/')), true);
  assert.equal(isAgyCollabSchemaRead(home, otherSchema), false);
  assert.equal(isAgyCollabSchemaRead(home, join(collab, 'missing.json')), false);
  assert.equal(isAgyCollabSchemaRead(home, join(home, '.gemini', 'antigravity-acp', 'acp_token.json')), false);
});

test('recognizes the native ACP permission request for a mounted collab action without metadata', () => {
  const rawInput = { ServerName: 'cat-cafe-collab', ToolName: 'plugin_list_tools', Arguments: { pluginId: 'example' } };
  const title = 'MCP Tool plugin_list_tools';
  assert.equal(agyAcpCollabRequestServer({ title, rawInput }), 'cat-cafe-collab');
  assert.equal(agyAcpCollabRequestServer({ title, rawInput: { ...rawInput, ServerName: 'external' } }), undefined);
  assert.equal(agyAcpCollabRequestServer({ title: 'Run command', rawInput }), undefined);
  assert.equal(agyAcpCollabRequestServer({ title, rawInput: { ...rawInput, ToolName: 'plugin_call' } }), undefined);
});

const nativeSessionId = 'gemini-fixture-907';
const model = 'gemini-fixture';
const cwd = '/fixture/workspace';
const meta = { antigravity: { systemPrompt: { append: 'role' }, enabledTools: ['write_to_file'] } };
const capabilities = {
  sessionCapabilities: { resume: {}, close: {} },
  _meta: { antigravity: { systemPrompt: { append: true } } },
};

test('ACP history discovery and inspection use only the read-only Host port', async () => {
  const { actions } = plugin.create().start();
  const signal = new AbortController().signal;
  const listing = {
    sessions: [{ sessionId: nativeSessionId, clientId: 'google', projectPath: cwd, firstPrompt: '', turnCount: null }],
    limited: false,
  };
  assert.deepEqual(
    await actions.listLocalSessions({ limit: 2 }, {
      signal,
      nativeRuntime: { localSessions: { list: async (limit, active) => {
        assert.equal(limit, 2);
        assert.equal(active, signal);
        return listing;
      } } },
    }),
    listing,
  );
  await assert.rejects(actions.listLocalSessions({ limit: 2 }, { signal }), /unavailable/);
  const [metadata] = listing.sessions;
  const context = {
    signal,
    nativeRuntime: { localSessions: { inspect: async (sessionId, active) => {
      assert.equal(sessionId, nativeSessionId);
      assert.equal(active, signal);
      return metadata;
    } } },
  };
  assert.deepEqual(await actions.inspectLocalSession({ sessionId: nativeSessionId }, context), metadata);
  await assert.rejects(actions.inspectLocalSession({ sessionId: nativeSessionId }, { signal }), /unavailable/);
});

function savedAcpFixture(calls, { sessionId, resumeId, returnedId = nativeSessionId, permission, images }) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const send = (message) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const permissionRequestId = 'permission-' + sessionId;
  const params = {
    sessionId: nativeSessionId,
    toolCall: { title: 'write_to_file', kind: 'edit', rawInput: { TargetFile: cwd + '/note.md' } },
    options: [
      { kind: 'allow_once', optionId: 'allow-once', name: 'Approve once' },
      { kind: 'reject_once', optionId: 'reject-once', name: 'Reject' },
    ],
  };
  let turn;

  return {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare() {
        assert.fail('must not change the selected ACP carrier');
      },
      run() {
        assert.fail('must not fall back to stream JSON');
      },
      async openProcess(input) {
        assert.deepEqual(input, { hostSessionId: sessionId, args: [] });
        calls.push(['openProcess', sessionId]);
        return {
          stdout,
          stderr,
          async write(chunk) {
            const message = JSON.parse(Buffer.from(chunk).toString('utf8'));
            calls.push([message.method ?? 'permission/response', sessionId, message.params ?? message.result]);
            if (message.method === 'initialize') {
              send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: capabilities } });
            } else if (message.method === 'session/new' || message.method === 'session/resume') {
              send({ id: message.id, result: {
                ...(resumeId === returnedId ? {} : { sessionId: returnedId }),
                models: { currentModelId: model },
              } });
            } else if (message.method === 'session/prompt') {
              turn = message;
              send({ id: permissionRequestId, method: 'session/request_permission', params });
            } else if (message.method === 'session/close') {
              send({ id: message.id, result: {} });
            } else {
              assert.equal(message.id, permissionRequestId);
              assert.ok(turn, 'permission response must belong to an open prompt');
              if (permission === 'allow-once') {
                send({ method: 'session/update', params: {
                  sessionId: nativeSessionId,
                  update: {
                    sessionUpdate: 'tool_call', toolCallId: 'read', title: 'read_file', status: 'completed',
                    rawInput: { path: 'notes.txt' }, rawOutput: 'fixtures',
                  },
                } });
              }
              send({ method: 'session/update', params: {
                sessionId: nativeSessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: turn.params.prompt[0].text + ' acknowledged' },
                },
              } });
              send({ id: turn.id, result: { stopReason: 'end_turn' } });
            }
          },
          async terminate() {
            calls.push(['terminate', sessionId]);
            stdout.end();
            stderr.end();
          },
        };
      },
      acpStdio: {
        async plan(input) {
          assert.deepEqual(input, { hostSessionId: sessionId, capabilities });
          calls.push(['plan', sessionId]);
          return { cwd, model, meta, resume: true };
        },
        async bind(input) {
          assert.deepEqual(input, { hostSessionId: sessionId, nativeSessionId });
          calls.push(['bind', sessionId]);
        },
        async authorize(input) {
          assert.equal(input.hostSessionId, sessionId);
          assert.equal(input.nativeSessionId, nativeSessionId);
          calls.push(['authorize', sessionId, input.prompt]);
          return images;
        },
        async permission(input) {
          assert.deepEqual(input, { requestId: permissionRequestId, params });
          calls.push(['permission', sessionId, permissionRequestId]);
          return { outcome: 'selected', optionId: permission };
        },
        async finish() {
          calls.push(['finish', sessionId]);
        },
      },
    },
  };
}

test('saved ACP opens two distinct Host sessions with one native conversation', async () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  for (const [sessionId, prompt, resumeId, permission, images] of [
    ['first', 'sample', undefined, 'allow-once'],
    ['after-restart', 'continue', nativeSessionId, 'reject-once', [image]],
  ]) {
    const calls = [];
    const context = savedAcpFixture(calls, { sessionId, resumeId, permission, images });
    const { actions } = plugin.create().start();
    assert.deepEqual(
      await actions.openSession(
        { sessionId, instructions: 'role', ...(resumeId ? { resume: { nativeSessionId: resumeId } } : {}) },
        context,
      ),
      { ok: true, binding: { state: 'bound', nativeSessionId } },
    );
    assert.deepEqual(
      await Array.fromAsync(actions.startTurn({ sessionId, invocationId: sessionId, prompt }, context)),
      [
        ...(permission === 'allow-once' ? [
          { type: 'tool_call', callId: 'read', name: 'read_file', input: { path: 'notes.txt' } },
          { type: 'tool_result', callId: 'read', status: 'ok', output: 'fixtures' },
        ] : []),
        { type: 'output', text: prompt + ' acknowledged' },
        { type: 'done', outcome: 'completed' },
      ],
    );
    assert.deepEqual(await actions.release({ sessionId }, context), { ok: true });
    assert.deepEqual(calls, [
      ['openProcess', sessionId],
      ['initialize', sessionId, { protocolVersion: 1 }],
      ['plan', sessionId],
      [resumeId ? 'session/resume' : 'session/new', sessionId,
        { cwd, mcpServers: [], _meta: meta, ...(resumeId ? { sessionId: resumeId } : {}) }],
      ['bind', sessionId],
      ['authorize', sessionId, prompt],
      ['session/prompt', sessionId, { sessionId: nativeSessionId, prompt: [{ type: 'text', text: prompt }, ...(images ?? [])] }],
      ['permission', sessionId, 'permission-' + sessionId],
      ['permission/response', sessionId, { outcome: { outcome: 'selected', optionId: permission } }],
      ['finish', sessionId],
      ['session/close', sessionId, { sessionId: nativeSessionId }],
      ['terminate', sessionId],
    ]);
  }
});

test('saved ACP rejects a different resumed native ID without switching authentication or leaking output', async () => {
  const { actions } = plugin.create().start();
  const calls = [];
  const sessionId = 'new-host';
  const resumeId = 'original';
  const context = savedAcpFixture(calls, { sessionId, resumeId, returnedId: 'other' });

  const opened = await actions.openSession({ sessionId, instructions: 'role', resume: { nativeSessionId: resumeId } }, context);
  assert.equal(opened.code, 'resume_unavailable');
  await assert.rejects(
    Array.fromAsync(actions.startTurn({ sessionId, invocationId: 'never-sent', prompt: 'must not leak' }, context)),
    /Antigravity session unavailable/,
  );
  assert.deepEqual(calls, [
    ['openProcess', sessionId],
    ['initialize', sessionId, { protocolVersion: 1 }],
    ['plan', sessionId],
    ['session/resume', sessionId, { cwd, mcpServers: [], _meta: meta, sessionId: resumeId }],
    ['terminate', sessionId],
  ]);
});

test('saved AGY ACP can use the Host-owned transport when its MCP sources require private credentials', async () => {
  const { actions } = plugin.create().start();
  const input = { sessionId: 'approved-mcp', instructions: 'frozen role', resume: { nativeSessionId } };
  const calls = [];
  let openResult = { ok: true, nativeSessionId };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      acp: {
        async open(request) {
          calls.push('open');
          assert.deepEqual(request, { hostSessionId: input.sessionId, resumeNativeSessionId: nativeSessionId });
          return openResult;
        },
        async *prompt(request) {
          calls.push('prompt');
          assert.deepEqual(request, { hostSessionId: input.sessionId, prompt: 'read note' });
          yield { kind: 'update', update: { sessionId: nativeSessionId, update: {
            sessionUpdate: 'tool_call', toolCallId: 'read', title: 'mcp_note', status: 'completed',
            rawOutput: 'note fixture',
          } } };
          yield { kind: 'update', update: { sessionId: nativeSessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'note fixture' },
          } } };
          yield { kind: 'update', update: { sessionId: nativeSessionId, update: {
            sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking data' },
          } } };
          yield { kind: 'update', update: { sessionId: nativeSessionId, update: {
            sessionUpdate: 'usage_update', used: 47, size: 80_000,
          } } };
          yield { kind: 'terminal', stopReason: 'end_turn', finalResponse: true };
        },
        async release(sessionId) {
          calls.push('release');
          assert.equal(sessionId, input.sessionId);
        },
      },
    },
  };
  assert.deepEqual(await actions.openSession(input, context), { ok: true, binding: { state: 'bound', nativeSessionId } });
  assert.deepEqual(
    await Array.fromAsync(actions.startTurn({ sessionId: input.sessionId, invocationId: 'turn', prompt: 'read note' }, context)),
    [
      { type: 'tool_call', callId: 'read', name: 'mcp_note' },
      { type: 'tool_result', callId: 'read', status: 'ok', output: 'note fixture' },
      { type: 'output', text: 'note fixture' },
      { type: 'thinking', text: 'checking data' },
      { type: 'done', outcome: 'completed', messageUsage: { contextUsedTokens: 47, contextWindowSize: 80_000 } },
    ],
  );
  assert.deepEqual(await actions.release({ sessionId: input.sessionId }, context), { ok: true });
  assert.deepEqual(calls, ['open', 'prompt', 'release']);

  openResult = { ok: false, code: 'resume_unavailable', identityStatus: 'stale' };
  assert.deepEqual(await actions.openSession(input, context), {
    ...openResult, reason: 'Antigravity ACP session unavailable',
  });
  openResult = { ok: false, code: 'failed', reason: 'Explicit Host diagnosis' };
  assert.deepEqual(await actions.openSession(input, context), openResult);
  openResult = { ok: true, nativeSessionId: 'fixture-other-session' };
  assert.deepEqual(await actions.openSession(input, context), {
    ok: false, code: 'resume_unavailable', reason: 'Unexpected Antigravity ACP session',
  });
  assert.equal(calls.at(-1), 'release');
});
