import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { materializeLockedDependencies } from '../../../scripts/materialize-locked-dependencies.mjs';
import { stageReleaseNative } from './stage-release-native.mjs';

const platform = `${process.platform}-${process.arch}`;
assert.equal(platform, 'win32-x64');
assert.match(process.versions.node, /^24\./u);
const abi = process.versions.modules;
assert.ok(process.argv[2], 'Usage: node stage-windows-bundled-closure.mjs <extracted package>');
const destination = resolve(process.argv[2]);
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
const staged = JSON.parse(await readFile(join(destination, 'package.json'), 'utf8'));
assert.equal(staged.name, manifest.name);
assert.equal(staged.version, manifest.version);
assert.deepEqual(staged.dependencies, manifest.dependencies);
const dist = join(destination, 'dist');
assert.ok((await lstat(join(dist, 'open-memory-storage.js'))).isFile(), 'The extracted package must contain the built runtime');
await assert.rejects(lstat(join(destination, 'node_modules')), { code: 'ENOENT' }, 'Start from a package without node_modules');

const nativeDir = join(dist, 'native');
await mkdir(nativeDir, { recursive: true });
await stageReleaseNative(nativeDir, { platform, abi, offline: true });
const sdkName = '@clowder-ai/plugin-sdk';
const lock = JSON.parse(await readFile(join(destination, 'npm-shrinkwrap.json'), 'utf8'));
const sdk = lock.packages['node_modules/' + sdkName];
assert.equal(sdk.version, manifest.dependencies[sdkName], 'Stale SDK version in Memory shrinkwrap');
const sdkRoot = await realpath(join(repoRoot, 'packages/plugin-sdk'));
const sdkArchive = await readFile(join(process.env.CLOWDER_MEMORY_NATIVE_ARCHIVES,
  basename(new URL(sdk.resolved).pathname)));
assert.equal('sha512-' + createHash('sha512').update(sdkArchive).digest('base64'), sdk.integrity,
  'Packed SDK bytes must match the Memory release lock');

const closure = await materializeLockedDependencies({
  repoRoot,
  packageRoot,
  destination,
  async copyPublishPackage(source, output) {
    if (source === sdkRoot) {
      await mkdir(output, { recursive: true });
      execFileSync('tar', ['-xzf', '-', '-C', output, '--strip-components', '1'], { input: sdkArchive, windowsHide: true });
      return;
    }
    await cp(source, output, {
      recursive: true,
      filter: async (path) => {
        const subpath = path.slice(source.length + 1).split(/[\\/]/u);
        if (['build', 'node_modules'].includes(subpath[0])) return false;
        // Changelogs are non-runtime documentation and can carry unrelated
        // upstream issue references; licenses and notices stay in the closure.
        if (subpath.length === 1 && /^changelog\.md$/iu.test(subpath[0])) return false;
        const stat = await lstat(path);
        assert.ok(stat.isFile() || stat.isDirectory(), `Non-physical package member: ${path}`);
        return true;
      },
    });
  },
});
const binding = join(destination, 'node_modules', 'better-sqlite3', 'build', 'Release');
await mkdir(binding, { recursive: true });
await copyFile(join(nativeDir, `${platform}-abi${abi}.node`), join(binding, 'better_sqlite3.node'));
console.log(JSON.stringify({ platform, abi, ...closure }));
