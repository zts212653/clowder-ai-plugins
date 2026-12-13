import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateManifest } from '../../plugin-contract/src/validation/manifest.js';

const root = new URL('../', import.meta.url);

test('the shipped plugin manifest passes the real plugin-contract validator', () => {
  const manifest = parse(readFileSync(new URL('plugin.yaml', root), 'utf8'));
  const validation = validateManifest(manifest);
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
  assert.deepEqual(validation.errors, []);
  assert.equal(manifest.pluginId, 'official.client-updater');
  assert.deepEqual(manifest.features[0].resources, [
    { type: 'host-capability', id: 'client-updates' },
  ]);
  assert.equal(manifest.features[0].id, 'client-updater');
  assert.equal(manifest.icon.src, 'assets/icon.svg');
});

test('the package manifest ships the runtime, manifest and icon assets', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
    files: string[];
    exports: Record<string, unknown>;
  };
  assert.ok(pkg.files.includes('dist'));
  assert.ok(pkg.files.includes('plugin.yaml'));
  assert.ok(pkg.files.includes('assets'));
  assert.ok(existsSync(new URL('assets/icon.svg', root)));
  assert.ok(existsSync(new URL('dist/index.js', root)));
});
