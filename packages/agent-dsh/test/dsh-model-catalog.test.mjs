import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';
import { parseDshDefaultSelection, parseDshProviders, readDshCatalog } from '../src/model-catalog.mjs';

const settings = `llm-pi-ai:
  providers:
    magpie:
      displayName: Magpie
      apiKeyEnv: MAGPIE_GATEWAY_KEY
      baseURL: https://example.invalid/
      models:
        - id: opencode-go/deepseek-v4.1-flash
          name: DeepSeek V4.1 Flash · OpenCode Go
          contextWindow: 1048576
          reasoningEfforts:
            low: low
            high: high
        - id: opencode-go/ds-v4-pro
          name: "DeepSeek V4 Pro"
          reasoningEfforts:
            "off": none
            max: max
    kitcoding:
      displayName: KitCoding
      models:
        - id: kitcoding/magpie-devin
          name: Magpie · Devin
`;

const profile = `- id: agent-default-model
  config:
    provider: magpie
    model: "opencode-go/deepseek-v4.1-flash"
    reasoningEffort: high
`;

const catalogKeys = new Set([
  'status', 'models', 'thinkingEnabled', 'defaultModel', 'defaultModelLabel', 'defaultModelStatus',
  'defaultEffort', 'defaultEffortLabel', 'defaultModelSource', 'defaultEffortSource', 'defaultServiceTier',
  'defaultServiceTierLabel', 'selectedModel', 'selectedModelLabel', 'selectedEffort', 'selectedEffortLabel',
  'selectedEffortSource', 'effortOptions', 'message',
]);
const modelKeys = new Set(['value', 'label', 'description', 'group', 'resolvedModel', 'defaultEffort', 'efforts']);
const optionKeys = new Set(['value', 'label', 'description', 'group']);

const assertStrictCatalog = (catalog) => {
  assert.deepEqual(Object.keys(catalog).filter((key) => !catalogKeys.has(key)), []);
  for (const model of catalog.models) {
    assert.deepEqual(Object.keys(model).filter((key) => !modelKeys.has(key)), []);
    for (const effort of model.efforts ?? [])
      assert.deepEqual(Object.keys(effort).filter((key) => !optionKeys.has(key)), []);
  }
  for (const effort of catalog.effortOptions ?? [])
    assert.deepEqual(Object.keys(effort).filter((key) => !optionKeys.has(key)), []);
};

test('DSH parses the provider/model table and the profile default selection', () => {
  assert.deepEqual(parseDshProviders(settings), [
    {
      id: 'magpie',
      name: 'Magpie',
      models: [
        { id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash · OpenCode Go',
          efforts: [{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }] },
        { id: 'opencode-go/ds-v4-pro', name: 'DeepSeek V4 Pro',
          efforts: [{ value: 'off', label: 'none' }, { value: 'max', label: 'max' }] },
      ],
    },
    {
      id: 'kitcoding',
      name: 'KitCoding',
      models: [{ id: 'kitcoding/magpie-devin', name: 'Magpie · Devin', efforts: [] }],
    },
  ]);
  assert.deepEqual(parseDshDefaultSelection(profile), {
    provider: 'magpie',
    model: 'opencode-go/deepseek-v4.1-flash',
    effort: 'high',
  });
});

test('DSH catalog enumerates every local provider/model even without an account or saved selection', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'settings.yaml'), settings);
  await mkdir(join(home, 'profiles', 'acp'), { recursive: true });
  await writeFile(join(home, 'profiles', 'acp', 'cordis.patch.yml'), profile);
  const started = Date.now();
  const catalog = await readDshCatalog({ home });
  assert.ok(Date.now() - started < 2_000);
  assert.equal(catalog.status, 'configured');
  assert.equal(catalog.models.length, 3);
  assert.deepEqual(catalog.models.map(({ label }) => label), [
    'DeepSeek V4.1 Flash · OpenCode Go · Magpie',
    'DeepSeek V4 Pro · Magpie',
    'Magpie · Devin · KitCoding',
  ]);
  assert.equal(catalog.defaultModel, JSON.stringify(['magpie', 'opencode-go/deepseek-v4.1-flash']));
  assert.equal(catalog.defaultModelLabel, 'DeepSeek V4.1 Flash · OpenCode Go · Magpie');
  assert.equal(catalog.defaultEffort, 'high');
  assert.equal(catalog.defaultModelStatus, 'reported');
  assert.deepEqual(catalog.effortOptions, [{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }]);
  assertStrictCatalog(catalog);
});

