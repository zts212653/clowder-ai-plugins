import assert from 'node:assert/strict';
import test from 'node:test';
import { createUpdateProvider } from '../src/provider.js';
import type { ClientInfo, UpdateProviderConfig } from '../src/types.js';
import { json, redirect, startMockServer, type MockServer } from './mock-server.js';

const FAST_SHA = 'a'.repeat(64);
const FULL_SHA = 'b'.repeat(64);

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

function manifest(version = '1.5.0', overrides: Record<string, unknown> = {}, updateOrigin = 'https://updates.example.com') {
  return {
    version,
    publishedAt: '2026-11-01T12:00:00.000Z',
    releaseNotes: 'Release notes',
    channel: 'stable',
    fastRuntime: {
      'win32-x64': {
        minShellVersion: '2.0.0',
        maxShellVersion: '2.9.9',
        url: `${updateOrigin}/runtime.tar.gz`,
        sha256: FAST_SHA,
        size: 10_240,
        assetName: 'runtime.tar.gz',
        entry: 'packages/api/dist/index.js',
      },
    },
    fullInstaller: {
      'win32-x64': {
        url: `${updateOrigin}/app-setup.exe`,
        sha256: FULL_SHA,
        size: 20_480,
        assetName: 'app-setup.exe',
      },
    },
    ...overrides,
  };
}

function config(origin: string, overrides: Partial<UpdateProviderConfig> = {}): UpdateProviderConfig {
  return {
    source: 'github-releases',
    owner: 'zts212653',
    repo: 'clowder-ai',
    githubBase: `${origin}/api`,
    channel: 'stable',
    autoCheck: true,
    autoDownload: true,
    allowInsecureOrigin: origin,
    ...overrides,
  };
}

function release(origin: string, version = '1.5.0', assetPath = '/assets/update-manifest.json') {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: '2026-11-01T12:00:00.000Z',
    assets: [{ name: 'update-manifest.json', browser_download_url: `${origin}${assetPath}` }],
  };
}

async function githubServer(version = '1.5.0'): Promise<MockServer> {
  let origin = '';
  const server = await startMockServer((request, response) => {
    const url = request.url ?? '';
    if (url.startsWith('/api/repos/zts212653/clowder-ai/releases')) {
      json(response, 200, [release(origin, version)]);
      return;
    }
    if (url === '/assets/update-manifest.json') {
      redirect(response, '/cdn/update-manifest.json');
      return;
    }
    if (url === '/cdn/update-manifest.json') {
      json(response, 200, manifest(version, {}, origin));
      return;
    }
    json(response, 404, { error: 'not-found' });
  });
  origin = server.origin;
  return server;
}

async function genericServer(version = '1.6.0', withFast = false): Promise<MockServer> {
  let origin = '';
  const server = await startMockServer((request, response) => {
    const url = request.url ?? '';
    if (url.startsWith('/internal/manifest.json')) {
      json(response, 200, manifest(version, withFast ? {} : { fastRuntime: undefined }, origin));
      return;
    }
    json(response, 404, { error: 'not-found' });
  });
  origin = server.origin;
  return server;
}

test('GitHub source selects the fast track with a verified full fallback', async (t) => {
  const github = await githubServer();
  t.after(() => github.close());
  const provider = createUpdateProvider(config(github.origin, { githubToken: 'ghp_test_secret' }));
  const result = await provider.check(INFO, { manual: true });

  assert.equal(result.autoCheck, true);
  assert.equal(result.autoDownload, true);
  assert.equal(result.target?.kind, 'fast-runtime');
  assert.equal(result.target?.targetVersion, '1.5.0');
  assert.equal(result.target?.url, `${github.origin}/runtime.tar.gz`);
  assert.equal(result.target?.sha256, FAST_SHA);
  assert.equal(result.target?.size, 10_240);
  assert.equal(result.target?.assetName, 'runtime.tar.gz');
  assert.equal(result.target?.shellVersion, '2.1.0');
  assert.equal(result.target?.minShellVersion, '2.0.0');
  assert.equal(result.target?.maxShellVersion, '2.9.9');
  assert.equal(result.target?.entry, 'packages/api/dist/index.js');
  assert.equal(result.fallback?.kind, 'full-installer');
  assert.equal(result.fallback?.sha256, FULL_SHA);
  assert.equal(result.manifestUrl, `${github.origin}/assets/update-manifest.json`);
  assert.equal(JSON.stringify(result).includes('ghp_test_secret'), false);
  assert.equal(JSON.stringify(result).includes('Bearer'), false);

  const api = github.requests.find((request) => request.url.includes('/repos/'));
  assert.ok(api);
  assert.equal(api.headers.authorization, 'Bearer ghp_test_secret');
  assert.match(String(api.headers['user-agent']), /client-updater/);
  const downloads = github.requests.filter((request) => request.url.includes('update-manifest.json'));
  assert.ok(downloads.length >= 2);
  for (const request of downloads) {
    assert.equal(request.headers.authorization, undefined);
  }
});

