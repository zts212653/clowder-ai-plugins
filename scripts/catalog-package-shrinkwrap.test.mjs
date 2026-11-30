import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

import {
  assertCatalogBuiltinDependencyLayout,
  assertProductionDependencyClosure,
  assertPublisherShrinkwrap,
  canOmitCatalogPublisherShrinkwrap,
  collectWorkspacePackageIntegrityMismatches,
} from './catalog-package-shrinkwrap.mjs';

test('only dependency-free builtin archives can omit a publisher shrinkwrap', () => {
  const builtin = { runtime: { transport: 'builtin' } };
  assert.equal(canOmitCatalogPublisherShrinkwrap(builtin, { devDependencies: { typescript: '^5.7.0' } }), true);
  assert.equal(canOmitCatalogPublisherShrinkwrap({ runtime: { transport: 'stdio' } }, {}), false);
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(canOmitCatalogPublisherShrinkwrap(builtin, { [field]: { runtime: '1.0.0' } }), false, field);
  }
  for (const field of ['bundledDependencies', 'bundleDependencies']) {
    assert.equal(canOmitCatalogPublisherShrinkwrap(builtin, { [field]: ['runtime'] }), false, field);
    assert.equal(canOmitCatalogPublisherShrinkwrap(builtin, { [field]: true }), false, field);
  }
});


