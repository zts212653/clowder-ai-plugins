import assert from 'node:assert/strict';
import test from 'node:test';
import { FAST_RUNTIME_ENTRY, parseUpdateManifest } from '../src/manifest.js';

const SHA = 'a'.repeat(64);
const FULL_SHA = 'b'.repeat(64);

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    version: '1.5.0',
    publishedAt: '2026-11-01T12:00:00.000Z',
    releaseNotes: 'Fix things',
    channel: 'stable',
    fastRuntime: {
      'win32-x64': {
        minShellVersion: '2.0.0',
        maxShellVersion: '2.9.9',
        url: 'https://updates.example.com/runtime.tar.gz',
        sha256: SHA,
        size: 1024,
        assetName: 'runtime.tar.gz',
        entry: FAST_RUNTIME_ENTRY,
      },
    },
    fullInstaller: {
      'win32-x64': {
        url: 'https://updates.example.com/app.exe',
        sha256: FULL_SHA,
        size: 2048,
        assetName: 'app.exe',
      },
    },
    ...overrides,
  };
}

test('parses a valid dual-track manifest and normalizes hashes', () => {
  const parsed = parseUpdateManifest(fixture({
    version: '1.5.0-beta.1',
    channel: 'beta',
    fastRuntime: {
      'win32-x64': {
        ...(fixture().fastRuntime['win32-x64'] as object),
        sha256: SHA.toUpperCase(),
      },
    },
  }));
  assert.ok(parsed);
  assert.equal(parsed.version, '1.5.0-beta.1');
  assert.equal(parsed.channel, 'beta');
  assert.equal(parsed.fastRuntime?.['win32-x64']?.sha256, SHA);
  assert.equal(parsed.fullInstaller['win32-x64']?.sha256, FULL_SHA);
});

test('rejects malformed top-level manifests', () => {
  for (const [label, value] of [
    ['null', null],
    ['array', []],
    ['v-prefixed version', fixture({ version: 'v1.5.0' })],
    ['bad timestamp', fixture({ publishedAt: 'yesterday' })],
    ['timestamp without zone', fixture({ publishedAt: '2026-11-01T12:00:00' })],
    ['missing release notes', fixture({ releaseNotes: undefined })],
    ['bad channel', fixture({ channel: 'nightly' })],
    ['missing full installer', fixture({ fullInstaller: undefined })],
    ['array full installer', fixture({ fullInstaller: [] })],
  ]) {
    assert.equal(parseUpdateManifest(value), null, label);
  }
  const fastAnomaly = parseUpdateManifest(fixture({ fastRuntime: [] }));
  assert.ok(fastAnomaly);
  assert.equal(fastAnomaly.fastRuntime, undefined);
  assert.deepEqual(Object.keys(fastAnomaly.fullInstaller), ['win32-x64']);
});

test('drops invalid track entries without ever trusting their hash, size or URL', () => {
  const parsed = parseUpdateManifest(fixture({
    fastRuntime: {
      'win32-x64': {
        ...(fixture().fastRuntime['win32-x64'] as object),
        sha256: 'abc',
        size: 0,
        entry: '/tmp/index.js',
      },
      'linux-x64': {
        ...(fixture().fastRuntime['win32-x64'] as object),
        minShellVersion: '3.0.0',
        maxShellVersion: '2.0.0',
      },
      invalid_key: fixture().fastRuntime['win32-x64'],
    },
    fullInstaller: {
      'win32-x64': {
        ...(fixture().fullInstaller['win32-x64'] as object),
        sha256: 'f'.repeat(63),
      },
      'linux-x64': fixture().fullInstaller['win32-x64'],
    },
  }));
  assert.ok(parsed);
  assert.equal(parsed.fastRuntime, undefined);
  for (const [key, entry] of Object.entries(parsed.fullInstaller)) {
    assert.equal(key, 'linux-x64');
    assert.equal(entry.sha256, FULL_SHA);
  }
});

test('rejects unsafe asset names and non-http URLs even when the hash is valid', () => {
  const base = fixture().fullInstaller['win32-x64'] as Record<string, unknown>;
  const parsed = parseUpdateManifest(fixture({
    fullInstaller: {
      'win32-x64': { ...base, assetName: '../app.exe' },
      'win32-arm64': { ...base, assetName: 'nested/app.exe' },
      'linux-x64': { ...base, url: 'file:///tmp/app.exe' },
      'linux-arm64': { ...base, url: 'https://user:pass@updates.example.com/app.exe' },
      'darwin-x64': { ...base, size: 1.5 },
      'darwin-arm64': { ...base, size: -1 },
    },
  }));
  assert.ok(parsed);
  assert.deepEqual(parsed.fullInstaller, {});
});

test('requires the fixed fast-runtime entry and a compatible shell range', () => {
  const base = fixture().fastRuntime['win32-x64'] as Record<string, unknown>;
  const parsed = parseUpdateManifest(fixture({
    fastRuntime: {
      'win32-x64': { ...base, entry: 'packages/api/dist/other.js' },
      'win32-arm64': { ...base, minShellVersion: '2.0' },
      'linux-x64': { ...base, maxShellVersion: 'latest' },
      'linux-arm64': { ...base, minShellVersion: '2.5.0', maxShellVersion: '2.4.9' },
      'darwin-x64': base,
      'darwin-arm64': {
        ...base,
        url: 'https://updates.example.com/runtime.zip',
        assetName: 'runtime.zip',
      },
    },
  }));
  assert.ok(parsed);
  assert.deepEqual(Object.keys(parsed.fastRuntime ?? {}), ['darwin-x64']);
});

test('accepts offset timestamps and rejects oversized field shapes', () => {
  assert.ok(parseUpdateManifest(fixture({ publishedAt: '2026-11-01T12:00:00+08:00' })));
  assert.equal(parseUpdateManifest(fixture({ releaseNotes: 42 })), null);
  assert.equal(parseUpdateManifest(fixture({ version: 150 })), null);
});