test('switches between GitHub Releases and a generic internal manifest without leaking credentials', async (t) => {
  const github = await githubServer('1.5.0');
  const generic = await genericServer('1.6.0');
  t.after(() => github.close());
  t.after(() => generic.close());

  const fromGithub = await createUpdateProvider(config(github.origin)).check(INFO, { manual: true });
  assert.equal(fromGithub.target?.targetVersion, '1.5.0');

  const genericConfig = config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/internal/manifest.json`,
    headers: { authorization: 'Bearer internal-secret', 'x-api-key': 'internal-secret' },
  });
  const fromGeneric = await createUpdateProvider(genericConfig).check(INFO, { manual: true });
  assert.equal(fromGeneric.target?.kind, 'full-installer');
  assert.equal(fromGeneric.target?.targetVersion, '1.6.0');
  assert.equal(fromGeneric.manifestUrl, `${generic.origin}/internal/manifest.json`);
  assert.equal(JSON.stringify(fromGeneric).includes('internal-secret'), false);

  const manifestRequest = generic.requests.find((request) => request.url.startsWith('/internal/manifest.json'));
  assert.ok(manifestRequest);
  assert.equal(manifestRequest.headers.authorization, 'Bearer internal-secret');
  assert.equal(manifestRequest.headers['x-api-key'], 'internal-secret');

  const backToGithub = await createUpdateProvider(config(github.origin)).check(INFO, { manual: true });
  assert.equal(backToGithub.target?.targetVersion, '1.5.0');
});

test('follows same-origin redirects and keeps manifest headers on the configured origin', async (t) => {
  let origin = '';
  const source = await startMockServer((request, response) => {
    if ((request.url ?? '').startsWith('/internal/manifest.json')) {
      redirect(response, '/moved/manifest.json');
      return;
    }
    if (request.url === '/moved/manifest.json') {
      json(response, 200, manifest('1.7.0', { fastRuntime: undefined }, origin));
      return;
    }
    json(response, 404, {});
  });
  origin = source.origin;
  t.after(() => source.close());

  const provider = createUpdateProvider(config(source.origin, {
    source: 'generic-manifest',
    manifestUrl: `${source.origin}/internal/manifest.json`,
    headers: { authorization: 'Bearer manifest-only' },
  }));
  const result = await provider.check(INFO, { manual: true });
  assert.equal(result.target?.targetVersion, '1.7.0');
  const moved = source.requests.find((request) => request.url === '/moved/manifest.json');
  assert.ok(moved);
  assert.equal(moved.headers.authorization, 'Bearer manifest-only');
});

test('rejects redirects outside the configured source origin', async (t) => {
  const outside = await startMockServer((_request, response) => json(response, 200, manifest('9.9.9')));
  const source = await startMockServer((_request, response) => {
    redirect(response, `${outside.origin}/steal.json`);
  });
  t.after(() => source.close());
  t.after(() => outside.close());
  const provider = createUpdateProvider(config(source.origin, {
    source: 'generic-manifest',
    manifestUrl: `${source.origin}/manifest.json`,
  }));
  const result = await provider.check(INFO, { manual: true });
  assert.equal(result.target, null);
  assert.equal(outside.requests.length, 0);
});

test('refuses untrusted GitHub manifest asset hosts and does not contact them', async (t) => {
  const outside = await startMockServer((_request, response) => json(response, 200, manifest('9.9.9')));
  let githubOrigin = '';
  const github = await startMockServer((request, response) => {
    const url = request.url ?? '';
    if (url.startsWith('/api/repos/')) {
      json(response, 200, [release(githubOrigin, '1.5.0', `${outside.origin}/asset.json`)]);
      return;
    }
    json(response, 404, {});
  });
  githubOrigin = github.origin;
  t.after(() => github.close());
  t.after(() => outside.close());

  const result = await createUpdateProvider(config(github.origin)).check(INFO, { manual: true });
  assert.equal(result.target, null);
  assert.equal(outside.requests.length, 0);
});

test('fails closed for malformed or forged integrity fields and never selects a bad fast target', async (t) => {
  let body: unknown = null;
  const generic = await startMockServer((_request, response) => json(response, 200, body));
  t.after(() => generic.close());
  body = manifest('1.5.0', {
    fastRuntime: {
      'win32-x64': {
        minShellVersion: '2.0.0',
        maxShellVersion: '2.9.9',
        url: `${generic.origin}/runtime.tar.gz`,
        sha256: 'not-a-sha',
        size: 10_240,
        assetName: 'runtime.tar.gz',
        entry: 'packages/api/dist/index.js',
      },
    },
  }, generic.origin);
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/manifest.json`,
  }));

  const fallback = await provider.check(INFO, { manual: true });
  assert.equal(fallback.target?.kind, 'full-installer');
  assert.equal(fallback.fallback, undefined);

  body = manifest('1.5.0', {
    fullInstaller: {
      'win32-x64': {
        url: `${generic.origin}/app-setup.exe`,
        sha256: 'c'.repeat(63),
        size: 20_480,
        assetName: 'app-setup.exe',
      },
    },
    fastRuntime: {
      'win32-x64': {
        minShellVersion: '2.0.0',
        maxShellVersion: '2.9.9',
        url: `${generic.origin}/runtime.tar.gz`,
        sha256: 'd'.repeat(64),
        size: 0,
        assetName: 'runtime.tar.gz',
        entry: 'packages/api/dist/index.js',
      },
    },
  }, generic.origin);
  // Neither track has a usable win32-x64 entry.
  const rejected = await provider.check(INFO, { manual: true });
  assert.equal(rejected.target, null);
});

