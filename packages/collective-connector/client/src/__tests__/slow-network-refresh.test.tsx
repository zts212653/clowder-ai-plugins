// @vitest-environment jsdom

import type { CollectiveV1Session } from '@collective/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CollectiveClient } from '../CollectiveClient.js';
import type { SharedArtifact } from '../collective-artifact-client.js';
import { PAIRING_PENDING_NOTICE } from '../pairing-bridge.js';
import { useCollectiveClient } from '../use-collective-client.js';
import { useHostContext } from '../use-host-context.js';
import { SESSION_KEY } from '../use-human-auth-session.js';
import { snapshot as ready } from './first-entry-fixture.js';

let root: Root;
let container: HTMLDivElement;
let client: ReturnType<typeof useCollectiveClient>;
let delay: (path: string) => number;
let aborted: string[];
const { meta, me, collective } = ready;
if (!meta || !me || !collective) throw new Error('Authenticated fixture required');
const coordinates = { serviceInstanceId: meta.serviceInstanceId, collectiveId: collective.collectiveId };
const projection = { ...coordinates, works: [], roadmaps: [], votes: [], bindingVotes: [], decisions: [] };
const v1Session = {
  sessionId: 'session_fixture',
  collectiveId: collective.collectiveId,
  title: '双端验收',
  createdByHumanId: me.human.humanId,
  createdAt: '2026-12-06T00:00:00.000Z',
  status: 'active',
  memberHumanIds: [me.human.humanId],
  collapsedByHumanIds: [],
} satisfies CollectiveV1Session;
const responses: Record<string, unknown> = {
  '/api/meta': { ...meta, capabilities: { channels: 1, sessionsV1: 1 } },
  '/api/auth/providers': { providers: [] },
  '/api/me': { ...me, collectives: [collective] },
  '/api/events/human': { events: [] },
  '/api/participants': { participants: ready.participants },
  '/api/members': ready.members,
  '/api/collaboration': projection,
  '/api/channels': { ...coordinates, channels: [] },
  '/api/artifacts/list': { artifacts: [] },
  '/api/invites': { inviteToken: 'fixture-invite' },
  '/api/pairing-intents': { ...coordinates, intentId: 'intent_12345678', nonce: 'fixture-nonce' },
  '/api/v1/sessions': { sessions: [v1Session], members: [], humanId: me.human.humanId },
  '/api/v1/sessions/session_fixture': {
    session: v1Session,
    humanId: me.human.humanId,
    messages: [],
    bindings: [],
    approvals: [],
    localCats: [],
  },
  '/api/fixture-write': { saved: true },
  '/api/collaboration/materials/list': { items: [], pendingCount: 0, unavailable: [] },
  '/api/artifacts/management/read': {
    management: {
      ...coordinates,
      artifactId: 'artifact_fixture',
      canManageAccess: true,
      canManageCustody: true,
      custodyRevision: 1,
      custodyAvailable: true,
      snapshot: `sha256:${'1'.repeat(64)}`,
      offset: 0,
      total: 0,
      members: [],
    },
  },
};

function Harness() {
  client = useCollectiveClient();
  useHostContext(true, client.snapshot, 'general', ['general'], client.hostHumanSession);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, '', `/?collectiveId=${collective.collectiveId}`);
  sessionStorage.setItem(`${SESSION_KEY}:${location.origin}`, 'fixture-human-session');
  responses['/api/meta'] = { ...meta, capabilities: { channels: 1, sessionsV1: 1 } };
  delay = () => 0;
  aborted = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0] ?? '';
    if (path === '/api/v1/events/stream') return Promise.resolve(new Response(null));
    if (!Object.hasOwn(responses, path)) throw new Error(`Unexpected request ${path}`);
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        aborted.push(path);
        reject(init?.signal?.reason ?? new DOMException('Cancelled by caller', 'AbortError'));
      };
      const latency = delay(path);
      const timer = Number.isFinite(latency)
        ? setTimeout(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve(new Response(JSON.stringify(responses[path]), { status: 200 }));
          }, latency)
        : undefined;
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Flush React effects between transport completions, without real network or wall-clock sleeps.
async function advance(milliseconds: number) {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 100) {
    await act(async () => vi.advanceTimersByTimeAsync(Math.min(100, milliseconds - elapsed)));
  }
}

