import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
if (process.argv[5]) {
  const lock = JSON.parse(await readFile(join(root, 'npm-shrinkwrap.json'), 'utf8'));
  const sdk = lock.packages['node_modules/@clowder-ai/plugin-sdk'];
  const sdkBytes = await readFile(process.argv[5]);
  assert.equal('sha512-' + createHash('sha512').update(sdkBytes).digest('base64'), sdk.integrity);
  const sdkManifest = findPackageJSON('@clowder-ai/plugin-sdk', pathToFileURL(join(root, 'dist/plugin-entrypoint.js')));
  assert.ok(sdkManifest);
  const installedSdk = JSON.parse(await readFile(sdkManifest, 'utf8'));
  assert.equal(installedSdk.version, sdk.version);
  const sdkMain = resolve(dirname(sdkManifest), installedSdk.exports['.'].import);
  assert.deepEqual(
    await readFile(sdkMain),
    execFileSync('tar', ['-xOf', process.argv[5], 'package/dist/index.js']),
  );
}
const entry = await import(pathToFileURL(join(root, 'dist/plugin-entrypoint.js')).href);
assert.equal(typeof entry.createMemoryPluginModule, 'function');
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

// Activate the installed module with a synthetic Host and declared schedule.
const manifest = {
  pluginId: 'official.memory',
  version: published.version,
  contractVersion: '0.4.0-candidate.3',
  name: 'Memory',
  description: 'Packed runtime activation smoke',
  features: [{ id: 'memory', name: 'Memory', resources: [], contributions: [] }],
  runtime: { transport: 'builtin', entrypoint: 'dist/plugin-entrypoint.js' },
};
const noop = async () => {};
const threadId = 'sdk-release-fixture-thread';
const ownerUserId = 'sdk-release-fixture-owner';
const module = await entry.createMemoryPluginModule().create(manifest).start({
  pluginInstanceId: 'packed-runtime',
  dataPath: dir,
  config: {},
  secrets: {},
  storage: {},
  threads: {
    get: async () => null,
    list: async () => [],
    readMessages: async () => [],
    async history() { throw new Error('fixture only checks schedule admission'); },
  },
  memoryDatabase: { canonicalPath: join(dir, 'boot.sqlite'), storageFormat: 1, allowProvision: true },
  memoryData: { dataDir: dir, eventDbPath: ':memory:', diaryOwnerUserId: ownerUserId },
  memorySource: {
    caller: async () => ({ userId: ownerUserId, viewer: { type: 'user' }, threadId, invocationId: 'packed-runtime' }),
    assertCurrent: noop, publishMatterChange: noop, canReadThread: noop, readMessage: noop, currentTrigger: noop,
  },
  memberRuns: {},
  managedThreads: {},
  documentEncoder: {},
});
try {
  const description = await module.actions['memory.describe']({});
  assert.ok(description.operations.includes('curation.config.get'));
  await assert.rejects(module.actions['curation.runScheduled']({ kind: 'summary-compact' }), /schedule_required/u);
  const signal = AbortSignal.abort();
  await assert.rejects(module.actions['curation.runScheduled'](
    { kind: 'summary-compact' },
    { schedule: { contributionId: 'summary-compact', occurrenceId: 'packed-runtime', timeZone: 'UTC' }, signal },
  ), { name: 'AbortError' });
  assert.deepEqual(await module.actions['memory.sessionOpening']({}), { fragments: [] });
} finally {
  await module.stop({ reason: 'packed runtime smoke complete' });
}
