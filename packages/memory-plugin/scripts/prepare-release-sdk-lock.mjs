import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const sdk = '@clowder-ai/plugin-sdk';
const contract = '@clowder-ai/plugin-contract';
const sourceRoot = new URL('../', import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const [mode, archive, ...args] = process.argv.slice(2);
assert.ok(mode === '--write' || mode === '--verify', 'Use --write or --verify with the canonical SDK npm archive');
assert.ok(archive, 'SDK archive required');
assert.ok(args.length === 0, 'Unexpected arguments');
const sdkManifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json']));
const memory = readJson(new URL('package.json', sourceRoot));
const lockUrl = new URL('npm-shrinkwrap.json', sourceRoot);
const previous = readJson(lockUrl);
assert.equal(sdkManifest.name, sdk);
assert.equal(memory.dependencies[sdk], sdkManifest.version, 'Memory must depend on the exact SDK archive version');
assert.deepEqual(Object.keys(sdkManifest.dependencies ?? {}), [contract], 'SDK runtime dependency scope changed');

const registryContract = previous.packages['node_modules/' + contract];
assert.ok(registryContract, 'Memory must lock the SDK Contract registry archive');
assert.equal(registryContract.version, sdkManifest.dependencies[contract], 'SDK Contract must already have a locked registry archive');
assert.equal(registryContract.resolved,
  'https://registry.npmjs.org/@clowder-ai/plugin-contract/-/plugin-contract-' + registryContract.version + '.tgz');
assert.match(registryContract.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/u);

const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
const entries = {
  '': { ...previous.packages[''], dependencies: memory.dependencies },
  ['node_modules/' + contract]: {
    version: registryContract.version,
    resolved: registryContract.resolved,
    integrity: registryContract.integrity,
    license: registryContract.license,
    dependencies: registryContract.dependencies,
    engines: registryContract.engines,
  },
  ['node_modules/' + sdk]: {
    version: sdkManifest.version,
    resolved: 'https://registry.npmjs.org/@clowder-ai/plugin-sdk/-/plugin-sdk-' + sdkManifest.version + '.tgz',
    integrity,
    license: sdkManifest.license,
    dependencies: sdkManifest.dependencies,
    engines: sdkManifest.engines,
  },
};
if (mode === '--verify') {
  for (const [path, entry] of Object.entries(entries))
    assert.deepEqual(previous.packages[path], entry, 'Memory shrinkwrap does not match the exact packed SDK dependency closure: ' + path);
} else {
  const next = { ...previous, packages: { ...previous.packages, ...entries } };
  writeFileSync(lockUrl, JSON.stringify(next, null, 2) + '\n');
}
console.log(JSON.stringify({ sdk: sdkManifest.version, contract: registryContract.version, integrity, mode }));