it.each([
  ['', true, '?view=v1'],
  ['&view=v1', true, '?view=v1'],
  ['&view=legacy', true, ''],
  ['', false, ''],
  ['&view=v1', false, ''],
])('creates the canonical invitation from query %j with v1 capability %s', async (query, sessionsV1, view) => {
  history.replaceState(null, '', `/?collectiveId=${collective.collectiveId}${query}`);
  if (!sessionsV1) responses['/api/meta'] = { ...meta, capabilities: { channels: 1 } };
  await act(async () => root.render(<Harness />));
  await advance(1_000);

  await act(async () => {
    const creating = client.createInvite();
    await vi.advanceTimersByTimeAsync(1_000);
    await creating;
  });
  expect(client.snapshot.notice).toBe(`${location.origin}/${view}#invite=fixture-invite`);
});

it('finishes the first projection over a 700ms serial transport instead of cancelling it every poll', async () => {
  delay = () => 700;
  await act(async () => root.render(<Harness />));
  await advance(9_000);

  expect(client.snapshot.phase).toBe('ready');
  expect(client.snapshot.collaboration).toEqual(projection);
  expect(client.snapshot.members).toEqual(ready.members);
  expect(client.snapshot.participants).toEqual(ready.participants);
  expect(client.artifacts.status).toBe('ready');
  expect(client.snapshot.error).toBeUndefined();
  expect(aborted).toEqual([]);
});

it('shows a slow works catalogue when its response crosses polling ticks', async () => {
  delay = (path) => (path === '/api/artifacts/list' ? 2_500 : 0);
  await act(async () => root.render(<Harness />));
  await advance(6_000);

  expect(client.artifacts.status).toBe('ready');
  expect(client.artifacts.catalogue).toEqual([]);
  expect(client.artifacts.error).toBeUndefined();
});

it.each([
  '/api/collaboration',
  '/api/artifacts/list',
])('recovers a stalled read at %s without overlapping automatic retries', async (path) => {
  let reads = 0;
  delay = (value) => (value === path && ++reads === 1 ? Infinity : 0);
  await act(async () => root.render(<Harness />));
  await advance(29_000);
  expect(reads).toBe(1);
  expect(aborted).toEqual([]);
  await advance(6_000);
  expect(aborted).toEqual([path]);
  expect(reads).toBeGreaterThan(1);
  expect(client.snapshot.collaboration).toEqual(projection);
  expect(client.artifacts.status).toBe('ready');
  expect(client.snapshot.error).toBeUndefined();
  expect(sessionStorage.getItem(`${SESSION_KEY}:${location.origin}`)).toBe('fixture-human-session');
});

it.each([
  'materials',
  'permissions',
] as const)('releases the serial lane after a stalled %s POST read', async (kind) => {
  await act(async () => root.render(<Harness />));
  await advance(100);
  const path = kind === 'materials' ? '/api/collaboration/materials/list' : '/api/artifacts/management/read';
  const artifact = { ...coordinates, artifactId: 'artifact_fixture' } as SharedArtifact;
  const api = client.artifacts.api;
  if (!api) throw new Error('Expected the authenticated artifact client');
  const read = () =>
    kind === 'materials' ? client.materialClient.list('roadmap_fixture') : api.management.read(artifact);
  let reads = 0;
  delay = (value) => (value === path && ++reads === 1 ? Infinity : 0);
  let outcome = 'pending';
  void read().then(
    () => {
      outcome = 'success';
    },
    () => {
      outcome = 'failed';
    },
  );
  await advance(29_000);
  expect(outcome).toBe('pending');
  expect(reads).toBe(1);
  await advance(2_000);
  expect(outcome).toBe('failed');
  expect(aborted).toEqual([path]);
  const next = read();
  await advance(1_000);
  await expect(next).resolves.toEqual(
    kind === 'materials' ? responses[path] : (responses[path] as { management: unknown }).management,
  );
  expect(reads).toBe(2);
});

it('does not time out or replay a write, and starts queued read deadlines only when admitted', async () => {
  await act(async () => root.render(<Harness />));
  await advance(100);
  let writes = 0;
  delay = (path) => {
    if (path !== '/api/fixture-write') return 0;
    writes++;
    return 35_000;
  };
  const pending = client.hostHumanSession.request('/api/fixture-write', { method: 'POST', body: '{}' });
  await advance(33_000);
  expect(writes).toBe(1);
  expect(aborted).toEqual([]);
  await advance(4_000);
  await expect(pending).resolves.toEqual({ saved: true });
  expect(writes).toBe(1);
  expect(aborted).toEqual([]);
  expect(client.snapshot.error).toBeUndefined();
});

