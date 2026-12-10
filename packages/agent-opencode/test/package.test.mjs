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
    ['opencode', ['acp']],
    ['opencode-run-json', ['cli']],
  ]);
  for (const adapterEntry of adapter.adapters) {
    assert.deepEqual(adapterEntry.operations, [
      'describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'catalog',
      ...(adapterEntry.carriers.includes('acp') ? ['fork', 'compact'] : []),
      'listLocalSessions', 'inspectLocalSession',
    ]);
  }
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
  for (const carrier of ['opencode', 'opencode-run-json']) {
    assert.deepEqual(await actions[carrier + '.catalog']({}, context), {
      status: 'live', models: [{ value: 'localproof/fixture', label: 'localproof/fixture' }],
    });
    assert.deepEqual(await actions[carrier + '.listLocalSessions']({ limit: 10 }, context), {
      sessions: [metadata], limited: false,
    });
    assert.deepEqual(await actions[carrier + '.inspectLocalSession']({ sessionId: metadata.sessionId }, context), metadata);
    assert.throws(() => actions[carrier + '.inspectLocalSession']({ sessionId: metadata.sessionId }, { signal }),
      /native history unavailable/);
  }
  await stop();
});