test('falls back to the full installer when the shell is out of range, fast runtime is unavailable, or the version previously failed', async (t) => {
  const generic = await genericServer('1.5.0', true);
  t.after(() => generic.close());
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/internal/manifest.json`,
  }));

  const fast = await provider.check(INFO, { manual: true });
  assert.equal(fast.target?.kind, 'fast-runtime');
  assert.equal(fast.fallback?.kind, 'full-installer');

  const outOfRange = await provider.check({ ...INFO, shellVersion: '3.0.0' }, { manual: true });
  assert.equal(outOfRange.target?.kind, 'full-installer');

  const noCapability = await provider.check({
    ...INFO,
    capabilities: { fastRuntime: false, fullInstaller: true },
  }, { manual: true });
  assert.equal(noCapability.target?.kind, 'full-installer');

  const failed = await provider.check({ ...INFO, failedVersions: ['1.5.0'] }, { manual: true });
  assert.equal(failed.target?.kind, 'full-installer');
  assert.equal(failed.fallback, undefined);
});

test('supports a fast-only feed when no full capability is advertised', async (t) => {
  const generic = await genericServer('1.5.0', true);
  t.after(() => generic.close());
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/internal/manifest.json`,
  }));
  const result = await provider.check({
    ...INFO,
    capabilities: { fastRuntime: true, fullInstaller: false },
  }, { manual: true });
  assert.equal(result.target?.kind, 'fast-runtime');
  assert.equal(result.fallback, undefined);
});

test('a stale capability cannot authorize updates of development or portable clients', async () => {
  let requests = 0;
  const provider = createUpdateProvider(config('http://127.0.0.1:8123'), async () => {
    requests++;
    return new Response('[]');
  });
  for (const installKind of ['dev', 'portable'] as const) {
    assert.equal((await provider.check({ ...INFO, installKind }, { manual: true })).target, null);
  }
  assert.equal(requests, 0);
});

test('a failed version remains quarantined with a tag prefix or different build metadata', async (t) => {
  const server = await genericServer('1.6.0+rev.2', true);
  t.after(() => server.close());
  const provider = createUpdateProvider(config(server.origin, {
    source: 'generic-manifest', manifestUrl: server.origin + '/internal/manifest.json',
  }));
  const result = await provider.check({ ...INFO, failedVersions: ['v1.6.0+rev.1'] }, { manual: true });
  assert.equal(result.target?.kind, 'full-installer');
});