it('clears the pairing progress notice only after the matching Host confirms a connected identity', async () => {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent);
  history.replaceState(null, '', `/?collectiveId=${collective.collectiveId}&hostOrigin=https%3A%2F%2Fcafe.test`);
  await act(async () => root.render(<Harness />));
  await advance(100);
  let pairing: Promise<void> | undefined;
  await act(async () => {
    pairing = client.pairHost();
  });
  await advance(100);
  await pairing;
  expect(client.snapshot.notice).toBe('Clowder AI 正在安全托管连接凭据…');

  const hostInit = async (humanId: string, authorityStatus: 'connected' | 'revoked') => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://cafe.test',
          source: parent,
          data: {
            type: 'collective:host-context-init',
            bridgeId: 'bridge_12345678',
            ...coordinates,
            connectionId: 'con_12345678',
            humanId,
            authorityStatus,
          },
        }),
      );
    });
  };
  await hostInit('human_someoneelse', 'connected');
  expect(client.snapshot.notice).toBe('Clowder AI 正在安全托管连接凭据…');
  await hostInit(me.human.humanId, 'revoked');
  expect(client.snapshot.notice).toBe('Clowder AI 正在安全托管连接凭据…');
  await hostInit(me.human.humanId, 'connected');
  expect(client.snapshot.notice).toBeUndefined();
});

it('clears the visible v1 pairing notice when the trusted Host confirms pairing', async () => {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const hostOrigin = 'https://cafe.test';
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent);
  history.replaceState(null, '', `/?view=v1&collectiveId=${collective.collectiveId}&hostOrigin=${hostOrigin}`);
  await act(async () => root.render(<CollectiveClient />));
  await advance(200);
  const pairButton = () =>
    [...container.querySelectorAll('button')].find((button) => button.textContent === '连接本地 Café');
  const start = pairButton();
  if (!start) throw new Error('The v1 workspace must offer pairing');
  await act(async () => start.click());
  await advance(100);
  expect(container.textContent).toContain(PAIRING_PENDING_NOTICE);

  const confirm = async (origin: string) => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin,
          source: parent,
          data: { type: 'collective:v1-paired' },
        }),
      );
    });
  };
  await confirm('https://untrusted.test');
  expect(container.textContent).toContain(PAIRING_PENDING_NOTICE);
  await confirm(hostOrigin);
  expect(pairButton()).toBeUndefined();
  expect(container.textContent).not.toContain(PAIRING_PENDING_NOTICE);
});

it('takes the v1 theme and local works entry from the trusted Host', async () => {
  const postMessage = vi.fn();
  const parent = { postMessage } as unknown as Window;
  const hostOrigin = 'https://cafe.test';
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent);
  history.replaceState(null, '', `/?view=v1&collectiveId=${collective.collectiveId}&hostOrigin=${hostOrigin}`);
  await act(async () => root.render(<CollectiveClient />));
  await advance(1_000);

  const tools = container.querySelector('[data-slot-page="chat.composer.tools"]');
  expect(tools, container.textContent ?? '').not.toBeNull();
  const localWorks = () =>
    [...(tools?.querySelectorAll('button') ?? [])].find((button) =>
      button.textContent?.includes('从「我的 Café」发回作品'),
    );
  const showHostNavigation = async (origin: string, scheme: string, source: Window = parent) => {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', { origin, source, data: { type: 'collective:v1-slot-ready', scheme } }),
      );
    });
  };

  const shell = container.querySelector('.collective-v1-shell');
  expect(shell?.getAttribute('data-host-scheme')).toBeNull();
  expect(localWorks()).toBeUndefined();
  await showHostNavigation('https://untrusted.test', 'dark');
  await showHostNavigation(hostOrigin, 'dark', window);
  expect(localWorks()).toBeUndefined();
  expect(shell?.getAttribute('data-host-scheme')).toBeNull();
  await showHostNavigation(hostOrigin, 'dark');
  expect(localWorks()).toBeDefined();
  expect(shell?.getAttribute('data-host-scheme')).toBe('dark');
  await showHostNavigation(hostOrigin, 'sunset');
  expect(shell?.getAttribute('data-host-scheme')).toBe('dark');
  await showHostNavigation(hostOrigin, 'light');
  expect(shell?.getAttribute('data-host-scheme')).toBe('light');
  expect(tools?.querySelector('summary [aria-hidden="true"]')?.textContent).toBe('@');
  await act(async () => localWorks()?.click());
  expect(postMessage).toHaveBeenLastCalledWith({ type: 'collective:v1-open-local-works' }, hostOrigin);
});

