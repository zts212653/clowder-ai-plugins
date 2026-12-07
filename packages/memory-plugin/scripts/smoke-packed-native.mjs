import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Start from a normal npm consumer installation of the shared release archive.
const root = resolve(process.argv[2]);
if (process.argv[3]) assert.equal(`${process.platform}-${process.arch}`, process.argv[3]);
const published = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const source = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(published.name, source.name);
assert.equal(published.version, source.version);
if (process.argv[4]) {
  const catalog = JSON.parse(await readFile(new URL('../../../catalog/candidate.json', import.meta.url), 'utf8'));
  const memory = catalog.plugins.find((entry) => entry.pluginId === 'official.memory');
  const candidate = memory.versions.find((entry) => entry.version === published.version);
  const bytes = await readFile(process.argv[4]);
  assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), candidate.artifact.integrity);
}
const { openMemoryStorage } = await import(pathToFileURL(join(root, 'dist/open-memory-storage.js')).href);
const dir = await mkdtemp(join(tmpdir(), 'memory-packed-native-'));
const canonicalPath = join(dir, 'evidence.sqlite');
const setup = new DatabaseSync(canonicalPath);
setup.exec('CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES (84)');
setup.close();
const storage = await openMemoryStorage({ memoryDatabase: { canonicalPath }, memoryData: { eventDbPath: ':memory:' },
  memoryEmbedding: {} });
try {
  const row = storage.db.prepare('SELECT sqlite_version() AS sqlite, vec_version() AS vector, vec_distance_L2(?, ?) AS distance')
    .get('[0,0]', '[3,4]');
  assert.match(row.vector, /^v?0\.1\.9$/);
  assert.equal(row.distance, 5);
  console.log(JSON.stringify({ version: published.version, platform: process.platform, arch: process.arch, abi: process.versions.modules, ...row }));
} finally {
  await storage.close();
}
