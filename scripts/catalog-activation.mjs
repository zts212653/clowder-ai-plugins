import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCatalogPlugin, validatePluginCatalog } from '../packages/plugin-contract/dist/index.js';
import { assertRegistryCompatibility, OFFICIAL_NPM_REGISTRY, readRegistryIntegrity } from './registry-publish-compatibility.mjs';

import { hostContractCatalogPath, parseHostContractCatalog } from './catalog-host-contracts.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const maxArchiveBytes = 64 * 1024 * 1024;

function resolveSelectedPluginIds(candidate, pluginIds) {
  if (pluginIds === undefined) return new Set(candidate.plugins.map(plugin => plugin.pluginId));
  assert.ok(Array.isArray(pluginIds) && pluginIds.length > 0,
    'Scoped catalog activation requires at least one plugin id');
  const selected = new Set();
  for (const pluginId of pluginIds) {
    assert.equal(typeof pluginId, 'string', 'Selected plugin id must be a string');
    assert.ok(!selected.has(pluginId), `Duplicate selected plugin: ${pluginId}`);
    assert.ok(candidate.plugins.some(plugin => plugin.pluginId === pluginId),
      `Selected plugin is absent from candidate: ${pluginId}`);
    selected.add(pluginId);
  }
  return selected;
}

function catalogForSelectedPlugins(candidate, selected) {
  return {
    ...candidate,
    plugins: candidate.plugins.filter(plugin => selected.has(plugin.pluginId)),
  };
}

function mergeSelectedPlugins(candidate, live, selected) {
  assert.equal(candidate.schemaVersion, live.schemaVersion,
    'Candidate and live catalog schema versions differ');
  const liveById = new Map(live.plugins.map(plugin => [plugin.pluginId, plugin]));
  return {
    ...live,
    plugins: candidate.plugins.flatMap(plugin => {
      if (selected.has(plugin.pluginId)) return [plugin];
      const existing = liveById.get(plugin.pluginId);
      return existing === undefined ? [] : [existing];
    }),
  };
}

export function parsePluginSelectorArgument(args, usage) {
  const values = args[0] === '--' ? args.slice(1) : args;
  assert.ok(values.length === 1 || (values.length === 3 && values[1] === '--host-contract'), usage);
  const [pluginId, , hostContract] = values;
  if (hostContract !== undefined) hostContractCatalogPath(hostContract);
  return { pluginIds: [pluginId], hostContract };
}

export function assertCatalogActivated(candidate, live, pluginIds, hostContract) {
  validate(candidate); validate(live);
  const selected = resolveSelectedPluginIds(candidate, pluginIds);
  const pending = [];
  for (const plugin of candidate.plugins.filter(entry => selected.has(entry.pluginId))) {
    const expected = getCatalogPlugin(candidate, plugin.pluginId);
    try { assert.deepEqual(getCatalogPlugin(live, plugin.pluginId), expected); }
    catch { pending.push(`${plugin.pluginId}@${expected.version}`); }
  }
  const activationCommand = pluginIds === undefined
    ? 'pnpm catalog:activate'
    : 'pnpm catalog:activate:plugin -- <pluginId>' + (hostContract ? ' --host-contract ' + hostContract : '');
  assert.deepEqual(pending, [],
    `Catalog activation pending: ${pending.join(', ')}. The publication owner must run ${activationCommand} and deliver the reviewed catalog PR; npm publication alone is not completion.`);
}

function validate(catalog) {
  const result = validatePluginCatalog(catalog);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
}

const catalogPlatforms = ['win32', 'darwin', 'linux'];
const taxonomyCategories = ['core', 'workspace', 'connector', 'agent', 'media', 'other'];
const setupLevels = ['zero-config', 'requires-config', 'requires-cli'];

function isPlatformList(platforms) {
  return Array.isArray(platforms) && platforms.length > 0
    && platforms.every(platform => catalogPlatforms.includes(platform))
    && new Set(platforms).size === platforms.length;
}

