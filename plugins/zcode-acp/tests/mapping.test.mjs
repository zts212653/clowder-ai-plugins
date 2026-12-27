import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as map from '../src/mapping.mjs';
import { RPC, RpcError } from '../src/rpc.mjs';

const opus = { ref: { providerId: 'zcode-acp', modelId: 'claude-opus-5-5' }, label: 'claude-opus-5-5', providerLabel: 'Anthropic', reasoning: { levels: [{ value: 'low' }, { value: 'max' }], defaultLevel: 'max' } };
const glm = { ref: { providerId: 'zcode-acp', modelId: 'GLM-5.4' }, label: 'GLM-5.4', reasoning: { levels: [{ value: 'high' }, { value: 'max' }], defaultLevel: 'high' } };
const plain = { ref: { providerId: 'other/vendor', modelId: 'plain-1' } };
const settings = {
  mode: { current: 'build' },
  model: { available: [opus, glm, plain], current: { providerId: 'zcode-acp', modelId: 'GLM-5.4', options: { reasoningLevel: 'high' } } },
  thoughtLevel: { available: [{ value: 'high', label: 'High' }, { value: 'max', label: 'Max' }], current: 'high', enabled: true },
};

describe('config options', () => {
  test('advertise model and thought level with opaque JSON model values', () => {
    const [model, thought] = map.buildConfigOptions(settings);
    assert.equal(model.id, 'model');
    assert.equal(model.category, 'model');
    assert.equal(model.currentValue, JSON.stringify(['zcode-acp', 'GLM-5.4']));
    assert.deepEqual(model.options.map((option) => option.value), [
      '["zcode-acp","claude-opus-5-5"]',
      '["zcode-acp","GLM-5.4"]',
      '["other/vendor","plain-1"]',
    ]);
    assert.equal(model.options[0].description, 'Anthropic');
    assert.equal(model.options[2].name, 'plain-1', 'falls back to the model id without a label');
    assert.deepEqual(thought, {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }, { value: 'max', name: 'Max' }],
    });
  });

  test('omit options ZCode does not offer', () => {
    assert.deepEqual(map.buildConfigOptions({}), []);
    assert.deepEqual(map.buildConfigOptions({ ...settings, thoughtLevel: { available: [], enabled: false } }).map((option) => option.id), ['model']);
  });

  test('resolve model values: JSON pair, provider/model with a slash in the provider, bare unique id', () => {
    const available = settings.model.available;
    assert.deepEqual(map.resolveModelRef('["zcode-acp","GLM-5.4"]', available), glm.ref);
    assert.deepEqual(map.resolveModelRef('other/vendor/plain-1', available), plain.ref);
    assert.deepEqual(map.resolveModelRef('claude-opus-5-5', available), opus.ref);
    assert.equal(map.resolveModelRef('["zcode-acp","missing"]', available), undefined);
    assert.equal(map.resolveModelRef('', available), undefined);
  });

  test('a bare id shared by two providers is ambiguous', () => {
    const twin = { ref: { providerId: 'second', modelId: 'GLM-5.4' } };
    assert.equal(map.resolveModelRef('GLM-5.4', [glm, twin]), undefined);
  });

  test("a shared bare id resolves to the session's current provider", () => {
    const twin = { ref: { providerId: 'second', modelId: 'GLM-5.4' } };
    assert.deepEqual(map.resolveModelRef('GLM-5.4', [glm, twin], { currentProviderId: 'zcode-acp' }), glm.ref);
    assert.equal(map.resolveModelRef('GLM-5.4', [glm, twin], { currentProviderId: 'gone' }), undefined);
  });

  test("another provider's model is refused, unless this process is bound to one key", () => {
    for (const value of ['["second","GLM-5.4"]', 'second/GLM-5.4']) {
      assert.equal(map.resolveModelRef(value, [glm]), undefined, 'never billed to a different key silently');
      assert.deepEqual(map.resolveModelRef(value, [glm], { anyProvider: true }), glm.ref);
    }
  });

  test('reasoning level for a model switch keeps the current level when offered', () => {
    assert.equal(map.reasoningLevelFor(opus, 'low'), 'low');
    assert.equal(map.reasoningLevelFor(opus, 'high'), 'max', 'falls back to the default level');
    assert.equal(map.reasoningLevelFor(plain, 'high'), undefined, 'no levels, no option');
  });

  test('modes expose the ZCode permission modes and the current one', () => {
    const modes = map.buildModes({ mode: { current: 'plan' } });
    assert.equal(modes.currentModeId, 'plan');
    assert.deepEqual(modes.availableModes.map((mode) => mode.id), ['plan', 'build', 'edit', 'guarded', 'yolo']);
    assert.equal(map.buildModes({}).currentModeId, 'build');
  });
});

