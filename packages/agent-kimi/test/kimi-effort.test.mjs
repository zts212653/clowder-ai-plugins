import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { kimiNativeConfiguration } from '../src/kimi-native-config.mjs';

test('Kimi uses the admitted model effort tiers and leaves native defaults alone', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'kimi-effort-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'config.toml'), [
    'default_model = "native/k3.1"',
    '[models."native/k3.1"]',
    'support_efforts = ["low", "high", "max"]',
    '[models."native/boolean"]',
    'support_efforts = []',
    '',
  ].join('\n'));
  const input = { accountMode: 'native', nativeConfigurationHome: home };
  assert.throws(() => kimiNativeConfiguration({
    ...input, executionPreferences: { effort: 'xhigh', configurationSource: 'native_tool' },
  }), /kimi_effort_unsupported:xhigh/);
  assert.equal(kimiNativeConfiguration({ ...input, reasoningEffortOverride: 'max' }).effort, 'max');
  assert.equal(kimiNativeConfiguration({
    ...input, executionPreferences: { effort: 'xhigh', effortSource: 'platform_default' },
  }).effort, undefined);
  assert.equal(kimiNativeConfiguration({
    ...input, executionPreferences: { model: 'native/boolean', effort: 'max' },
  }).effort, undefined);
  assert.equal(kimiNativeConfiguration({
    accountMode: 'api_key', model: 'kimi-code/k3', reasoningEffortOverride: 'low',
  }).effort, 'low');
});
