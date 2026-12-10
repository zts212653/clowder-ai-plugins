import type { FeatureContext } from '@clowder-ai/plugin-sdk';
import { expect, it, vi } from 'vitest';
import { collectiveClient } from '../../../console-client.js';
import type { ConnectorProjection } from '../../connector/projection.js';
import { createPluginService } from '../../../plugin-service.js';
import { parseRemoteServiceTarget, readRemoteServiceStatus, remoteServiceUrl } from '../../../remote-service-status.js';

const origin = 'https://collective.example.test';
const invite = 'opaque-invite-token';

it('parses root addresses, invitations and bootstrap links while preserving origin compatibility', () => {
  expect(parseRemoteServiceTarget(`${origin}/`)).toEqual({ origin });
  expect(parseRemoteServiceTarget(`${origin}/?view=v1#invite=${invite}`)).toEqual({
    origin, entryHash: `#invite=${invite}`,
  });
  expect(parseRemoteServiceTarget(`${origin}/?view=v1#bootstrap=owner-secret`)).toEqual({
    origin, entryHash: '#bootstrap=owner-secret',
  });
  expect(parseRemoteServiceTarget('http://127.0.0.1:15201/#invite=local-token')).toEqual({
    origin: 'http://127.0.0.1:15201', entryHash: '#invite=local-token',
  });
  expect(remoteServiceUrl(`${origin}/?view=v1#invite=${invite}`)).toBe(origin);
});

it('rejects addresses outside the remote root and transport boundary', () => {
  for (const value of [
    'http://collective.example.test',
    'https://user:password@collective.example.test',
    'https://collective.example.test:3001',
    'https://collective.example.test/path',
    'https://collective.example.test/?other=value',
    'https://collective.example.test/#thread=private',
    'https://collective.example.test/#invite=',
  ]) expect(() => parseRemoteServiceTarget(value)).toThrow();
});

it('keeps invitation credentials out of remote status and status actions', async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({
    serviceInstanceId: 'svc_12345678', bootstrapNeeded: false, onboardingComplete: true,
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  const signal = new AbortController().signal;
  try {
    const target = parseRemoteServiceTarget(`${origin}/?view=v1#invite=${invite}`);
    const status = await readRemoteServiceStatus(target.origin, [], signal);
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/meta`, expect.any(Object));
    expect(JSON.stringify(status)).not.toContain(invite);

    const context = {
      config: { get: async (key: string) => key === 'serviceMode' ? 'remote' : `${origin}/?view=v1#invite=${invite}` },
    } as unknown as FeatureContext;
    const service = await createPluginService(context, new Set(), () => {});
    const action = await service.statusAction([]);
    expect(JSON.stringify(action)).not.toContain(invite);
    await service.close();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('forwards the invitation until paired, then removes it from normal and share frames', () => {
  const remote = { serviceUrl: origin, state: 'unpaired', probe: 'completed' } as const;
  const inviteHash = `#invite=${invite}`;
  const unpaired = new URL(collectiveClient([], 'http://localhost:3004', remote, undefined, undefined, inviteHash).src);
  expect(unpaired.hash).toBe(inviteHash);
  expect(unpaired.searchParams.get('view')).toBe('v1');

  const connected = {
    serviceUrl: origin,
    canonicalClientAnchor: {
      kind: 'collective-client', serviceUrl: origin, clientBuildId: 'build', serviceInstanceId: 'svc_12345678',
      collectiveId: 'collective', connectionId: 'connection',
    },
    serviceInstanceId: 'svc_12345678', collectiveId: 'collective', connectionId: 'connection', endpointId: 'endpoint',
    endpointLabel: 'Local Café', authorityStatus: 'connected', liveStatus: 'online', lastAckedSequence: 0,
    outbox: { queued: 0, accepted: 0 }, route: { configured: false },
    inbox: { persisted: 0, pending: 0, routed: 0, failed: 0 },
  } satisfies ConnectorProjection;
  const paired = new URL(collectiveClient([connected], 'http://localhost:3004', remote, undefined, undefined, inviteHash).src);
  expect(paired.hash).toBe('');

  const share = new URL(collectiveClient([], 'http://localhost:3004', remote, undefined,
    { threadId: 'thread', messageId: 'message' }, inviteHash).src);
  expect(share.searchParams.get('view')).toBe('share');
  expect(share.hash).toBe('');
});

it('keeps an unavailable console usable without exposing its entry credential', () => {
  const origin = 'https://collective.example.test';
  const unavailable = collectiveClient([], 'http://localhost:3004', {
    serviceUrl: origin, probe: 'completed', state: 'offline',
  }, undefined, undefined, '#invite=private-test-value');
  expect(unavailable.src).toBe('');
  expect(unavailable.html).toContain('暂时连不上共同体服务');
  expect(unavailable.html).toContain('collective.example.test');
  expect(unavailable.html).toContain('重试连接');
  expect(unavailable.html).not.toContain('private-test-value');
  expect(collectiveClient([], 'http://localhost:3004').html).toContain('尚未配置地址');
});
