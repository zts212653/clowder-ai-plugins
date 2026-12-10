import assert from 'node:assert/strict';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';

test('the shipped GitHub manifest selects an independently loadable builtin module', async (t) => {
  const root = new URL('../', import.meta.url);
  const manifest = parse(await readFile(new URL('plugin.yaml', root), 'utf8'));
  const entrypoint = new URL(manifest.runtime.entrypoint, root);
  await assert.doesNotReject(access(entrypoint), 'the declared runtime must exist in the built package');
  assert.equal(manifest.runtime.transport, 'builtin');
  const isolated = await mkdtemp(join(tmpdir(), 'github-operations-package-'));
  t.after(() => rm(isolated, { recursive: true, force: true }));
  await cp(new URL('dist/', root), join(isolated, 'dist'), { recursive: true });
  await writeFile(join(isolated, 'package.json'), '{"type":"module"}');
  const module = await import(pathToFileURL(join(isolated, manifest.runtime.entrypoint)).href);
  assert.equal(typeof module.default?.create, 'function');
  const runtime = module.default.create(manifest);
  assert.equal(typeof runtime.start, 'function');
});
