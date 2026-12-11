import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';
import bundle from '../src/index.mjs';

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
  assert.deepEqual(await actions['opencode.listLocalSessions']({ limit: 10 }, context), {
    sessions: [metadata], limited: false,
  });
  assert.deepEqual(await actions['opencode.inspectLocalSession']({ sessionId: metadata.sessionId }, context), metadata);
  assert.throws(() => actions['opencode.inspectLocalSession']({ sessionId: metadata.sessionId }, { signal }),
    /native history unavailable/);
  await stop();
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
