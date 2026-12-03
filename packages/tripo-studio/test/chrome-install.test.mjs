import assert from 'node:assert/strict';
import { cp, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { prepareHelper } from '../plugins/tripo-studio/runtime/install.mjs';
import { pluginPaths } from '../plugins/tripo-studio/runtime/paths.mjs';

async function tree(directory) {
  const files = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [name, bytes] of Object.entries(await tree(path))) files[join(entry.name, name)] = bytes;
    } else {
      assert.equal(entry.isFile(), true, path);
      files[entry.name] = (await readFile(path)).toString('base64');
    }
  }
  return files;
}

test('Chrome prepares into one physical path across changed artifacts and keeps audit snapshots', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tripo-stable-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = join(home, 'source', 'tripo-studio');
  await cp(resolve(import.meta.dirname, '../plugins'), join(home, 'source'), { recursive: true });
  await writeFile(join(source, 'removed-next-version.txt'), 'old artifact only');
  const first = await prepareHelper({ home, source, platform: 'darwin' });
  const stable = join(pluginPaths(home).root, 'chrome-extension');
  assert.equal(first.artifact.extensionDirectory, stable);
  assert.equal((await lstat(stable)).isSymbolicLink(), false);
  const firstBytes = await tree(stable);
  assert.deepEqual(firstBytes, await tree(first.artifact.versionedDirectory));
  const recordBefore = JSON.parse(await readFile(pluginPaths(home).record));
  const ledger = join(pluginPaths(home).root, 'provenance.json');
  await writeFile(ledger, 'retained owner data');

  await rm(join(source, 'removed-next-version.txt'));
  const manifestPath = join(source, 'manifest.json');
  const nextManifest = JSON.parse(await readFile(manifestPath));
  nextManifest.version = '99.0.1';
  await writeFile(manifestPath, JSON.stringify(nextManifest));
  const next = await prepareHelper({ home, source, platform: 'darwin' });
  assert.equal(next.artifact.extensionDirectory, stable);
  assert.equal(next.artifact.extensionId, first.artifact.extensionId);
  assert.notEqual(next.artifact.versionedDirectory, first.artifact.versionedDirectory);
  assert.deepEqual(await tree(stable), await tree(source));
  assert.deepEqual(await tree(first.artifact.versionedDirectory), firstBytes);
  assert.equal((await readFile(ledger, 'utf8')), 'retained owner data');
  const recordAfter = JSON.parse(await readFile(pluginPaths(home).record));
  assert.equal(recordAfter.pairingSecret, recordBefore.pairingSecret);
  assert.equal(recordAfter.installedAt, recordBefore.installedAt);
  assert.deepEqual((await readdir(pluginPaths(home).root)).filter(name => name.startsWith('.chrome-extension-')), []);
});

test('Chrome preparation refuses a symlink destination without touching its target', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tripo-stable-symlink-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await prepareHelper({ home, platform: 'linux' });
  const stable = join(pluginPaths(home).root, 'chrome-extension');
  await rm(stable, { recursive: true, force: true });
  const unrelated = join(home, 'unrelated');
  await cp(resolve(import.meta.dirname, '../plugins/tripo-studio'), unrelated, { recursive: true });
  await symlink(unrelated, stable);
  const before = await tree(unrelated);
  await assert.rejects(prepareHelper({ home, platform: 'linux' }), /CHROME_EXTENSION_DIRECTORY_NOT_REGULAR/);
  assert.deepEqual(await tree(unrelated), before);
  assert.equal((await lstat(stable)).isSymbolicLink(), true);
});
