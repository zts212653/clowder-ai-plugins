import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import packaged from '../src/index.mjs';
import { codexNativeOptions } from '../src/native-configuration.mjs';

test('Codex skips the Windows system layer when ProgramData is missing or blank', { skip: process.platform !== 'win32' }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-config-no-programdata-'));
  const previous = process.env;
  process.env = { ...previous, CODEX_HOME: home, CODEX_API_KEY: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '', OPENAI_API_BASE: '' };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const claims = {
    'https://api.openai.com/auth': { chatgpt_user_id: 'fixture-user', chatgpt_account_id: 'fixture-workspace' },
  };
  const identity = ['x', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'x'].join('.');
  await writeFile(join(home, 'config.toml'), 'model = "gpt-5.4"\n');
  await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    id_token: identity, access_token: 'fake-access', refresh_token: 'fake-refresh',
  } }));
  const { actions } = packaged.create().start();
  const signal = new AbortController().signal;
  const context = { signal, nativeRuntime: { inspect: async () => ({ status: 'login-required', version: 'fixture' }) } };
  for (const ProgramData of [undefined, '', '   ']) {
    if (ProgramData === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = ProgramData;
    const native = await actions['codex.detect']({ refresh: true }, context);
    assert.equal(native.status, 'ready', String(ProgramData));
    assert.equal(native.configuredModel, 'gpt-5.4');
    assert.equal((await actions['codex.detect']({ refresh: true, carrier: 'app_server' }, context)).status, 'ready');
  }
});

function windowsEnvironment(t, overrides, remove = []) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const previous = process.env;
  const env = { ...previous };
  for (const key of Object.keys(env))
    if (remove.some((name) => key.toUpperCase() === name)) delete env[key];
  Object.assign(env, {
    CODEX_API_KEY: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '', OPENAI_API_BASE: '',
  }, overrides);
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env = env;
  t.after(() => {
    process.env = previous;
    Object.defineProperty(process, 'platform', platform);
  });
}

async function writeEnterprisePolicy(root) {
  const directory = join(root, 'OpenAI', 'Codex');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'config.toml'), [
    'model = "enterprise-model"',
    'model_provider = "enterprise"',
    '[model_providers.enterprise]',
    'base_url = "https://enterprise.invalid/v1"',
    'wire_api = "responses"',
  ].join('\n'));
}

function loginRequiredContext() {
  return {
    signal: new AbortController().signal,
    nativeRuntime: { inspect: async () => ({ status: 'login-required', version: 'fixture' }) },
  };
}

test('a configured custom provider is available to the CLI without claiming App Server OAuth', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-provider-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  windowsEnvironment(t, { CODEX_HOME: home, PROGRAMDATA: home }, ['PROGRAMDATA', 'ALLUSERSPROFILE']);
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "custom"',
    '[model_providers.custom]',
    'base_url = "https://fixture.invalid/v1"',
    'wire_api = "responses"',
    'experimental_bearer_token = "fixture-only"',
    'requires_openai_auth = false',
  ].join('\n'));
  const { actions } = packaged.create().start();
  const context = {
    signal: t.signal,
    nativeRuntime: { inspect: async () => ({ status: 'ready', version: 'fixture' }) },
  };
  for (const carrier of ['cli', 'app_server']) {
    const state = await actions['codex.detect']({ carrier }, context);
    assert.equal(state.configurationMode, 'custom');
    if (carrier === 'cli') {
      assert.equal(state.status, 'ready');
      assert.equal(state.defaultCarrier, 'cli');
      assert.equal(state.requiresSetup, false);
      assert.equal(state.onboardingEligible, true);
      assert.deepEqual(state.supportsNativeTool, { app_server: false, cli: true });
      assert.equal(state.setupTarget, undefined);
    } else {
      assert.equal(state.status, 'login-required');
      assert.equal(state.requiresSetup, true);
      assert.notEqual(state.onboardingEligible, true);
      assert.equal(state.setupTarget, 'accounts');
      assert.match(state.setupHint, /自定义.*API.*登录/);
    }
    assert.doesNotMatch(JSON.stringify(state), /fixture-only|fixture\.invalid/);
  }
});

