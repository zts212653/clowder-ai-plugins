import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse, stringify } from 'smol-toml';
import { ensureKimiSecretHooks } from '../src/kimi-native-secret-hooks.ts';

const script = 'fixture-hook-path.mjs';

test('Kimi hooks preserve native credentials, user hooks and bytes across idempotent installs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secret-kimi-config-'));
  const native = join(root, '.kimi-code');
  const path = join(native, 'config.toml');
  const original =
    '# owner comment\n[provider]\napi_key = "fixture-private"\n[[hooks]]\nevent="PreToolUse"\ncommand="owner-check"\n';
  try {
    await mkdir(native);
    await writeFile(path, original, { mode: 0o600 });
    await ensureKimiSecretHooks(path, script);
    const first = await readFile(path, 'utf8');
    assert.ok(first.startsWith(original));
    const config = parse(first);
    assert.deepEqual(config.provider, { api_key: 'fixture-private' });
    assert.equal(config.hooks.length, 3);
    await ensureKimiSecretHooks(path, script);
    assert.equal(await readFile(path, 'utf8'), first);
    if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o777, 0o600);
    await writeFile(path, `${first}\n[owner_settings]\nkeep = true\n`);
    await ensureKimiSecretHooks(path, script);
    const updated = parse(await readFile(path, 'utf8'));
    assert.deepEqual(updated.owner_settings, { keep: true });
    await writeFile(path, stringify(updated)); // Native settings saves may remove comment markers.
    await ensureKimiSecretHooks(path, script);
    assert.equal(parse(await readFile(path, 'utf8')).hooks.length, 3);
    const canonical = await readFile(path, 'utf8');
    await writeFile(join(native, '.cat-cafe-secret-hooks.lock'), 'other writer');
    await assert.rejects(ensureKimiSecretHooks(path, script), /secret_hook_config_busy/);
    assert.equal(await readFile(path, 'utf8'), canonical);
    await rm(join(native, '.cat-cafe-secret-hooks.lock'));
    await rm(path);
    await writeFile(join(root, 'owner-config'), original);
    await link(join(root, 'owner-config'), path);
    await assert.rejects(ensureKimiSecretHooks(path, script), /secret_hook_config_unsafe/);
    assert.equal(await readFile(join(root, 'owner-config'), 'utf8'), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Kimi inline hook arrays retain their existing hooks and unrelated auth settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secret-kimi-inline-'));
  try {
    for (const hooks of ['[]', '[{event="PreToolUse",command="owner-check"}]']) {
      await writeFile(join(root, 'config.toml'), `hooks = ${hooks}\n[providers.owner]\napi_key="fixture-owner"\n`);
      await ensureKimiSecretHooks(join(root, 'config.toml'), script);
      const config = parse(await readFile(join(root, 'config.toml'), 'utf8'));
      assert.deepEqual(config.providers, { owner: { api_key: 'fixture-owner' } });
      assert.equal(config.hooks.length, hooks === '[]' ? 2 : 3);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('concurrent native Kimi registrations serialize a first install without dropping either member', async () => {
  const root = await mkdtemp(join(tmpdir(), 'secret-kimi-concurrent-'));
  try {
    const installs = await Promise.allSettled(
      Array.from({ length: 3 }, () => ensureKimiSecretHooks(join(root, 'config.toml'), script)),
    );
    assert.ok(installs.every((result) => result.status === 'fulfilled'));
    assert.equal(parse(await readFile(join(root, 'config.toml'), 'utf8')).hooks.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