test('DSH catalog reports unavailable without a readable local provider table', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const catalog = await readDshCatalog({ home });
  assert.deepEqual(catalog, { status: 'unavailable', models: [], message: 'model_catalog_not_configured' });
  assertStrictCatalog(catalog);
});

function patchWithModels(provider, count) {
  return [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    ...[provider, provider + '-other'].flatMap((id) => [
      '      ' + id + ':',
      '        apiKeyEnv: TEST_PRIVATE_KEY',
      '        models:',
      ...Array.from({ length: count }, (_, i) => '          - { id: model-' + i + ', name: Model ' + i + ' }'),
    ]),
    '- id: agent-default-model',
    '  config:',
    '    provider: ' + provider,
    '    model: model-1',
    '    reasoningEffort: high',
  ].join('\n');
}

test('profile-only catalog reads the first populated provider table with its own default', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [name, patch] of [['acp', '[]'], ['desktop', patchWithModels('primary', 5)], ['web', patchWithModels('alternate', 6)]]) {
    const dir = join(home, 'profiles', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'cordis.patch.yml'), patch);
  }
  const result = await readDshCatalog({ home });
  assert.equal(result.status, 'configured');
  assert.equal(result.models.length, 10);
  assert.equal(result.defaultModel, JSON.stringify(['primary', 'model-1']));
  assert.equal(result.defaultEffort, 'high');
  assert.ok(!JSON.stringify(result).includes('TEST_PRIVATE_KEY'));
  assertStrictCatalog(result);
  await writeFile(join(home, 'settings.yaml'), settings);
  assert.deepEqual(await readDshCatalog({ home }), result);
  const web = await readDshCatalog({ home, args: ['--profile', 'web'] });
  assert.equal(web.models.length, 12);
  assert.equal(web.defaultModel, JSON.stringify(['alternate', 'model-1']));
  const acp = await readDshCatalog({ home, args: ['--profile', 'acp'] });
  assert.equal(acp.models.length, 3);
  assert.equal(acp.defaultModel, undefined);
  assert.equal(acp.defaultEffort, undefined);
});

test('a saved member patch takes precedence and never borrows an unrelated profile or missing patch', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'settings.yaml'), settings);
  const patch = join(home, 'member-test.patch.yml');
  const args = ['--profile', 'acp', '--patch', patch];
  assert.equal((await readDshCatalog({ home, args })).status, 'unavailable');
  await writeFile(patch, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      private-route:',
    '        models: [{ id: local, reasoningEfforts: { low: Low, high: High } }]',
    '- id: acp',
    '  config: { provider: private-route, model: local, reasoningEffort: low }',
  ].join('\n'));
  const worker = plugin.create().start();
  t.after(() => worker.stop());
  const result = await worker.actions.catalog({ registeredAcp: { home, args } });
  assert.equal(result.status, 'configured');
  assert.equal(result.models.length, 1);
  assert.equal(result.defaultModel, JSON.stringify(['private-route', 'local']));
  assert.equal(result.defaultEffort, 'low');
  assert.deepEqual(result.effortOptions, [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }]);
  assertStrictCatalog(result);
  await writeFile(patch, [
    '- id: llm-pi-ai',
    '  disabled: true',
    '  config: { providers: { hidden: { models: [{id: ignored}] } } }',
    '- id: llm-deepseek',
    '  config: {}',
    '- id: acp',
    '  config: { provider: deepseek-official, model: chosen }',
  ].join('\n'));
  const official = await readDshCatalog({ home, args });
  assert.equal(official.models.length, 1);
  assert.equal(official.defaultModel, JSON.stringify(['deepseek-official', 'chosen']));
  for (const bad of [['--profile', '../other'], ['--patch', join(home, '..', 'outside.patch.yml')]]) {
    assert.equal((await readDshCatalog({ home, args: bad })).status, 'unavailable');
  }
});
