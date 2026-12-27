// End-to-end: real ZCode app-server + fake Anthropic endpoint + an ACP client playing the Host.
// Everything runs in temp directories; the bridge gives ZCode a private HOME, so the desktop
// app's ~/.zcode is never touched. Skipped when ZCode.app is not installed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ZCODE_CLI, providerConfigPath } from '../src/zcode-runtime.mjs';
import { startBridge, textOf } from './helpers/acp-client.mjs';
import { startFakeModel } from './helpers/fake-model.mjs';
import { solidPngBase64 } from './helpers/png.mjs';

const KEY = 'sk-e2e-5555';
const STUB_MCP = fileURLToPath(new URL('./helpers/stub-mcp-server.mjs', import.meta.url));
const skip = existsSync(DEFAULT_ZCODE_CLI) ? false : 'ZCode.app is not installed';
const TIMEOUT = 90_000;

const HINT = 'may still be connecting';
const count = (text, needle) => text.split(needle).length - 1;
// ZCode renames its process title, so find the app-server as the bridge's child process.
const childPids = (pid) => {
  try {
    return execFileSync('pgrep', ['-P', String(pid)]).toString().trim().split('\n').filter(Boolean).map(Number);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('zcode-acp end to end', { skip, timeout: 600_000 }, () => {
  let model;
  let base;
  let workspace;
  let dataDir;
  let bridge;
  let sessionId;
  let permissionPolicy = () => ({ outcome: { outcome: 'cancelled' } });
  // Fixture account home (test preload): the overlap guard never walks the real ~/.zcode in tests.
  const desktopHome = () => join(base, 'desktop-home');
  const bridgeArgs = () => ['--data-dir', dataDir, '--provider-template', 'anthropic', '--base-url', model.baseUrl];
  const launch = () =>
    startBridge({ args: bridgeArgs(), env: { ZCODE_ACP_API_KEY: KEY }, onPermission: (params) => permissionPolicy(params), accountHome: desktopHome() });
  const stubServer = (tag = 'e2e') => ({ name: 'stub', command: process.execPath, args: [STUB_MCP], env: [{ name: 'STUB_MCP_TAG', value: tag }] });
  const echoScript = (text) => [
    { tool: { name: 'WaitForMcpServers', input: { servers: ['stub'] } } },
    { tool: { name: 'mcp__stub__echo', input: { text } } },
    { text: 'echoed' },
  ];
  const echoResult = (updates) =>
    JSON.stringify(updates.filter((update) => update.sessionUpdate === 'tool_call_update' && update.status === 'completed').map((update) => update.content));
  const prompt = async (text, script) => {
    if (script) model.setScript(script);
    const from = bridge.updates.length;
    const result = await bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    return { result, updates: bridge.updatesFor(sessionId, from) };
  };
  const select = (kind) => (params) => {
    const option = params.options.find((candidate) => candidate.kind === kind);
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
  };

  before(async () => {
    model = await startFakeModel({ apiKey: KEY });
    base = mkdtempSync(join(tmpdir(), 'zcode-acp-e2e-'));
    workspace = join(base, 'workspace');
    mkdirSync(workspace);
    dataDir = join(base, 'data');
    mkdirSync(join(desktopHome(), '.zcode'), { recursive: true });
    bridge = launch();
  });

  after(async () => {
    await bridge?.close();
    await model?.close();
    if (base) rmSync(base, { recursive: true, force: true });
  });

  test('initialize advertises resume, close and text-and-image prompts', { timeout: TIMEOUT }, async () => {
    const init = await bridge.request('initialize', { protocolVersion: 1 });
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo.name, 'zcode-acp');
    assert.equal(init.agentCapabilities.loadSession, false);
    assert.deepEqual(init.agentCapabilities.sessionCapabilities, { resume: {}, close: {} });
    assert.equal(init.agentCapabilities.promptCapabilities.image, true);
    assert.equal(init.agentCapabilities.promptCapabilities.audio, false);
    assert.deepEqual(init.agentCapabilities._meta.zcode.protocol, { name: 'ZCode Protocol', version: 1 });
  });

  test('first prompt: MCP hint, WaitForMcpServers, then the Host MCP tool with its session env', { timeout: TIMEOUT }, async () => {
    const created = await bridge.request('session/new', { cwd: workspace, mcpServers: [stubServer()] });
    sessionId = created.sessionId;
    assert.match(sessionId, /^sess_/);
    const [modelOption, thoughtOption] = created.configOptions;
    assert.equal(modelOption.category, 'model');
    assert.equal(modelOption.currentValue, JSON.stringify(['zcode-acp', 'claude-fable-5-1']));
    assert.equal(thoughtOption.category, 'thought_level');
    assert.equal(created.modes.currentModeId, 'build');

    permissionPolicy = select('allow_once');
    const { result, updates } = await prompt('use the stub tool', [
      { tool: { name: 'mcp__stub__echo', input: { text: 'hi' } } },
      { text: 'done with tools' },
    ]);
    assert.deepEqual(result, { stopReason: 'end_turn' });
    const firstRequest = model.requests.at(-2);
    assert.equal(firstRequest.apiKeyMatches, true, 'the key from ZCODE_ACP_API_KEY reached the model endpoint');
    assert.ok(firstRequest.tools.includes('mcp__stub__echo'), 'the Host MCP tool is in the very first request');
    for (const denied of ['Agent', 'AskUserQuestion', 'CronCreate', 'EnterPlanMode']) {
      assert.ok(!firstRequest.tools.includes(denied), `${denied} is denied by default`);
    }
    assert.ok(!firstRequest.tools.some((tool) => tool.startsWith('mcp__plugin_')), 'ZCode desktop plugins are disabled');

    const echoCall = updates.find((update) => update.sessionUpdate === 'tool_call' && update.title === 'mcp__stub__echo');
    assert.ok(echoCall, 'tool_call announced for the MCP tool');
    assert.equal(echoCall._meta?.is_mcp_tool_call, true);
    assert.deepEqual(echoCall.rawInput, { text: 'hi' });
    const echoDone = updates.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === echoCall.toolCallId && update.status === 'completed');
    assert.ok(echoDone, 'MCP tool completed');
    assert.match(JSON.stringify(echoDone.content), /echo\[e2e\]: hi/, 'per-session env reached the MCP server');
    assert.equal(textOf(updates), 'done with tools');
  });

  test('with the Cron tools allowed ZCode does not wait, so the first prompt names the pending servers', { timeout: TIMEOUT }, async () => {
    const lenient = startBridge({
      args: ['--data-dir', join(base, 'lenient'), '--provider-template', 'anthropic', '--base-url', model.baseUrl, '--deny-tools', ''],
      env: { ZCODE_ACP_API_KEY: KEY },
      accountHome: desktopHome(),
    });
    try {
      await lenient.request('initialize', { protocolVersion: 1 });
      const created = await lenient.request('session/new', { cwd: workspace, mcpServers: [stubServer()] });
      model.setScript([{ text: 'ok' }]);
      for (const text of ['first', 'second']) await lenient.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text }] });
      assert.equal(count(JSON.stringify(model.requests.at(-1).messages), HINT), 1, 'hint rides only the first prompt');
    } finally {
      await lenient.close();
    }
  });

  test('an image block reaches the model as an image, next to the text', { timeout: TIMEOUT }, async () => {
    model.setScript([{ text: 'a red square' }]);
    const from = bridge.updates.length;
    const before = model.requests.length;
    const png = solidPngBase64(64, 64, [220, 30, 30]);
    const result = await bridge.request('session/prompt', {
      sessionId,
      prompt: [
        { type: 'text', text: 'what is in this picture?' },
        { type: 'image', data: png, mimeType: 'image/png' },
      ],
    });
    assert.deepEqual(result, { stopReason: 'end_turn' });
    assert.equal(textOf(bridge.updatesFor(sessionId, from)), 'a red square');
    // ZCode may send side requests (titles, environment); find the turn that carries the prompt.
    const asked = (message) => message.role === 'user' && JSON.stringify(message.content).includes('what is in this picture?');
    const turn = model.requests.slice(before).find((request) => request.messages.some(asked));
    assert.ok(turn, 'the prompt reached the model');
    const user = turn.messages.findLast(asked);
    const blocks = Array.isArray(user.content) ? user.content : [{ type: 'text', text: user.content }];
    const image = blocks.find((block) => block.type === 'image');
    assert.ok(image, `the model received an image block: ${JSON.stringify(blocks.map((block) => block.type))}`);
    assert.match(image.source?.media_type ?? '', /^image\//);
    assert.ok((image.source?.data ?? '').length > 0, 'with image data');
    assert.match(JSON.stringify(blocks), /what is in this picture\?/, 'and the text of the prompt');
  });

  test('a model without image input gets a text placeholder, not a failed turn', { timeout: TIMEOUT }, async () => {
    // glm-5.3 is marked supportsImage:false in zcode-builtin.json; the bridge advertises images for every model.
    const args = ['--data-dir', join(base, 'text-only'), '--base-url', model.baseUrl, '--api-type', 'anthropic-messages', '--models', 'glm-5.3'];
    const textOnly = startBridge({ args, env: { ZCODE_ACP_API_KEY: KEY }, accountHome: desktopHome() });
    try {
      await textOnly.request('initialize', { protocolVersion: 1 });
      const { sessionId: id } = await textOnly.request('session/new', { cwd: workspace, mcpServers: [] });
      model.setScript([{ text: 'no picture here' }]);
      const before = model.requests.length;
      const result = await textOnly.request('session/prompt', {
        sessionId: id,
        prompt: [
          { type: 'text', text: 'look at this' },
          { type: 'image', data: solidPngBase64(8, 8, [0, 0, 0]), mimeType: 'image/png' },
        ],
      });
      assert.deepEqual(result, { stopReason: 'end_turn' });
      const asked = (message) => message.role === 'user' && JSON.stringify(message.content).includes('look at this');
      const turn = model.requests.slice(before).find((request) => request.messages.some(asked));
      const content = JSON.stringify(turn.messages.findLast(asked).content);
      assert.doesNotMatch(content, /"type":"image"/, 'no image block for a text-only model');
      assert.match(content, /Attached image\/png/, 'ZCode puts a text placeholder in its place');
    } finally {
      await textOnly.close();
    }
  });

  test('text streams as message chunks and usage is reported', { timeout: TIMEOUT }, async () => {
    const { result, updates } = await prompt('say pong', [{ text: 'PONG from fake model', pieces: ['PO', 'NG from ', 'fake model'] }]);
    assert.deepEqual(result, { stopReason: 'end_turn' });
    assert.equal(textOf(updates), 'PONG from fake model');
    assert.ok(updates.filter((update) => update.sessionUpdate === 'agent_message_chunk').length >= 2, 'streamed, not buffered');
    const usage = updates.find((update) => update.sessionUpdate === 'usage_update');
    assert.ok(usage && usage.size > 0 && usage.used > 0, 'usage_update with the context window ZCode uses');
  });

  test('permission allowed once: Write runs and project rules are not offered', { timeout: TIMEOUT }, async () => {
    permissionPolicy = select('allow_once');
    const target = join(workspace, 'allowed.txt');
    const before = bridge.permissionRequests.length;
    const { result, updates } = await prompt('write a file', [{ tool: { name: 'Write', input: { file_path: target, content: 'allowed\n' } } }, { text: 'wrote it' }]);
    assert.deepEqual(result, { stopReason: 'end_turn' });
    const request = bridge.permissionRequests[before];
    assert.ok(request, 'the Host was asked');
    assert.equal(request.sessionId, sessionId);
    assert.equal(request.toolCall.title, `Write: ${target}`);
    assert.deepEqual(request.toolCall.rawInput, { file_path: target, content: 'allowed\n' });
    assert.deepEqual(request.options.map((option) => option.kind).sort(), ['allow_once', 'reject_once']);
    assert.equal(readFileSync(target, 'utf8'), 'allowed\n');
    const call = updates.find((update) => update.sessionUpdate === 'tool_call' && update.title === 'Write');
    assert.equal(call.kind, 'edit');
    assert.ok(updates.some((update) => update.toolCallId === call.toolCallId && update.status === 'completed'));
  });

  test('permission rejected or cancelled by the Host: the tool does not run', { timeout: TIMEOUT }, async () => {
    for (const [label, policy] of [['rejected', select('reject_once')], ['cancelled', () => ({ outcome: { outcome: 'cancelled' } })]]) {
      permissionPolicy = policy;
      const target = join(workspace, `${label}.txt`);
      const { result, updates } = await prompt(`try ${label}`, [{ tool: { name: 'Write', input: { file_path: target, content: 'no\n' } } }, { text: `not written (${label})` }]);
      assert.deepEqual(result, { stopReason: 'end_turn' }, label);
      assert.equal(existsSync(target), false, `${label}: file must not exist`);
      const call = updates.find((update) => update.sessionUpdate === 'tool_call' && update.title === 'Write');
      assert.ok(updates.some((update) => update.toolCallId === call.toolCallId && update.status === 'failed'), `${label}: tool reported failed`);
    }
  });

  test('model and thought level changes are adopted and used', { timeout: TIMEOUT }, async () => {
    const opus = JSON.stringify(['zcode-acp', 'claude-opus-5-5']);
    const changed = await bridge.request('session/set_config_option', { sessionId, configId: 'model', value: opus });
    assert.equal(changed.configOptions.find((option) => option.id === 'model').currentValue, opus);
    const thought = await bridge.request('session/set_config_option', { sessionId, configId: 'thought_level', value: 'low' });
    assert.equal(thought.configOptions.find((option) => option.id === 'thought_level').currentValue, 'low');
    await prompt('which model', [{ text: 'opus here' }]);
    assert.equal(model.requests.at(-1).model, 'claude-opus-5-5');
    await assert.rejects(bridge.request('session/set_config_option', { sessionId, configId: 'model', value: 'no-such-model' }), (error) => error.code === -32602);
    await assert.rejects(bridge.request('session/set_config_option', { sessionId, configId: 'thought_level', value: 'ultra' }), (error) => error.code === -32602);
  });

  test('mode changes are applied and announced', { timeout: TIMEOUT }, async () => {
    const from = bridge.updates.length;
    assert.deepEqual(await bridge.request('session/set_mode', { sessionId, modeId: 'plan' }), {});
    assert.ok(bridge.updatesFor(sessionId, from).some((update) => update.sessionUpdate === 'current_mode_update' && update.currentModeId === 'plan'));
    await bridge.request('session/set_mode', { sessionId, modeId: 'build' });
    await assert.rejects(bridge.request('session/set_mode', { sessionId, modeId: 'chaos' }), (error) => error.code === -32602);
  });

  test('cancel mid-stream answers cancelled and the next prompt works', { timeout: TIMEOUT }, async () => {
    model.setScript([{ text: 'slow', pieces: ['s1 ', 's2 ', 's3 ', 's4 ', 's5 ', 's6 ', 's7 ', 's8'], delayMs: 400 }]);
    let sawChunk;
    const chunkSeen = new Promise((resolve) => {
      sawChunk = resolve;
    });
    const stop = bridge.onUpdate((params) => {
      if (params.sessionId === sessionId && params.update.sessionUpdate === 'agent_message_chunk') sawChunk();
    });
    const started = Date.now();
    const pending = bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'talk slowly' }] });
    await chunkSeen;
    stop();
    bridge.notify('session/cancel', { sessionId });
    assert.deepEqual(await pending, { stopReason: 'cancelled' });
    assert.ok(Date.now() - started < 3000, 'cancel answered well before the slow stream would end');
    const { result, updates } = await prompt('again', [{ text: 'back again' }]);
    assert.deepEqual(result, { stopReason: 'end_turn' });
    assert.equal(textOf(updates), 'back again');
  });

  test('close then resume keeps the conversation', { timeout: TIMEOUT }, async () => {
    assert.deepEqual(await bridge.request('session/close', { sessionId }), {});
    await assert.rejects(bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'x' }] }), (error) => error.code === -32602);
    const resumed = await bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: [] });
    assert.equal(resumed.sessionId, sessionId);
    assert.ok(resumed.configOptions.some((option) => option.id === 'model'));
    await prompt('remember?', [{ text: 'yes' }]);
    assert.match(JSON.stringify(model.requests.at(-1).messages), /say pong/, 'earlier turns are in the history');
  });

  test('a restarted bridge resumes the session from its data dir and leaves no processes', { timeout: TIMEOUT }, async () => {
    const children = childPids(bridge.child.pid);
    assert.equal(children.length, 1, 'one app-server child while running');
    const keyFile = providerConfigPath(dataDir, bridge.child.pid);
    assert.ok(existsSync(keyFile), 'the running bridge has its own provider config');
    const exit = await bridge.close();
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.ok(!children.some(alive), 'app-server stopped with the bridge');
    assert.equal(existsSync(keyFile), false, 'its provider config (with the key) is removed on exit');
    bridge = launch();
    await bridge.request('initialize', { protocolVersion: 1 });
    const resumed = await bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: [stubServer()] });
    assert.equal(resumed.sessionId, sessionId);
    const { result } = await prompt('after restart', [{ text: 'still here' }]);
    assert.deepEqual(result, { stopReason: 'end_turn' });
    const messages = JSON.stringify(model.requests.at(-1).messages);
    assert.match(messages, /say pong/, 'history survived the restart');
    assert.ok(model.requests.at(-1).tools.includes('mcp__stub__echo'), 'MCP tools are back in the first request');
  });

  test('resuming an open session with a changed MCP binding reconnects its servers', { timeout: TIMEOUT }, async () => {
    permissionPolicy = select('allow_once');
    const before = await prompt('echo before', echoScript('one'));
    assert.match(echoResult(before.updates), /echo\[e2e\]: one/);
    const same = await bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: [stubServer()] });
    assert.equal(same.sessionId, sessionId, 'an unchanged binding resumes in place');
    await bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: [stubServer('rebound')] });
    const after = await prompt('echo after', echoScript('two'));
    assert.match(echoResult(after.updates), /echo\[rebound\]: two/, 'the new env reached a new MCP process');
  });

  test('a cancel in the same write as its prompt stops it before ZCode runs it', { timeout: TIMEOUT }, async () => {
    model.setScript([{ text: 'should not run' }]);
    const requestsBefore = model.requests.length;
    const pending = bridge.inOneWrite(() => {
      const result = bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'cancel me at once' }] });
      bridge.notify('session/cancel', { sessionId });
      return result;
    });
    assert.deepEqual(await pending, { stopReason: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(model.requests.length, requestsBefore, 'no model request for the cancelled prompt');
    const { result, updates } = await prompt('next one', [{ text: 'next works' }]);
    assert.deepEqual(result, { stopReason: 'end_turn' });
    assert.equal(textOf(updates), 'next works');
  });

  test('two bridges sharing a data dir keep their own endpoint and key', { timeout: TIMEOUT }, async () => {
    const otherKey = 'sk-e2e-other-9999';
    const other = await startFakeModel({ apiKey: otherKey, script: [{ text: 'from B' }] });
    const bridgeB = startBridge({ args: ['--data-dir', dataDir, '--provider-template', 'anthropic', '--base-url', other.baseUrl], env: { ZCODE_ACP_API_KEY: otherKey }, accountHome: desktopHome() });
    try {
      await bridgeB.request('initialize', { protocolVersion: 1 });
      const { sessionId: sessionB } = await bridgeB.request('session/new', { cwd: workspace, mcpServers: [] });
      assert.deepEqual(await bridgeB.request('session/prompt', { sessionId: sessionB, prompt: [{ type: 'text', text: 'hi B' }] }), { stopReason: 'end_turn' });
      assert.equal(other.requests.at(-1).apiKeyMatches, true, 'B uses its own key');
      const seen = { a: model.requests.length, b: other.requests.length };
      await new Promise((resolve) => setTimeout(resolve, 1500)); // give ZCode time to notice any config change
      const { result } = await prompt('A again', [{ text: 'from A' }]);
      assert.deepEqual(result, { stopReason: 'end_turn' });
      assert.equal(model.requests.length, seen.a + 1, 'A still reaches its own endpoint');
      assert.equal(model.requests.at(-1).apiKeyMatches, true, 'with its own key');
      assert.equal(other.requests.length, seen.b, "A never reaches B's endpoint");
    } finally {
      await bridgeB.close();
      await other.close();
    }
  });

  test('close and resume with the same binding in one write leave a usable session', { timeout: TIMEOUT }, async () => {
    const binding = { sessionId, cwd: workspace, mcpServers: [stubServer('rebound')] }; // current binding
    const [closed, resumed] = await Promise.all(
      bridge.inOneWrite(() => [bridge.request('session/close', { sessionId }), bridge.request('session/resume', binding)]),
    );
    assert.deepEqual(closed, {});
    assert.equal(resumed.sessionId, sessionId);
    const { result, updates } = await prompt('after close+resume', [{ text: 'usable' }]);
    assert.deepEqual(result, { stopReason: 'end_turn' });
    assert.equal(textOf(updates), 'usable');
  });

  test('unknown sessions and unsupported content are invalid params', { timeout: TIMEOUT }, async () => {
    await assert.rejects(bridge.request('session/prompt', { sessionId: 'sess_nope', prompt: [{ type: 'text', text: 'x' }] }), (error) => error.code === -32602);
    await assert.rejects(
      bridge.request('session/prompt', { sessionId, prompt: [{ type: 'audio', data: 'AAAA', mimeType: 'audio/wav' }] }),
      (error) => error.code === -32602,
    );
    await assert.rejects(
      bridge.request('session/prompt', { sessionId, prompt: [{ type: 'image', mimeType: 'image/png', uri: 'https://example.com/a.png' }] }),
      (error) => error.code === -32602,
    );
    await assert.rejects(
      bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'x' }, { type: 'image', data: 'A', mimeType: 'image/png' }] }),
      (error) => error.code === -32602,
      'undecodable base64 is refused before anything is sent',
    );
    await assert.rejects(bridge.request('session/new', { cwd: 'relative/path', mcpServers: [] }), (error) => error.code === -32602);
  });

  test('without an API key, session/new explains the setup', { timeout: TIMEOUT }, async () => {
    const keyless = startBridge({ args: ['--data-dir', join(base, 'keyless'), '--provider-template', 'anthropic'], env: { ZCODE_ACP_API_KEY: '' }, accountHome: desktopHome() });
    try {
      await keyless.request('initialize', { protocolVersion: 1 });
      await assert.rejects(keyless.request('session/new', { cwd: workspace, mcpServers: [] }), (error) => /no provider API key/.test(error.message) && /api-key/.test(error.message));
    } finally {
      await keyless.close();
    }
  });
});
