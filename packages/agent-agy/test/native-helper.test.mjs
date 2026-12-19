import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWin32PrivateDirectory } from '../src/native-cli/native-file-security.ts';
import { isNativeLink } from '../src/native-cli/path-links.ts';
import { inspectAgyNativeProcess, runAgyNativeProcess } from '../src/native-process.mjs';

const tokenRelativePath = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token');

function removeLinkEntry(path) {
  try {
    unlinkSync(path);
    return;
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (!['EPERM', 'EACCES', 'EISDIR', 'ENOTDIR'].includes(error?.code)) throw error;
  }
  try {
    rmdirSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function removeFixtureEntry(path) {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    try {
      unlinkSync(path);
    } catch (unlinkError) {
      if (unlinkError?.code === 'ENOENT') return;
      try {
        rmdirSync(path);
      } catch (rmdirError) {
        if (rmdirError?.code !== 'ENOENT') throw rmdirError;
      }
    }
    return;
  }
  if (entry.isSymbolicLink()) {
    removeLinkEntry(path);
    return;
  }
  if (entry.isDirectory()) {
    if (isNativeLink(path, entry)) {
      removeLinkEntry(path);
      return;
    }
    for (const name of readdirSync(path)) removeFixtureEntry(join(path, name));
    rmdirSync(path);
    return;
  }
  unlinkSync(path);
}

function removeFixtureTree(root) {
  removeFixtureEntry(root);
}

async function nativeFixture(t, { managed = false, readOnly = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agy-planned-helper-fixture-')));
  t.after(() => removeFixtureTree(root));
  const hostHome = join(root, 'host-home');
  const profileHome = join(root, 'agy-adapter', 'fixture-key', 'profiles', 'fixture-member');
  const cwd = join(profileHome, 'cwd', 'fixture-workspace-key');
  const workspace = join(root, 'workspace');
  const fixture = join(root, 'native-fixture.mjs');
  if (managed && process.platform === 'win32') {
    await mkdir(dirname(profileHome), { recursive: true, mode: 0o700 });
    createWin32PrivateDirectory(profileHome);
  }
  await Promise.all([hostHome, cwd, workspace].map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })));
  const credentialHome = managed ? join(root, 'selected-account') : undefined;
  const historyFile = join(profileHome, '.gemini', 'antigravity-cli', 'conversations', 'fixture-history.txt');
  if (credentialHome) {
    for (const directory of [credentialHome, join(credentialHome, '.gemini'), join(credentialHome, '.gemini', 'antigravity-cli')]) {
      if (process.platform === 'win32') createWin32PrivateDirectory(directory);
      else await mkdir(directory, { mode: 0o700 });
    }
    await mkdir(dirname(historyFile), { recursive: true, mode: 0o700 });
    await Promise.all([
      writeFile(join(credentialHome, tokenRelativePath), JSON.stringify({
        auth_method: 'consumer', token: { access_token: 'fixture-selected-account', expiry: '2100-01-01T00:00:00Z' },
      }), { mode: 0o600 }),
      writeFile(join(profileHome, tokenRelativePath), JSON.stringify({ token: { access_token: 'fixture-member-decoy' } }), { mode: 0o600 }),
      writeFile(historyFile, 'existing member history'),
    ]);
  }
  await writeFile(fixture, `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { dirname, join, resolve } from 'node:path';
    const args = process.argv.slice(2);
    const read = (flag) => args[args.indexOf(flag) + 1];
    const conversation = args.includes("--conversation") ? read("--conversation") : "fixture-conversation";
    const model = read("--model");
    const gemini = args.find(arg => arg.startsWith('--gemini_dir=')).slice('--gemini_dir='.length);
    const appDataDir = args.find(arg => arg.startsWith('--app_data_dir=')).slice('--app_data_dir='.length);
    const appData = resolve(gemini, appDataDir);
    const token = 'antigravity-oauth-token';
    const homeToken = join(process.env.HOME, '.gemini', 'antigravity-cli', token);
    const viewToken = join(appData, token);
    const selected = existsSync(homeToken) ? homeToken : viewToken;
    const history = join(appData, 'conversations', 'fixture-history.txt');
    writeFileSync(join(dirname(gemini), 'native-proof.json'), JSON.stringify({
      home: process.env.HOME, userProfile: process.env.USERPROFILE, geminiHome: process.env.GEMINI_HOME,
      sshTty: process.env.SSH_TTY, gemini, appDataDir, viewToken,
      selectedAccount: existsSync(selected) && JSON.parse(readFileSync(selected, 'utf8')).token.access_token === 'fixture-selected-account',
      history: existsSync(history) ? readFileSync(history, 'utf8') : undefined,
    }));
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
  async function launch(action, nativeSessionId, mcpConfiguration) {
    const runHome = join(profileHome, '.cat-cafe-native-runs', 'fixture-run-' + launches++);
    await mkdir(runHome, { recursive: true, mode: 0o700 });
    const inputFile = join(runHome, 'input.json');
    await writeFile(inputFile, JSON.stringify({
      args: [fixture], command: process.execPath, workspace, profileHome, runHome, hostHome,
      hostRuntimeRoot: root, effectGuard: fixture, skillMounts: [], role: 'fixture-member', model: 'gemini-4-neon-high',
      instructions: '# Fixture identity', brand: { name: 'fixture-brand', displayName: 'Fixture Brand' },
      profileSettings: { 'agyProfile.enabled': true, 'agyProfile.carrier': 'native', 'agyProfile.model': 'gemini-4-neon-high' },
      executionPreferences: { clientId: 'google', carrier: 'cli', nativeAuthentication: !managed },
      readOnly, nativeSessionId, mcpConfiguration,
      ...(credentialHome && { fileAccount: { directory: credentialHome } }),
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

  return { launch, profileHome, credentialHome, historyFile };
}

test('signed CLI helper stages real native files, binds frozen input and resumes the same conversation', {
  skip: process.platform === 'darwin' ? 'macOS keychain preparation has its own isolated contract' : false,
  timeout: 20_000,
}, async (t) => {
  const { launch } = await nativeFixture(t);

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

test('signed CLI helper gives managed file auth an isolated HOME and the selected token view', { timeout: 20_000 }, async (t) => {
  const { launch, profileHome, credentialHome, historyFile } = await nativeFixture(t, { managed: true, readOnly: false });
  const { child, runHome } = await launch('turn');
  const frames = await Array.fromAsync(runAgyNativeProcess(child, {}, t.signal, () => {}));
  assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
  const proof = JSON.parse(await readFile(join(runHome, 'native-proof.json'), 'utf8'));
  assert.equal(proof.home, runHome);
  if (process.platform === 'win32') assert.equal(proof.userProfile, runHome);
  assert.equal(proof.geminiHome, join(runHome, '.gemini'));
  assert.equal(proof.gemini, proof.geminiHome);
  assert.equal(proof.sshTty, 'cat-cafe-file-auth');
  assert.ok(!isAbsolute(proof.appDataDir));
  assert.ok(resolve(proof.gemini, proof.appDataDir).startsWith(join(profileHome, '.cat-cafe-account-views') + sep));
  assert.equal(proof.selectedAccount, true);
  const selected = await stat(join(credentialHome, tokenRelativePath), { bigint: true });
  const view = await stat(proof.viewToken, { bigint: true });
  assert.deepEqual([view.dev, view.ino], [selected.dev, selected.ino]);
  assert.equal(proof.history, 'existing member history');
  assert.equal(await readFile(historyFile, 'utf8'), proof.history);
});

test('signed CLI helper preserves plugin MCP aliases and managed priority in either input order', { timeout: 30_000 }, async (t) => {
  const { launch } = await nativeFixture(t, { managed: true, readOnly: false });
  const stdioName = 'plugin__collective_work__shared-tools';
  const httpName = 'plugin__plugin-http__r.e-mote';
  const emptyName = 'plugin__empty__';
  const stdioAlias = 'p_shar_E2YDzhBckR';
  const httpAlias = 'p_r_e-_PKtZJEfwTi';
  const emptyAlias = 'p_plug_kWmwfNgy3d';
  const stdio = { command: 'fixture-plugin', args: ['--managed'], env: {} };
  const http = { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { 'x-fixture': 'fixture' } };
  const workspace = { command: 'fixture-workspace' };
  const entries = Object.entries({
    [stdioName]: stdio, [httpName]: http, [emptyName]: stdio,
    plugin__docs: workspace, [stdioAlias]: workspace, [httpAlias]: workspace,
  });
  for (const [index, order] of [entries, [...entries].reverse()].entries()) {
    const nativeSessionId = index ? 'fixture-conversation' : undefined;
    const { child, runHome } = await launch('turn', nativeSessionId, {
      mcpServers: Object.fromEntries(order), pluginServerNames: [stdioName, httpName, emptyName],
    });
    const frames = await Array.fromAsync(runAgyNativeProcess(child, { nativeSessionId }, t.signal, () => {}));
    assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
    const config = JSON.parse(await readFile(join(runHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(config.mcpServers, {
      [stdioAlias]: stdio,
      [httpAlias]: { serverUrl: http.url, headers: http.headers },
      [emptyAlias]: stdio,
      plugin__docs: workspace,
    });
    assert.ok(Object.keys(config.mcpServers).filter((name) => name.startsWith('p_')).every((name) => name.length <= 17));
  }
});
