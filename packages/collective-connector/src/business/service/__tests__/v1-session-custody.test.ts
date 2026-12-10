import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginOwnerHttpContext } from '@clowder-ai/plugin-sdk';
import { expect, it } from 'vitest';
import { v1ReturnActions } from '../../../v1-owner.js';
import { createV1ResourceGrants } from '../../../v1-resource-grant.js';

it('fences each credential to the declared owner route, user and configured service', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collective-custody-'));
  const serviceOrigin = 'https://collective.example.test';
  const sessionToken = randomBytes(32).toString('base64url');
  const options = {
    connector: { async listConnections() { return []; }, getV1Owner() { return undefined; }, async requestV1() { return {}; } },
    assertActive() {},
    resourceGrants: createV1ResourceGrants({ async get() { return undefined; }, async set() { return { revision: 1 }; } }),
    sessionCustody: { directory, serviceOrigin },
  };
  const request = (method: 'GET' | 'POST' | 'DELETE', userId: string, origin = serviceOrigin) => ({
    request: {
      method, path: 'v1/session', principal: { kind: 'owner', id: userId },
      body: method === 'POST' ? { serviceOrigin: origin, sessionToken } : method === 'DELETE' ? { serviceOrigin: origin } : undefined,
    },
  });
  const owner = (method: string, userId = 'owner-a'): PluginOwnerHttpContext => ({
    kind: 'owner-http-request', userId, pluginInstanceId: 'fixture', operation: method === 'GET' ? 'read' : 'write',
    signal: new AbortController().signal, async assertCurrent() {},
    requestIdentity: {
      kind: 'owner_http', requestId: 'req', transportRequestId: 'transport', pluginId: 'official.collective-connector',
      pluginInstanceId: 'fixture', userId, contributionId: 'collective-v1-session', method,
      declaredPath: 'v1/session', path: 'v1/session', bodyDigest: 'digest', queryDigest: 'digest',
    },
  });
  const run = v1ReturnActions(options)['collective.v1.owner.http']!;
  try {
    await expect(run(request('GET', 'owner-a'), undefined, undefined)).rejects.toThrow('authenticated owner');
    await expect(run(request('GET', 'owner-a'), undefined, owner('GET','owner-b'))).rejects.toThrow('authenticated owner');
    await expect(run(request('POST', 'owner-a'), undefined, owner('POST'))).resolves.toMatchObject({
      status: 200, body: { saved: true },
    });
    const files = await readdir(join(directory, 'member-sessions'));
    expect(files).toHaveLength(1);
    if (process.platform !== 'win32')
      expect((await stat(join(directory, 'member-sessions', files[0]!))).mode & 0o777).toBe(0o600);
    const reopen = v1ReturnActions(options)['collective.v1.owner.http']!;
    await expect(reopen(request('GET', 'owner-a'), undefined, owner('GET'))).resolves.toMatchObject({
      status: 200, headers: { 'cache-control': 'no-store' }, body: { serviceOrigin, sessionToken },
    });
    await expect(run(request('GET', 'owner-b'), undefined, owner('GET','owner-b'))).resolves.toMatchObject({
      status: 200, body: { serviceOrigin, sessionToken: null },
    });
    await expect(run(request('DELETE', 'owner-a','https://another.test'), undefined, owner('DELETE'))).resolves.toMatchObject({ status: 403 });
    await expect(run(request('DELETE', 'owner-a'), undefined, owner('DELETE'))).resolves.toMatchObject({ status: 200 });
    await expect(run(request('GET', 'owner-a'), undefined, owner('GET'))).resolves.toMatchObject({ status: 200, body: { serviceOrigin, sessionToken: null } });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
