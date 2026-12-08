import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageNativeSdkOptions } from '../../src/sdk/native-profile-session.mjs';
import { startBundledClaudeSdk } from './bundled-adapter.mjs';

const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
const profileProof = 'a'.repeat(64);
const fixture = fileURLToPath(new URL('./native-profile-fixture.cjs', import.meta.url));
const nativeProfileLaunch = {
  profileProof, permissionMode: 'bypassPermissions', mcpEnabled: true, mcpServerNames: ['cat-cafe'],
  mcpConfigPath: 'C:/synthetic/mcp-config.json', settingsPath: 'C:/synthetic/claude-settings.json',
};
const open = { sessionId: 'host-session', cwd: process.cwd(), model: 'opus', instructions: 'Keep the frozen role.' };
const turn = { sessionId: open.sessionId, invocationId: 'turn-1', prompt: 'hello', nativeProfileProof: profileProof };

async function runtime(t, mode = 'normal') {
  const { actions, stop } = await startBundledClaudeSdk();
  t.after(stop);
  const launches = [];
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      async openProcess(request) {
        assert.equal(request.hostSessionId, open.sessionId);
        assert.deepEqual(Object.keys(request).sort(), ['args', 'hostSessionId']);
        const child = spawn(process.execPath, [fixture, ...request.args], {
          stdio: 'pipe', env: { CLOWDER_FIXTURE_MODE: mode }, windowsHide: true,
        });
        t.after(() => child.kill());
        const close = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        });
        const launch = { args: request.args, exitRead: false };
        launches.push(launch);
        return {
          stdout: child.stdout, stderr: child.stderr,
          async write(chunk) {
            await new Promise((resolve, reject) => child.stdin.write(chunk, error => error ? reject(error) : resolve()));
          },
          async endInput() { child.stdin.end(); },
          exit: Readable.from((async function* () {
            const result = await close;
            launch.exitRead = true;
            yield result;
          })()),
          async terminate() { child.kill(); },
        };
      },
    },
  };
  return { actions, context, launches };
}

test('same profile proof resumes the original UUID with native tools, frozen settings, and MCP intact', { timeout: 15000 }, async t => {
  const { actions, context, launches } = await runtime(t);
  assert.deepEqual(await actions.openSession({ ...open, nativeProfileLaunch, resume: { nativeSessionId: nativeId } }, context),
    { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
  const events = await Array.fromAsync(actions.startTurn(turn, context));
  assert.ok(!events.some(event => event.type === 'native_bound'), 'do not replace the existing native ID');
  assert.deepEqual(events.find(event => event.type === 'mcp_status'), {
    type: 'mcp_status', servers: [{ name: 'cat-cafe', status: 'connected' }],
  });
  assert.deepEqual(events.filter(event => event.type.startsWith('tool_')), [
    { type: 'tool_call', callId: 'tool-1', name: 'mcp__cat-cafe__read_fixture' },
    { type: 'tool_result', callId: 'tool-1', status: 'ok' },
  ]);
  assert.ok(events.some(event => event.type === 'output' && event.text === 'native-persona-honored'));
  assert.equal(events.filter(event => event.type === 'agent_loop').length, 1);
  assert.equal(events.at(-1).outcome, 'completed');
  assert.equal(events.at(-1).messageUsage.cacheCreation5mTokens, 0);
  assert.equal(events.at(-1).messageUsage.cacheCreation1hTokens, 3);
  assert.equal(launches.length, 1);
  const { args, exitRead } = launches[0];
  assert.equal(exitRead, true);
  const argument = name => args[args.indexOf(name) + 1];
  assert.ok(args.includes('--resume=' + nativeId));
  assert.equal(argument('--model'), 'opus');
  assert.equal(argument('--permission-mode'), 'bypassPermissions');
  assert.ok(args.includes('--allow-dangerously-skip-permissions'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(argument('--mcp-config'), nativeProfileLaunch.mcpConfigPath);
  assert.equal(argument('--settings'), nativeProfileLaunch.settingsPath);
  assert.ok(args.includes('--setting-sources=user,project,local'));
  assert.ok(args.includes('--chrome'));
  assert.ok(!args.includes('--tools'));
  assert.ok(!args.includes(profileProof));
});

test('an unadmitted profile, a missing MCP file reference, and a changed proof cannot launch', async t => {
  const { actions, context, launches } = await runtime(t);
  for (const launch of [{ ...nativeProfileLaunch, env: { CLAUDE_CONFIG_DIR: 'C:/untrusted' } },
    { ...nativeProfileLaunch, mcpConfigPath: undefined }, { ...nativeProfileLaunch, permissionMode: 'plan' }]) {
    assert.equal((await actions.openSession({ ...open, nativeProfileLaunch: launch }, context)).ok, false);
  }
  assert.equal((await actions.openSession({ ...open, nativeProfileLaunch }, { signal: context.signal })).ok, false);
  assert.equal((await actions.openSession({ ...open, nativeProfileLaunch }, context)).ok, true);
  assert.equal((await actions.openSession(open, context)).ok, false);
  assert.equal((await actions.openSession({ ...open, nativeProfileLaunch: { ...nativeProfileLaunch, settingsPath: 'C:/other/settings.json' } }, context)).ok, false);
  for (const entry of [{ ...turn, nativeProfileProof: undefined }, { ...turn, nativeProfileProof: 'b'.repeat(64) },
    { ...turn, nativeToolMode: 'native-read' }]) {
    assert.deepEqual(await Array.fromAsync(actions.startTurn(entry, context)),
      [{ type: 'done', outcome: 'failed', errorCode: 'claude_sdk_native_profile_grant_mismatch' }]);
  }
  assert.equal(launches.length, 0);
});

test('the initialized CLI must confirm the requested permission mode, native auth and required MCP', { timeout: 15000 }, async t => {
  for (const [mode, errorCode] of [['wrong-mode', 'claude_sdk_native_permission_mismatch'],
    ['wrong-auth', 'claude_sdk_native_auth_scope_mismatch'], ['no-mcp', 'claude_sdk_native_mcp_unavailable']]) {
    const { actions, context, launches } = await runtime(t, mode);
    assert.equal((await actions.openSession({ ...open, nativeProfileLaunch }, context)).ok, true);
    assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, context)), [{ type: 'done', outcome: 'failed', errorCode }]);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].exitRead, true);
  }
});

