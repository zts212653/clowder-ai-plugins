import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const script = resolve(scriptsDir, 'clean-path.mjs');
const sdkDir = resolve(scriptsDir, '..', 'packages', 'plugin-sdk');
const shim = join(sdkDir, 'rm.cmd');
const manifest = join(sdkDir, 'package.json');
const windowsOnly = { skip: process.platform !== 'win32' };

function run(cwd, args) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
}

test('removes a relative target inside the current directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'clean-path-'));
  try {
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'artifact.js'), 'x');
    const result = run(root, ['dist']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, 'dist')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('succeeds when the target is already absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'clean-path-'));
  try {
    const result = run(root, ['dist']);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses an intermediate link that redirects deletion outside the current directory', () => {
  const base = mkdtempSync(join(tmpdir(), 'clean-path-'));
  const packageRoot = join(base, 'package');
  const outside = join(base, 'outside');
  const victim = join(outside, 'victim');
  try {
    mkdirSync(packageRoot);
    mkdirSync(outside);
    writeFileSync(victim, 'must survive');
    symlinkSync(outside, join(packageRoot, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = run(packageRoot, ['link/victim']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /redirected outside/);
    assert.equal(existsSync(victim), true, 'must not delete through an intermediate link');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('refuses absolute and parent-relative targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'clean-path-'));
  try {
    for (const target of [root, '../outside']) {
      const result = run(root, [target]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /refusing/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plugin-sdk keeps the published clean value and never packs the shim', () => {
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.equal(pkg.scripts.clean, 'rm -rf dist');
  assert.equal(pkg.files.some((entry) => entry.toLowerCase().endsWith('.cmd')), false);
});

function shimEnvironment(overrides) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key.toUpperCase()] = value;
  }
  delete env.NODEFAULTCURRENTDIRECTORYINEXEPATH;
  delete env.NPM_LIFECYCLE_EVENT;
  return { ...env, ...overrides };
}

function shimFixture() {
  const base = mkdtempSync(join(tmpdir(), 'plugin-sdk-clean-'));
  const sdk = join(base, 'packages', 'plugin-sdk');
  mkdirSync(join(base, 'scripts'));
  mkdirSync(join(sdk, 'dist'), { recursive: true });
  copyFileSync(shim, join(sdk, 'rm.cmd'));
  copyFileSync(manifest, join(sdk, 'package.json'));
  copyFileSync(script, join(base, 'scripts', 'clean-path.mjs'));
  writeFileSync(join(sdk, 'dist', 'index.js'), 'stale');
  writeFileSync(join(sdk, 'keep.txt'), 'keep');
  return { base, sdk };
}

function runShim(cwd, args = 'rm -rf dist', env = {}) {
  return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', args], {
    cwd,
    env: shimEnvironment(env),
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('windows shim cleans dist only for the exact clean lifecycle call', windowsOnly, () => {
  const { base, sdk } = shimFixture();
  try {
    const result = runShim(sdk, 'rm -rf dist', { NPM_LIFECYCLE_EVENT: 'clean' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(sdk, 'dist')), false);
    assert.equal(existsSync(join(sdk, 'rm.cmd')), true);
    assert.equal(existsSync(join(sdk, 'keep.txt')), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('windows shim refuses every other invocation without touching other paths', windowsOnly, () => {
  const { base, sdk } = shimFixture();
  try {
    for (const args of ['rm', 'rm -rf .', 'rm -rf src', 'rm -rf dist extra']) {
      const result = runShim(sdk, args, { NPM_LIFECYCLE_EVENT: 'clean' });
      assert.notEqual(result.status, 0, args);
      assert.match(result.stderr, /refusing/);
      assert.equal(existsSync(join(sdk, 'dist', 'index.js')), true, args);
      assert.equal(existsSync(join(sdk, 'keep.txt')), true, args);
    }
    for (const lifecycle of ['build', undefined]) {
      const result = runShim(
        sdk,
        'rm -rf dist',
        lifecycle === undefined ? {} : { NPM_LIFECYCLE_EVENT: lifecycle },
      );
      assert.notEqual(result.status, 0, String(lifecycle));
      assert.equal(existsSync(join(sdk, 'dist', 'index.js')), true, String(lifecycle));
    }
    mkdirSync(join(base, 'dist'));
    writeFileSync(join(base, 'dist', 'keep.js'), 'keep');
    const wrongCwd = runShim(base, 'rm -rf dist', {
      NPM_LIFECYCLE_EVENT: 'clean',
      PATH: `${sdk};${process.env.PATH ?? process.env.Path ?? ''}`,
    });
    assert.notEqual(wrongCwd.status, 0);
    assert.match(wrongCwd.stderr, /refusing/);
    assert.equal(existsSync(join(base, 'dist', 'keep.js')), true);
    assert.equal(existsSync(join(sdk, 'dist', 'index.js')), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
