import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import adapter from '../src/adapter.mjs';

test('AGY declared ACP launches a signed helper that owns native L0 and reads only admitted first input', { timeout: 15_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agy-acp-helper-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const profileHome = join(root, 'profiles', 'fixture-member', 'acp');
  for (const folder of [workspace, profileHome]) await mkdir(folder, { recursive: true, mode: 0o700 });
  const fixture = join(root, 'native-acp.mjs');
  const instructions = '# Fixture native L0';
  const prompt = 'the frozen request';
  await writeFile(fixture, FIXTURE);
  const helper = fileURLToPath(new URL('../src/native-helper.mjs', import.meta.url));
  let recorded = false;
  let currentNativeSessionId;
  let launched = 0;
  let frozen = false;
  let nativeError = false;
  let nativeDefault = false;
  let collab = false;
  const runtime = {
    async prepare() { return { carrier: 'acp', readOnly: true }; },
    async recordPreparedInput(input) {
      if (collab) {
        assert.ok(input.nativeInstructions.startsWith(instructions));
        assert.match(input.nativeInstructions, /plugin_search.*plugin_get.*plugin_list_tools.*plugin_call/s);
        assert.match(input.nativeInstructions, /no shell commands or directory searches/i);
        assert.doesNotMatch(input.nativeInstructions, /cat_cafe_prepare_skill_consumption/);
      } else assert.deepEqual(input, { nativeInstructions: instructions });
      assert.equal(frozen, false);
      recorded = true;
    },
    async openProcess({ planId, hostSessionId }) {
      const isOpen = planId === 'native-acp-open-read-only';
      const isHistory = ['native-acp-list', 'native-acp-history'].includes(planId);
      assert.ok(isOpen || isHistory || planId === 'native-acp-turn-read-only');
      const selectedProfile = nativeDefault ? join(root, collab ? 'collab-acp' : 'default-acp') : profileHome;
      const runHome = join(selectedProfile, 'run-' + launched++);
      await mkdir(runHome, { recursive: true, mode: 0o700 });
      const input = join(runHome, 'input.json');
      await writeFile(input, JSON.stringify({
        profileHome: selectedProfile, workspace, runHome, hostHome: root, hostRuntimeRoot: root, skillMounts: [],
        command: process.execPath, args: [fixture, ...(nativeError ? ['native-error'] : [])], role: 'fixture-member',
        model: nativeDefault ? '' : 'fixture-model', instructions,
        effectGuard: fixture, nativeSessionId: currentNativeSessionId, readOnly: !collab,
        hostManagedCollab: collab,
        acpMcpServers: collab ? [{ name: 'cat-cafe-collab', command: 'fixture', args: [], env: [] }] : [],
        localSession: isHistory ? (planId === 'native-acp-list' ? { limit: 2 } : { sessionId: hostSessionId }) : undefined,
        executionPreferences: nativeDefault ? { nativeAuthentication: true } : undefined,
        acpRegistration: nativeDefault ? { command: 'plugin-agent', startupArgs: [] } : { authType: 'oauth', command: 'agy', startupArgs: ['acp'] },
        profileSettings: nativeDefault ? {} : { 'agyProfile.enabled': true, 'agyProfile.carrier': 'acp', 'agyProfile.model': 'fixture-model', 'agyProfile.trustedWorkspaces': [workspace] },
      }), { mode: 0o600 });
      const child = spawn(process.execPath, [helper, isHistory ? 'acp-history' : isOpen ? 'acp-inspect' : 'acp-turn'], {
        cwd: selectedProfile, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: input, HOME: profileHome, USERPROFILE: profileHome },
      });
      const closed = once(child, 'close');
      t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        exit: (async function* () { const [code, signal] = await closed; yield { code, signal }; })(),
        async writeFrozenInput() {
          assert.equal(recorded, true);
          frozen = true;
          child.stdin.write(JSON.stringify({ prompt }) + '\n');
        },
        async endInput() { child.stdin.end(); },
        async terminate() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await closed;
        },
      };
    },
  };
  const actions = adapter.create().start().actions;
  const context = { signal: t.signal, nativeRuntime: runtime };
  const opened = await actions.openSession({ sessionId: 'host-fixture', instructions }, context);
  assert.deepEqual(opened, { ok: true, binding: { state: 'pending_first_input' } });
  const events = await Array.fromAsync(actions.startTurn({
    sessionId: 'host-fixture', invocationId: 'turn-fixture', prompt,
  }, context));
  assert.deepEqual(events, [
    { type: 'native_bound', nativeSessionId: 'native-fixture' },
    { type: 'output', text: 'Native ACP fixture' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(JSON.parse(await readFile(join(profileHome, '.gemini/antigravity-acp/settings.json'), 'utf8')), {
    auth: { type: 'oauth-personal' },
  });
  currentNativeSessionId = 'native-fixture';
  const resumed = await actions.openSession({
    sessionId: 'host-resume', instructions, resume: { nativeSessionId: currentNativeSessionId },
  }, context);
  assert.deepEqual(resumed, { ok: true, binding: { state: 'bound', nativeSessionId: 'native-fixture' } });
  const metadata = { clientId: 'google', projectPath: workspace, firstPrompt: '', turnCount: null };
  assert.deepEqual(await actions.listLocalSessions({ limit: 2, sessionId: 'list-request' }, context), {
    sessions: [{ ...metadata, sessionId: 'native-fixture' }], limited: true,
  });
  assert.deepEqual(await actions.inspectLocalSession({ sessionId: 'older-fixture' }, context), {
    ...metadata, sessionId: 'older-fixture', lastActivityAt: 0,
  });
  await assert.rejects(actions.inspectLocalSession({ sessionId: 'foreign-fixture' }, context), /local sessions unavailable/);
  nativeError = true;
  recorded = false;
  frozen = false;
  const failed = await Array.fromAsync(actions.startTurn({
    sessionId: 'host-resume', invocationId: 'turn-error', prompt,
  }, context));
  assert.equal(failed.at(-1)?.outcome, 'failed');

  nativeDefault = true;
  nativeError = false;
  currentNativeSessionId = undefined;
  recorded = false;
  frozen = false;
  const firstMember = await actions.openSession({ sessionId: 'host-new-default', instructions }, context);
  assert.deepEqual(firstMember, { ok: true, binding: { state: 'pending_first_input' } });
  const firstTurn = await Array.fromAsync(actions.startTurn({
    sessionId: 'host-new-default', invocationId: 'turn-new-default', prompt,
  }, context));
  assert.deepEqual(firstTurn.at(-1), { type: 'done', outcome: 'completed' });

  collab = true;
  currentNativeSessionId = undefined;
  recorded = false;
  frozen = false;
  await actions.openSession({ sessionId: 'host-collab', instructions }, context);
  const handoff = await Array.fromAsync(actions.startTurn({
    sessionId: 'host-collab', invocationId: 'turn-collab', prompt,
  }, context));
  assert.deepEqual(handoff.at(-1), { type: 'done', outcome: 'completed' });
});

const FIXTURE = '' +
  'import { createInterface } from "node:readline";\n' +
  'for await (const line of createInterface(process.stdin)) {\n' +
  '  const frame = JSON.parse(line); let result;\n' +
  '  if (frame.method === "initialize") result = { agentCapabilities: { sessionCapabilities: { list: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } };\n' +
  '  if (frame.method === "session/list") result = frame.params.cursor ? { sessions: [{ sessionId: "older-fixture", cwd: frame.params.cwd }] } : { sessions: [{ sessionId: "native-fixture", cwd: frame.params.cwd }, { sessionId: "foreign-fixture", cwd: frame.params.cwd + "-other" }], nextCursor: "next" };\n' +
  '  if (frame.method === "session/new" || frame.method === "session/load") {\n' +
  '    const {systemPrompt,enabledTools} = frame.params._meta.antigravity;\n' +
  '    if (frame.params.mcpServers?.some(server => server.name === "cat-cafe-collab")) {\n' +
  '      if (!systemPrompt.append.includes("plugin_list_tools") || enabledTools.join() !== "view_file,call_mcp_tool") process.exit(5);\n' +
  '    } else if (systemPrompt.append !== "# Fixture native L0" || enabledTools.length) process.exit(2);\n' +
  '    result = { sessionId: "native-fixture", models: { currentModelId: "fixture-model" } };\n' +
  '  }\n' +
  '  if (frame.method === "session/prompt") {\n' +
  '    if (frame.params.prompt[0].text !== "the frozen request") process.exit(4);\n' +
  '    if (process.argv.includes("native-error")) {\n' +
  '      process.stderr.write("ERROR: Antigravity SDK error processing prompt for ses");\n' +
  '      process.stderr.write("sion native-fixture\\n");\n' +
  '    }\n' +
  '    console.log(JSON.stringify({ jsonrpc:"2.0", method:"session/update", params:{ sessionId:"native-fixture", update:{ sessionUpdate:"agent_message_chunk", content:{ type:"text", text:"Native ACP fixture" } } } }));\n' +
  '    result = { stopReason: "end_turn" };\n' +
  '  }\n' +
  '  if (frame.id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));\n' +
  '}\n';