test('Codex reads the Windows enterprise policy from ProgramData', async (t) => {
  const system = await mkdtemp(join(tmpdir(), 'codex-system-'));
  const home = await mkdtemp(join(tmpdir(), 'codex-home-'));
  t.after(async () => {
    await rm(system, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  await writeEnterprisePolicy(system);
  await writeFile(join(home, 'config.toml'), 'model_reasoning_effort = "medium"\n');
  windowsEnvironment(t, { CODEX_HOME: home, PROGRAMDATA: system }, ['PROGRAMDATA', 'ALLUSERSPROFILE']);

  const { actions } = packaged.create().start();
  const detected = await actions['codex.detect']({}, loginRequiredContext());
  assert.equal(detected.status, 'login-required');
  assert.equal(detected.requiresSetup, true);
  assert.equal(detected.configurationMode, 'custom');
  assert.equal(detected.configuredModel, 'enterprise-model');
  assert.equal(detected.configuredEffort, 'medium');
});

test('Codex falls back to ALLUSERSPROFILE when ProgramData is absent', async (t) => {
  const system = await mkdtemp(join(tmpdir(), 'codex-system-'));
  const home = await mkdtemp(join(tmpdir(), 'codex-home-'));
  t.after(async () => {
    await rm(system, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  await writeEnterprisePolicy(system);
  windowsEnvironment(t, { CODEX_HOME: home, ALLUSERSPROFILE: system }, ['PROGRAMDATA', 'ALLUSERSPROFILE']);

  const { actions } = packaged.create().start();
  const detected = await actions['codex.detect']({}, loginRequiredContext());
  assert.equal(detected.status, 'login-required');
  assert.equal(detected.requiresSetup, true);
  assert.equal(detected.configurationMode, 'custom');
  assert.equal(detected.configuredModel, 'enterprise-model');
});

test('Codex skips only the system policy layer when no Windows system directory exists', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'config.toml'), 'model = "user-model"\n');
  await writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-user-key' }));
  windowsEnvironment(t, { CODEX_HOME: home }, ['PROGRAMDATA', 'ALLUSERSPROFILE']);

  const { actions } = packaged.create().start();
  const detected = await actions['codex.detect']({}, loginRequiredContext());
  assert.equal(detected.status, 'ready');
  assert.equal(detected.configurationMode, 'native');
  assert.equal(detected.configuredModel, 'user-model');
});

test('Codex projects one local profile observation and Fast only for canonical OAuth', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-config-'));
  const previous = process.env;
  process.env = { ...previous, CODEX_HOME: home, ProgramData: home, CODEX_API_KEY: '', OPENAI_API_KEY: '', OPENAI_BASE_URL: '', OPENAI_API_BASE: '' };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const { actions } = packaged.create().start();
  const signal = new AbortController().signal;
  const context = { signal, nativeRuntime: { inspect: async () => ({ status: 'login-required', version: 'fixture' }) } };
  const configPath = join(home, 'config.toml');
  const authPath = join(home, 'auth.json');
  const launch = async (source = 'native_tool', model = '', serviceTier = 'fast', cwd) => {
    let received;
    const sessionId = 'fixture-launch';
    const launchContext = { signal, nativeRuntime: {
      launchPreferences: Object.freeze({ source, serviceTier }),
      prepare: async () => ({}),
      async *run(input) {
        received = input;
        yield { kind: 'exit', code: 1 };
      },
    } };
    await actions['codex.openSession']({ sessionId, instructions: 'role', model, cwd }, launchContext);
    await Array.fromAsync(actions['codex.startTurn']({ sessionId, invocationId: sessionId, prompt: 'hello' }, launchContext));
    assert.deepEqual(received.args, [
      'exec', '--json', '-c', 'developer_instructions="role"', ...(model ? ['--model', model] : []), '--', '-',
    ]);
    return received.nativeLaunch;
  };
  const native = 'model = "gpt-5.4"\nmodel_reasoning_effort = "medium"\n';
  const claims = {
    'https://api.openai.com/auth': { chatgpt_user_id: 'fixture-user', chatgpt_account_id: 'fixture-workspace' },
  };
  await writeFile(configPath, native);
  const noAuth = await actions['codex.detect']({}, context);
  assert.equal(noAuth.status, 'login-required');
  assert.equal(noAuth.version, 'fixture');
  assert.equal(noAuth.configuredModel, 'gpt-5.4');
  assert.equal(noAuth.configuredEffort, 'medium');
  assert.equal(noAuth.defaultCarrier, 'app_server');
  assert.deepEqual(noAuth.supportedCarriers, ['app_server', 'cli']);
  assert.deepEqual(noAuth.supportsNativeTool, { app_server: true, cli: true });
  assert.equal(noAuth.onboardingEligible, undefined, 'login-required is not first-run eligible');
  assert.equal(noAuth.defaultServiceTier, 'standard');
  assert.equal(noAuth.defaultServiceTierLabel, '标准');
  assert.ok(!noAuth.capabilities?.serviceTiers?.includes('fast'));

  const identity = ['x', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'x'].join('.');
  await writeFile(authPath, JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: identity } }));
  assert.equal((await actions['codex.detect']({ refresh: true }, context)).status, 'login-required');
  await writeFile(authPath, JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    id_token: identity, access_token: 'fake-access', refresh_token: 'fake-refresh',
  } }));
  const official = await actions['codex.detect']({ refresh: true }, context);
  assert.equal(official.status, 'ready');
  assert.equal(official.onboardingEligible, true);
  assert.deepEqual(official.capabilities?.serviceTiers, ['standard', 'fast']);
  assert.deepEqual(await launch(), { serviceTier: 'fast' });
  await writeFile(configPath, native + 'service_tier = "fast"\n');
  const fast = await actions['codex.detect']({ refresh: true }, context);
  assert.equal(fast.defaultServiceTier, 'fast');
  assert.equal(fast.defaultServiceTierLabel, '极速');
  assert.equal((await actions['codex.options']({}, context)).defaultServiceTier, 'fast');
  await writeFile(configPath, native);
  assert.equal(await launch('native_tool', 'fixture/custom'), undefined);
  assert.equal(await launch('managed_account'), undefined);
  const inherited = await actions['codex.options']({}, context);
  assert.deepEqual(inherited.serviceTiers, ['standard', 'fast']);
  assert.deepEqual(inherited.models, [{ value: 'gpt-5.4', label: 'gpt-5.4', serviceTiers: ['standard', 'fast'] }]);
  assert.deepEqual((await actions['codex.options']({ model: 'fixture/custom' }, context)).serviceTiers, ['standard']);
  assert.deepEqual(await actions['codex.options']({ account: { accountRef: 'other' } }, context), { models: [] });

  const workspace = join(home, 'workspace');
  await mkdir(join(workspace, '.codex'), { recursive: true });
  await writeFile(join(workspace, '.codex', 'config.toml'), 'model = "gpt-4.1"\n');
  await writeFile(configPath, native + '[projects.' + JSON.stringify(workspace) + ']\ntrust_level = "trusted"\n');
  assert.equal(await launch('native_tool', '', 'fast', workspace), undefined);
  assert.deepEqual(await launch('native_tool', 'gpt-5.4', 'fast', workspace), { serviceTier: 'fast' });
  await writeFile(configPath, native);

  process.env.OPENAI_API_KEY = 'fake-direct-provider-key';
  const keyed = await actions['codex.detect']({ refresh: true }, context);
  assert.equal(keyed.status, 'ready');
  assert.ok(!keyed.capabilities?.serviceTiers?.includes('fast'));
  assert.deepEqual(await launch(), { env: { OPENAI_API_KEY: 'fake-direct-provider-key' } });
  process.env.OPENAI_API_KEY = '';

  await writeFile(configPath, native + [
    'model_provider = "gateway"',
    '[model_providers.gateway]',
    'name = "Fixture gateway"',
    'base_url = "https://gateway.invalid/v1"',
    'wire_api = "responses"',
    'env_key = "FIXTURE_CODEX_API_KEY"',
    'requires_openai_auth = false',
  ].join('\n'));
  process.env.FIXTURE_CODEX_API_KEY = 'fake-do-not-project';
  const custom = await actions['codex.detect']({ refresh: true }, context);
  assert.equal(custom.status, 'ready');
  assert.equal(custom.requiresSetup, false);
  assert.equal(custom.defaultCarrier, 'cli');
  assert.equal(custom.configuredModel, 'gpt-5.4');
  assert.ok(!custom.capabilities?.serviceTiers?.includes('fast'));
  assert.deepEqual(await launch(), { env: { FIXTURE_CODEX_API_KEY: 'fake-do-not-project' } });
  assert.equal(await launch('managed_account'), undefined);
  assert.doesNotMatch(JSON.stringify(custom), /gateway\.invalid|fake-do-not-project|FIXTURE_CODEX_API_KEY/);
  const appServer = await actions['codex.detect']({ refresh: true, carrier: 'app_server' }, context);
  assert.equal(appServer.status, 'login-required');
  assert.ok(!appServer.capabilities?.serviceTiers?.includes('fast'));
  const unsafe = (await readFile(configPath, 'utf8')).replace('FIXTURE_CODEX_API_KEY', 'HOME');
  await writeFile(configPath, unsafe);
  const reserved = await actions['codex.detect']({ refresh: true }, context);
  assert.equal(reserved.status, 'login-required');
  assert.ok(!reserved.capabilities?.serviceTiers?.includes('fast'));
  assert.equal(await launch(), undefined);
});

test('Codex native options expose only strict adapter option keys', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-options-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  windowsEnvironment(t, { CODEX_HOME: home }, ['PROGRAMDATA', 'ALLUSERSPROFILE']);
  await writeFile(join(home, 'config.toml'), [
    'model = "gpt-5.4"',
    'model_reasoning_effort = "medium"',
    'service_tier = "fast"',
  ].join('\n'));
  const options = await codexNativeOptions({}, { signal: new AbortController().signal });
  const allowed = new Set([
    'models', 'configuredModel', 'configuredEffort', 'effortOptions', 'thinkingEnabled',
    'serviceTiers', 'defaultServiceTier', 'defaultServiceTierLabel',
  ]);
  assert.deepEqual(Object.keys(options).filter((key) => !allowed.has(key)), []);
  for (const key of ['defaultCarrier', 'supportedCarriers', 'supportsNativeTool'])
    assert.equal(Object.hasOwn(options, key), false, key);
  assert.equal(options.configuredModel, 'gpt-5.4');
  assert.equal(options.defaultServiceTier, 'fast');
});
