import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const packages = {
  agy: { agy: ['google', ['cli', 'acp']] },
  'claude-code': { 'claude-code': ['anthropic', ['cli']], 'claude-sdk': ['anthropic', ['sdk']] },
  codex: { codex: ['openai', ['cli']], 'codex-app-server': ['openai', ['app_server']] },
  dsh: { dsh: ['acp', ['acp']] },
  kimi: { kimi: ['kimi', ['cli', 'acp']] },
  opencode: { opencode: ['opencode', ['acp']], 'opencode-run-json': ['opencode', ['cli']] },
  a2a: { a2a: ['a2a', ['cli']] },
};

// F306 native controls use the registered Host transport for verified archives.
// Some Workers also implement the protocol handling for their admitted control.
const hostControlOperations = new Set(['compact', 'status', 'fork', 'realtimeCompanion']);

for (const [name, expected] of Object.entries(packages)) {
  test(`official.agent-${name} activates all of its declared carriers`, async () => {
    const root = new URL(`../packages/agent-${name}/`, import.meta.url);
    const declaration = JSON.parse(await readFile(new URL('agent-adapter-v2.json', root), 'utf8'));
    assert.equal(declaration.protocolVersion, 2);
    assert.deepEqual(Object.fromEntries(declaration.adapters.map(({ id, clientId, carriers }) => [
      id, [clientId, carriers],
    ])), expected);

    const { default: plugin } = await import(new URL('src/index.mjs', root));
    const activation = await plugin.create().start();
    try {
      const actions = declaration.adapters.flatMap(({ id, operations }) =>
        operations
          .filter((operation) => !hostControlOperations.has(operation) ||
            (id === 'codex-app-server' && ['compact', 'fork', 'status'].includes(operation)) ||
            (id === 'opencode' && operation === 'compact'))
          .map((operation) => `${id}.${operation}`),
      );
      assert.deepEqual(Object.keys(activation.actions).sort(), actions.sort());
      for (const { id } of declaration.adapters) {
        const description = await activation.actions[`${id}.describe`]({});
        assert.equal(typeof description.title, 'string');
        if (id === 'claude-sdk') assert.equal(description.title, 'Claude Code SDK');
        const detection = await activation.actions[`${id}.detect`]({}, { signal: AbortSignal.timeout(2000) });
        assert.ok(['ready', 'not-installed', 'login-required', 'unavailable'].includes(detection.status));
      }
    } finally {
      await activation.stop?.();
    }
  });
}
