import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as idle } from 'node:timers/promises';
import { channels } from '../runtime/access/channels.js';
import { cloudLogin } from '../runtime/access/cloud-login.js';
import * as ssh from '../runtime/access/server.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clowder-channel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let address: string | undefined;
  const targets: string[] = [];
  const gateway = {
    async listen(port: number, beforeSwitch: () => void, bind: string) {
      if (port === 48001) throw Object.assign(new Error('occupied'), { code: 'EADDRINUSE' });
      beforeSwitch();
      const target = 'http://' + bind + ':' + port;
      targets.push(target);
      return target;
    },
    publish(origin?: string) {
      address = origin;
    },
    unlisten() {
      address = undefined;
    },
  };
  const create = (providers: object) => channels({ dir }, dir, gateway, () => {}, providers);
  return { dir, create, targets, origin: () => address };
}
function processDouble() {
  const { promise: exited, resolve } = Promise.withResolvers<{ code: number }>();
  const finish = (code = 0) => resolve({ code });
  return { exited, finish, stop: async () => finish(), kill: () => finish(1) };
}

test('LAN selection, occupied port, live switch, restart, removed interface and explicit stop', async (t) => {
  const { create, origin, targets } = fixture(t);
  const address = '192.168.5.6';
  const providers = { lan: () => [{ name: 'Wi-Fi', address }] };
  const driver = create(providers);
  await driver.start({ kind: 'lan', address });
  assert.equal(origin(), 'http://192.168.5.6:48126');
  await assert.rejects(driver.start({ kind: 'lan', address }));
  await assert.rejects(driver.configure(48001));
  assert.equal(origin(), 'http://192.168.5.6:48126');
  await driver.configure(48002);
  assert.equal(origin(), 'http://192.168.5.6:48002');
  await driver.stop(true);
  const restart = create(providers);
  await restart.restore();
  assert.equal(origin(), 'http://192.168.5.6:48002');
  await restart.stop(true);
  const changed = create({ lan: () => [] });
  await assert.rejects(changed.restore());
  assert.equal(origin(), undefined);
  assert.equal(changed.memberStatus().restoreEnabled, true);
  await changed.stop();
  await create(providers).restore();
  assert.equal(origin(), undefined);
  assert.equal(targets.length, 3);
});

test('Cloudflare login uses an isolated home, rejects bad certificates and cancels a running login', async (t) => {
  const { dir } = fixture(t);
  let child = processDouble();
  let home = '';
  const login = cloudLogin(dir, (tool: string, args: string[], opts: { home: string; cwd: string }) => {
    assert.equal(tool, 'cloudflared');
    assert.deepEqual(args, ['tunnel', 'login']);
    assert.equal(opts.home, opts.cwd);
    home = opts.home;
    mkdirSync(join(home, '.cloudflared'));
    return child;
  });
  login.start();
  login.start();
  assert.equal(login.status(), 'waiting');
  child.finish();
  await idle();
  assert.equal(login.status(), 'failed');
  assert.equal(existsSync(home), false);
  child = processDouble();
  login.start();
  const zoneID = 'a'.repeat(32);
  const data = Buffer.from(JSON.stringify({ zoneID, apiToken: 'fixture' })).toString('base64');
  writeFileSync(
    join(home, '.cloudflared', 'cert.pem'),
    '-----BEGIN ARGO TUNNEL TOKEN-----\n' + data + '\n-----END ARGO TUNNEL TOKEN-----',
  );
  child.finish();
  await idle();
  assert.equal(login.status(), 'ready');
  assert.ok(existsSync(join(dir, 'certs', zoneID + '.pem')));
  child = processDouble();
  login.start();
  await login.cancel();
  assert.equal(login.status(), 'idle');
  assert.equal(existsSync(home), false);
});

