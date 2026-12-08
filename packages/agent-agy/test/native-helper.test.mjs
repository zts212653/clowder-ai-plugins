import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectAgyNativeProcess, runAgyNativeProcess } from '../src/native-process.mjs';

test('signed CLI helper stages real native files, binds frozen input and resumes the same conversation', {
  skip: process.platform === 'darwin' ? 'macOS keychain preparation has its own isolated contract' : false,
  timeout: 20_000,
}, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agy-planned-helper-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostHome = join(root, 'host-home');
  const profileHome = join(root, 'agy-adapter', 'fixture-key', 'profiles', 'fixture-member');
  const cwd = join(profileHome, 'cwd', 'fixture-workspace-key');
  const workspace = join(root, 'workspace');
  const fixture = join(root, 'native-fixture.mjs');
  await Promise.all([hostHome, cwd, workspace].map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })));
  await writeFile(fixture, `
    const args = process.argv.slice(2);
    const read = (flag) => args[args.indexOf(flag) + 1];
    const conversation = args.includes("--conversation") ? read("--conversation") : "fixture-conversation";
    const model = read("--model");
    const init = { agent: read("--agent"), cwd: process.cwd(), model, permission_mode: "request-review" };
    console.log(JSON.stringify({ event: "init", conversation_id: conversation, init }));
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    if (JSON.parse(input).message.content[0].text !== "fixture request") process.exitCode = 1;
    else console.log(JSON.stringify({
      event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "fixture response" },
    }));
  `);

  const helper = fileURLToPath(new URL('../src/native-helper.mjs', import.meta.url));
  let launches = 0;
  async function launch(action, nativeSessionId) {
    const runHome = join(profileHome, '.cat-cafe-native-runs', 'fixture-run-' + launches++);
    await mkdir(runHome, { recursive: true, mode: 0o700 });
    const inputFile = join(runHome, 'input.json');
    await writeFile(inputFile, JSON.stringify({
      args: [fixture], command: process.execPath, workspace, profileHome, runHome, hostHome,
      hostRuntimeRoot: root, effectGuard: fixture, skillMounts: [], role: 'fixture-member', model: 'gemini-4-neon-high',
      instructions: '# Fixture identity', brand: { name: 'fixture-brand', displayName: 'Fixture Brand' },
      profileSettings: { 'agyProfile.enabled': true, 'agyProfile.carrier': 'native', 'agyProfile.model': 'gemini-4-neon-high' },
      executionPreferences: { clientId: 'google', carrier: 'cli', nativeAuthentication: true },
      readOnly: true, nativeSessionId,
    }), { mode: 0o600 });
    const child = spawn(process.execPath, [helper, action], {
      cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: inputFile, HOME: profileHome, USERPROFILE: profileHome },
    });
    const close = once(child, 'close');
    let sent = false;
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await close; });
    return {
      runHome,
      child: {
        stdout: child.stdout,
        stderr: child.stderr,
        exit: (async function* () { const [code, signal] = await close; yield { code, signal }; })(),
        async writeFrozenInput() {
          assert.equal(sent, false);
          sent = true;
          child.stdin.write('{"event":"user","message":{"role":"user","content":[{"type":"text","text":"fixture request"}]}}\n');
        },
        async endInput() { child.stdin.end(); },
        async terminate() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await close;
        },
      },
    };
  }

  const fresh = await launch('inspect');
  assert.deepEqual(await inspectAgyNativeProcess(fresh.child, t.signal), { ok: true, nativeSessionId: undefined });
  for (const resume of [undefined, 'fixture-conversation']) {
    const { child, runHome } = await launch('turn', resume);
    let prepared;
    const stream = runAgyNativeProcess(child, { nativeSessionId: resume }, t.signal, async (input) => { prepared = input; });
    const initial = await stream.next();
    assert.equal(initial.value.value.conversation_id, 'fixture-conversation');
    const config = join(runHome, '.gemini', 'config');
    assert.match(prepared.nativeInstructions, /Fixture Brand Native Host Contract/);
    assert.match(prepared.nativeInstructions, /# Fixture identity/);
    assert.match(prepared.nativeInstructions, /read_only/);
    assert.deepEqual(JSON.parse(await readFile(join(config, 'mcp_config.json'), 'utf8')), { mcpServers: {} });
    assert.ok(JSON.parse(await readFile(join(config, 'hooks.json'), 'utf8'))['cat-cafe-native-effect'].PreToolUse);
    const rest = await Array.fromAsync(stream);
    assert.equal(rest[0].value.result.response, 'fixture response');
    assert.deepEqual(rest.at(-1), { kind: 'exit', code: 0 });
    const inspect = await launch('inspect', 'fixture-conversation');
    assert.deepEqual(await inspectAgyNativeProcess(inspect.child, t.signal), { ok: true, nativeSessionId: 'fixture-conversation' });
  }
  const unrelated = await launch('inspect', 'unknown-conversation');
  assert.equal((await inspectAgyNativeProcess(unrelated.child, t.signal)).ok, false);
});