export function assertCatalogTaxonomy(taxonomy, catalog) {
  assert.equal(taxonomy?.schemaVersion, '1', 'Invalid taxonomy schema');
  assert.ok(Array.isArray(taxonomy.categories), 'Invalid taxonomy categories');
  assert.deepEqual([...taxonomy.categories].sort(), [...taxonomyCategories].sort(),
    'Invalid taxonomy categories');
  assert.ok(taxonomy.plugins && typeof taxonomy.plugins === 'object' && !Array.isArray(taxonomy.plugins),
    'Invalid taxonomy plugins');
  for (const [pluginId, entry] of Object.entries(taxonomy.plugins)) {
    assert.ok(entry && taxonomyCategories.includes(entry.category), `${pluginId}: Invalid taxonomy category`);
    assert.ok(setupLevels.includes(entry.setupLevel), `${pluginId}: Invalid taxonomy setupLevel`);
    assert.ok(Array.isArray(entry.capabilityTags) && entry.capabilityTags.length >= 1 && entry.capabilityTags.length <= 2
      && entry.capabilityTags.every(tag => typeof tag === 'string' && /^[a-z]+(?:-[a-z]+)*$/u.test(tag))
      && new Set(entry.capabilityTags).size === entry.capabilityTags.length,
    `${pluginId}: Invalid taxonomy capabilityTags`);
    assert.ok(isPlatformList(entry.platforms), `${pluginId}: Invalid taxonomy platforms`);
    assert.ok(typeof entry.summaryZh === 'string' && /\p{Script=Han}/u.test(entry.summaryZh)
      && [...entry.summaryZh].length <= 28 && entry.summaryZh.trim() === entry.summaryZh
      && !/[\r\n]/u.test(entry.summaryZh), `${pluginId}: Invalid taxonomy summaryZh`);
  }
  for (const { pluginId, keywords = [] } of catalog.plugins) {
    assert.ok(Object.hasOwn(taxonomy.plugins, pluginId), `${pluginId}: Missing taxonomy`);
    assert.deepEqual(keywords, [...new Set(keywords)].sort(), `${pluginId}: Unordered or duplicate keywords`);
  }
  return catalog.plugins.length;
}

async function assertCatalogMetadata(root, catalog) {
  const [selection, taxonomy] = await Promise.all([
    readFile(join(root, 'catalog/initial-plugins.json'), 'utf8'),
    readFile(join(root, 'catalog/taxonomy.json'), 'utf8'),
  ]);
  assertInitialPluginSelectionAvailable(JSON.parse(selection), catalog);
  assertCatalogTaxonomy(JSON.parse(taxonomy), catalog);
}

export function assertInitialPluginSelectionAvailable(selection, catalog) {
  validate(catalog);
  assert.equal(selection?.schemaVersion, 1, 'Invalid initial plugin selection schema');
  assert.ok(Array.isArray(selection.plugins) && selection.plugins.length <= 64,
    'Invalid initial plugin selection list');
  const seen = new Set();
  for (const plugin of selection.plugins) {
    assert.ok(plugin && typeof plugin.pluginId === 'string' && plugin.pluginId.length > 0
      && typeof plugin.enabled === 'boolean', 'Invalid initial plugin selection entry');
    assert.ok(!seen.has(plugin.pluginId), `Duplicate initial plugin: ${plugin.pluginId}`);
    seen.add(plugin.pluginId);
    if (plugin.platforms !== undefined) {
      assert.ok(isPlatformList(plugin.platforms), `Invalid initial plugin platforms: ${plugin.pluginId}`);
    }
    // A disabled selection is installed too; enabled only controls activation.
    assert.ok(getCatalogPlugin(catalog, plugin.pluginId),
      `Initial plugin is absent from catalog: ${plugin.pluginId}`);
  }
  return seen.size;
}

