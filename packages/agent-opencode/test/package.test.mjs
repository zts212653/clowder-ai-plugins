import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const artifact = process.env.OPENCODE_PACKAGE_DIR;
const read = (file) => readFile(
  artifact ? join(resolve(artifact), file) : new URL(`../${file}`, import.meta.url),
  'utf8',
);

test('OpenCode is a data-only provider through the Host ACP transport', async () => {
  const files = ['package.json', 'manifest.json', 'agent-provider.json'];
  const [pkg, manifest, provider] = await Promise.all(files.map(async (file) => JSON.parse(await read(file))));
  assert.equal(pkg.name, '@clowder-ai/agent-opencode');
  assert.equal(pkg.version, manifest.version);
  assert.equal(manifest.pluginId, 'official.agent-opencode');
  assert.equal(manifest.runtime, undefined);
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(manifest.configuration.map(({ key, kind, required, default: value }) => ({
    key, kind, required, value,
  })), [{ key: 'connection', kind: 'string', required: false, value: '{}' }]);
  assert.deepEqual(manifest.features.flatMap((feature) => feature.capabilities), ['plugin.config.read']);
  assert.deepEqual(provider, {
    id: 'opencode',
    transport: 'acp',
    configurationKey: 'connection',
    acp: { command: 'opencode', startupArgs: ['acp'], permissionPolicy: 'deny' },
  });
  assert.deepEqual(pkg.files, ['manifest.json', 'agent-provider.json', 'README.md']);
  assert.ok((await read('README.md')).length);
});
