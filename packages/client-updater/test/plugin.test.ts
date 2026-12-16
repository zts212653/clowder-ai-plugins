import assert from 'node:assert/strict';
import test from 'node:test';
import plugin, { readPluginConfig, type PluginHost } from '../src/index.js';
import type { ClientInfo } from '../src/types.js';
import { json, startMockServer } from './mock-server.js';

const INFO: ClientInfo = {
  appVersion: '1.4.0',
  shellVersion: '2.1.0',
  runtimeVersion: '1.4.0',
  platform: 'win32',
  arch: 'x64',
  installKind: 'installed',
  capabilities: { fastRuntime: true, fullInstaller: true },
  failedVersions: [],
};

function hostFor(values: Record<string, unknown>, secrets: Record<string, string> = {}) {
  const configReads: string[] = [];
  const secretReads: string[] = [];
  const logs: string[] = [];
  const host: PluginHost = {
    config: {
      async get(key) {
        configReads.push(key);
        return values[key];
      },
    },
    secrets: {
      async get(key) {
        secretReads.push(key);
        return secrets[key];
      },
    },
    log: (level, message) => { logs.push(`${level}:${message}`); },
  };
  return { host, configReads, secretReads, logs };
}

test('start exposes the host-capability actions and present works without configuration', async () => {
  const fake = hostFor({});
  const instance = await plugin.create().start(fake.host);
  assert.deepEqual(Object.keys(instance.actions).sort(), ['clientUpdates.check', 'clientUpdates.present']);
  assert.deepEqual(instance.actions['clientUpdates.present']({ phase: 'ready', version: '1.5.0' }), {
    text: 'v1.5.0 已就绪 · 立即重启更新',
    action: 'restart',
  });
  assert.equal(instance.actions['clientUpdates.present']({ phase: 'checking' }), null);
  assert.equal(typeof instance.configRefresh, 'function');
  assert.equal(typeof instance.stop, 'function');
  assert.ok(fake.configReads.includes('source'));
  assert.ok(fake.configReads.includes('manifestUrl'));
  assert.ok(fake.configReads.includes('allowInsecureOrigin'));
  assert.equal(fake.configReads.includes('githubToken'), false);
  assert.equal(fake.configReads.includes('headers'), false);
  assert.deepEqual(fake.secretReads, ['githubToken']);
});

test('starts without optional config/secrets capabilities', async () => {
  const instance = await plugin.create().start({});
  assert.deepEqual(Object.keys(instance.actions).sort(), ['clientUpdates.check', 'clientUpdates.present']);
  instance.stop();
});

test('the check action returns a real generic target without leaking secrets', async (t) => {
  let origin = '';
  const server = await startMockServer((request, response) => {
    if (request.url === '/manifest.json') {
      json(response, 200, {
        version: '1.5.0',
        publishedAt: '2026-11-01T12:00:00.000Z',
        releaseNotes: 'notes',
        channel: 'stable',
        fullInstaller: {
          'win32-x64': {
            url: `${origin}/app-setup.exe`,
            sha256: 'b'.repeat(64),
            size: 20_480,
            assetName: 'app-setup.exe',
          },
        },
      });
      return;
    }
    json(response, 404, {});
  });
  origin = server.origin;
  t.after(() => server.close());

  const values: Record<string, unknown> = {
    source: 'generic-manifest',
    manifestUrl: `${origin}/manifest.json`,
    channel: 'stable',
    autoCheck: true,
    autoDownload: false,
    allowInsecureOrigin: origin,
  };
  const secrets = { headers: JSON.stringify({ 'x-api-key': 'header-secret' }), githubToken: 'token-secret' };
  const fake = hostFor(values, secrets);
  const instance = await plugin.create().start(fake.host);
  const result = await instance.actions['clientUpdates.check']({ info: INFO, manual: true });
  assert.equal(result.target?.kind, 'full-installer');
  assert.equal(result.target?.targetVersion, '1.5.0');
  assert.equal(result.autoDownload, false);
  assert.equal(JSON.stringify(result).includes('header-secret'), false);
  assert.equal(JSON.stringify(result).includes('token-secret'), false);
  assert.equal(server.requests[0]?.headers['x-api-key'], 'header-secret');
  assert.equal(fake.configReads.includes('githubToken'), false);
  assert.equal(fake.configReads.includes('headers'), false);
  assert.deepEqual(fake.secretReads, ['headers']);
});

test('configRefresh re-reads settings, swaps providers and disables an invalid configuration', async (t) => {
  let origin = '';
  const server = await startMockServer((request, response) => {
    const version = request.url === '/v2.json' ? '1.6.0' : request.url === '/v3.json' ? '1.7.0' : '1.5.0';
    json(response, 200, {
      version,
      publishedAt: '2026-11-01T12:00:00.000Z',
      releaseNotes: 'notes',
      channel: 'stable',
      fullInstaller: {
        'win32-x64': {
          url: `${origin}/app-setup.exe`,
          sha256: 'b'.repeat(64),
          size: 20_480,
          assetName: 'app-setup.exe',
        },
      },
    });
  });
  origin = server.origin;
  t.after(() => server.close());

  const values: Record<string, unknown> = {
    source: 'generic-manifest',
    manifestUrl: `${origin}/manifest.json`,
    channel: 'stable',
    allowInsecureOrigin: origin,
  };
  const fake = hostFor(values);
  const instance = await plugin.create().start(fake.host);
  assert.equal(
    (await instance.actions['clientUpdates.check']({ info: INFO, manual: true })).target?.targetVersion,
    '1.5.0',
  );

  values.manifestUrl = `${origin}/v2.json`;
  await instance.configRefresh();
  assert.equal(
    (await instance.actions['clientUpdates.check']({ info: INFO, manual: true })).target?.targetVersion,
    '1.6.0',
  );

  values.source = 'bogus';
  await assert.rejects(instance.configRefresh(), /invalid client-updater configuration/);
  assert.deepEqual(await instance.actions['clientUpdates.check']({ info: INFO, manual: true }), {
    autoCheck: false, autoDownload: false, target: null, failure: 'configuration',
  });
  assert.deepEqual(await instance.actions['clientUpdates.check']({ info: INFO, manual: false }), {
    autoCheck: false, autoDownload: false, target: null,
  });

  values.source = 'generic-manifest';
  values.manifestUrl = `${origin}/v3.json`;
  await instance.configRefresh();
  assert.equal(
    (await instance.actions['clientUpdates.check']({ info: INFO, manual: true })).target?.targetVersion,
    '1.7.0',
  );
  instance.stop();
});

