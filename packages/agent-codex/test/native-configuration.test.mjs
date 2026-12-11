import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import packaged from '../src/index.mjs';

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
  assert.ok(!noAuth.capabilities?.serviceTiers?.includes('fast'));

  const identity = ['x', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'x'].join('.');
  await writeFile(authPath, JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: identity } }));
  assert.equal((await actions['codex.detect']({ refresh: true }, context)).status, 'login-required');
  await writeFile(authPath, JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    id_token: identity, access_token: 'fake-access', refresh_token: 'fake-refresh',
  } }));
  const official = await actions['codex.detect']({ refresh: true }, context);
  assert.equal(official.status, 'ready');
  assert.deepEqual(official.capabilities?.serviceTiers, ['standard', 'fast']);
  assert.deepEqual(await launch(), { serviceTier: 'fast' });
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
