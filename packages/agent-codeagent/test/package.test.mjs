import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { validateManifest } from '../../plugin-contract/dist/index.js';

const artifact = process.env.CODEAGENT_PACKAGE_DIR;
const base = artifact ? resolve(artifact) : undefined;
const read = (file) =>
  readFile(base ? join(base, file) : new URL(`../${file}`, import.meta.url), 'utf8');
const exists = async (file) => {
  await access(base ? join(base, file) : new URL(`../${file}`, import.meta.url));
};

function proseOf(text) {
  return text
    .replace(/^\[[^\]\n]+\]\(README(?:\.en)?\.md\)\r?$/gmu, '')
    .replace(/```[\s\S]*?```|`[^`]*`/gu, '');
}

test('CodeAgent package declares the dual adapter contract', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const manifestText = await read('plugin.yaml');
  const manifest = parse(manifestText);
  const adapter = JSON.parse(await read('agent-adapter-v2.json'));

  assert.equal(pkg.name, '@clowder-ai/agent-codeagent');
  assert.equal(pkg.version, '0.2.0-alpha.1');
  assert.equal(pkg.exports['.'], './dist/entrypoint.mjs');
  assert.equal(pkg.exports['./manifest'], './plugin.yaml');
  assert.equal(pkg.scripts.build, 'node ../../scripts/build-acp-agent.mjs --native-helper --entry=cli-helper:src/cli/helper.mjs');
  assert.ok(pkg.files.includes('README.en.md'));

  const validation = validateManifest(manifest);
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));
  assert.equal(manifest.pluginId, 'official.agent-codeagent');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.runtime.entrypoint, 'dist/entrypoint.mjs');
  assert.deepEqual(
    manifest.features.map(({ id }) => id),
    ['codeagent', 'codeagent-cli'],
  );

  assert.equal(adapter.protocolVersion, 2);
  assert.deepEqual(
    adapter.adapters.map(({ id, clientId, carriers }) => [id, clientId, carriers]),
    [
      ['codeagent', 'codeagent', ['app_server']],
      ['codeagent-cli', 'codeagent', ['cli']],
    ],
  );
  for (const entry of adapter.adapters) {
    assert.equal(entry.profileScope, 'member');
    assert.equal(entry.sessionLifetime, 'turn');
    assert.equal(entry.sessionIdPattern, '^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$');
    assert.ok(entry.launchPlan.length > 0);
    for (const plan of entry.launchPlan) {
      assert.equal(plan.executable.source, 'packageNode');
      assert.match(plan.executable.command, /^dist\/(?:native|cli)-helper\.mjs$/);
      assert.equal(plan.transport, 'stdio');
    }
  }
  assert.deepEqual(adapter.adapters[0].operations, [
    'describe',
    'detect',
    'openSession',
    'startTurn',
    'cancel',
    'release',
    'catalog',
    'compact',
    'listLocalSessions',
    'inspectLocalSession',
  ]);
  assert.deepEqual(adapter.adapters[1].operations, [
    'describe',
    'detect',
    'openSession',
    'startTurn',
    'cancel',
    'release',
    'catalog',
    'listLocalSessions',
    'inspectLocalSession',
  ]);
});

test('CodeAgent package ships parallel Chinese and English guides', async () => {
  const chinese = await read('README.md');
  const english = await read('README.en.md');
  assert.match(chinese.split('\n')[0], /\p{Script=Han}/u);
  assert.ok(!chinese.startsWith('---\n'));
  assert.ok(!english.startsWith('---\n'));
  assert.ok(chinese.includes('](README.en.md)'));
  assert.ok(english.includes('](README.md)'));
  assert.doesNotMatch(proseOf(english), /\p{Script=Han}/u);
  assert.doesNotMatch(proseOf(chinese), /^[A-Za-z][A-Za-z ,/()-]{30,}[.!]?$/mu);
});

test('CodeAgent package files are present in the packaged artifact', { skip: !artifact }, async () => {
  const pkg = JSON.parse(await read('package.json'));
  for (const file of pkg.files) await exists(file);
  for (const entry of ['dist/entrypoint.mjs', 'dist/native-helper.mjs', 'dist/cli-helper.mjs']) {
    await exists(entry);
  }
});
