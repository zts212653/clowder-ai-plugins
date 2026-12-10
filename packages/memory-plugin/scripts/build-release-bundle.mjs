import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readVerifiedArchive } from './stage-release-native.mjs';

export async function bundleRelease(memoryDir, bundle) {
  const repository = fileURLToPath(new URL('../../../', import.meta.url));
  const { devDependencies } = JSON.parse(await readFile(join(memoryDir, 'package.json'), 'utf8'));
  const version = devDependencies['@clowder-ai/plugin-contract'];
  const { version: workspaceVersion } = JSON.parse(
    await readFile(join(repository, 'packages/plugin-contract/package.json'), 'utf8'),
  );
  if (version === workspaceVersion) {
    await bundle(memoryDir);
    return;
  }

  const pnpm = process.env.npm_execpath;
  assert.ok(pnpm, 'Run the Memory release build with pnpm');
  assert.equal(version, '0.4.0-candidate.12', 'Refresh the pinned release contract checksum');
  const contract = await readVerifiedArchive(
    'https://registry.npmjs.org/@clowder-ai/plugin-contract/-/plugin-contract-0.4.0-candidate.12.tgz',
    'sha512',
    'jxcZeMqdM0MkQsnPPrRuQhpujCHoDyfc6YBAkVksN3GShX6pJA3/tUJ2K7j6MXeLg6mDaVsFSJZ8+mkHvZ3kXw==',
    'base64',
  );

  const temporary = await mkdtemp(join(tmpdir(), 'clowder-memory-release-'));
  try {
    const checkout = join(temporary, 'checkout');
    const snapshot = join(temporary, 'source.tar');
    await mkdir(checkout);
    execFileSync('git', ['archive', '--output', snapshot, 'HEAD'], { cwd: repository });
    execFileSync('tar', ['-xf', '../source.tar'], { cwd: checkout });
    const packages = ['plugin-contract', 'plugin-sdk', 'plugin-memory-contract', 'memory-plugin'];
    const runPnpm = (...args) => execFileSync(process.execPath, [pnpm, ...args], { cwd: checkout, stdio: 'inherit' });
    runPnpm(...packages.flatMap((name) => ['--filter', '@clowder-ai/' + name]), 'install', '--frozen-lockfile', '--ignore-scripts');

    // Keep the workspace package path so esbuild retains its original module and chunk identities.
    const contractDir = join(checkout, 'packages/plugin-contract');
    execFileSync('tar', ['-xzf', '-', '--strip-components=1'], { cwd: contractDir, input: contract });
    for (const name of packages.slice(1)) {
      runPnpm('--filter', '@clowder-ai/' + name, 'exec', 'tsc', '-p', 'tsconfig.build.json');
    }
    const stagedMemory = join(checkout, 'packages/memory-plugin');
    await bundle(stagedMemory);
    execFileSync(process.execPath, [join(repository, 'scripts/clean-path.mjs'), 'dist'], { cwd: memoryDir });
    await cp(join(stagedMemory, 'dist'), join(memoryDir, 'dist'), { recursive: true });
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
