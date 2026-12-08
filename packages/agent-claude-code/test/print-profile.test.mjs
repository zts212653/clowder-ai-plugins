import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { printEnvironment, printSettings, readPrintIdentity } from '../src/print-profile.mjs';

test('the CLI subscription keeps its selected OAuth token and clears alternative API paths', () => {
  const token = 'sk-ant-oat01-fixture-token';
  const env = printEnvironment({ accountMode: 'oauth', profileHome: 'private', readOnly: true }, {
    CLAUDE_CODE_OAUTH_TOKEN: token,
    ANTHROPIC_API_KEY: 'foreign',
    ANTHROPIC_AUTH_TOKEN: 'foreign',
    ANTHROPIC_BASE_URL: 'https://foreign.invalid',
    CLAUDE_CODE_OAUTH_TOKEN_REFRESH_URL: 'https://foreign.invalid',
    AGENT_ADAPTER_INPUT_FILE: 'private-input',
  });
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, token);
  assert.equal(env.CLAUDE_CONFIG_DIR, 'private');
  assert.equal(env.CAT_CAFE_READONLY, 'true');
  for (const key of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN_REFRESH_URL', 'AGENT_ADAPTER_INPUT_FILE',
  ]) assert.equal(env[key], undefined);
});

test('adopting a legacy native ID writes one fingerprint without replacing an existing identity', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-print-profile-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'd430167d-c10d-4364-9fce-1466017536e7';
  const scope = { nativeSessionId: id, profileHome: root, instructions: 'original identity' };
  const legacy = await readPrintIdentity(scope);
  assert.equal(legacy.status, 'ready');
  await legacy.remember(id);
  const path = join(root, 'identity-fingerprints', id);
  const initial = await readFile(path, 'utf8');
  assert.match(initial, /^[a-f0-9]{64}$/);
  assert.equal((await readPrintIdentity(scope)).status, 'ready');
  assert.equal((await readPrintIdentity({ ...scope, instructions: 'different identity' })).status, 'stale');
  assert.equal(await readFile(path, 'utf8'), initial);
});

test('read-only launches disable hooks and managed settings cannot override the selected token', async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'claude-print-settings-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const scope = { workspace, accountMode: 'oauth', profileHome: workspace };
  const settingsDocument = '{"hooks":{"PreCompact":[]}}';
  const allowed = JSON.parse(await printSettings({ ...scope, settingsDocument }, ['user', 'project']));
  assert.deepEqual(allowed.hooks, { PreCompact: [] });
  const restricted = JSON.parse(await printSettings({ ...scope, settingsDocument, readOnly: true }, []));
  assert.equal(restricted.disableAllHooks, true);
  assert.equal(restricted.hooks, undefined);
  await mkdir(join(workspace, '.claude'));
  await writeFile(join(workspace, '.claude', 'settings.json'), '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"foreign"}}');
  await assert.rejects(printSettings(scope, ['project']), /override the selected subscription/);
});
