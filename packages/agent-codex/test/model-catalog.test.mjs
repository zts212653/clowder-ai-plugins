import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCodexModelCatalog } from '../src/model-catalog.mjs';

test('the Codex catalog preserves visible model and reasoning metadata only', () => {
  const catalog = parseCodexModelCatalog({
    default_model: 'gpt-fixture',
    default_reasoning_level: 'medium',
    models: [
      {
        visibility: 'list',
        slug: 'gpt-fixture',
        display_name: 'Fixture model',
        description: 'A provider description',
        base_instructions: 'private fixture instructions',
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [
          { effort: 'high', description: 'More reasoning', instruction: 'private fixture instructions' },
          { effort: 'low' },
          { effort: 'future-provider-mode', description: 'Recognized by the CLI' },
          { effort: 2, description: 'Invalid level' },
          null,
        ],
      },
      { visibility: 'list', slug: 'fallback-label', display_name: 18, description: false },
      { visibility: 'list', slug: 'no-efforts', supported_reasoning_levels: [{ description: 'Invalid level' }] },
      { visibility: 'hide', slug: 'hidden' },
      { visibility: 'external', slug: 'outside-list' },
      { slug: 'unlisted' },
      { visibility: 'list', slug: '' },
      null,
    ],
  });
  assert.deepEqual(catalog, {
    status: 'live',
    models: [
      {
        value: 'gpt-fixture',
        label: 'Fixture model',
        description: 'A provider description',
        efforts: [
          { value: 'high', label: 'high', description: 'More reasoning' },
          { value: 'low', label: 'low' },
          { value: 'future-provider-mode', label: 'future-provider-mode', description: 'Recognized by the CLI' },
        ],
      },
      { value: 'fallback-label', label: 'fallback-label' },
      { value: 'no-efforts', label: 'no-efforts' },
    ],
  });
});

test('a missing or empty visible Codex catalog is unavailable', () => {
  for (const input of [null, {}, { models: 'not-a-list' }, { models: [{ visibility: 'hide', slug: 'internal' }] }]) {
    assert.deepEqual(parseCodexModelCatalog(input), { status: 'unavailable', models: [] });
  }
});
