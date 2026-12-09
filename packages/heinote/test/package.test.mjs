import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

test('the shipped shrinkwrap identifies the package and has a portable dependency tree', async () => {
  const pkg = await readJson('../package.json');
  const lock = await readJson('../npm-shrinkwrap.json');
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  for (const name of Object.keys(pkg.dependencies)) assert.ok(lock.packages['node_modules/' + name]);
  for (const [path, dep] of Object.entries(lock.packages)) {
    if (!path) continue;
    assert.match(path, /^node_modules\//);
    assert.match(dep.resolved, /^https:\/\//);
    assert.match(dep.integrity, /^sha512-/);
  }
});
