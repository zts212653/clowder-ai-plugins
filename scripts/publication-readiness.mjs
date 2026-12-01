import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { collectPublishPackageDirectories, readRegistryIntegrity } from './registry-publish-compatibility.mjs';

const workflowPath = '.github/workflows/contract-ci.yml';
const receipt = /^https:\/\/github\.com\/zts212653\/clowder-ai-plugins\/actions\/runs\/[1-9][0-9]*(?:\/attempts\/[1-9][0-9]*)?$/u;

export async function assertPublicationReadiness({ currentDirectories, baseDirectories, records, readManifest,
  newPublicDirectories = [], registryIntegrity = readRegistryIntegrity }) {
  const additions = [...new Set([...currentDirectories.filter(directory => !baseDirectories.includes(directory)), ...newPublicDirectories])];
  for (const directory of additions) {
    assert.match(directory, /^packages\/[a-z0-9-]+$/u);
    const manifest = await readManifest(directory);
    const matches = records.filter(record => record.directory === directory);
    assert.equal(matches.length, 1, `${directory}: declare first publication and package-level trust before merge`);
    const record = matches[0];
    assert.equal(record.packageName, manifest.name, `${directory}: package identity mismatch`);
    assert.match(record.owner ?? '', /^[a-z0-9][a-z0-9-]*$/u, `${directory}: name the publication owner`);
    const first = record.firstPublication;
    assert.ok(first?.version && first.integrity, `${directory}: first publication is not verified`);
    assert.match(first.evidenceRef ?? '', receipt, 'Use the original first-publication run');
    assert.equal(await registryIntegrity(manifest.name, first.version), first.integrity,
      `${directory}: first publication is not verified against the exact registry identity`);
    const publisher = record.trustedPublisher;
    assert.ok(publisher, `${directory}: package-level trust needs its actual verification receipt`);
    assert.equal(publisher.repository, 'zts212653/clowder-ai-plugins', 'Trusted Publisher repository mismatch');
    assert.equal(publisher.workflow, 'contract-ci.yml', 'Trusted Publisher workflow mismatch');
    assert.equal(publisher.environment, null, 'Trusted Publisher environment must remain empty');
    assert.ok(Array.isArray(publisher.permissions) && publisher.permissions.includes('createPackage')
      && publisher.permissions.every(permission => ['createPackage', 'createStagedPackage'].includes(permission)),
    'Trusted Publisher must record actual publication permissions without unrelated grants');
    assert.match(publisher.evidenceRef ?? '', receipt, 'Trusted Publisher needs its package-specific exchange run');
  }
  return additions;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter(arg => arg !== '--');
  assert.equal(args.length, 2, 'Use --base-sha <commit>');
  assert.equal(args[0], '--base-sha');
  assert.match(args[1], /^[a-f0-9]{40}$/u, 'Use an exact PR base SHA');
  const base = spawnSync('git', ['show', `${args[1]}:${workflowPath}`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(base.status, 0, `Cannot read the publication base: ${base.stderr}`);
  const baseTree = spawnSync('git', ['ls-tree', '-r', '--name-only', args[1], '--', 'packages'], { encoding: 'utf8' });
  assert.equal(baseTree.status, 0, baseTree.stderr);
  const oldManifests = new Set(baseTree.stdout.trim().split('\n'));
  const newPublicDirectories = [];
  for (const entry of await readdir('packages', { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = `packages/${entry.name}`, path = `${directory}/package.json`;
    if (oldManifests.has(path)) continue;
    let manifest;
    try { manifest = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (manifest.private !== true && manifest.name?.startsWith('@clowder-ai/')) newPublicDirectories.push(directory);
  }
  let records = [];
  try {
    const document = JSON.parse(await readFile('catalog/publication-readiness.json', 'utf8'));
    assert.equal(document.schemaVersion, 1); assert.ok(Array.isArray(document.packages));
    records = document.packages;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const additions = await assertPublicationReadiness({
    currentDirectories: collectPublishPackageDirectories(await readFile(workflowPath, 'utf8')),
    baseDirectories: collectPublishPackageDirectories(base.stdout), records,
    newPublicDirectories,
    readManifest: async directory => JSON.parse(await readFile(`${directory}/package.json`, 'utf8')),
  });
  console.log(`Publication readiness checked before merge: ${additions.length} new publication entries.`);
}