test('plaintext LAN sources cannot receive credentials, even with explicit HTTP trust', async () => {
  const origin = 'http://10.10.1.2';
  let requests = 0;
  const fetch = async () => {
    requests++;
    return new Response('[]');
  };
  for (const source of [
    config(origin, { githubToken: 'test-only-token' }),
    config(origin, { source: 'generic-manifest', manifestUrl: origin + '/manifest.json', headers: { authorization: 'test-only' } }),
  ]) {
    assert.equal((await createUpdateProvider(source, fetch).check(INFO, { manual: true })).target, null);
  }
  assert.equal(requests, 0);
});

test('manual checks override autoCheck=false and non-manual checks stay offline', async (t) => {
  const generic = await genericServer('1.5.0');
  t.after(() => generic.close());
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/internal/manifest.json`,
    autoCheck: false,
  }));

  const automatic = await provider.check(INFO, { manual: false });
  assert.deepEqual(automatic, { autoCheck: false, autoDownload: true, target: null });
  assert.equal(generic.requests.length, 0);

  const manual = await provider.check(INFO, { manual: true });
  assert.equal(manual.autoCheck, false);
  assert.equal(manual.autoDownload, true);
  assert.equal(manual.target?.targetVersion, '1.5.0');
  assert.ok(generic.requests.length > 0);
});

test('returns silence for no update and for a channel that does not match the manifest', async (t) => {
  let body: unknown = null;
  const generic = await startMockServer((_request, response) => json(response, 200, body));
  t.after(() => generic.close());
  body = manifest('1.4.0', { fastRuntime: undefined }, generic.origin);
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/manifest.json`,
  }));

  const current = await provider.check(INFO, { manual: true });
  assert.equal(current.target, null);
  assert.equal(current.autoCheck, true);

  body = manifest('1.5.0', { channel: 'beta', fastRuntime: undefined }, generic.origin);
  const stable = await provider.check(INFO, { manual: true });
  assert.equal(stable.target, null);

  const beta = await createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/manifest.json`,
    channel: 'beta',
  })).check(INFO, { manual: true });
  assert.equal(beta.target?.targetVersion, '1.5.0');
});

test('does not contact plain HTTP origins unless explicitly trusted', async (t) => {
  const generic = await genericServer('1.5.0');
  t.after(() => generic.close());
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/internal/manifest.json`,
    allowInsecureOrigin: undefined,
  }));
  const result = await provider.check(INFO, { manual: true });
  assert.equal(result.target, null);
  assert.equal(generic.requests.length, 0);
});

test('rejects manifest asset URLs outside the configured origin', async (t) => {
  const outside = await startMockServer((_request, response) => json(response, 200, 'not used'));
  const generic = await startMockServer((_request, response) => json(response, 200, manifest('1.5.0', {
    fastRuntime: {
      'win32-x64': {
        ...(manifest().fastRuntime['win32-x64'] as object),
        url: `${outside.origin}/runtime.tar.gz`,
      },
    },
    fullInstaller: {
      'win32-x64': {
        ...(manifest().fullInstaller['win32-x64'] as object),
        url: `${outside.origin}/app.exe`,
      },
    },
  })));
  t.after(() => generic.close());
  t.after(() => outside.close());
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/manifest.json`,
  }));
  const result = await provider.check(INFO, { manual: true });
  assert.equal(result.target, null);
  assert.equal(outside.requests.length, 0);
});

test('malformed manifests are null and never surface a partial target', async (t) => {
  const generic = await startMockServer((_request, response) => json(response, 200, { version: '1.5.0' }));
  t.after(() => generic.close());
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/manifest.json`,
  }));
  assert.equal((await provider.check(INFO, { manual: true })).target, null);
});

test('selects the newest release that actually has a manifest and honors beta prereleases', async (t) => {
  let origin = '';
  const github = await startMockServer((request, response) => {
    const url = request.url ?? '';
    if (url.startsWith('/api/repos/')) {
      json(response, 200, [
        release(origin, '1.9.0', '/m/1.9.0.json'),
        release(origin, '1.8.0', '/m/1.8.0.json'),
        release(origin, '1.7.0', '/missing.json'),
      ].map((entry, index) => ({ ...entry, prerelease: index === 0 })));
      return;
    }
    const match = /^\/m\/(1\.[89]\.0)\.json$/.exec(url);
    if (match?.[1]) json(response, 200, manifest(match[1], {}, origin));
    else json(response, 404, {});
  });
  origin = github.origin;
  t.after(() => github.close());

  const stable = await createUpdateProvider(config(github.origin)).check(INFO, { manual: true });
  assert.equal(stable.target?.targetVersion, '1.8.0');

  const beta = await createUpdateProvider(config(github.origin, { channel: 'beta' }))
    .check(INFO, { manual: true });
  assert.equal(beta.target?.targetVersion, '1.9.0');
});