it('opens a pasted bootstrap link, creates the named group and enters v1 without a popup', async () => {
  sessionStorage.clear();
  history.replaceState(null, '', '/?view=v1');
  const calls: string[] = [];
  let created = false;
  const open = vi.spyOn(window, 'open');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0] ?? '';
    calls.push(path);
    if (path === '/api/meta') return Response.json({ ...meta, bootstrapNeeded: true, capabilities: { channels: 1, sessionsV1: 1 } });
    if (path === '/api/auth/providers') return Response.json({ providers: [{ id: 'passcode', ready: true }] });
    if (path === '/api/auth/passcode/setup') {
      expect(JSON.parse(String(init?.body))).toMatchObject({ secret: 'example-bootstrap' });
      return Response.json({ completed: true, sessionToken: 'example-session', collectiveId: null });
    }
    if (path === '/api/collectives') {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer example-session');
      expect(JSON.parse(String(init?.body))).toEqual({ name: '猫猫协作组' });
      created = true;
      return Response.json({ collectiveId: collective.collectiveId });
    }
    if (path === '/api/me') return Response.json({
      ...me, auth: { provider: 'passcode', handle: 'fixture-owner' }, collectives: created ? [collective] : [],
    });
    if (path === '/api/v1/events/stream') return new Response(null);
    return Response.json(responses[path]);
  });
  await act(async () => root.render(<CollectiveClient />));
  expect(container.querySelector('.entry-context')).not.toBeNull();
  expect(container.querySelector('.collective-entry h2')?.textContent).toBe('初始化共同体');
  const form = container.querySelector<HTMLFormElement>('form');
  if (!form) throw new Error('Expected the onboarding form');
  for (const [name, value] of Object.entries({
    link: location.origin + '/?view=v1#bootstrap=example-bootstrap',
    handle: 'fixture-owner',
    displayName: '管理员',
    passcode: 'example-long-passcode',
  })) {
    const control = form.elements.namedItem(name) as HTMLInputElement;
    control.value = value;
  }
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(calls.filter((path) => path.includes('passcode') || path === '/api/collectives'))
    .toEqual(['/api/auth/passcode/setup', '/api/collectives']);
  expect(open).not.toHaveBeenCalled();
  expect(container.querySelector('.collective-v1-shell')).not.toBeNull();
  open.mockRestore();
});

it('opens a passwordless group from its setup link and keeps the browser session', async () => {
  sessionStorage.clear();
  history.replaceState(null, '', '/?view=v1#bootstrap=invite-fixture');
  let created = false;
  const token = 'a'.repeat(43);
  const open = vi.spyOn(window, 'open');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split('?')[0] ?? '';
    if (path === '/api/meta') return Response.json({ ...meta, bootstrapNeeded: !created, capabilities: { channels: 1, sessionsV1: 1 } });
    if (path === '/api/auth/providers') return Response.json({ providers: [{ id: 'invite', ready: true }] });
    if (path === '/api/auth/invite/setup') {
      expect(JSON.parse(String(init?.body))).toEqual({ secret: 'invite-fixture', displayName: '管理员', collectiveName: '自定义协作组' });
      created = true;
      return Response.json({ completed: true, sessionToken: token, collectiveId: collective.collectiveId }, { status: 201 });
    }
    if (path === '/api/me') return Response.json({
      ...me, auth: { provider: 'invite', handle: 'inv_fixture' }, collectives: created ? [collective] : [],
    });
    if (path === '/api/v1/events/stream') return new Response(null);
    return Response.json(responses[path]);
  });
  await act(async () => root.render(<CollectiveClient />));
  const form = container.querySelector<HTMLFormElement>('form')!;
  expect(form.querySelectorAll('input')).toHaveLength(2);
  expect(form.querySelector('input[type=password]')).toBeNull();
  const name = form.querySelector<HTMLInputElement>('input[name=collectiveName]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, '自定义协作组');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  form.querySelector<HTMLInputElement>('input[name=displayName]')!.value = '管理员';
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(created).toBe(true);
  expect(open).not.toHaveBeenCalled();
  expect(localStorage.getItem(SESSION_KEY + ':' + location.origin)).toBe(token);
  expect(container.querySelector('.collective-v1-shell')).not.toBeNull();
  open.mockRestore();
});
