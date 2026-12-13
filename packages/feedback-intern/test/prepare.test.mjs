import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const shared = ['analysis.ts', 'collect-evidence.ts', 'diagnostic-environment.ts', 'report.ts'];

test('prepare copies the reviewed P27 analysis sources unchanged', async () => {
  for (const file of shared) {
    const source = await readFile(new URL(`../../feedback/src/${file}`, import.meta.url), 'utf8');
    const copied = await readFile(new URL(`../.build/src/${file}`, import.meta.url), 'utf8');
    assert.equal(copied, source, file);
  }
});

test('prepare copies the reviewed P27 report renderer unchanged', async () => {
  const source = await readFile(new URL('../../feedback/ui/report.js', import.meta.url), 'utf8');
  const copied = await readFile(new URL('../.build/ui/report.js', import.meta.url), 'utf8');
  assert.equal(copied, source);
});
