import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import * as entrypoint from '../dist/index.js';
import { loadCollectiveClient } from '../dist/client-assets.js';
import { buildCollectiveClient } from '../client/scripts/build.mjs';

const assets = new URL('../assets/client/', import.meta.url);

test('public package exports only its module factory and default entrypoint', () => {
  assert.deepEqual(Object.keys(entrypoint).sort(), ['createCollectivePluginModule', 'default']);
  assert.equal(typeof entrypoint.default.create, 'function');
  assert.equal(typeof entrypoint.createCollectivePluginModule, 'function');
});

test('the runtime asset loader verifies the current packaged client', async () => {
  const client = await loadCollectiveClient(assets);
  assert.ok(client.files.has('/index.html'));
  assert.ok(client.files.has('/collective-client/app.js'));
  assert.match(client.files.get('/index.html').bytes.toString('utf8'), /collective-client\/app\.js/);
});

test('the packaged client can be rebuilt from this plugin repository', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'collective-client-build-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await buildCollectiveClient(directory);
  const rebuilt = await loadCollectiveClient(pathToFileURL(`${directory}/`));
  const shipped = await loadCollectiveClient(assets);
  assert.deepEqual([...rebuilt.files.keys()], [...shipped.files.keys()]);
  for (const [path, rebuiltFile] of rebuilt.files) {
    const packaged = shipped.files.get(path);
    assert.equal(rebuiltFile.contentType, packaged.contentType, path);
    assert.ok(rebuiltFile.bytes.equals(packaged.bytes), path + ' bytes differ from the local build');
  }
  assert.deepEqual(await readFile(join(directory, 'manifest.json')), await readFile(new URL('manifest.json', assets)));
  await assert.rejects(readFile(new URL('source.json', assets)), { code: 'ENOENT' });
  await assert.rejects(readFile(new URL('build-inputs.json', assets)), { code: 'ENOENT' });
});

test('the runtime refuses altered client bytes instead of serving them', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'collective-asset-integrity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(assets, directory, { recursive: true });
  await writeFile(join(directory, 'index.html'), 'altered client');
  await assert.rejects(loadCollectiveClient(pathToFileURL(`${directory}/`)), /digest mismatch/);
});