const repoRoot = new URL('../', import.meta.url);
const workspaceContract = JSON.parse(
  await readFile(new URL('../packages/plugin-contract/package.json', import.meta.url), 'utf8'),
);
const workspaceSdk = JSON.parse(
  await readFile(new URL('../packages/plugin-sdk/package.json', import.meta.url), 'utf8'),
);
// Inventory the actual installable packages, including held/private modules and
// editor providers. A presentation contribution does not erase Node dependencies.
const catalogPluginIds = new Set(JSON.parse(
  await readFile(new URL('../catalog/candidate.json', import.meta.url), 'utf8'),
).plugins.map(entry => entry.pluginId));
const productionConsumers = [];
for (const directory of (await readdir(new URL('../packages/', import.meta.url))).sort()) {
  const root = new URL(`../packages/${directory}/`, import.meta.url);
  let manifest;
  try { manifest = parse(await readFile(new URL('plugin.yaml', root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') continue; throw error; }
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  if (manifest.runtime && (!pkg.bundledDependencies?.length ||
      (manifest.runtime.transport === 'builtin' && catalogPluginIds.has(manifest.pluginId))) &&
      Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }).length > 0)
    productionConsumers.push({ directory, pkg, builtin: manifest.runtime.transport === 'builtin' });
}

async function packWorkspacePackage(packageDirectory) {
  const destination = await mkdtemp(join(tmpdir(), 'clowder-shrinkwrap-identity-'));
  try {
    const result = spawnSync(
      process.execPath,
      ['scripts/pack-publish-artifact.mjs', packageDirectory, destination],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: process.env,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    assert.equal(
      result.status,
      0,
      [result.stdout, result.stderr].filter(Boolean).join('\n'),
    );
    const [artifact] = JSON.parse(result.stdout);
    assert.equal(typeof artifact?.version, 'string');
    assert.equal(typeof artifact?.integrity, 'string');
    return { version: artifact.version, integrity: artifact.integrity };
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}

for (const { directory, pkg, builtin } of productionConsumers) test(`${directory} ships a locked production dependency closure`, async () => {
  const shrinkwrap = JSON.parse(
    await readFile(new URL(`../packages/${directory}/npm-shrinkwrap.json`, import.meta.url), 'utf8'),
  );
  if (builtin) assertPublisherShrinkwrap(pkg, shrinkwrap, { builtin: true });
  else assertProductionDependencyClosure(pkg, shrinkwrap);
});

for (const path of ['node_modules/dependency/package.json', 'dist/node_modules/dependency/index.js'])
  test(`catalog builtin rejects a competing dependency tree at ${path}`, () => {
    assert.throws(() => assertCatalogBuiltinDependencyLayout({ runtime: { transport: 'builtin' } }, [{ path }]),
      /catalog builtin artifacts must not ship node_modules/u);
  });

test('catalog builtin accepts package code and its publisher lock without a bundled tree', () => {
  assert.doesNotThrow(() => assertCatalogBuiltinDependencyLayout({ runtime: { transport: 'builtin' } },
    [{ path: 'dist/index.js' }, { path: 'npm-shrinkwrap.json' }]));
});

test('catalog builtin layout policy preserves non-builtin self-contained archives', () => {
  assert.doesNotThrow(() => assertCatalogBuiltinDependencyLayout({ runtime: { transport: 'stdio' } },
    [{ path: 'node_modules/dependency/package.json' }]));
});

for (const [label, mutate, error] of [
  ['old lock format', lock => { lock.lockfileVersion = 2; }, /lockfile version 3/u],
  ['wrong root version', lock => { lock.packages[''].version = '0.0.0'; }, /0\.0\.0/u],
  ['untrusted registry', lock => { Object.values(lock.packages)[1].resolved = 'https://example.com/package.tgz'; }, /registry\.npmjs\.org/u],
  ['invalid integrity', lock => { Object.values(lock.packages)[1].integrity = 'sha512-invalid'; }, /sha512/u],
  ['non-canonical base64', lock => { Object.values(lock.packages)[1].integrity = `sha512-${'A'.repeat(85)}B==`; }, /canonical sha512/u],
  ['Host peer dependency', (_lock, pkg) => { pkg.peerDependencies = { host: '1.0.0' }; }, /cannot require Host peers/u],
  ['direct version range', (lock, pkg) => {
    pkg.dependencies.zod = '^3.25.76';
    lock.packages[''].dependencies.zod = '^3.25.76';
  }, /exact registry versions/u],
]) test(`catalog builtin publisher lock rejects ${label} even with bundled dependencies`, async () => {
  const directory = new URL('../packages/feishu-meeting-intake/', import.meta.url);
  const pkg = JSON.parse(await readFile(new URL('package.json', directory), 'utf8'));
  const lock = JSON.parse(await readFile(new URL('npm-shrinkwrap.json', directory), 'utf8'));
  // Bundle metadata must never exempt a catalog builtin from this contract.
  pkg.bundledDependencies = Object.keys(pkg.dependencies);
  mutate(lock, pkg);
  assert.throws(() => assertPublisherShrinkwrap(pkg, lock, { builtin: true }), error);
});

test('current workspace contract and SDK shrinkwrap entries pin exact-head packed bytes', async () => {
  const workspacePackages = {
    [workspaceContract.name]: await packWorkspacePackage('packages/plugin-contract'),
    [workspaceSdk.name]: await packWorkspacePackage('packages/plugin-sdk'),
  };
  const mismatches = [];

  for (const { directory } of productionConsumers) {
    const shrinkwrap = JSON.parse(
      await readFile(new URL(`../packages/${directory}/npm-shrinkwrap.json`, import.meta.url), 'utf8'),
    );
    for (const mismatch of collectWorkspacePackageIntegrityMismatches(
      shrinkwrap,
      workspacePackages,
    )) {
      mismatches.push({ directory, ...mismatch });
    }
  }

  assert.deepEqual(mismatches, []);
});

function sdkClosure(sdkVersion, contractVersion, nested = false) {
  const sdkName = '@clowder-ai/plugin-sdk';
  const contractName = '@clowder-ai/plugin-contract';
  const sdkPath = `node_modules/${sdkName}`;
  const dependencies = { [sdkName]: sdkVersion };
  const registry = (name, version) => ({ version,
    resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz` });
  return { packageJson: { dependencies }, lock: { packages: {
    '': { dependencies },
    [sdkPath]: { ...registry(sdkName, sdkVersion), dependencies: { [contractName]: contractVersion } },
    [nested ? `${sdkPath}/node_modules/${contractName}` : `node_modules/${contractName}`]: registry(contractName, contractVersion),
  } } };
}

for (const [sdk, contract] of [
  ['0.2.0-beta.3', '0.1.0-beta.18'],
  ['0.2.0-beta.21', '0.1.0-beta.37'],
  ['0.2.0-beta.24', '0.2.0'],
]) test(`accepts SDK ${sdk} with its own contract ${contract}`, () => {
  const { packageJson, lock } = sdkClosure(sdk, contract);
  assert.doesNotThrow(() => assertProductionDependencyClosure(packageJson, lock));
});

test('resolves the SDK nested contract independently of the plugin direct contract', () => {
  const { packageJson, lock } = sdkClosure('0.2.0-beta.24', '0.2.0', true);
  packageJson.dependencies['@clowder-ai/plugin-contract'] = '0.1.0-beta.37';
  lock.packages['node_modules/@clowder-ai/plugin-contract'] = {
    version: '0.1.0-beta.37', resolved: 'https://registry.npmjs.org/@clowder-ai/plugin-contract/-/plugin-contract-0.1.0-beta.37.tgz',
  };
  assert.doesNotThrow(() => assertProductionDependencyClosure(packageJson, lock));
});

test('rejects a locked contract that differs from the SDK declaration', () => {
  const { packageJson, lock } = sdkClosure('0.2.0-beta.3', '0.1.0-beta.18');
  lock.packages['node_modules/@clowder-ai/plugin-contract'].version = '0.1.0-beta.37';
  assert.throws(() => assertProductionDependencyClosure(packageJson, lock), /expected 0\.1\.0-beta\.18/u);
});

test('does not fall through an incompatible nested contract to a matching root', () => {
  const { packageJson, lock } = sdkClosure('0.2.0-beta.24', '0.2.0', true);
  lock.packages['node_modules/@clowder-ai/plugin-sdk/node_modules/@clowder-ai/plugin-contract'].version = '0.1.0-beta.37';
  lock.packages['node_modules/@clowder-ai/plugin-contract'] = { version: '0.2.0' };
  assert.throws(() => assertProductionDependencyClosure(packageJson, lock), /expected 0\.2\.0/u);
});

test('rejects a missing declared SDK dependency but does not invent undeclared dependencies', () => {
  const { packageJson, lock } = sdkClosure('0.2.0-beta.3', '0.1.0-beta.18');
  delete lock.packages['node_modules/@clowder-ai/plugin-contract'];
  assert.throws(() => assertProductionDependencyClosure(packageJson, lock), /requires missing production dependency/u);
  delete lock.packages['node_modules/@clowder-ai/plugin-sdk'].dependencies;
  assert.doesNotThrow(() => assertProductionDependencyClosure(packageJson, lock));
});

test('exact-head integrity only constrains shrinkwrap entries at the current workspace version', () => {
  assert.deepEqual(
    collectWorkspacePackageIntegrityMismatches(
      {
        packages: {
          'node_modules/@clowder-ai/plugin-contract': {
            version: '0.1.0-beta.15',
            integrity: 'sha512-historical',
          },
          'node_modules/@clowder-ai/plugin-sdk': {
            version: '0.2.0-beta.3',
            integrity: 'sha512-current-sdk',
          },
        },
      },
      {
        '@clowder-ai/plugin-contract': {
          version: '0.1.0-beta.20',
          integrity: 'sha512-current-contract',
        },
        '@clowder-ai/plugin-sdk': {
          version: '0.2.0-beta.3',
          integrity: 'sha512-current-sdk',
        },
      },
    ),
    [],
  );
});

test('reports current-version workspace package integrity drift', () => {
  assert.deepEqual(
    collectWorkspacePackageIntegrityMismatches(
      {
        packages: {
          'node_modules/@clowder-ai/plugin-contract': {
            version: '0.1.0-beta.20',
            integrity: 'sha512-stale-contract',
          },
        },
      },
      {
        '@clowder-ai/plugin-contract': {
          version: '0.1.0-beta.20',
          integrity: 'sha512-current-contract',
        },
      },
    ),
    [{
      packageName: '@clowder-ai/plugin-contract',
      packagePath: 'node_modules/@clowder-ai/plugin-contract',
      version: '0.1.0-beta.20',
      actualIntegrity: 'sha512-stale-contract',
      expectedIntegrity: 'sha512-current-contract',
    }],
  );
});

test('accepts direct dependencies whose packed lock entries close over the package declaration', () => {
  assert.doesNotThrow(() => assertProductionDependencyClosure(
    {
      dependencies: {
        '@clowder-ai/plugin-sdk': '0.2.0-beta.2',
        yaml: '^2.9.0',
      },
    },
    {
      packages: {
        '': {
          dependencies: {
            '@clowder-ai/plugin-sdk': '0.2.0-beta.2',
            yaml: '^2.9.0',
          },
        },
        'node_modules/@clowder-ai/plugin-sdk': {
          version: '0.2.0-beta.2',
          resolved: 'https://registry.npmjs.org/@clowder-ai/plugin-sdk/-/plugin-sdk-0.2.0-beta.2.tgz',
        },
        'node_modules/yaml': {
          version: '2.9.0',
          resolved: 'https://registry.npmjs.org/yaml/-/yaml-2.9.0.tgz',
        },
      },
    },
  ));
});

test('rejects a missing direct dependency entry', () => {
  assert.throws(
    () => assertProductionDependencyClosure(
      { dependencies: { '@clowder-ai/plugin-sdk': '0.2.0-beta.2' } },
      {
        packages: {
          '': { dependencies: { '@clowder-ai/plugin-sdk': '0.2.0-beta.2' } },
        },
      },
    ),
    /missing direct dependency node_modules\/@clowder-ai\/plugin-sdk/u,
  );
});

test('rejects root dependency declarations that drift from package.json', () => {
  assert.throws(
    () => assertProductionDependencyClosure(
      { dependencies: { runtime: '1.0.0' } },
      {
        packages: {
          '': { dependencies: { runtime: '0.9.0' } },
          'node_modules/runtime': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/runtime/-/runtime-1.0.0.tgz',
          },
        },
      },
    ),
    /root dependencies do not match package\.json/u,
  );
});

test('rejects a stale exact-version direct dependency entry', () => {
  assert.throws(
    () => assertProductionDependencyClosure(
      { dependencies: { '@clowder-ai/plugin-sdk': '0.2.0-beta.2' } },
      {
        packages: {
          '': { dependencies: { '@clowder-ai/plugin-sdk': '0.2.0-beta.2' } },
          'node_modules/@clowder-ai/plugin-sdk': { version: '0.1.0-beta.13' },
        },
      },
    ),
    /resolves @clowder-ai\/plugin-sdk to 0\.1\.0-beta\.13, expected 0\.2\.0-beta\.2/u,
  );
});

test('rejects a missing transitive production dependency entry', () => {
  assert.throws(
    () => assertProductionDependencyClosure(
      { dependencies: { '@clowder-ai/plugin-sdk': '0.2.0-beta.2' } },
      {
        packages: {
          '': { dependencies: { '@clowder-ai/plugin-sdk': '0.2.0-beta.2' } },
          'node_modules/@clowder-ai/plugin-sdk': {
            version: '0.2.0-beta.2',
            resolved: 'https://registry.npmjs.org/@clowder-ai/plugin-sdk/-/plugin-sdk-0.2.0-beta.2.tgz',
            dependencies: { '@clowder-ai/plugin-contract': '0.1.0-beta.18' },
          },
        },
      },
    ),
    /@clowder-ai\/plugin-sdk requires missing production dependency @clowder-ai\/plugin-contract/u,
  );
});

test('resolves nested production dependencies using node module ancestry', () => {
  assert.doesNotThrow(() => assertProductionDependencyClosure(
    { dependencies: { parent: '1.0.0' } },
    {
      packages: {
        '': { dependencies: { parent: '1.0.0' } },
        'node_modules/parent': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/parent/-/parent-1.0.0.tgz',
          dependencies: { child: '^2.0.0' },
        },
        'node_modules/parent/node_modules/child': {
          version: '2.0.0',
          resolved: 'https://registry.npmjs.org/child/-/child-2.0.0.tgz',
          dependencies: { leaf: '^3.0.0' },
        },
        'node_modules/parent/node_modules/leaf': {
          version: '3.0.0',
          resolved: 'https://registry.npmjs.org/leaf/-/leaf-3.0.0.tgz',
        },
      },
    },
  ));
});

test('rejects a production dependency resolved outside the npm registry', () => {
  assert.throws(
    () => assertProductionDependencyClosure(
      { dependencies: { runtime: '1.0.0' } },
      {
        packages: {
          '': { dependencies: { runtime: '1.0.0' } },
          'node_modules/runtime': {
            version: '1.0.0',
            resolved: 'file:../runtime',
          },
        },
      },
    ),
    /node_modules\/runtime must resolve from https:\/\/registry\.npmjs\.org\//u,
  );
});

test('includes optional dependencies in the production closure', () => {
  assert.throws(
    () => assertProductionDependencyClosure(
      { dependencies: { runtime: '1.0.0' } },
      {
        packages: {
          '': { dependencies: { runtime: '1.0.0' } },
          'node_modules/runtime': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/runtime/-/runtime-1.0.0.tgz',
            optionalDependencies: { optional: '^1.0.0' },
          },
        },
      },
    ),
    /runtime requires missing optional production dependency optional/u,
  );
});
