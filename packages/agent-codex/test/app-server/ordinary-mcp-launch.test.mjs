import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyLaunchRecipe } from '../../src/app-server/launch-recipe.mjs';
import { projectNativeMcp } from '../../src/app-server/mcp-inventory.mjs';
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
    nativeMcp: { legacy: false, definitions: [] },
  };
  const env = {};
  const args = applyLaunchRecipe([], {
    kind: 'ordinary',
    memberMcp,
    settings: {},
    effectScripts: { effects: '/fixture/effects.mjs', secrets: '/fixture/secrets.mjs' },
  }, env);
  assert.deepEqual(args.slice(0, 2), ['app-server', '--stdio']);
  assert.ok(args.includes('model_provider="openai"'));
  assert.ok(args.includes('forced_login_method="chatgpt"'));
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

const repl = { name: 'node_repl', commandAndArgsOnly: false, verifiedDesktopNodeRepl: true };
const memory = { name: 'magpie-memory', commandAndArgsOnly: true };

test('the signed adapter owns the legacy inventory and disables every ambient sibling', () => {
  const disabled = ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'];
  assert.deepEqual(projectNativeMcp({ legacy: false, definitions: [repl, memory] }), { inventory: [], disabled });
  assert.deepEqual(projectNativeMcp({ legacy: true, definitions: [repl, memory] }), {
    inventory: [{ name: 'node_repl', toolNames: ['js', 'js_add_node_module_dir', 'js_reset', 'turn_ended'] }],
    disabled: disabled.filter((name) => name !== 'node_repl'),
  });
  for (const definitions of [
    [null], [{ ...repl, verifiedDesktopNodeRepl: false }], [{ ...repl, name: 'codex/node_repl' }],
    [repl, { name: 'unapproved' }], [repl, { ...memory, commandAndArgsOnly: false }],
  ]) {
    assert.equal(projectNativeMcp({ legacy: true, definitions }), undefined);
  }
});

test('a signed Node REPL launch rebinds only the exact private environment into shell-excluded aliases', () => {
  const keys = [
    'BROWSER_USE_AVAILABLE_BACKENDS', 'BROWSER_USE_CODEX_APP_BUILD_FLAVOR', 'BROWSER_USE_CODEX_APP_VERSION',
    'BROWSER_USE_TINYSKY_ENABLED', 'CODEX_CLI_PATH', 'CODEX_HOME', 'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
    'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME', 'NODE_REPL_INSTRUCTIONS_USE_CASE_COMPUTER_USE',
    'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS', 'NODE_REPL_NODE_MODULE_DIRS', 'NODE_REPL_NODE_PATH',
    'NODE_REPL_TRUSTED_CODE_PATHS', 'NODE_REPL_TRUSTED_SERVICES', 'NODE_REPL_UNTRUSTED_ENV_ALLOWLIST',
    'SKY_CUA_NATIVE_PIPE', 'SKY_CUA_NATIVE_PIPE_DIRECTORY',
  ];
  const slots = Object.fromEntries(keys.map((name, index) => [name, 'CLOWDER_NATIVE_MCP_SLOT_' + index]));
  const environment = Object.fromEntries(keys.map((name) => [slots[name], 'private-for-' + name]));
  const nativeMcp = { legacy: true, definitions: [repl] };
  const legacy = { command: 'C:/fixture/authorized-node-repl.exe', cwd: 'C:/fixture/worktree', helper: 'C:/fixture/signed-helper.mjs', slots };
  const settings = projectOrdinaryMcp({ servers: {}, shellExclusions: ['EXISTING'], nativeMcp, legacy }, environment);
  const config = settings.mcp_servers.node_repl;
  assert.deepEqual(config.args.slice(0, 2), [legacy.helper, legacy.command]);
  assert.equal(config.cwd, legacy.cwd);
  assert.deepEqual(config.env_vars, keys.map((name) => config.args[2] + name));
  assert.deepEqual(settings.shell_environment_policy.exclude, ['EXISTING', ...config.env_vars]);
  assert.deepEqual(environment, Object.fromEntries(keys.map((name) => [config.args[2] + name, 'private-for-' + name])));
  assert.doesNotMatch(JSON.stringify(settings), /private-for-/);
  assert.throws(() => projectOrdinaryMcp({ servers: {}, shellExclusions: [], nativeMcp, legacy }, {}), /configuration_unavailable/);
});
