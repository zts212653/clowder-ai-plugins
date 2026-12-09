import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';

test('Claude discovers a local gateway without launching auth or returning its secrets', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-config-'));
  const previous = process.env;
  process.env = {
    ...previous,
    CLAUDE_CONFIG_DIR: home,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: home,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    ANTHROPIC_BASE_URL: '',
    ANTHROPIC_MODEL: '',
    CLAUDE_CODE_EFFORT_LEVEL: '',
  };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });

  const app = plugin.create().start();
  const signal = new AbortController().signal;
  let inspections = 0;
  const detect = () => app.actions.detect({ refresh: true }, {
    signal,
    nativeRuntime: {
      async inspect(received) {
        assert.equal(received, signal);
        inspections++;
        return { status: 'ready', version: 'fixture' };
      },
    },
  });
  const unconfigured = await detect();
  assert.equal(unconfigured.status, 'login-required', 'a version probe alone cannot establish auth');
  assert.equal(unconfigured.configurationMode, undefined);
  const credential = join(home, '.credentials.json');
  await writeFile(credential, JSON.stringify({ claudeAiOauth: { accessToken: 'fake-oauth-access', refreshToken: 'fake-oauth-refresh' } }));
  const oauth = await detect();
  assert.equal(oauth.status, 'ready');
  assert.equal(oauth.configurationMode, 'native');
  assert.doesNotMatch(JSON.stringify(oauth), /fake-oauth/);
  await rm(credential);
  const settingsPath = join(home, 'settings.json');
  const settings = JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.invalid/v1',
      ANTHROPIC_AUTH_TOKEN: 'fake-do-not-project',
      ANTHROPIC_MODEL: 'fixture/settings-model',
    },
    effortLevel: 'high',
  });
  await writeFile(settingsPath, settings);
  const fromSettings = await detect();
  assert.equal(fromSettings.status, 'ready');
  assert.equal(fromSettings.configurationMode, 'custom');
  assert.equal(fromSettings.configuredModel, 'fixture/settings-model');
  assert.equal(fromSettings.configuredEffort, 'high');
  assert.doesNotMatch(JSON.stringify(fromSettings), /fake-do-not-project|gateway\.invalid/);
  assert.deepEqual(await app.actions.options({}, { signal }), {
    models: [{ value: 'fixture/settings-model', label: 'fixture/settings-model' }],
    configuredModel: 'fixture/settings-model',
    configuredEffort: 'high',
  });
  assert.deepEqual(await app.actions.options({ account: { accountRef: 'managed' } }, { signal }), { models: [] });

  process.env.ANTHROPIC_API_KEY = 'fake-shell-api-key';
  process.env.ANTHROPIC_BASE_URL = 'https://shell.invalid/v1';
  process.env.ANTHROPIC_MODEL = 'fixture/shell-model';
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low';
  await writeFile(settingsPath, '{invalid JSON');
  const fromEnvironment = await detect();
  assert.equal(fromEnvironment.status, 'ready');
  assert.equal(fromEnvironment.configuredModel, 'fixture/shell-model');
  assert.equal(fromEnvironment.configuredEffort, 'low');
  assert.doesNotMatch(JSON.stringify(fromEnvironment), /fake-shell-api-key|shell\.invalid/);
  assert.equal(inspections, 4);
});

test('Claude CLI sends only the selected native provider environment through the launch grant', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-turn-'));
  const previous = process.env;
  process.env = {
    ...previous,
    CLAUDE_CONFIG_DIR: home,
    ANTHROPIC_BASE_URL: 'https://shell.invalid',
    ANTHROPIC_AUTH_TOKEN: '',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: 'fixture/shell-model',
    CLAUDE_CODE_EFFORT_LEVEL: '',
    CAT_CAFE_CALLBACK_TOKEN: 'fake-host-authority',
  };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const settingsPath = join(home, 'settings.json');
  await writeFile(settingsPath, JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: 'https://settings.invalid',
    ANTHROPIC_AUTH_TOKEN: 'fake-native-token',
    ANTHROPIC_MODEL: 'fixture/settings-model',
    CLAUDE_CODE_EFFORT_LEVEL: 'high',
    NODE_OPTIONS: 'unrelated-not-forwarded',
  } }));
  const launch = async (source) => {
    const { actions } = plugin.create().start();
    const signal = new AbortController().signal;
    let received;
    const context = { signal, nativeRuntime: {
      ...(source && { launchPreferences: Object.freeze({ source }) }),
      prepare: async () => ({ agentFile: 'host-approved-instructions' }),
      async *run(input) {
        received = input;
        yield { kind: 'exit', code: 1 };
      },
    } };
    await actions.openSession({ sessionId: 'host-session', instructions: 'role', model: '' }, context);
    await Array.fromAsync(actions.startTurn({
      sessionId: 'host-session', invocationId: 'host-invocation', prompt: 'hello',
    }, context));
    assert.deepEqual(received.args, [
      '--print', '--verbose', '--output-format', 'stream-json',
      '--system-prompt-file', 'host-approved-instructions',
      '--tools', '', '--strict-mcp-config', '--setting-sources', '',
    ]);
    return received.nativeLaunch;
  };
  assert.deepEqual(await launch('native_tool'), { env: {
    ANTHROPIC_BASE_URL: 'https://shell.invalid',
    ANTHROPIC_AUTH_TOKEN: 'fake-native-token',
    ANTHROPIC_MODEL: 'fixture/shell-model',
    CLAUDE_CODE_EFFORT_LEVEL: 'high',
  } });
  assert.equal(await launch('managed_account'), undefined);
  assert.equal(await launch(), undefined);
  process.env.ANTHROPIC_API_KEY = 'new-fixture-key';
  await writeFile(settingsPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'new-fixture-token' } }));
  assert.equal((await launch('native_tool')).env.ANTHROPIC_AUTH_TOKEN, 'new-fixture-token');
  assert.equal((await launch('native_tool')).env.ANTHROPIC_API_KEY, 'new-fixture-key');
});
