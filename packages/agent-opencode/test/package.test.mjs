import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';
import bundle from '../src/index.mjs';
import { readOpenCodeDefaults } from '../src/native-defaults.mjs';

const artifact = process.env.OPENCODE_PACKAGE_DIR;
const read = (file) =>
  readFile(artifact ? join(resolve(artifact), file) : new URL(`../${file}`, import.meta.url), 'utf8');

test('OpenCode package declares ACP and CLI in one agent-adapter package', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const adapter = JSON.parse(await read('agent-adapter-v2.json'));
  const manifest = await read('plugin.yaml');
  assert.equal(pkg.name, '@clowder-ai/agent-opencode');
  assert.match(manifest, /pluginId:\s*official\.agent-opencode/);
  assert.equal(adapter.protocolVersion, 2);
  assert.deepEqual(adapter.adapters.map(({ id, carriers }) => [id, carriers]), [
    ['opencode', ['acp', 'cli']],
  ]);
  assert.deepEqual(adapter.adapters[0].operations, [
    'describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'catalog',
    'fork', 'compact', 'listLocalSessions', 'inspectLocalSession',
  ]);
});

test('OpenCode keeps local and old official run-json aliases aligned', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const adapter = JSON.parse(await read('agent-adapter-v2.json'));
  const manifest = await read('plugin.yaml');
  const pluginId = /^pluginId:\s*(\S+)$/m.exec(manifest)?.[1];
  const [entry] = adapter.adapters;
  const local = 'plugin:local.agent-opencode-run-json-candidate/opencode-run-json';
  const official = 'plugin:official.agent-opencode/opencode-run-json';
  assert.equal(pluginId, 'official.agent-opencode');
  assert.equal(entry.id, 'opencode');
  assert.deepEqual(entry.carriers, ['acp', 'cli']);
  assert.deepEqual(entry.legacyRefs, [local, official]);
  assert.equal(new Set(entry.legacyRefs).size, 2);
  assert.equal(entry.legacyRefs[0], local, 'the local candidate alias stays first');
  assert.ok(!entry.legacyRefs.includes(`plugin:${pluginId}/${entry.id}`), 'the canonical contribution ref is not an alias');
  assert.ok(official.startsWith(`plugin:${pluginId}/`), 'the old official alias resolves within the same plugin');
  assert.ok(pkg.files.includes('agent-adapter-v2.json'), 'the production declaration is included in the package');
});

test('OpenCode ACP and CLI expose the same admitted local history actions', async () => {
  const { actions, stop } = bundle.create().start();
  await assert.rejects(actions['opencode.fork']({ sessionId: 'ses_native' }, {}), /unavailable/);
  const signal = new AbortController().signal;
  const metadata = {
    sessionId: 'ses_native', clientId: 'opencode', projectPath: 'G:/synthetic-workspace',
    firstPrompt: 'original', lastActivityAt: 10, turnCount: 1,
  };
  const context = {
    signal,
    nativeRuntime: {
      async readCatalog(received) {
        assert.equal(received, signal);
        return { models: [{ id: 'localproof/fixture' }] };
      },
      localSessions: {
        async list(limit, received) {
          assert.equal(limit, 10);
          assert.equal(received, signal);
          return { sessions: [metadata], limited: false };
        },
        async inspect(sessionId, received) {
          assert.equal(sessionId, metadata.sessionId);
          assert.equal(received, signal);
          return metadata;
        },
      },
    },
  };
  const catalog = await actions['opencode.catalog']({}, context);
  assert.equal(catalog.status, 'live');
  assert.deepEqual(catalog.models, [{ value: 'localproof/fixture', label: 'localproof/fixture' }]);
  assert.equal(catalog.defaultModelStatus, 'reported');
  assert.equal(catalog.defaultModel, 'localproof/fixture', 'a probed model list supplies a concrete default');
  assert.equal(catalog.defaultModelSource, 'catalog');
  assert.deepEqual(await actions['opencode.catalog']({}, { signal }), {
    status: 'unavailable', models: [], defaultModelStatus: 'unavailable',
  });
  assert.deepEqual(await actions['opencode.listLocalSessions']({ limit: 10 }, context), {
    sessions: [metadata], limited: false,
  });
  assert.deepEqual(await actions['opencode.inspectLocalSession']({ sessionId: metadata.sessionId }, context), metadata);
  assert.throws(() => actions['opencode.inspectLocalSession']({ sessionId: metadata.sessionId }, { signal }),
    /native history unavailable/);
  await stop();
});

test('OpenCode reports the highest-precedence native model and preserves lower-priority effort', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-catalog-'));
  const config = join(root, 'opencode');
  await mkdir(config);
  await writeFile(join(config, 'opencode.json'), '{"model":"localproof/base","reasoningEffort":"high"}');
  await writeFile(join(config, 'opencode.jsonc'), '{\n // native override\n "model":"localproof/active",\n}');
  assert.deepEqual(readOpenCodeDefaults({ XDG_CONFIG_HOME: root }), {
    model: 'localproof/active',
    effort: 'high',
  });
});

test('OpenCode does not report an unresolved model expression as a native model ID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-catalog-'));
  const config = join(root, 'opencode');
  await mkdir(config);
  await writeFile(join(config, 'opencode.json'), '{"model":"{file:private-model}"}');
  assert.deepEqual(readOpenCodeDefaults({ XDG_CONFIG_HOME: root }), {});
});

test('OpenCode reads a recent/default model from its local state file without credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-state-'));
  const state = join(root, 'opencode');
  await mkdir(state);
  await writeFile(
    join(state, 'model.json'),
    JSON.stringify({ recentModel: { providerID: 'localproof', modelID: 'state-active' } }),
  );
  assert.deepEqual(readOpenCodeDefaults({ XDG_STATE_HOME: root }), { model: 'localproof/state-active' });
});

test('a config model still outranks the local state file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-state-'));
  const config = join(root, 'config', 'opencode');
  const state = join(root, 'state', 'opencode');
  await mkdir(config, { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(join(config, 'opencode.json'), '{"model":"localproof/from-config"}');
  await writeFile(join(state, 'model.json'), JSON.stringify({ model: 'localproof/from-state' }));
  assert.deepEqual(readOpenCodeDefaults({ XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state') }), {
    model: 'localproof/from-config',
  });
});

test('the single OpenCode client routes the run-json carrier without a second client entrance', async () => {
  const { actions, stop } = bundle.create().start();
  const signal = new AbortController().signal;
  try {
    const opened = await actions['opencode.openSession'](
      { sessionId: 'ses_cli', carrier: 'cli', instructions: 'identity' },
      { signal, nativeRuntime: {} },
    );
    assert.equal(opened.ok, true);
    const events = await Array.fromAsync(actions['opencode.startTurn'](
      { sessionId: 'ses_cli', invocationId: 'turn-1', prompt: 'hello' },
      { signal, nativeRuntime: {} },
    ));
    assert.deepEqual(events, [{ type: 'done', outcome: 'failed', errorCode: 'opencode_native_failed' }]);
  } finally {
    await stop();
  }
});
