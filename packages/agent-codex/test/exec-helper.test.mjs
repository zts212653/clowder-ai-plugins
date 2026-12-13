import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../src/exec-helper.mjs', import.meta.url));

async function launch(t, { readOnly, accountMode, scoped = false }) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'codex-declared-exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profileHome = join(root, 'original-account', '.codex');
  const runHome = join(root, 'run');
  const fixture = join(root, 'fake-codex.mjs');
  await mkdir(profileHome, { recursive: true });
  await mkdir(runHome);
  await writeFile(fixture, `
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const config = JSON.stringify({
      cwd: process.cwd(), home: process.env.CODEX_HOME, args: process.argv.slice(2),
      prompt: Buffer.concat(chunks).toString('utf8'),
      credentialPresent: Boolean(process.env.OPENAI_API_KEY),
      callbackPresent: Boolean(process.env.CAT_CAFE_CALLBACK_TOKEN),
      mcpTokenPresent: Boolean(process.env.CLOWDER_PLUGIN_ACTION_TOKEN),
      auth: await readFile(join(process.env.CODEX_HOME, 'auth.json'), 'utf8').catch(() => null),
      sqlite: process.env.CODEX_SQLITE_HOME,
    });
    console.log(config);
  `);
  const input = {
    command: process.execPath, args: [fixture], workspace: root, profileHome, runHome, hostHome: root,
    accountMode, readOnly, nativeSessionId: 'existing-id', model: 'gateway/deepseek-flash', contextWindowTokens: 64000,
    autoCompactTokenLimit: 58000, instructions: 'frozen role', prompt: 'same\noriginal prompt',
    mcpConfiguration: { mcpServers: { allowed: { command: 'fixture', args: ['start'] } } },
  };
  if (scoped) {
    input.nativeSessionId = undefined;
    input.scopedMemberMcp = {
      name: 'game.tools', command: process.execPath, args: ['start'], cwd: root,
      env: {
        CLOWDER_PLUGIN_ACTION_TOKEN: 'admitted-tool-token',
        CAT_CAFE_CREDENTIAL_FILE: join(runHome, 'callback.json'),
        OPENAI_API_KEY: 'should-not-reach-mcp',
      },
    };
    if (accountMode === 'oauth') {
      input.accountCredentialFile = join(root, 'selected-auth.json');
      await writeFile(input.accountCredentialFile, '{"fixture":"oauth"}');
    }
  }
  const inputFile = join(runHome, 'input.json');
  await writeFile(inputFile, JSON.stringify(input));
  const child = spawn(process.execPath, [helper], {
    cwd: root,
    env: {
      ...process.env, AGENT_ADAPTER_INPUT_FILE: inputFile,
      ...(accountMode === 'api_key' && { OPENAI_API_KEY: 'fixture-key', OPENAI_BASE_URL: 'http://127.0.0.1:7777' }),
    },
    windowsHide: true,
  });
  const exited = once(child, 'close');
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return { child, exited, lines, input };
}

test('the declared helper records its input before using the original account home and frozen prompt', async (t) => {
  const f = await launch(t, { readOnly: false, accountMode: 'api_key' });
  assert.deepEqual(JSON.parse((await f.lines.next()).value), {
    kind: 'prepared', instructions: 'frozen role', declaredServerNames: ['allowed'],
  });
  f.child.stdin.end(JSON.stringify({ text: f.input.prompt }) + '\n');
  const native = JSON.parse((await f.lines.next()).value).value;
  assert.equal(native.home, f.input.profileHome);
  assert.equal(native.cwd, f.input.workspace);
  assert.equal(native.prompt, f.input.prompt);
  assert.equal(native.credentialPresent, true);
  assert.deepEqual(native.args.slice(0, 3), ['exec', 'resume', 'existing-id']);
  assert.ok(native.args.includes('model_context_window=64000'));
  assert.ok(native.args.includes('model_auto_compact_token_limit=58000'));
  assert.ok(native.args.includes('model_providers.custom.env_key="OPENAI_API_KEY"'));
  assert.ok(native.args.includes('features.respect_system_proxy=false'));
  assert.doesNotMatch(JSON.stringify(native.args), /fixture-key/);
  const catalog = JSON.parse(await readFile(join(f.input.runHome, 'model-catalog.json'), 'utf8'));
  assert.equal(catalog.models[0].max_context_window, 64000);
  assert.equal((await f.exited)[0], 0);
});

test('the declared read-only helper excludes tools and never launches on changed input', async (t) => {
  const f = await launch(t, { readOnly: true, accountMode: 'native' });
  assert.deepEqual(JSON.parse((await f.lines.next()).value), {
    kind: 'prepared', instructions: 'frozen role', declaredServerNames: [],
  });
  f.child.stdin.end(JSON.stringify({ text: 'changed prompt' }) + '\n');
  assert.equal((await f.lines.next()).done, true);
  assert.equal((await f.exited)[0], 1);
});


for (const accountMode of ['api_key', 'oauth']) {
  test('the scoped helper binds only its declared tool and private account state (' + accountMode + ')', async (t) => {
    const f = await launch(t, { accountMode, scoped: true });
    assert.deepEqual(JSON.parse((await f.lines.next()).value), {
      kind: 'prepared', instructions: 'frozen role', declaredServerNames: ['game.tools'],
    });
    f.child.stdin.end(JSON.stringify({ text: f.input.prompt }) + '\n');
    const native = JSON.parse((await f.lines.next()).value).value;
    assert.equal((await f.exited)[0], 0);
    assert.equal(native.prompt, f.input.prompt);
    assert.equal(native.home, f.input.profileHome);
    assert.equal(native.sqlite, f.input.profileHome);
    assert.equal(native.credentialPresent, accountMode === 'api_key');
    assert.equal(native.callbackPresent, false);
    assert.equal(native.mcpTokenPresent, false);
    assert.ok(native.args.includes('--ephemeral'));
    assert.ok(native.args.includes('features.code_mode_host=true'));
    assert.ok(native.args.includes('features.default_mode_request_user_input=false'));
    assert.ok(native.args.includes('tools.experimental_request_user_input.enabled=false'));
    assert.ok(native.args.includes('agents.enabled=false'));
    assert.ok(native.args.includes('features.multi_agent_v2={"enabled"=false,"disable_native_tools"=true}'));
    assert.ok(native.args.some((arg) => arg.startsWith('mcp_servers={"game.tools"=')));
    assert.doesNotMatch(native.args.join(' '), /fixture-key|admitted-tool-token|legacy-shim|mcp_servers\.allowed/);
    const tool = JSON.parse(await readFile(join(f.input.runHome, 'mcp-0.json'), 'utf8'));
    assert.equal(tool.env.CLOWDER_PLUGIN_ACTION_TOKEN, 'admitted-tool-token');
    assert.equal(tool.env.OPENAI_API_KEY, undefined);
    assert.equal(tool.env.HOME, join(f.input.runHome, 'mcp-home'));
    if (accountMode === 'oauth') {
      assert.equal(native.auth, '{"fixture":"oauth"}');
      assert.equal((await lstat(join(f.input.profileHome, 'auth.json'))).isFile(), true);
      assert.ok(native.args.includes('forced_login_method="chatgpt"'));
    } else {
      assert.equal(native.auth, null);
      assert.ok(native.args.includes('features.respect_system_proxy=false'));
    }
  });
}