test('a projected read-only turn stays Plan with no native tools or MCP flags', { timeout: 15000 }, async t => {
  const { actions, context, launches } = await runtime(t, 'read-only');
  const launch = { profileProof, permissionMode: 'plan', mcpEnabled: false, mcpServerNames: [] };
  assert.equal((await actions.openSession({ ...open, nativeProfileLaunch: launch }, context)).ok, true);
  const events = await Array.fromAsync(actions.startTurn(turn, context));
  assert.equal(events.at(-1).outcome, 'completed');
  assert.ok(!events.some(event => event.type.startsWith('tool_')));
  const { args } = launches[0];
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(!args.includes('--allow-dangerously-skip-permissions'));
  assert.ok(!args.includes('--mcp-config'));
  assert.ok(args.includes('--setting-sources='));
});

test('a different native ID cannot expose role or tool output even with the same profile proof', { timeout: 15000 }, async t => {
  const { actions, context, launches } = await runtime(t);
  const differentId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ef';
  assert.equal((await actions.openSession({ ...open, nativeProfileLaunch, resume: { nativeSessionId: differentId } }, context)).ok, true);
  assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, context)),
    [{ type: 'done', outcome: 'failed', errorCode: 'claude_sdk_native_session_mismatch' }]);
  assert.equal(launches[0].exitRead, true);
});

test('native compact reports only the manual same-session boundary even when the command returns success', { timeout: 15000 }, async t => {
  for (const [mode, eventIds] of [['compact', ['6fceb857-3fe9-4887-9b95-208027127e81']], ['compact-no-manual', []]]) {
    const { actions, context, launches } = await runtime(t, mode);
    const launch = { profileProof, permissionMode: 'plan', mcpEnabled: false, mcpServerNames: [] };
    assert.equal((await actions.openSession({
      ...open, nativeProfileLaunch: launch, resume: { nativeSessionId: nativeId, onUnavailable: 'fail' },
    }, context)).ok, true);
    const events = await Array.fromAsync(actions.startTurn({
      ...turn, prompt: '/compact', manualCompactionOnly: true,
    }, context));
    assert.deepEqual(events.filter(event => event.type === 'compaction_observed').map(event => event.observation), eventIds.map(eventId => ({
      eventId, runtimeSessionId: nativeId, evidenceRef: 'claude-compact-boundary:' + eventId,
    })));
    assert.equal(events.at(-1).outcome, 'completed');
    assert.equal(launches[0].exitRead, true);
  }
});

test('the signed Claude SDK installs the admitted Bash hook even when local settings disable hooks', async (t) => {
  const runHome = await mkdtemp(join(tmpdir(), 'claude-hook-options-'));
  t.after(() => rm(runHome, { recursive: true, force: true }));
  const custom = { matcher: 'Read', hooks: [{ type: 'command', command: 'local-fixture-hook' }] };
  const settingsDocument = JSON.stringify({
    disableAllHooks: true,
    hooks: { PreToolUse: [custom], PostToolUse: [custom] },
  });
  const secretHook = join(runHome, 'secret-native-hook.mjs');
  const { settingsPath } = await stageNativeSdkOptions({ runHome, settingsDocument, secretHook });
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(settings.disableAllHooks, false);
  for (const event of ['PreToolUse', 'PostToolUse']) {
    const [local, admitted] = settings.hooks[event];
    assert.deepEqual(local, custom);
    assert.equal(admitted.matcher, 'Bash');
    assert.equal(admitted.hooks.length, 1);
    assert.equal(admitted.hooks[0].type, 'command');
    assert.equal(admitted.hooks[0].timeout, 8);
    assert.ok(admitted.hooks[0].command.includes(process.execPath));
    assert.ok(admitted.hooks[0].command.includes(secretHook));
  }
});