test('Cloudflare creates once, retries DNS, isolates ingress and restores using saved credentials', async (t) => {
  const { dir, create, origin } = fixture(t);
  const id = '12345678-1234-1234-1234-123456789abc';
  const hostname = 'cats.example.com';
  const calls: string[] = [];
  let failRoute = true;
  let running = processDouble();
  const providers = {
    onPath: () => true,
    plan: async (_dir: string, domain: string, saved?: string) => {
      assert.equal(domain, hostname);
      return { id: saved, needsDns: true, cert: 'fixture.pem' };
    },
    launch: (tool: string, args: string[], options: { onLine: (s: string) => void }) => {
      assert.equal(tool, 'cloudflared');
      const action = args.find((a) => ['create', 'route', 'run'].includes(a))!;
      calls.push(action);
      const child = processDouble();
      if (action === 'run') {
        running = child;
        return child;
      }
      if (action === 'create') {
        mkdirSync(join(dir, 'certs'));
        writeFileSync(join(dir, 'certs', id + '.json'), '{}');
        options.onLine(JSON.stringify({ id }));
      }
      child.finish(action === 'route' && failRoute ? 1 : 0);
      return child;
    },
  };
  const driver = create(providers);
  await assert.rejects(driver.start({ kind: 'named', hostname }));
  assert.equal(origin(), undefined);
  failRoute = false;
  await driver.start({ kind: 'named', hostname });
  assert.deepEqual(calls, ['create', 'route', 'route', 'run']);
  assert.equal(origin(), 'https://cats.example.com');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'ingress.yml'), 'utf8')).ingress, [
    { hostname, service: 'http://127.0.0.1:48126' },
    { service: 'http_status:404' },
  ]);
  assert.ok(!JSON.stringify(driver.memberStatus()).includes(id));
  await driver.stop(true);
  const restart = create({ ...providers, plan: () => assert.fail('unexpected API call') });
  await restart.restore();
  assert.equal(origin(), 'https://cats.example.com');
  running.finish(1);
  await idle();
  assert.equal(origin(), undefined);
  assert.match(restart.memberStatus().error, /cloudflared/);
});

test('existing proxy selection only forwards, with no deployment, and redacts SSH credentials', async (t) => {
  const { dir, create, origin } = fixture(t);
  const events: string[] = [];
  const driver = create({
    ssh: {
      ...ssh,
      probe: async () => events.push('probe'),
      publicAddress: async () => '203.0.113.2',
      inspect: async () => ({ sites: [{ host: 'cats.example', port: 8443, upstream: 19000 }], listening: new Set() }),
      portFree: async () => events.push('port'),
      deploy: () => assert.fail('no deployment'),
      undeploy: () => assert.fail('no changes'),
      forward: (args: string[], cwd: string, remotePort: number, target: string) => {
        assert.deepEqual(args, ['owner@mybox']);
        assert.equal(cwd, dir);
        assert.equal(remotePort, 19000);
        assert.equal(target, 'http://127.0.0.1:48126');
        events.push('forward');
        return processDouble();
      },
    },
  });
  const command = 'ssh owner@mybox';
  const suggested = await driver.inspect(command);
  assert.equal(suggested.detected, true);
  await driver.attach({ ...suggested, command });
  await driver.start({ kind: 'server' });
  assert.equal(origin(), 'https://cats.example:8443');
  assert.ok(!JSON.stringify(driver.memberStatus()).includes('owner'));
  await assert.rejects(driver.undeploy());
  await driver.stop();
  await driver.undeploy();
  assert.equal(driver.status().server, undefined);
  assert.deepEqual(events, ['probe', 'probe', 'port', 'forward']);
});

test('managed deployment progress is observable and unloading cancels a pending probe', async (t) => {
  const { create, origin } = fixture(t);
  const provider = {
    ...ssh,
    probe: async () => {},
    publicAddress: async () => '203.0.113.2',
    deploy: async (_args: string[], _dir: string, _host: string, _port: number, step: (name: string) => void) =>
      step('certificate'),
    forward: () => processDouble(),
  };
  const driver = create({ ssh: provider });
  driver.deploy('ssh newbox');
  assert.equal(driver.memberStatus().deploying.step, 'probe');
  await idle();
  assert.equal(driver.memberStatus().server.managed, true);
  await driver.start({ kind: 'server' });
  assert.match(origin()!, /\.sslip\.io$/);
  await driver.stop();
  let aborted = false;
  const pending = create({
    ssh: {
      ...provider,
      probe: async (_args: string[], _dir: string, signal: AbortSignal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    },
  });
  pending.deploy('ssh otherbox');
  await pending.stop(true);
  assert.equal(aborted, true);
});
