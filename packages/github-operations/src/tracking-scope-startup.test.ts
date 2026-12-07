import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import { parse } from 'yaml';
import { withIndexedMemoryStorage } from '../test/indexed-memory-storage.js';
import { memoryStorage } from '../test/memory-storage.js';
import { createGitHubPluginModule } from './plugin-entrypoint.js';

const manifest = parse(await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8'));
const warning = 'Tracking ownership index is not ready; status reads retain the bounded scan fallback';

for (const [failure, expected] of [
  ['projection_missing', 'projection_missing'],
  ['untrusted/private-value', 'unknown'],
  [new Error('secret-provider-error'), 'preparation_failed'],
] as const) {
  test(`scope startup logs a bounded readiness reason: ${expected}`, async t => {
    const storage = withIndexedMemoryStorage(memoryStorage());
    storage.queryByLexPrefix = async () => ({ status: 'not_ready', reason: 'missing_state' });
    storage.rebuildLexIndex = async () => {
      if (failure instanceof Error) throw failure;
      return { status: 'not_ready', reason: failure };
    };
    const logs: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
    const reject = async (): Promise<never> => { throw new Error('Unexpected business operation'); };
    const host = { storage, pluginInstanceId: 'fixture', dataPath: '/unused-fixture',
      external: { endpoint: 'http://127.0.0.1:1', token: 'fixture' },
      config: { get: async () => undefined }, secrets: { get: async () => undefined },
      tasks: { get: async () => null, list: async () => [], create: reject, update: reject },
      threads: { get: async () => null, list: async () => [], readMessages: reject },
      members: { get: async () => null, list: async () => [] },
      messaging: { send: reject }, streams: { read: reject },
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
    } as unknown as ModulePluginHostShape;
    const active = await createGitHubPluginModule({ pollIntervalMs: 0,
      createProvider: () => ({ read: reject, selfLogin: () => undefined }),
    }).create(manifest).start(host);
    t.after(() => active.stop({ reason: 'test' }));
    assert.deepEqual(logs.find(entry => entry.message === warning), {
      level: 'warn', message: warning, fields: { reason: expected },
    });
    assert.doesNotMatch(JSON.stringify(logs), /untrusted|private-value|secret-provider-error/);
  });
}
