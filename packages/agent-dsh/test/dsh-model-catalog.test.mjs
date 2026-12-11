import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseDshDefaultSelection, parseDshProviders, readDshCatalog } from '../src/model-catalog.mjs';

const settings = `llm-pi-ai:
  providers:
    magpie:
      displayName: Magpie
      apiKeyEnv: MAGPIE_GATEWAY_KEY
      baseURL: http://127.0.0.1:3425/v1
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
  assert.deepEqual(catalog, { status: 'unavailable', models: [], message: 'dsh_setup_credential_missing' });
  assertStrictCatalog(catalog);
});
