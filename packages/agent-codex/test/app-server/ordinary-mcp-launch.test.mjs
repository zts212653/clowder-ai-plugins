import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyLaunchRecipe } from '../../src/app-server/launch-recipe.mjs';
import { projectOrdinaryMcp } from '../../src/app-server/ordinary-mcp.mjs';

test('the signed launch keeps MCP values out of config, argv and shell inheritance', () => {
  const credential = 'fixture-private-host-token';
  const memberMcp = {
    servers: {
      'cat-cafe.collab': {
        type: 'http',
        url: 'http://127.0.0.1:8080/mcp/collab',
        enabled: true,
        headers: { 'x-invocation-id': 'fixture-invocation', 'x-callback-token': credential },
        default_tools_approval_mode: 'approve',
      },
      'cat-cafe': { command: 'echo', args: ['disabled'], enabled: false },
    },
    shellExclusions: ['EXISTING_EXCLUSION'],
    disabledNative: { node_repl: { enabled: false } },
  };
  const env = {};
  const args = applyLaunchRecipe([], {
    kind: 'ordinary',
    memberMcp,
    settings: {},
    effectScripts: { effects: '/fixture/effects.mjs', secrets: '/fixture/secrets.mjs' },
  }, env);
  const mcp = args.find((arg) => arg.startsWith('mcp_servers='));
  const policy = args.find((arg) => arg.startsWith('shell_environment_policy='));
  assert.ok(mcp.includes('"cat-cafe.collab"'));
  assert.ok(mcp.includes('"x-callback-token"="CLOWDER_CODEX_V2_MCP_HEADER_1"'));
  assert.doesNotMatch(args.join(' '), /fixture-private-host-token|fixture-invocation/);
  assert.ok(policy.includes('"EXISTING_EXCLUSION","CLOWDER_CODEX_V2_MCP_HEADER_0","CLOWDER_CODEX_V2_MCP_HEADER_1"'));
  assert.deepEqual(env, {
    CLOWDER_CODEX_V2_MCP_HEADER_0: 'fixture-invocation',
    CLOWDER_CODEX_V2_MCP_HEADER_1: credential,
  });
});

test('the signed recipe rejects borrowed environment names or private stdio transport', () => {
  for (const external of [
    { command: 'external-child', env: { SECRET: 'private' } },
    { type: 'http', url: 'https://example.invalid', env_http_headers: { authorization: 'OPENAI_API_KEY' } },
  ]) {
    assert.throws(() => projectOrdinaryMcp({ servers: { external }, shellExclusions: [] }, {}), /transport_unavailable/);
  }
});
