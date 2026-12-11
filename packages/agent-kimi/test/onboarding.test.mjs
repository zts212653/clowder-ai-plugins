import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import adapter from '../src/adapter.mjs';

test('Kimi options use admitted local defaults and selected model effort capabilities', async () => {
  const { actions } = adapter.create().start();
  const signal = new AbortController().signal;
  let reads = 0;
  const result = await actions.options({ model: 'solo' }, {
    signal,
    nativeRuntime: {
      async readCatalog(actualSignal) {
        assert.equal(actualSignal, signal);
        reads += 1;
        return {
          defaultModel: 'team',
          models: [
            { alias: 'team', defaultEffort: 'medium', efforts: ['medium', 'high'] },
            { alias: 'solo', efforts: ['low'] },
          ],
        };
      },
    },
  });

  assert.equal(reads, 1);
  assert.equal(Object.hasOwn(result, 'capabilities'), false);
  assert.equal(result.configuredModel, 'team');
  assert.equal(result.configuredEffort, 'medium');
  assert.deepEqual(result.effortOptions, [{ value: 'low', label: 'low' }]);
});

test('Kimi version alone is not a usable native profile', async (t) => {
  const prefix = join(tmpdir(), 'kimi-onboarding-');
  await using directory = await mkdtempDisposable(prefix);
  assert.ok(directory.path.startsWith(prefix), 'the fake HOME must belong to this fixture');
  const previous = process.env;
  process.env = { ...previous, HOME: directory.path, USERPROFILE: directory.path };
  delete process.env.KIMI_CODE_HOME;
  t.after(() => { process.env = previous; });

  const { actions } = adapter.create().start();
  const signal = new AbortController().signal;
  const configRoot = join(directory.path, '.kimi-code');
  const context = { signal, nativeRuntime: { inspect: async () => ({ status: 'ready', version: '1.2.3' }) } };
  const run = () => actions.detect({}, context);
  const empty = await run();
  assert.equal(empty.status, 'ready');
  assert.equal(empty.requiresSetup, true);
  assert.equal(empty.onboardingEligible, false);
  assert.deepEqual(empty.capabilities.carriers, ['acp', 'cli']);
  assert.equal(empty.defaultCarrier, 'acp');
  assert.deepEqual(empty.supportedCarriers, ['acp', 'cli']);
  assert.deepEqual(empty.supportsNativeTool, { acp: true, cli: true });

  await mkdir(join(configRoot, 'credentials'), { recursive: true });
  const config = [
    'default_model = "fixture/native"',
    '[providers.fixture]',
    'type = "kimi"',
    '[providers.fixture.oauth]',
    'storage = "file"',
    'key = "oauth/kimi-code"',
    '[models."fixture/native"]',
    'provider = "fixture"',
    'model = "fixture-model"',
  ].join('\n');
  await writeFile(join(configRoot, 'config.toml'), config);
  assert.equal((await run()).requiresSetup, true, 'config without a login does not make the client ready');

  const localConfig = [
    'default_model = "fixture/local"',
    '[providers.local]',
    'type = "openai"',
    'base_url = "https://gateway.invalid/v1"',
    'api_key = "fixture-local-key"',
    '[models."fixture/local"]',
    'provider = "local"',
    'model = "fixture-local-model"',
  ].join('\n');
  await writeFile(join(configRoot, 'config.toml'), localConfig);
  const local = await run();
  assert.equal(local.requiresSetup, false, 'a local API-key provider is a usable route without OAuth');
  assert.equal(local.onboardingEligible, true);
  assert.equal(local.configuredModel, 'fixture/local');
  assert.equal(JSON.stringify(local).includes('fixture-local-key'), false);
  await writeFile(join(configRoot, 'config.toml'), config);

  const credentials = join(configRoot, 'credentials', 'kimi-code.json');
  await writeFile(credentials, '{}');
  assert.equal((await run()).requiresSetup, true, 'an empty credential record is not affirmative evidence');

  await writeFile(credentials, JSON.stringify({ refresh_token: 'fixture-refresh' }));
  await writeFile(join(configRoot, 'config.toml'), '[models."fixture/native"]\n');
  assert.equal((await run()).requiresSetup, true, 'a token without a configured model route is insufficient');
  await writeFile(join(configRoot, 'config.toml'), config);
  const configured = await run();
  assert.equal(configured.requiresSetup, false, 'confirmed credentials and a declared route establish readiness');
  assert.equal(configured.requiresExplicitModel, undefined);
  assert.equal(JSON.stringify(configured).includes('fixture-refresh'), false);

  await writeFile(join(configRoot, 'config.toml'), config.slice(config.indexOf('\n') + 1));
  const noDefault = await run();
  assert.equal(noDefault.requiresSetup, false);
  assert.equal(noDefault.requiresExplicitModel, true);
});
