import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const [, , hostPath, archivePath, expectedSha256, fixturePath] = process.argv;
assert.ok(hostPath && archivePath && /^[0-9a-f]{64}$/i.test(expectedSha256 ?? ''),
  'Usage: node test/manager-fixture.mjs <built Host root> <archive> <expected SHA-256> [fake CLI fixture]');
const host = await realpath(hostPath);
const archive = await realpath(archivePath);
const fixture = await realpath(fixturePath ?? join(host, 'packages/api/test/fixtures/fake-claude-sdk-external.cjs'));
const bytes = await readFile(archive);
assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedSha256.toLowerCase());
const digest = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const projectRoot = await mkdtemp(join(tmpdir(), 'clowder-claude-sdk-manager-'));
process.env.LOG_DIR = join(projectRoot, 'logs');
const api = join(host, 'packages/api');
const load = (path) => import(pathToFileURL(join(api, path)).href);
const [
  { createDormantPluginRuntimeComposition, createPluginManagerRuntimeComposition },
  { SessionImplementationRegistry },
  { RegisteredSessionAgentService },
  { MessageStore },
  { validateManifest },
] = await Promise.all([
  load('dist/domains/plugin/index.js'),
  load('dist/domains/cats/services/agents/session-contract/implementation-registry.js'),
  load('dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js'),
  load('dist/domains/cats/services/stores/ports/MessageStore.js'),
  load('node_modules/@clowder-ai/plugin-contract/dist/index.js'),
]);
const ref = { pluginId: 'local.agent-claude-code-sdk-candidate', contributionId: 'claude-sdk' };
const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
const systemPrompt = 'Fixture identity';
const hostSessionId = 'host-session';
const first = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--model', 'fixture'];
const policy = ['--tools', '', '--setting-sources=', '--strict-mcp-config', '--permission-mode', 'plan'];
const approvedArgv = new Map([
  ['turn-hello', [...first, ...policy]],
  ['turn-resume', [...first, '--resume=' + nativeId, ...policy]],
]);

test('Manager installs the bundled SDK and the Host grants only digest-matched first and resume turns', { timeout: 90_000 }, async (t) => {
  const registry = new SessionImplementationRegistry();
  const children = [];
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    agentSessionImplementations: registry,
    messageStore: new MessageStore(),
    contract: { manifestContractRange: '0.4.0-candidate.2', validateManifest },
    resolveAgentAdapterV2Transport({ instance }, declaration, invokeModule) {
      if (instance.pluginId !== ref.pluginId || instance.packageDigest !== digest || declaration.id !== ref.contributionId) return;
      return (action, params, signal) => {
        const args = action === 'startTurn' && approvedArgv.get(params.invocationId);
        if (!args) return invokeModule(action, params, signal);
        let opened = false;
        return invokeModule(action, params, signal, {
          async openProcess(request, spawnSignal) {
            assert.equal(opened, false);
            assert.equal(params.sessionId, hostSessionId);
            assert.deepEqual(request, { hostSessionId, args });
            spawnSignal.throwIfAborted();
            opened = true;
            const child = spawn(process.execPath, [fixture, ...args], {
              cwd: projectRoot,
              env: { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
              stdio: 'pipe',
              windowsHide: true,
            });
            const closed = once(child, 'close');
            children.push({ child, closed, args });
            return {
              stdout: child.stdout,
              stderr: child.stderr,
              exit: (async function* () {
                const [code, signal] = await closed;
                yield { code, signal };
              })(),
              write: (chunk) => new Promise((resolve, reject) => {
                child.stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
              }),
              async endInput() { child.stdin.end(); },
              async terminate() { child.kill(); await closed; },
            };
          },
        });
      };
    },
  });
  t.after(() => runtime.shutdown('claude-sdk-manager-fixture'));
  t.after(async () => {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(children.map(({ closed }) => closed));
  });
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: [],
    catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
  });
  await manager.install({ source: { kind: 'local-archive', path: archive } });
  const toggle = async (enabled) => {
    const { plugin } = await manager.get(ref.pluginId);
    return manager.setEnabled(ref.pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
  };
  const cat = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
  const invoke = (prompt, options) => Array.fromAsync(cat.invoke(prompt, {
    hostSessionId,
    invocationId: 'turn-' + prompt,
    workingDirectory: projectRoot,
    executionPreferences: { model: 'fixture' },
    systemPrompt,
    ...options,
  }));
  assert.equal(registry.has(ref), false);
  assert.equal((await invoke('disabled')).at(-1).errorCode, 'session_implementation_unavailable');
  assert.equal(children.length, 0);
  await toggle(true);
  assert.equal(registry.has(ref), true);
  assert.equal((await invoke('no-grant')).at(-1).errorCode, 'claude_sdk_session_unavailable');
  assert.equal(children.length, 0);
  for (const [prompt, options] of [['hello'], ['resume', { sessionId: nativeId }]]) {
    const events = await invoke(prompt, options);
    assert.equal(events.find(({ type }) => type === 'text')?.content, 'external-runtime-used', JSON.stringify(events));
    assert.equal(events.at(-1).errorCode, undefined);
    assert.equal(events.at(-1).metadata.sessionId, nativeId);
  }
  assert.deepEqual(children.map(({ args }) => args), Array.from(approvedArgv.values()));
  assert.deepEqual(await Promise.all(children.map(({ closed }) => closed)), [[0, null], [0, null]]);
  await toggle(false);
  assert.equal(registry.has(ref), false);
  assert.equal((await invoke('disabled-again')).at(-1).errorCode, 'session_implementation_unavailable');
});
