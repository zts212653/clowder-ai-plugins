import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPublishedDependencies } from './publication-dependencies.mjs';

test('a missing exact contract or SDK dependency blocks its own dependent package', async () => {
  const manifest = { dependencies: { '@clowder-ai/plugin-contract': '0.4.0-candidate.1' } };
  await assert.rejects(assertPublishedDependencies(manifest, { registryVersion: async () => undefined }),
    /unpublished dependency.*plugin-contract@0.4.0-candidate.1/u);
});

test('an already published pinned dependency does not depend on this runs other version', async () => {
  const calls = [];
  assert.equal(await assertPublishedDependencies({ dependencies: {
    '@clowder-ai/plugin-contract': '0.4.0-candidate.0', ajv: '^8.17.0',
  } }, { registryVersion: async (name, version) => { calls.push([name, version]); return version; } }), 1);
  assert.deepEqual(calls, [['@clowder-ai/plugin-contract', '0.4.0-candidate.0']]);
  assert.equal(await assertPublishedDependencies({ dependencies: {} }), 0,
    'an independent plugin has no fabricated SDK/contract publication prerequisite');
});

test('dependency check rejects ambiguous scope pins and wrong registry identity', async () => {
  await assert.rejects(assertPublishedDependencies({ dependencies: { '@clowder-ai/plugin-sdk': 'workspace:*' } }), /exact published version/u);
  await assert.rejects(assertPublishedDependencies({ dependencies: { '@clowder-ai/plugin-sdk': '0.3.0-beta.2' } },
    { registryVersion: async () => '0.3.0-beta.3' }), /unpublished dependency/u);
});