describe('session inputs', () => {
  test('MCP servers are rebuilt from known fields only (ZCode schemas are strict)', () => {
    const servers = map.toZcodeMcpServers([
      { hostSource: 'plugin', name: 'collab', command: 'node', args: ['mcp.js', 3], env: [{ name: 'TOKEN', value: 't' }], extra: true },
      { type: 'http', name: 'memory', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer x' }] },
      { type: 'sse', name: 'events', url: 'http://127.0.0.1:1/sse' },
    ]);
    assert.deepEqual(servers, [
      { name: 'collab', command: 'node', args: ['mcp.js', '3'], env: [{ name: 'TOKEN', value: 't' }] },
      { name: 'memory', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer x' }] },
      { name: 'events', type: 'sse', url: 'http://127.0.0.1:1/sse', headers: [] },
    ]);
    assert.deepEqual(map.toZcodeMcpServers(undefined), []);
  });

  test('malformed MCP servers are rejected as invalid params', () => {
    for (const bad of [[{ command: 'x' }], [{ name: 'a' }], [{ name: 'a', type: 'http' }], [{ name: 'a', type: 'ws', url: 'x' }], [{ name: 'a', command: 'x', env: [{ name: 'K' }] }], {}]) {
      assert.throws(() => map.toZcodeMcpServers(bad), (error) => error instanceof RpcError && error.code === RPC.INVALID_PARAMS);
    }
  });

  test('prompt blocks: text joins, images become ZCode attachments, anything else is refused instead of dropped', () => {
    assert.deepEqual(map.promptToSend([{ type: 'text', text: 'a' }, { type: 'resource', resource: { uri: 'file:///x', text: 'b' } }]), {
      text: 'a\n\nb',
      attachments: [],
    });
    assert.deepEqual(
      map.promptToSend([
        { type: 'text', text: 'look' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        { type: 'image', data: '/9j/4AAQ', mimeType: 'image/jpeg', uri: 'file:///tmp/shot.jpg' },
      ]),
      {
        text: 'look',
        attachments: [
          { kind: 'image', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
          { kind: 'image', mimeType: 'image/jpeg', dataBase64: '/9j/4AAQ', filename: 'shot.jpg' },
        ],
      },
    );
    assert.deepEqual(map.promptToSend([{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]).text, '', 'an image alone is a valid prompt');
    const invalid = (error) => error.code === RPC.INVALID_PARAMS;
    assert.throws(() => map.promptToSend([{ type: 'image', mimeType: 'image/png', uri: 'https://example.com/a.png' }]), invalid, 'image without data');
    assert.throws(() => map.promptToSend([{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'text/plain' }]), invalid, 'not an image type');
    assert.throws(() => map.promptToSend([{ type: 'image', data: 'not base64!', mimeType: 'image/png' }]), invalid, 'data is not base64');
    // Each of these passed the first, charset-only check but cannot be decoded: bad length or padding.
    for (const data of ['A', 'AAAAA', 'QQ=', 'A==']) {
      assert.throws(() => map.promptToSend([{ type: 'image', data, mimeType: 'image/png' }]), invalid, `undecodable base64 ${JSON.stringify(data)}`);
    }
    for (const data of ['QQ==', 'QUI=', 'QUJD']) {
      assert.equal(map.promptToSend([{ type: 'image', data, mimeType: 'image/png' }]).attachments[0].dataBase64, data, `valid padding ${data}`);
    }
    assert.throws(() => map.promptToSend([{ type: 'audio', data: 'AAAA', mimeType: 'audio/wav' }]), invalid, 'audio is not advertised');
    assert.throws(() => map.promptToSend([]), invalid);
  });

  test('MCP connecting hint names the servers and is empty without servers', () => {
    assert.equal(map.mcpConnectingHint([]), '');
    assert.match(map.mcpConnectingHint(['cat-cafe-collab', 'cat-cafe-memory']), /cat-cafe-collab, cat-cafe-memory.*WaitForMcpServers/s);
  });
});

describe('permissions', () => {
  const zcodeOptions = [
    { kind: 'allow_once', optionId: 'allow_once', name: 'Allow once', response: { decision: 'allow', reason: 'once' } },
    { kind: 'allow_session', optionId: 'allow_session', name: 'Allow for session', response: { decision: 'allow', reason: 'session' } },
    { kind: 'allow_always', optionId: 'allow_project', name: 'Always allow in this project', response: { decision: 'allow', permissionUpdates: [{ type: 'addRules' }] } },
    { kind: 'deny', optionId: 'deny', name: 'Deny', response: { decision: 'deny', reason: 'no' } },
    { kind: 'mystery', optionId: 'x', response: { decision: 'allow' } },
  ];

  test('only ACP kinds reach the Host; project rules are withheld; session scope ranks first', () => {
    const offered = map.mapPermissionOptions(zcodeOptions);
    assert.deepEqual(offered.map((entry) => entry.acp), [
      { optionId: 'allow_session', kind: 'allow_always', name: 'Allow for session' },
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
    ]);
    assert.equal(offered[0].zcode.response.reason, 'session', 'the ZCode response is kept for the reply');
  });

  test('project rules can be opted in and rank after the session scope', () => {
    const offered = map.mapPermissionOptions(zcodeOptions, { allowProjectRules: true });
    assert.deepEqual(offered.map((entry) => entry.acp.optionId), ['allow_session', 'allow_project', 'allow_once', 'deny']);
  });

  test('deny response comes from the request itself, with a fallback', () => {
    assert.deepEqual(map.denyResponse(zcodeOptions), { decision: 'deny', reason: 'no' });
    assert.deepEqual(map.denyResponse([], 'why'), { decision: 'deny', reason: 'why' });
  });
});

describe('tools and outcomes', () => {
  test('tool titles name the main argument on one bounded line', () => {
    assert.equal(map.toolTitle('Bash', { command: 'git status\n  && ls' }), 'Bash: git status && ls');
    assert.equal(map.toolTitle('Write', { file_path: '/tmp/a.txt', content: 'x' }), 'Write: /tmp/a.txt');
    assert.equal(map.toolTitle('Bash', { command: 'x'.repeat(300) }).length, 'Bash: '.length + 120);
    assert.equal(map.toolTitle('Custom', 'raw'), 'Custom');
  });

  test('tool kinds and MCP detection', () => {
    assert.equal(map.toolKind('Bash'), 'execute');
    assert.equal(map.toolKind('Write'), 'edit');
    assert.equal(map.toolKind('mcp__cat-cafe__post'), 'other');
    assert.equal(map.isMcpToolName('mcp__stub__echo'), true);
    assert.equal(map.isMcpToolName('Bash'), false);
  });

  test('stop reasons', () => {
    assert.equal(map.stopReasonFor('success'), 'end_turn');
    assert.equal(map.stopReasonFor('cancelled'), 'cancelled');
    assert.equal(map.stopReasonFor('error_max_turns'), 'max_turn_requests');
    assert.equal(map.stopReasonFor('error_max_budget'), 'max_turn_requests');
    assert.equal(map.stopReasonFor('error_during_execution'), undefined);
  });

  test('turn failures drop stacks and underlying messages that carry local paths', () => {
    const error = map.turnFailedError({
      turnPhase: 'model_creation',
      error: { type: 'unknown_error', code: 'CONFIGURATION_ERROR', message: 'Select a model', detail: 'x', underlyingErrorMessage: '/Users/me/x', stack: 'at /Users/me', attribution: { retryable: false } },
    });
    assert.equal(error.message, 'ZCode CONFIGURATION_ERROR: Select a model');
    assert.deepEqual(error.data, { zcode: { type: 'unknown_error', code: 'CONFIGURATION_ERROR', detail: 'x', turnPhase: 'model_creation', retryable: false } });
    assert.deepEqual(map.sanitizeErrorData({ a: { stack: 's', keep: 1 }, list: [{ stack: 's' }] }), { a: { keep: 1 }, list: [{}] });
  });

  test('context usage counts cached input and needs a context window', () => {
    assert.deepEqual(map.usageFromModelSummary({ contextWindow: 200000, usage: { inputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 5 } }), { used: 115, size: 200000 });
    assert.equal(map.usageFromModelSummary({ usage: { inputTokens: 1 } }), undefined);
    assert.equal(map.usageFromModelSummary({ content: 'x' }), undefined);
  });
});
