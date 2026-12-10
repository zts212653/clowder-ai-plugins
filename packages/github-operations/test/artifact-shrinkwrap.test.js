import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { assertProductionDependencyClosure } from '../../../scripts/catalog-package-shrinkwrap.mjs';

test('the self-contained GitHub package has no production dependency closure to install', async () => {
  const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
  const [manifest, lock] = await Promise.all([
    read('../package.json'), read('../npm-shrinkwrap.json'),
  ]);
  assert.equal(lock.name, manifest.name);
  assert.equal(lock.version, manifest.version);
  assert.deepEqual(manifest.dependencies, {});
  assert.deepEqual(Object.keys(lock.packages), ['']);
  assertProductionDependencyClosure(manifest, lock);
});
