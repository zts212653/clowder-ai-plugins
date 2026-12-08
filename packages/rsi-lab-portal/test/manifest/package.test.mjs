import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('publishes the dedicated package entrypoints, installer assets and console', async () => {
  const pkg = JSON.parse(await read('../../package.json'));
  assert.equal(pkg.name, '@clowder-ai/rsi-lab-portal');
  assert.equal(pkg.main, './dist/index.js');
  assert.deepEqual(pkg.files, ['dist', 'plugin.yaml', 'README.md', 'README.en.md', 'assets', 'console', 'skills']);
  await Promise.all([
    read('../../plugin.yaml'),
    read('../../assets/icon.svg'),
    read('../../console/pdl.yaml'),
    read('../../skills/rsi-lab-portal/SKILL.md'),
  ]);
});