test('rejects a GitHub release whose manifest version does not match its tag', async (t) => {
  let origin = '';
  const github = await startMockServer((request, response) => {
    if ((request.url ?? '').startsWith('/api/repos/')) {
      json(response, 200, [release(origin, '1.5.0', '/mismatch.json')]);
      return;
    }
    if (request.url === '/mismatch.json') {
      json(response, 200, manifest('1.6.0', {}, origin));
      return;
    }
    json(response, 404, {});
  });
  origin = github.origin;
  t.after(() => github.close());
  const result = await createUpdateProvider(config(github.origin)).check(INFO, { manual: true });
  assert.equal(result.target, null);
});

test('stable never accepts a prerelease tag, even when the release flag is false', async (t) => {
  let origin = '';
  const github = await startMockServer((request, response) => {
    const url = request.url ?? '';
    if (url.startsWith('/api/repos/')) {
      json(response, 200, [{ ...release(origin, '1.9.0-beta.1', '/m/beta.json'), prerelease: false }]);
      return;
    }
    if (url === '/m/beta.json') {
      json(response, 200, manifest('1.9.0-beta.1', { channel: 'beta' }, origin));
      return;
    }
    json(response, 404, {});
  });
  origin = github.origin;
  t.after(() => github.close());

  assert.equal((await createUpdateProvider(config(github.origin)).check(INFO, { manual: true })).target, null);
  const beta = await createUpdateProvider(config(github.origin, { channel: 'beta' }))
    .check(INFO, { manual: true });
  assert.equal(beta.target?.targetVersion, '1.9.0-beta.1');
});

test('stable rejects a prerelease manifest version and a fast track that is not a tar.gz', async (t) => {
  let body: unknown = null;
  const generic = await startMockServer((_request, response) => json(response, 200, body));
  t.after(() => generic.close());
  const provider = createUpdateProvider(config(generic.origin, {
    source: 'generic-manifest',
    manifestUrl: `${generic.origin}/manifest.json`,
  }));

  body = manifest('1.6.0-beta.1', { channel: 'beta' }, generic.origin);
  assert.equal((await provider.check(INFO, { manual: true })).target, null);

  body = manifest('1.5.0', {
    fastRuntime: {
      'win32-x64': {
        ...(manifest().fastRuntime['win32-x64'] as object),
        url: `${generic.origin}/runtime.zip`,
        assetName: 'runtime.zip',
      },
    },
  }, generic.origin);
  const zipped = await provider.check(INFO, { manual: true });
  assert.equal(zipped.target?.kind, 'full-installer');
  assert.equal(zipped.fallback, undefined);
});

test('rejects public or multiple plain-HTTP origins without contacting them', async (t) => {
  const generic = await genericServer('1.5.0');
  t.after(() => generic.close());
  for (const allowInsecureOrigin of [
    'http://updates.example.com',
    `${generic.origin},${generic.origin}`,
  ]) {
    const provider = createUpdateProvider(config(generic.origin, {
      source: 'generic-manifest',
      manifestUrl: `${generic.origin}/internal/manifest.json`,
      allowInsecureOrigin,
    }));
    assert.equal((await provider.check(INFO, { manual: true })).target, null, allowInsecureOrigin);
  }
  assert.equal(generic.requests.length, 0);
});

test('GitHub redirects only reach the two public release-asset CDNs', async () => {
  const assetUrl = 'https://github.com/zts212653/clowder-ai/releases/download/v1.5.0/update-manifest.json';
  const publicConfig: UpdateProviderConfig = {
    source: 'github-releases',
    owner: 'zts212653',
    repo: 'clowder-ai',
    githubBase: 'https://api.github.com',
    channel: 'stable',
    autoCheck: true,
    autoDownload: true,
  };

  async function checkRedirect(location: string) {
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(url);
      if (url.startsWith('https://api.github.com/')) {
        return Response.json([release('https://github.com', '1.5.0', new URL(assetUrl).pathname)]);
      }
      if (url === assetUrl) return new Response(null, { status: 302, headers: { location } });
      if (url === location) return Response.json(manifest('1.5.0', {}, 'https://github.com'));
      return new Response(null, { status: 404 });
    };
    const result = await createUpdateProvider(publicConfig, fetchImpl).check(INFO, { manual: true });
    return { calls, result };
  }

  const raw = await checkRedirect('https://raw.githubusercontent.com/steal.json');
  assert.equal(raw.result.target, null);
  assert.deepEqual(raw.calls, [
    'https://api.github.com/repos/zts212653/clowder-ai/releases?per_page=10',
    assetUrl,
  ]);

  const cdn = await checkRedirect('https://release-assets.githubusercontent.com/manifest.json');
  assert.equal(cdn.result.target?.targetVersion, '1.5.0');
  assert.equal(cdn.result.manifestUrl, assetUrl);
});

