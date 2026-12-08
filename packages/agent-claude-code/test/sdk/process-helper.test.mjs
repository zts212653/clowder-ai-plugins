import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeId, startAdapter } from './adapter-fixture.mjs';

test('the SDK launch helper sends the wire body unchanged to the selected native executable', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-sdk-process-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = join(root, 'fixture.mjs');
  const inputFile = join(root, 'launch.json');
  await writeFile(fixture, [
    'const body = Buffer.concat(await Array.fromAsync(process.stdin)).toString("utf8");',
    'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), body, app: process.env.CLAUDE_CONFIG_DIR }));',
    'process.stderr.write("fixture native notice");',
  ].join('\n'));
  await writeFile(inputFile, JSON.stringify({
    accountMode: 'api_key', command: process.execPath, args: [fixture], workspace: root, profileHome: root,
    profileSettings: { mcpSupport: false },
  }));
  const helper = fileURLToPath(new URL('../../src/sdk/process-helper.mjs', import.meta.url));
  const child = spawn(process.execPath, [helper], {
    cwd: root,
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      AGENT_ADAPTER_INPUT_FILE: inputFile,
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      ANTHROPIC_API_KEY: 'fixture-only',
    },
    signal: AbortSignal.timeout(10_000),
    windowsHide: true,
  });
  const result = once(child, 'close');
  const stdout = Array.fromAsync(child.stdout);
  const stderr = Array.fromAsync(child.stderr);
  const body = '{"type":"user","body":"猫"}\n';
  child.stdin.end(JSON.stringify({ args: ['--setting-sources=', 'literal value'] }) + '\n' + body);
  assert.deepEqual(await result, [0, null]);
  assert.deepEqual(JSON.parse(Buffer.concat(await stdout).toString()), {
    argv: ['--setting-sources=', 'literal value'],
    body,
    app: root,
  });
  assert.equal(Buffer.concat(await stderr).toString(), 'fixture native notice');
});