test('manual checks stay available when autoCheck is false', async (t) => {
  let origin = '';
  const server = await startMockServer((_request, response) => json(response, 200, {
    version: '1.5.0',
    publishedAt: '2026-11-01T12:00:00.000Z',
    releaseNotes: 'notes',
    channel: 'stable',
    fullInstaller: {
      'win32-x64': {
        url: `${origin}/app-setup.exe`,
        sha256: 'b'.repeat(64),
        size: 20_480,
        assetName: 'app-setup.exe',
      },
    },
  }));
  origin = server.origin;
  t.after(() => server.close());
  const fake = hostFor({
    source: 'generic-manifest',
    manifestUrl: `${origin}/manifest.json`,
    allowInsecureOrigin: origin,
    autoCheck: false,
  });
  const instance = await plugin.create().start(fake.host);
  const automatic = await instance.actions['clientUpdates.check']({ info: INFO, manual: false });
  assert.deepEqual(automatic, { autoCheck: false, autoDownload: true, target: null });
  assert.equal(server.requests.length, 0);
  const manual = await instance.actions['clientUpdates.check']({ info: INFO, manual: true });
  assert.equal(manual.autoCheck, false);
  assert.equal(manual.target?.targetVersion, '1.5.0');
});

test('invalid configuration logs once and keeps a conservative check result', async () => {
  const fake = hostFor({ source: 'not-a-source' });
  const instance = await plugin.create().start(fake.host);
  assert.equal(fake.logs.length, 1);
  assert.match(fake.logs[0] ?? '', /configuration is invalid/);
  assert.deepEqual(await instance.actions['clientUpdates.check']({ info: INFO, manual: true }), {
    autoCheck: false, autoDownload: false, target: null, failure: 'configuration',
  });
  assert.deepEqual(await instance.actions['clientUpdates.check']({ info: INFO, manual: false }), {
    autoCheck: false, autoDownload: false, target: null,
  });
});

test('manual checks surface source failures for retry while automatic checks stay silent', async (t) => {
  const status = 503;
  const server = await startMockServer((_request, response) => json(response, status, { error: 'down' }));  t.after(() => server.close());
  const fake = hostFor({
    source: 'generic-manifest',
    manifestUrl: `${server.origin}/manifest.json`,
    allowInsecureOrigin: server.origin,
  });
  const instance = await plugin.create().start(fake.host);

  assert.deepEqual(await instance.actions['clientUpdates.check']({ info: INFO, manual: true }), {
    autoCheck: true, autoDownload: true, target: null, failure: 'source',
  });
  assert.deepEqual(await instance.actions['clientUpdates.check']({ info: INFO, manual: false }), {
    autoCheck: true, autoDownload: true, target: null,
  });

  instance.stop();
  assert.deepEqual(await instance.actions['clientUpdates.check']({ info: INFO, manual: true }), {
    autoCheck: false, autoDownload: false, target: null,
  });
});

test('secret read failures, malformed header JSON and public HTTP origins fail closed', async () => {
  const values: Record<string, unknown> = {
    source: 'generic-manifest',
    manifestUrl: 'https://updates.example.com/manifest.json',
  };
  const brokenHost: PluginHost = {
    config: { get: async (key) => values[key] },
    secrets: { get: async () => { throw new Error('secret store unavailable'); } },
  };
  assert.equal(await readPluginConfig(brokenHost), null);

  const malformed = hostFor(values, { headers: 'not-json' });
  assert.equal(await readPluginConfig(malformed.host), null);

  const unsafe = hostFor(values, { headers: JSON.stringify({ host: 'evil.example' }) });
  assert.equal(await readPluginConfig(unsafe.host), null);

  for (const allowInsecureOrigin of [
    'http://updates.example.com',
    'http://127.0.0.1:8080,http://127.0.0.1:8081',
    'http://127.0.0.1:8080/path',
  ]) {
    const host = hostFor({ ...values, allowInsecureOrigin });
    assert.equal(await readPluginConfig(host.host), null, allowInsecureOrigin);
  }
});

test('defaults are stable public GitHub settings and beta channel is explicit', async () => {
  const fake = hostFor({});
  const config = await readPluginConfig(fake.host);
  assert.ok(config);
  assert.equal(config.source, 'github-releases');
  assert.equal(config.owner, 'zts212653');
  assert.equal(config.repo, 'clowder-ai');
  assert.equal(config.githubBase, 'https://api.github.com');
  assert.equal(config.channel, 'stable');
  assert.equal(config.autoCheck, true);
  assert.equal(config.autoDownload, true);
  assert.equal(config.githubToken, undefined);
  assert.equal(config.headers, undefined);
});