function archiveUrl(name, version) {
  return `${OFFICIAL_NPM_REGISTRY}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
}

export async function readPublishedArchive(url) {
  assert.equal(new URL(url).origin, OFFICIAL_NPM_REGISTRY);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Archive unavailable: ${url}: HTTP ${response.status}`);
  if (Number(response.headers.get('content-length')) > maxArchiveBytes) throw new Error('Archive too large');
  assert.ok(response.body, 'Archive has no body');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxArchiveBytes) { await reader.cancel(); throw new Error('Archive too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

export function assertPublishedArchive(bytes, artifact) {
  assert.ok(bytes.length <= maxArchiveBytes, 'Archive too large');
  assert.equal(`sha512-${createHash('sha512').update(bytes).digest('base64')}`, artifact.integrity,
    `${artifact.packageName}@${artifact.version}: archive integrity mismatch`);
  if (artifact.shasum) assert.equal(createHash('sha1').update(bytes).digest('hex'), artifact.shasum);
  const result = spawnSync('tar', ['-xOzf', '-', 'package/package.json'], {
    input: bytes, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 10_000,
  });
  assert.equal(result.status, 0, `Cannot read archive identity: ${result.stderr}`);
  const pkg = JSON.parse(result.stdout);
  assert.equal(pkg.name, artifact.packageName, 'Archive package name mismatch');
  assert.equal(pkg.version, artifact.version, 'Archive package version mismatch');
}

export async function assertCatalogAvailable(catalog, {
  registryIntegrity = readRegistryIntegrity, readArchive = readPublishedArchive,
} = {}) {
  validate(catalog);
  const checked = new Map();
  // Host discovery offers the highest version. Historical rows remain immutable
  // provenance; they are not a demand to publish old, never-released candidates.
  for (const plugin of catalog.plugins) {
    const { artifact } = getCatalogPlugin(catalog, plugin.pluginId);
    const key = `${artifact.packageName}@${artifact.version}`;
    if (checked.has(key)) { assert.equal(checked.get(key), artifact.integrity); continue; }
    assert.equal(await registryIntegrity(artifact.packageName, artifact.version), artifact.integrity,
      `${key}: live catalog requires a published immutable identity`);
    assertPublishedArchive(await readArchive(artifact.tarballUrl), artifact);
    checked.set(key, artifact.integrity);
  }
  return checked.size;
}

async function readReleasePlans(root) {
  const raw = await readFile(join(root, 'catalog/release-plans.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '{"schemaVersion":1,"releases":[]}';
  });
  return JSON.parse(raw).releases;
}

function sharedCatalogCandidate(candidate, live, plans) {
  const scoped = new Set(plans.filter(plan => plan.hostContract)
    .map(plan => plan.pluginId + '@' + plan.version));
  const versionIsShared = (plugin, release) => !scoped.has(plugin.pluginId + '@' + release.version);
  const plugins = candidate.plugins.flatMap(plugin => {
    const versions = plugin.versions.filter(release => versionIsShared(plugin, release));
    if (versions.length === 0) return [];
    if (versions[0] === plugin.versions[0]) return [{ ...plugin, versions }];
    const previous = live.plugins.find(row => row.pluginId === plugin.pluginId);
    const entry = previous?.versions[0]?.version === versions[0].version ? previous : plugin;
    return [{ ...entry, versions }];
  });
  return { ...candidate, plugins };
}

function assertActivationDestination(catalog, selected, plans, hostContract) {
  for (const pluginId of selected) {
    const version = getCatalogPlugin(catalog, pluginId);
    const plan = plans.find(row => row.pluginId === pluginId && row.version === version.version);
    assert.equal(plan?.hostContract, hostContract,
      pluginId + ': use the release plan destination' + (plan?.hostContract ? ' --host-contract ' + plan.hostContract : ''));
    if (hostContract !== undefined) {
      assert.equal(plan.disposition, 'activate', pluginId + ': scoped release still deferred');
      assert.equal(plan.integrity, version.artifact.integrity, pluginId + ': release plan integrity mismatch');
      assert.equal(version.contractVersion, hostContract, pluginId + ': exact Host contract mismatch');
    }
  }
}

function scopedCatalogUpdate(candidate, overlay, base, selected) {
  const pluginId = selected.values().next().value;
  const plugin = candidate.plugins.find(row => row.pluginId === pluginId);
  const release = getCatalogPlugin(candidate, pluginId);
  assert.equal(getCatalogPlugin(base, pluginId, release.version), undefined,
    pluginId + ': version already exists in the shared catalog');
  const existing = overlay.plugins.find(row => row.pluginId === pluginId);
  const prior = getCatalogPlugin(overlay, pluginId, release.version);
  if (prior) assert.deepEqual(prior, release, pluginId + ': cannot rewrite an active scoped release');
  const versions = prior ? existing.versions : [release, ...(existing?.versions ?? [])];
  return {
    ...overlay,
    plugins: [...overlay.plugins.filter(row => row.pluginId !== pluginId), { ...plugin, versions }]
      .sort((a, b) => a.pluginId < b.pluginId ? -1 : 1),
  };
}

export function assertCatalogVersionsRetained(previous, next) {
  for (const plugin of previous.plugins) for (const version of plugin.versions) {
    const retained = getCatalogPlugin(next, plugin.pluginId, version.version);
    assert.deepEqual(retained, version, plugin.pluginId + '@' + version.version + ': cannot remove or rewrite an active release');
  }
}

export async function activateCatalog({
  root = repoRoot, registryIntegrity = readRegistryIntegrity,
  readArchive = readPublishedArchive, packCurrentPackage, pluginIds, hostContract,
} = {}) {
  const candidatePath = join(root, 'catalog/candidate.json');
  const livePath = join(root, 'catalog/catalog.json');
  const selectionPath = join(root, 'catalog/initial-plugins.json');
  const taxonomyPath = join(root, 'catalog/taxonomy.json');
  const candidateBytes = await readFile(candidatePath, 'utf8');
  const liveBytes = await readFile(livePath, 'utf8');
  const selectionBytes = await readFile(selectionPath, 'utf8');
  const taxonomyBytes = await readFile(taxonomyPath, 'utf8');
  const candidate = JSON.parse(candidateBytes), live = JSON.parse(liveBytes);
  validate(candidate); validate(live);
  const selected = resolveSelectedPluginIds(candidate, pluginIds);
  if (hostContract !== undefined) assert.equal(pluginIds?.length, 1, 'Host contract activation requires one explicit plugin');
  const plans = await readReleasePlans(root);
  if (pluginIds !== undefined) assertActivationDestination(candidate, selected, plans, hostContract);
  const shared = pluginIds === undefined ? sharedCatalogCandidate(candidate, live, plans) : undefined;
  const scopedPath = hostContract === undefined ? undefined : join(root, hostContractCatalogPath(hostContract));
  let target, scopedBytes;
  if (scopedPath !== undefined) {
    scopedBytes = await readFile(scopedPath, 'utf8');
    const overlay = parseHostContractCatalog(scopedBytes, hostContract);
    target = scopedCatalogUpdate(candidate, overlay, live, selected);
    assertCatalogVersionsRetained(overlay, target);
  } else {
    target = shared ?? mergeSelectedPlugins(candidate, live, selected);
  }
  validate(target);
  assertInitialPluginSelectionAvailable(JSON.parse(selectionBytes), scopedPath === undefined ? target : live);
  assertCatalogTaxonomy(JSON.parse(taxonomyBytes), scopedPath === undefined ? target : live);
  assertCatalogVersionsRetained(live, shared ?? candidate);
  let result;
  if (shared) {
    const artifacts = [];
    result = await assertRegistryCompatibility({
      catalog: candidate, root, registryIntegrity,
      workflowSource: await readFile(join(root, '.github/workflows/contract-ci.yml'), 'utf8'),
      packCurrentPackage: async (directory, destination) => {
        let artifact;
        if (packCurrentPackage) artifact = await packCurrentPackage(directory, destination);
        else {
          const packed = spawnSync(process.execPath, ['scripts/pack-publish-artifact.mjs', directory, destination],
            { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
          assert.equal(packed.status, 0, packed.stderr);
          [artifact] = JSON.parse(packed.stdout);
        }
        artifacts.push(artifact);
        return artifact;
      },
    });
    const required = new Set(artifacts.map(a => `${a.name}@${a.version}`));
    assert.deepEqual(result.unpublished.filter(identity => required.has(identity)), [],
      'Activation requires the complete publication batch, including Contract and SDK');
    await assertCatalogAvailable(candidate, { registryIntegrity, readArchive });
    const sharedPredecessors = { ...target, plugins: target.plugins.filter(plugin =>
      plugin.versions[0].version !== getCatalogPlugin(candidate, plugin.pluginId).version) };
    await assertCatalogAvailable(sharedPredecessors, { registryIntegrity, readArchive });
    // Core archives are publication dependencies, even though they have no plugin catalog row.
    for (const artifact of artifacts) if (!candidate.plugins.some(p => p.versions.some(v =>
      v.artifact.packageName === artifact.name && v.version === artifact.version))) {
      assertPublishedArchive(await readArchive(archiveUrl(artifact.name, artifact.version)),
        { packageName: artifact.name, version: artifact.version, integrity: artifact.integrity });
    }
  } else {
    const scoped = catalogForSelectedPlugins(candidate, selected);
    const count = await assertCatalogAvailable(scoped, { registryIntegrity, readArchive });
    result = {
      claims: count,
      published: scoped.plugins.map(plugin => {
        const artifact = getCatalogPlugin(scoped, plugin.pluginId).artifact;
        return `${artifact.packageName}@${artifact.version}`;
      }).sort(),
      unpublished: [],
    };
  }
  assert.equal(await readFile(candidatePath, 'utf8'), candidateBytes, 'Candidate changed during verification');
  assert.equal(await readFile(livePath, 'utf8'), liveBytes, 'Live catalog changed during verification');
  assert.equal(await readFile(selectionPath, 'utf8'), selectionBytes, 'Initial selection changed during verification');
  assert.equal(await readFile(taxonomyPath, 'utf8'), taxonomyBytes, 'Taxonomy changed during verification');
  if (scopedPath !== undefined) {
    assert.equal(await readFile(scopedPath, 'utf8'), scopedBytes, 'Scoped catalog changed during verification');
  }
  assert.deepEqual(await readReleasePlans(root), plans, 'Release plan changed during verification');
  const targetBytes = scopedPath === undefined && JSON.stringify(target) === JSON.stringify(live)
    ? liveBytes
    : shared && JSON.stringify(target) === JSON.stringify(candidate)
      ? candidateBytes
      : JSON.stringify(target, null, 2) + '\n';
  const destination = scopedPath ?? livePath;
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try { await writeFile(temporary, targetBytes, { flag: 'wx' }); await rename(temporary, destination); }
  finally { await rm(temporary, { force: true }); }
  return result;
}

async function main() {
  if (process.argv[2] === '--activate') {
    // This prepares a reviewed catalog change; it never publishes npm packages or pushes Git.
    await activateCatalog();
    console.log('Prepared published catalog update. Review and commit it with the C1 Host delivery; no npm publication or Git push was performed.');
  } else if (process.argv[2] === '--activate-plugin') {
    const selection = parsePluginSelectorArgument(process.argv.slice(3),
      'Use --activate-plugin <pluginId> [--host-contract <version>]');
    await activateCatalog(selection);
    const target = selection.hostContract ? hostContractCatalogPath(selection.hostContract) : 'catalog/catalog.json';
    console.log(`Prepared published catalog update for ${selection.pluginIds[0]} at ${target}. Review and commit it; no npm publication or Git push was performed.`);
  } else if (process.argv[2] === '--check-activation') {
    const candidate = JSON.parse(await readFile(join(repoRoot, 'catalog/candidate.json'), 'utf8'));
    const live = JSON.parse(await readFile(join(repoRoot, 'catalog/catalog.json'), 'utf8'));
    await assertCatalogMetadata(repoRoot, live);
    const shared = sharedCatalogCandidate(candidate, live, await readReleasePlans(repoRoot));
    assertCatalogActivated(shared, live);
    const count = await assertCatalogAvailable(shared);
    console.log(`Catalog activation complete: ${count} current plugin identities are live and their published archives verified.`);
  } else if (process.argv[2] === '--check-plugin-activation') {
    const { pluginIds, hostContract } = parsePluginSelectorArgument(process.argv.slice(3),
      'Use --check-plugin-activation <pluginId> [--host-contract <version>]');
    const [pluginId] = pluginIds;
    const candidate = JSON.parse(await readFile(join(repoRoot, 'catalog/candidate.json'), 'utf8'));
    const live = JSON.parse(await readFile(join(repoRoot, 'catalog/catalog.json'), 'utf8'));
    await assertCatalogMetadata(repoRoot, live);
    const chosen = resolveSelectedPluginIds(candidate, pluginIds);
    assertActivationDestination(candidate, chosen, await readReleasePlans(repoRoot), hostContract);
    const target = hostContract === undefined ? live : parseHostContractCatalog(
      await readFile(join(repoRoot, hostContractCatalogPath(hostContract)), 'utf8'), hostContract);
    assertCatalogActivated(candidate, target, pluginIds, hostContract);
    const selected = catalogForSelectedPlugins(candidate, chosen);
    await assertCatalogAvailable(selected);
    console.log(`Catalog activation complete for ${pluginId}; its published archive and live identity are verified.`);
  } else {
    assert.equal(process.argv[2], undefined,
      'Use no argument, --check-activation, --check-plugin-activation, --activate, or --activate-plugin');
    const path = 'catalog/catalog.json';
    const live = JSON.parse(await readFile(join(repoRoot, path), 'utf8'));
    await assertCatalogMetadata(repoRoot, live);
    const count = await assertCatalogAvailable(live);
    console.log(`${path}: ${count} published archive identities and bytes verified`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
