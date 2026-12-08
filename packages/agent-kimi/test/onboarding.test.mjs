import assert from 'node:assert/strict';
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
  assert.deepEqual(result.capabilities.carriers, ['cli', 'acp']);
  assert.equal(result.configuredModel, 'team');
  assert.equal(result.configuredEffort, 'medium');
  assert.deepEqual(result.effortOptions, [{ value: 'low', label: 'low' }]);
});
