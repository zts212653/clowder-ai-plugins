import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { validateManifest } from '../packages/plugin-contract/dist/index.js';
import { assertPublishedArchive } from './catalog-activation.mjs';
import { assertReleasePlans } from './catalog-release.mjs';
import { OFFICIAL_NPM_REGISTRY } from './registry-publish-compatibility.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

// Use pack-publish-artifact.mjs receipts or Contract CI publication-preparation artifact.json.
// Keep each receipt next to its canonical registry tarball.
export async function stageCatalogCandidates({ root = repoRoot, request, receiptDirectory = process.cwd(), now = Date.now() }) {
  assert.ok(Array.isArray(request?.packReceipts) && request.packReceipts.length > 0
    && request.packReceipts.every(path => typeof path === 'string' && path.length > 0), 'Pack receipts are required');
  const { owner, reviewBy, sourceRef, reason, condition, packReceipts } = request;
  const candidatePath = join(root, 'catalog/candidate.json');
  const plansPath = join(root, 'catalog/release-plans.json');
  const [candidate, live, plans] = await Promise.all(
    [candidatePath, join(root, 'catalog/catalog.json'), plansPath].map(async path => JSON.parse(await readFile(path, 'utf8'))),
  );
  const next = structuredClone(candidate), nextPlans = structuredClone(plans);
  const stagedPlugins = new Set(), staged = [];
  for (const relativeReceipt of packReceipts) {
    const receiptPath = resolve(receiptDirectory, relativeReceipt);
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    const pack = Array.isArray(receipt) ? receipt[0] : receipt;
    if (Array.isArray(receipt)) {
      assert.equal(receipt.length, 1, `${relativeReceipt}: expected one pack artifact`);
    } else {
      assert.ok(pack?.published === false && /^[0-9a-f]{40}$/u.test(pack.headSha)
        && /^[0-9a-f]{64}$/u.test(pack.sha256), `${relativeReceipt}: invalid CI preparation receipt`);
    }
    assert.ok(pack && typeof pack.name === 'string' && typeof pack.version === 'string'
      && typeof pack.filename === 'string' && /^[a-z0-9][a-z0-9._+-]*\.tgz$/iu.test(pack.filename)
      && typeof pack.integrity === 'string' && /^[0-9a-f]{40}$/u.test(pack.shasum)
      && Number.isSafeInteger(pack.size) && pack.size > 0, `${relativeReceipt}: invalid pack artifact`);
    assert.match(pack.version, /^\d+\.\d+\.\d+-/u, `${pack.name}: expected a prerelease`);
    const bytes = await readFile(join(dirname(receiptPath), pack.filename));
    assert.equal(bytes.length, pack.size, `${pack.name}: archive size mismatch`);
    if (!Array.isArray(receipt)) {
      assert.equal(createHash('sha256').update(bytes).digest('hex'), pack.sha256, 'CI archive SHA-256 mismatch');
    }
    assertPublishedArchive(bytes, { packageName: pack.name, version: pack.version, integrity: pack.integrity, shasum: pack.shasum });
    const tar = spawnSync('tar', ['-xOzf', '-', 'package/plugin.yaml'], {
      input: bytes, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 10_000,
    });
    assert.equal(tar.status, 0, `${pack.name}: cannot read packed plugin.yaml: ${tar.stderr}`);
    const result = validateManifest(parse(tar.stdout));
    assert.equal(result.valid, true, `${pack.name}: ${JSON.stringify(result.errors)}`);
    const manifest = result.manifest;
    const { pluginId, version, contractVersion, name, description, icon = 'github' } = manifest;
    assert.equal(version, pack.version, `${pluginId}: manifest/package version mismatch`);
    assert.ok(!stagedPlugins.has(pluginId), `${pluginId}: multiple pack receipts`);
    stagedPlugins.add(pluginId);
    const entry = next.plugins.find(plugin => plugin.pluginId === pluginId);
    assert.ok(entry, `${pluginId}: missing from candidate catalog`);
    const previous = entry.versions[0];
    assert.equal(pack.name, previous.artifact.packageName, `${pluginId}: package name mismatch`);
    const artifact = {
      kind: 'npm', packageName: pack.name, version,
      tarballUrl: `${OFFICIAL_NPM_REGISTRY}/${pack.name}/-/${pack.name.split('/').at(-1)}-${version}.tgz`,
      integrity: pack.integrity, shasum: pack.shasum, provenance: previous.artifact.provenance,
    };
    const row = { version, contractVersion, manifestPath: 'plugin.yaml', artifact };
    if (previous.version === version) assert.deepEqual(previous, row, `${pluginId}: cannot replace candidate bytes`);
    else entry.versions.unshift(row);
    Object.assign(entry, { name, description, icon });

    const plan = { pluginId, version, integrity: artifact.integrity, disposition: 'defer', owner, reviewBy, sourceRef, reason, condition };
    const existing = nextPlans.releases.find(release => release.pluginId === pluginId && release.version === version);
    if (existing) assert.deepEqual(existing, plan, `${pluginId}: existing release plan differs`);
    else nextPlans.releases.unshift(plan);
    staged.push(`${pluginId}@${version}`);
  }
  assertReleasePlans(next, live, nextPlans, { now, baseCandidate: candidate, basePlans: plans });
  await writeFile(candidatePath, `${JSON.stringify(next, null, 2)}\n`);
  await writeFile(plansPath, `${JSON.stringify(nextPlans, null, 2)}\n`);
  return staged;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [requestPath, ...extra] = process.argv.slice(2);
  assert.ok(requestPath && extra.length === 0, 'Use node scripts/catalog-stage-candidates.mjs <release-request.json>');
  const request = JSON.parse(await readFile(requestPath, 'utf8'));
  const staged = await stageCatalogCandidates({ request, receiptDirectory: dirname(resolve(requestPath)) });
  console.log(`Staged deferred candidates: ${staged.join(', ')}`);
}
