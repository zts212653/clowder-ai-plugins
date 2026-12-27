// Fault handling against a fake app-server (test/helpers/fake-app-server.mjs); no ZCode.app needed.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startBridge } from './helpers/acp-client.mjs';

const FAKE_APP_SERVER = fileURLToPath(new URL('./helpers/fake-app-server.mjs', import.meta.url));
const FAKE_BUILTIN = fileURLToPath(new URL('./helpers/fake-builtin.json', import.meta.url));

describe('fault handling (fake app-server)', { timeout: 120_000 }, () => {
  let base;
  let workspace;

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'zcode-acp-fault-'));
    workspace = join(base, 'workspace');
    mkdirSync(workspace);
    mkdirSync(join(base, 'desktop-home', '.zcode'), { recursive: true }); // fixture, never the real ~/.zcode
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  const launch = (name, faults = '', env = {}) => {
    const log = join(base, `${name}.methods`);
    const bridge = startBridge({
      args: ['--zcode-cli', FAKE_APP_SERVER, '--builtin-provider-config', FAKE_BUILTIN, '--data-dir', join(base, name), '--provider-template', 'anthropic'],
      env: { ZCODE_ACP_API_KEY: 'sk-fault-0000', FAKE_ZCODE_FAULTS: faults, FAKE_ZCODE_LOG: log, ...env },
      accountHome: join(base, 'desktop-home'),
    });
    const methods = () => {
      try {
        return readFileSync(log, 'utf8').trim().split('\n').filter((line) => !line.startsWith('pid '));
      } catch {
        return [];
      }
    };
    const appServerPid = () => (existsSync(log) ? Number(/^pid (\d+)$/m.exec(readFileSync(log, 'utf8'))?.[1]) || undefined : undefined);
    return { bridge, methods, appServerPid };
  };
  const open = async (bridge) => {
    await bridge.request('initialize', { protocolVersion: 1 });
    return (await bridge.request('session/new', { cwd: workspace, mcpServers: [] })).sessionId;
  };

  test('a failed ZCode close reaches the Host and keeps the session', async () => {
    const { bridge } = launch('close', 'close-error-once');
    try {
      const sessionId = await open(bridge);
      await assert.rejects(bridge.request('session/close', { sessionId }), /injected close failure/);
      assert.deepEqual(await bridge.request('session/set_mode', { sessionId, modeId: 'plan' }), {}, 'still known after the failed close');
      assert.deepEqual(await bridge.request('session/close', { sessionId }), {});
      await assert.rejects(bridge.request('session/set_mode', { sessionId, modeId: 'build' }), (error) => error.code === -32602, 'gone after a successful close');
    } finally {
      await bridge.close();
    }
  });

  test('whitespace-only chunks of text and reasoning are forwarded unchanged', async () => {
    const pieces = ['hello', ' ', 'world', '\n', '    ', 'code', '\n\n'];
    const deltas = ['reasoning_delta', 'text_delta'].flatMap((kind) => ['', ...pieces].map((piece) => [kind, piece]));
    const { bridge } = launch('whitespace', '', { FAKE_ZCODE_DELTAS: JSON.stringify(deltas) });
    try {
      const sessionId = await open(bridge);
      await bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] });
      for (const kind of ['agent_thought_chunk', 'agent_message_chunk']) {
        const chunks = bridge.updatesFor(sessionId).filter((update) => update.sessionUpdate === kind).map((update) => update.content.text);
        assert.deepEqual(chunks, pieces, kind);
      }
    } finally {
      await bridge.close();
    }
  });

  for (const fault of ['never-ready', 'hang-plugins']) {
    test(`stdin closed while the app-server is still starting (${fault}) leaves no process and no key file`, async () => {
      const { bridge, methods, appServerPid } = launch(`early-${fault}`, fault);
      bridge.request('initialize', { protocolVersion: 1 }).catch(() => {});
      const started = () => (fault === 'never-ready' ? appServerPid() : methods().includes('plugins/list'));
      for (let i = 0; i < 250 && !started(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      const pid = appServerPid();
      assert.ok(pid, 'the app-server was spawned');
      try {
        await bridge.close();
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the app-server is gone with the bridge');
        assert.deepEqual(readdirSync(join(base, `early-${fault}`, 'zcode-acp', 'run')), []);
      } finally {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    });
  }

  test('a prompt cancelled in the same write never reaches ZCode', async () => {
    const { bridge, methods } = launch('cancel');
    try {
      const sessionId = await open(bridge);
      const pending = bridge.inOneWrite(() => {
        const result = bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'never mind' }] });
        bridge.notify('session/cancel', { sessionId });
        return result;
      });
      assert.deepEqual(await pending, { stopReason: 'cancelled' });
      assert.ok(!methods().includes('session/send'), 'session/send was not issued');
      const next = await bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
      assert.deepEqual(next, { stopReason: 'end_turn' }, 'the next prompt runs normally');
      assert.equal(methods().filter((method) => method === 'session/send').length, 1);
    } finally {
      await bridge.close();
    }
  });

  test('close and resume of one session in one write run in order', async () => {
    const { bridge, methods } = launch('order');
    try {
      const sessionId = await open(bridge);
      const [closed, resumed] = await Promise.all(
        bridge.inOneWrite(() => [
          bridge.request('session/close', { sessionId }),
          bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: [] }),
        ]),
      );
      assert.deepEqual(closed, {});
      assert.equal(resumed.sessionId, sessionId);
      const log = methods();
      assert.ok(log.lastIndexOf('session/resume') > log.lastIndexOf('session/close'), 'resume really reopened after the close');
      assert.deepEqual(await bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'still there?' }] }), { stopReason: 'end_turn' });
    } finally {
      await bridge.close();
    }
  });

  test('a resume whose subscription failed is redone on retry, not reported as open', async () => {
    const { bridge, methods } = launch('subscribe', 'subscribe-error:2');
    try {
      const sessionId = await open(bridge); // subscribe #1
      assert.deepEqual(await bridge.request('session/close', { sessionId }), {});
      await assert.rejects(bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: [] }), /injected subscribe failure/);
      const resumed = await bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: [] });
      assert.equal(resumed.sessionId, sessionId);
      assert.equal(methods().filter((method) => method === 'session/subscribe').length, 3, 'the retry subscribed again');
    } finally {
      await bridge.close();
    }
  });

  test('while a rebind reopens the session, prompts and settings changes are refused, not forwarded', async () => {
    const { bridge, methods } = launch('rebind', 'close-delay:800');
    try {
      const sessionId = await open(bridge);
      const newServers = [{ name: 'other', command: process.execPath, args: ['-e', ''], env: [] }];
      const rebinding = bridge.request('session/resume', { sessionId, cwd: workspace, mcpServers: newServers });
      rebinding.catch(() => {}); // awaited below; keeps an earlier assertion failure from being masked
      for (let i = 0; i < 250 && !methods().includes('session/close'); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(methods().includes('session/close'), 'the rebind is closing the old session');
      const busy = (error) => error.code === -32600 && /reopening/.test(error.message);
      await assert.rejects(bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'too early' }] }), busy);
      await assert.rejects(bridge.request('session/set_mode', { sessionId, modeId: 'plan' }), busy);
      assert.equal((await rebinding).sessionId, sessionId);
      const log = methods();
      assert.deepEqual(log.slice(log.indexOf('session/close')), ['session/close', 'session/resume', 'session/subscribe'], 'nothing reached the closing session');
      assert.deepEqual(await bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'now' }] }), { stopReason: 'end_turn' });
    } finally {
      await bridge.close();
    }
  });

  test('the guard always protects the account home; there is no option to swap it', async () => {
    const accountHome = join(base, 'account-home'); // stands in for the real account (test preload)
    mkdirSync(join(accountHome, '.zcode'), { recursive: true });
    const bridge = startBridge({
      args: ['--zcode-cli', FAKE_APP_SERVER, '--builtin-provider-config', FAKE_BUILTIN, '--data-dir', accountHome],
      env: { ZCODE_ACP_API_KEY: 'sk-fault-0000' },
      accountHome,
    });
    try {
      await assert.rejects(bridge.request('initialize', { protocolVersion: 1 }), /share storage with the desktop ZCode data/);
    } finally {
      await bridge.close();
    }
    const swapped = startBridge({
      args: ['--zcode-cli', FAKE_APP_SERVER, '--builtin-provider-config', FAKE_BUILTIN, '--data-dir', accountHome, '--desktop-home', join(base, 'elsewhere')],
      env: { ZCODE_ACP_API_KEY: 'sk-fault-0000' },
      accountHome,
    });
    assert.equal((await swapped.exited).code, 2, '--desktop-home is not an option');
    assert.equal(existsSync(join(accountHome, 'zcode-acp')), false, 'nothing created in the protected home');
  });

  test('an app-server crash fails the running prompt and ends the bridge with code 1', async () => {
    const { bridge } = launch('crash', 'crash-on-send');
    const sessionId = await open(bridge);
    await assert.rejects(bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'boom' }] }));
    assert.deepEqual(await bridge.exited, { code: 1, signal: null });
    assert.match(bridge.stderr(), /exited unexpectedly/);
  });
});