test('the locked SDK opens and resumes through the signed process selector and the original transcript', { timeout: 20_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-sdk-planned-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = join(root, 'fixture.cjs');
  const source = await readFile(new URL('./stdio-fixture.cjs', import.meta.url), 'utf8');
  await writeFile(fixture, source.replace('2.1.312 (Claude Code)', '2.1.335 (Claude Code)'));
  const { actions, stop } = await startAdapter();
  if (stop) t.after(stop);
  const helper = fileURLToPath(new URL('../../src/sdk/process-helper.mjs', import.meta.url));
  const calls = [];
  let resume;
  const context = {
    signal: AbortSignal.timeout(15_000),
    nativeRuntime: {
      async prepare() { return { profileHome: root }; },
      async recordPreparedInput(facts) {
        assert.deepEqual(facts, { nativeInstructions: 'Fixture identity', declaredServerNames: [], readOnly: true });
      },
      async openProcess({ planId }, signal) {
        calls.push(planId);
        const run = await mkdtemp(join(root, 'run-'));
        const inputFile = join(run, 'launch.json');
        await writeFile(inputFile, JSON.stringify({
          accountMode: 'api_key', command: process.execPath, args: [fixture], workspace: root, profileHome: root,
          nativeSessionId: resume, profileSettings: { mcpSupport: false },
        }));
        const child = spawn(process.execPath, [helper, planId === 'sdk-open' ? 'inspect' : 'turn'], {
          cwd: root, windowsHide: true, signal,
          env: {
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            AGENT_ADAPTER_INPUT_FILE: inputFile,
            ANTHROPIC_API_KEY: 'fixture-only',
          },
        });
        const exit = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        });
        void exit.catch(() => {});
        return {
          stdout: child.stdout, stderr: child.stderr,
          async write(chunk) {
            await new Promise((resolve, reject) => child.stdin.write(chunk, (error) => error ? reject(error) : resolve()));
          },
          async endInput() { child.stdin.end(); },
          exit: (async function* () { yield await exit; })(),
          async terminate() { child.stdin.end(); await exit; },
        };
      },
    },
  };
  const open = { sessionId: 'planned-sdk-fixture', cwd: root, instructions: 'Fixture identity', model: 'fixture' };
  assert.deepEqual(await actions.openSession(open, context), { ok: true, binding: { state: 'pending_first_input' } });
  const turn = { sessionId: open.sessionId, invocationId: 'first', prompt: 'hello' };
  const first = await Array.fromAsync(actions.startTurn(turn, context));
  assert.ok(first.some((event) => event.type === 'native_bound' && event.nativeSessionId === nativeId));
  assert.equal(first.at(-1)?.outcome, 'completed');
  await actions.release(open);

  resume = nativeId;
  const resumed = { ...open, resume: { nativeSessionId: nativeId } };
  assert.equal((await actions.openSession(resumed, context)).code, 'resume_unavailable');
  const home = join(root, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(home, { recursive: true });
  await writeFile(join(home, nativeId + '.jsonl'), '');
  assert.deepEqual(await actions.openSession(resumed, context), { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
  const second = await Array.fromAsync(actions.startTurn({ ...turn, invocationId: 'second' }, context));
  assert.equal(second.at(-1)?.outcome, 'completed');
  assert.deepEqual(calls, ['sdk-open', 'sdk-turn', 'sdk-open', 'sdk-open', 'sdk-turn']);
});

test('the signed native-profile helper resumes the owned login with one authentication probe per turn', { timeout: 20_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-sdk-native-plan-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const ownership = join(root, 'ownership');
  const hook = join(root, 'hook.mjs');
  const probes = join(root, 'probes');
  const fixture = join(root, 'fixture.cjs');
  await Promise.all([mkdir(profile), mkdir(ownership), writeFile(hook, '')]);
  await writeFile(join(profile, '.credentials.json'), '{"fixture":true}');
  let source = await readFile(new URL('./stdio-fixture.cjs', import.meta.url), 'utf8');
  source = source
    .replace('2.1.312 (Claude Code)', '2.1.335 (Claude Code)')
    .replace("} else {", `} else if (process.argv.includes('auth')) {
      require('node:fs').appendFileSync(${JSON.stringify(probes)}, 'auth\\n');
      console.log(JSON.stringify({ loggedIn: true, apiProvider: 'firstParty',
        configDirectory: process.env.CLAUDE_CONFIG_DIR, authMethod: 'claude.ai' }));
    } else {`)
    .replace("subtype: 'init', session_id: session, model: 'fixture', tools: []", `subtype: 'init', session_id: session, model: 'fixture', tools: [],
      permissionMode: process.argv[process.argv.indexOf('--permission-mode') + 1], apiKeySource: 'none'`);
  await writeFile(fixture, source);
  const { actions, stop } = await startAdapter();
  if (stop) t.after(stop);
  const helper = fileURLToPath(new URL('../../src/sdk/process-helper.mjs', import.meta.url));
  let resume;
  const context = {
    signal: AbortSignal.timeout(16_000),
    nativeRuntime: {
      async prepare() { return { existingProfile: true }; },
      async recordPreparedInput(facts) {
        assert.deepEqual(facts, {
          nativeInstructions: 'native fixture role', declaredServerNames: [], appendInstructions: 'native fixture appendix',
        });
      },
      async openProcess({ planId }, signal) {
        const runHome = await mkdtemp(join(root, 'run-'));
        const input = join(runHome, 'input.json');
        await writeFile(input, JSON.stringify({
          command: process.execPath, args: [fixture], accountMode: 'native', workspace: root, role: 'native-fixture',
          hostHome: root, runHome, profileHome: profile, nativeSessionId: resume,
          secretHook: hook, systemPrompt: 'native fixture appendix',
          existingProfile: { path: profile, policy: 'user', ownership, owner: 'operator', thread: 'thread', project: root, durableSession: 'session' },
        }));
        const child = spawn(process.execPath, [helper, planId.endsWith('open') ? 'inspect' : 'turn'], {
          cwd: root, windowsHide: true, signal,
          env: {
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            AGENT_ADAPTER_INPUT_FILE: input,
          },
        });
        const exit = once(child, 'close');
        void exit.catch(() => {});
        return {
          stdout: child.stdout, stderr: child.stderr,
          async write(chunk) {
            await new Promise((resolve, reject) => child.stdin.write(chunk, (error) => error ? reject(error) : resolve()));
          },
          async endInput() { child.stdin.end(); },
          exit: (async function* () { const [code, signal] = await exit; yield { code, signal }; })(),
          async terminate() { child.stdin.end(); await exit; },
        };
      },
    },
  };
  const open = { sessionId: 'native-fixture', cwd: root, model: 'fixture', instructions: 'native fixture role' };
  const input = { sessionId: open.sessionId, invocationId: 'fresh', prompt: 'hello' };
  assert.equal((await actions.openSession(open, context)).ok, true);
  const first = await Array.fromAsync(actions.startTurn(input, context));
  assert.ok(first.some((event) => event.type === 'native_bound' && event.nativeSessionId === nativeId));
  assert.equal(first.at(-1)?.outcome, 'completed');
  assert.equal((await readdir(ownership)).length, 1);
  await actions.release(open);
  resume = nativeId;
  const directory = join(profile, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, nativeId + '.jsonl'), '');
  assert.deepEqual(await actions.openSession({ ...open, resume: { nativeSessionId: nativeId } }, context), {
    ok: true, binding: { state: 'bound', nativeSessionId: nativeId },
  });
  const continued = await Array.fromAsync(actions.startTurn({ ...input, invocationId: 'resumed' }, context));
  assert.equal(continued.at(-1)?.outcome, 'completed');
  assert.equal(await readFile(probes, 'utf8'), 'auth\nauth\n');
  assert.equal((await readdir(ownership)).length, 1);
});
