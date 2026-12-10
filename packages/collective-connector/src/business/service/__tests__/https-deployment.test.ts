import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { createServer as createTlsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { remoteServiceLabel, remoteServiceUrl } from '../../../remote-service-status.js';
import { resolveCollectivePublicUrl } from '../cli-config.js';
import { startCollectiveServer } from '../http-server.js';
import { CollectiveServiceStore } from '../store.js';

const caféOrigin = 'http://127.0.0.1:5281';
const previousOrigin = 'https://previous.example.test';
const deploymentHostname = 'collective.example.test';

it('reports the transport that actually serves the configured remote address', () => {
  const serviceUrl = remoteServiceUrl(`https://${deploymentHostname}/`);
  expect(serviceUrl).toBe(`https://${deploymentHostname}`);
  expect(remoteServiceUrl('http://127.0.0.1:15201')).toBe('http://127.0.0.1:15201');
  expect(remoteServiceLabel({ serviceUrl, state: 'offline', probe: 'completed' })).toContain('TLS');
  expect(remoteServiceLabel({ serviceUrl, state: 'instance_mismatch', probe: 'completed' })).not.toContain('SSH');
  expect(remoteServiceLabel({
    serviceUrl: 'http://127.0.0.1:15201', state: 'offline', probe: 'completed',
  })).toContain('SSH');
});

it('keeps server-owned origins local while accepting a later owner admission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collective-origin-restart-'));
  const configured = new Set([caféOrigin]);
  let server;
  try {
    const listen = async (publicUrl: string) => startCollectiveServer({
      store: (await CollectiveServiceStore.open({ dataDirectory: directory })).store,
      port: 0, publicUrl, allowedHostOrigins: configured,
    });
    server = await listen(previousOrigin);
    const oldListenUrl = server.url;
    expect((await fetch(server.url + '/api/meta', { headers: { origin: previousOrigin } })).status).toBe(200);
    await server.close();
    server = await listen(`https://${deploymentHostname}`);
    const read = (origin: string) => fetch(server!.url + '/api/meta', { headers: { origin } });
    expect((await read(previousOrigin)).status).toBe(403);
    const lateCafé = 'http://127.0.0.1:5282';
    expect((await read(lateCafé)).status).toBe(403);
    configured.add(lateCafé);
    expect((await read(lateCafé)).headers.get('access-control-allow-origin')).toBe(lateCafé);
    expect(configured.has(oldListenUrl)).toBe(false);
  } finally {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('retains canonical Origin, live SSE and persisted identity through a locally trusted HTTPS proxy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collective-https-proxy-'));
  let service: Awaited<ReturnType<typeof startCollectiveServer>> | undefined;
  let proxy: ReturnType<typeof createTlsServer> | undefined;
  try {
    const config = join(directory, 'openssl.cnf');
    const keyPath = join(directory, 'key.pem');
    const certPath = join(directory, 'cert.pem');
    await writeFile(config, [
      '[req]', 'distinguished_name=subject', 'prompt=no', 'x509_extensions=extensions',
      '[subject]', `CN=${deploymentHostname}`, '[extensions]',
      `subjectAltName=DNS:${deploymentHostname}`, 'basicConstraints=critical,CA:TRUE',
    ].join('\n'));
    const windowsOpenSsl = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'mingw64', 'bin', 'openssl.exe');
    const openssl = process.platform === 'win32' && existsSync(windowsOpenSsl) ? windowsOpenSsl : 'openssl';
    execFileSync(openssl, [
      'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-config', config, '-keyout', keyPath, '-out', certPath,
    ], { stdio: 'ignore', windowsHide: true });
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    proxy = createTlsServer({ key, cert }, (request, response) => {
      const upstream = httpRequest(new URL(request.url ?? '/', service!.url), {
        method: request.method,
        headers: { ...request.headers, host: new URL(service!.url).host },
      }, (message) => {
        response.writeHead(message.statusCode ?? 502, message.headers);
        message.pipe(response);
        response.once('close', () => message.destroy());
      });
      upstream.on('error', () => response.end());
      request.pipe(upstream);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP TLS fixture address');
    const publicUrl = remoteServiceUrl(resolveCollectivePublicUrl(
      `https://${deploymentHostname}:${address.port}`, '127.0.0.1', 5201,
    ));
    const dataDirectory = join(directory, 'service');
    const open = () => CollectiveServiceStore.open({ dataDirectory, humanAuthProviderIds: ['passcode'] });
    const initial = await open();
    const listen = (store: CollectiveServiceStore) => startCollectiveServer({
      store, port: 0, publicUrl, allowedHostOrigins: [caféOrigin],
      clientAssets: new Map([
        ['/index.html', { bytes: Buffer.from('<script type="module" src="/collective-client/app.js"></script>'), contentType: 'text/html' }],
        ['/collective-client/app.js', { bytes: Buffer.from('fetch("/api/meta")'), contentType: 'text/javascript' }],
      ]),
    });
    service = await listen(initial.store);
    const send = (
      path: string,
      { origin = publicUrl, method = 'GET', bearer, body, cookie, trust = true }: {
        origin?: string; method?: string; bearer?: string; body?: object; cookie?: string; trust?: boolean;
      } = {},
    ) => new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpsRequest({
        hostname: '127.0.0.1', port: address.port, servername: deploymentHostname,
        ...(trust ? { ca: cert } : {}), path, method, signal: AbortSignal.timeout(8_000),
        headers: {
          host: new URL(publicUrl).host, origin,
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(cookie ? { cookie } : {}),
        },
      }, resolve);
      request.once('error', reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
    const text = async (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    };
    await expect(send('/api/meta', { trust: false })).rejects.toThrow(/certificate/i);
    const preflight = await send('/api/meta', { method: 'OPTIONS', origin: caféOrigin });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(caféOrigin);
    const denied = await send('/api/meta', { origin: previousOrigin });
    expect(denied.statusCode).toBe(403);
    await text(denied);
    const home = await send('/');
    expect(await text(home)).toContain('src="/collective-client/app.js"');
    const script = await send('/collective-client/app.js');
    expect(await text(script)).toBe('fetch("/api/meta")');
    const metadata = async () => JSON.parse(await text(await send('/api/meta'))) as { serviceInstanceId: string };
    const instanceId = (await metadata()).serviceInstanceId;
    expect(instanceId).toBe(initial.store.serviceInstanceId);

    const setup = await send('/api/auth/passcode/setup', {
      method: 'POST', body: {
        secret: initial.bootstrapSecret, handle: 'operator', displayName: 'TLS fixture operator',
        passcode: randomBytes(20).toString('base64url'),
      },
    });
    expect(setup.statusCode).toBe(201);
    const completion = setup.headers['set-cookie']?.[0];
    expect(completion).toContain('; Secure');
    await text(setup);
    const completed = await send('/api/auth/completions/exchange', {
      method: 'POST', cookie: completion?.split(';', 1)[0],
    });
    expect(completed.statusCode).toBe(200);
    const { sessionToken: bearer } = JSON.parse(await text(completed)) as { sessionToken: string };
    const createdCollective = await send('/api/collectives', { method: 'POST', bearer, body: { name: 'TLS tests' } });
    expect(createdCollective.statusCode).toBe(201);
    const { collectiveId } = JSON.parse(await text(createdCollective)) as { collectiveId: string };
    const stream = await send(`/api/v1/events/stream?collectiveId=${collectiveId}`, { bearer });
    expect(stream.headers['content-type']).toBe('text/event-stream');
    expect(stream.headers['cache-control']).toBe('no-store');
    expect(stream.headers['x-accel-buffering']).toBe('no');
    const frames = stream.setEncoding('utf8')[Symbol.asyncIterator]();
    expect((await frames.next()).value).toContain('event: changed\ndata: {}\n\n');
    const created = await send('/api/v1/sessions', {
      method: 'POST', bearer, body: { collectiveId, title: 'TLS fixture', memberHumanIds: [] },
    });
    expect(created.statusCode).toBe(201);
    const saved = JSON.parse(await text(created)) as { session: { sessionId: string } };
    expect((await frames.next()).value).toContain('event: changed\ndata: {}\n\n');

    await service.close();
    expect((await frames.next()).done).toBe(true);
    service = await listen((await open()).store);
    expect((await metadata()).serviceInstanceId).toBe(instanceId);
    const detail = await send(`/api/v1/sessions/${saved.session.sessionId}`, { bearer });
    expect(detail.statusCode).toBe(200);
    expect(JSON.parse(await text(detail)).session.title).toBe('TLS fixture');
  } finally {
    proxy?.closeAllConnections();
    if (proxy?.listening) await new Promise<void>(resolve => proxy!.close(() => resolve()));
    await service?.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
