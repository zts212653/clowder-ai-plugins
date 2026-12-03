import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function registryVersion(name, version) {
  const result = spawnSync('npm', ['view', `${name}@${version}`, 'version', '--json'], {
    encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(result.status, 0, `Cannot verify dependency ${name}@${version}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

export async function assertPublishedDependencies(manifest, { registryVersion: readVersion = registryVersion } = {}) {
  let checked = 0;
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
    if (!name.startsWith('@clowder-ai/')) continue;
    assert.match(name, /^@clowder-ai\/[a-z0-9-]+$/u);
    assert.match(version, /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u, `${name} needs an exact published version`);
    assert.equal(await readVersion(name, version), version, `unpublished dependency ${name}@${version}`);
    checked++;
  }
  return checked;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [directory, ...extra] = process.argv.slice(2);
  assert.equal(extra.length, 0);
  assert.match(directory ?? '', /^packages\/[a-z0-9-]+$/u, 'Use an exact package directory');
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  console.log(`Verified ${await assertPublishedDependencies(manifest)} published dependency prerequisites for ${manifest.name}.`);
}
