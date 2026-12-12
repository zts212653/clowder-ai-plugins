import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseAgyModels, readAgyCatalog } from '../src/model-catalog.mjs';

const output = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  '',
].join('\r\n');

const catalogKeys = new Set([
  'status', 'models', 'thinkingEnabled', 'defaultModel', 'defaultModelLabel', 'defaultModelStatus',
  'defaultEffort', 'defaultEffortLabel', 'defaultModelSource', 'defaultEffortSource', 'defaultServiceTier',
  'defaultServiceTierLabel', 'selectedModel', 'selectedModelLabel', 'selectedEffort', 'selectedEffortLabel',
  'selectedEffortSource', 'effortOptions', 'message',
]);
const modelKeys = new Set(['value', 'label', 'description', 'group', 'resolvedModel', 'defaultEffort', 'efforts']);

const assertStrictCatalog = (catalog) => {
  assert.deepEqual(Object.keys(catalog).filter((key) => !catalogKeys.has(key)), []);
  for (const model of catalog.models)
    assert.deepEqual(Object.keys(model).filter((key) => !modelKeys.has(key)), []);
};

test('Antigravity parses the native model list and resolves the configured default', async (t) => {
  assert.deepEqual(parseAgyModels(output), [
    { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  ]);
  const home = await mkdtemp(join(tmpdir(), 'agy-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'antigravity-cli'), { recursive: true });
  await writeFile(join(home, 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'Gemini 4 Carbon (Medium)' }));
  const calls = [];
  const catalog = await readAgyCatalog({ home, run: async (command, args) => {
    calls.push([command, ...args]);
    return { stdout: output };
  } });
  assert.deepEqual(calls, [['agy', 'models']]);
  assert.equal(catalog.status, 'live');
  assert.equal(catalog.models.length, 3);
  assert.equal(catalog.defaultModel, 'gemini-4-carbon-medium');
  assert.equal(catalog.defaultModelLabel, 'Gemini 4 Carbon');
  assert.deepEqual(catalog.models.find(({ label }) => label === 'Gemini 4 Neon'), {
    value: 'gemini-4-neon-high',
    label: 'Gemini 4 Neon',
    defaultEffort: 'high',
    efforts: [{ value: 'high', label: 'high' }, { value: 'low', label: 'low' }],
  });
  assert.equal(catalog.defaultEffort, 'medium');
  assertStrictCatalog(catalog);
});

test('Antigravity falls back to the first advertised model when no local default is stored', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const catalog = await readAgyCatalog({ home, run: async () => ({ stdout: output }) });
  assert.equal(catalog.defaultModel, 'gemini-4-neon-high');
  assert.equal(catalog.defaultEffort, 'high');
  assertStrictCatalog(catalog);
});
