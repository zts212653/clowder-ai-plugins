import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import declaration from '../agent-adapter-v2.json' with { type: 'json' };
import { printEnvironment } from '../src/print-profile.mjs';
import plugin from '../src/adapter.mjs';

test('claude-sdk detection declares a literal claude --version path probe', () => {
  const plan = declaration.adapters.find(({ id }) => id === 'claude-code')
    .launchPlan.find(({ id }) => id === 'sdk-detect');
  assert.deepEqual(plan, {
    id: 'sdk-detect',
    action: 'detect',
    executable: { source: 'path', command: 'claude' },
    args: ['--version'],
    cwd: 'privateHome',
    transport: 'stdio',
  });
});

test('the single Claude Code declaration keeps local and old official SDK aliases aligned', async () => {
  const [adapter] = declaration.adapters;
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const manifest = await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8');
  const pluginId = /^pluginId:\s*(\S+)$/m.exec(manifest)?.[1];
  const local = 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk';
  const official = 'plugin:official.agent-claude-code/claude-sdk';
  assert.equal(pluginId, 'official.agent-claude-code');
  assert.equal(adapter.id, 'claude-code');
  assert.deepEqual(adapter.carriers, ['sdk', 'cli']);
  assert.deepEqual(adapter.legacyRefs, [local, official]);
  assert.equal(new Set(adapter.legacyRefs).size, 2);
  assert.equal(adapter.legacyRefs[0], local, 'the local candidate alias stays first');
  assert.ok(!adapter.legacyRefs.includes(`plugin:${pluginId}/${adapter.id}`), 'the canonical contribution ref is not an alias');
  assert.ok(official.startsWith(`plugin:${pluginId}/`), 'the old official alias resolves within the same plugin');
  assert.ok(pkg.files.includes('agent-adapter-v2.json'), 'the production declaration is included in the package');
});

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

test('Claude CLI uses only the native credentials admitted by the launch plan', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-turn-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plan = declaration.adapters.find(({ id }) => id === 'claude-code')
    .launchPlan.find(({ id }) => id === 'print-turn');
  const admitted = {
    ANTHROPIC_BASE_URL: 'https://shell.invalid',
    ANTHROPIC_AUTH_TOKEN: 'fixture-allowed-token',
    ANTHROPIC_API_KEY: 'fixture-allowed-key',
    CLAUDE_CODE_OAUTH_TOKEN: 'fixture-unselected-token',
  };
  assert.ok(Object.keys(admitted).every((key) => plan.credentialEnv.includes(key)));
  const native = { accountMode: 'native', hostHome: home, nativeEnvironment: { CLAUDE_CONFIG_DIR: home } };
  const env = printEnvironment(native, admitted);
  assert.equal(env.CLAUDE_CONFIG_DIR, home);
  assert.equal(env.ANTHROPIC_BASE_URL, admitted.ANTHROPIC_BASE_URL);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, admitted.ANTHROPIC_AUTH_TOKEN);
  assert.equal(env.ANTHROPIC_API_KEY, admitted.ANTHROPIC_API_KEY);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  for (const restricted of [
    printEnvironment({ ...native, readOnly: true }, admitted),
    printEnvironment({ accountMode: 'oauth', profileHome: home },
      { ...admitted, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-selected-fixture' }),
  ]) {
    assert.equal(restricted.ANTHROPIC_BASE_URL, undefined);
    assert.equal(restricted.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(restricted.ANTHROPIC_API_KEY, undefined);
  }
  assert.equal(printEnvironment(native, {}).ANTHROPIC_API_KEY, undefined);
});