test('manual checks flag invalid configuration but automatic checks stay silent', async () => {
  const invalidRepo = createUpdateProvider(config('https://api.github.com', { repo: '../repos', allowInsecureOrigin: undefined }), async () => assert.fail('untrusted request'));
  assert.equal((await invalidRepo.check(INFO, { manual: true })).failure, 'configuration');
  const provider = createUpdateProvider(config('http://127.0.0.1:8123', { allowInsecureOrigin: undefined }));
  assert.deepEqual(await provider.check(INFO, { manual: true }), {
    autoCheck: false, autoDownload: false, target: null, failure: 'configuration',
  });
  assert.deepEqual(await provider.check(INFO, { manual: false }), {
    autoCheck: false, autoDownload: false, target: null,
  });
});

test('manual checks flag request and parse failures as source failures without leaking errors', async (t) => {
  let mode: 'http-error' | 'malformed' = 'http-error';
  const server = await startMockServer((_request, response) => {
    if (mode === 'malformed') json(response, 200, 'not-json');
    else json(response, 503, { error: 'unavailable' });
  });
  t.after(() => server.close());
  const provider = createUpdateProvider(config(server.origin, {
    source: 'generic-manifest',
    manifestUrl: `${server.origin}/manifest.json`,
  }));

  assert.deepEqual(await provider.check(INFO, { manual: false }), {
    autoCheck: true, autoDownload: true, target: null,
  });
  const unreachable = await provider.check(INFO, { manual: true });
  assert.deepEqual(unreachable, {
    autoCheck: true, autoDownload: true, target: null, failure: 'source',
  });
  assert.equal(JSON.stringify(unreachable).includes('unavailable'), false);

  mode = 'malformed';
  assert.deepEqual(await provider.check(INFO, { manual: true }), {
    autoCheck: true, autoDownload: true, target: null, failure: 'source',
  });
});

test('a valid empty GitHub release list is not a failure', async () => {
  const fetchImpl = async () => Response.json([]);
  const provider = createUpdateProvider(config('http://127.0.0.1:8123'), fetchImpl);
  assert.deepEqual(await provider.check(INFO, { manual: true }), {
    autoCheck: true, autoDownload: true, target: null,
  });
});

test('full-installer capability forbids a fast-only path without a same-source full asset', async (t) => {
  let body: unknown = null;
  const server = await startMockServer((_request, response) => json(response, 200, body));
  t.after(() => server.close());
  body = manifest('1.5.0', { fullInstaller: {} }, server.origin);
  const provider = createUpdateProvider(config(server.origin, {
    source: 'generic-manifest',
    manifestUrl: `${server.origin}/manifest.json`,
  }));

  const noFull = await provider.check(INFO, { manual: true });
  assert.equal(noFull.target, null);

  const fastOnlyClient = await provider.check({
    ...INFO,
    capabilities: { fastRuntime: true, fullInstaller: false },
  }, { manual: true });
  assert.equal(fastOnlyClient.target?.kind, 'fast-runtime');
  assert.equal(fastOnlyClient.fallback, undefined);
});

test('win32 full installers must be .exe and an invalid full track blocks the fast target', async (t) => {
  let body: unknown = null;
  const server = await startMockServer((_request, response) => json(response, 200, body));
  t.after(() => server.close());
  body = manifest('1.5.0', {
    fullInstaller: {
      'win32-x64': {
        url: `${server.origin}/app-setup.msi`,
        sha256: FULL_SHA,
        size: 20_480,
        assetName: 'app-setup.msi',
      },
    },
  }, server.origin);
  const provider = createUpdateProvider(config(server.origin, {
    source: 'generic-manifest',
    manifestUrl: `${server.origin}/manifest.json`,
  }));

  assert.equal((await provider.check(INFO, { manual: true })).target, null);
});
