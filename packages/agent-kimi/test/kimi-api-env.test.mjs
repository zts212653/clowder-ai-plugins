import assert from 'node:assert/strict';
import test from 'node:test';
import { kimiApiEnvironment } from '../src/kimi-native-config.mjs';

test('the selected API account reaches current Kimi without altering its model or legacy credential channel', () => {
  const env = kimiApiEnvironment('fixture-api-key', 'https://selected.example/v1', 'selected-model');
  assert.equal(env?.KIMI_MODEL_API_KEY, 'fixture-api-key');
  assert.equal(env?.KIMI_MODEL_BASE_URL, 'https://selected.example/v1');
  assert.equal(env?.KIMI_MODEL_NAME, 'selected-model');
  assert.equal(env?.KIMI_API_KEY, env?.KIMI_MODEL_API_KEY);
  assert.equal(env?.KIMI_BASE_URL, env?.KIMI_MODEL_BASE_URL);
});

test('current and legacy Kimi endpoint variables share the existing coding-path normalization', () => {
  const env = kimiApiEnvironment('fixture-api-key', 'https://api.kimi.com/coding/', 'selected-model');
  assert.equal(env?.KIMI_MODEL_BASE_URL, 'https://api.kimi.com/coding/v1');
  assert.equal(env?.KIMI_BASE_URL, env?.KIMI_MODEL_BASE_URL);
});

test('the managed API path requires both a key and its selected endpoint', () => {
  assert.throws(() => kimiApiEnvironment(undefined, 'https://selected.example/v1', 'native-model'), /gateway account is unavailable/);
  assert.throws(() => kimiApiEnvironment('fixture-api-key', undefined, 'native-model'), /gateway account is unavailable/);
});
