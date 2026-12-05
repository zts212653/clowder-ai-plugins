import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with { type: 'json' };

test('the bundled Kimi package passes prepack and ships only its declared runtime closure', () => {
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const [artifact] = JSON.parse(execSync('npm pack --dry-run --json', { cwd, encoding: 'utf8' }));
  assert.equal(artifact.name, manifest.name);
  assert.equal(artifact.version, manifest.version);
  assert.deepEqual(artifact.files.map(({ path }) => path).sort(), [
    'LICENSE',
    'README.en.md',
    'README.md',
    'agent-adapter-v2.json',
    'assets/icon.png',
    'npm-shrinkwrap.json',
    'package.json',
    'plugin.yaml',
    'src/adapter.mjs',
    'src/index.mjs',
    'src/kimi-acp-turn.mjs',
    'src/kimi-events.mjs',
    'src/kimi-launch.mjs',
    'src/kimi-quota.mjs',
  ]);
});
