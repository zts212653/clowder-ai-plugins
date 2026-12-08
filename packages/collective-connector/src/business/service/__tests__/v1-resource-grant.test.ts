import { expect, it } from 'vitest';
import { memoryStorage, ownerAction } from '../../../../test/runtime-fixture.js';
import { createV1DeliveryRunner } from '../../../v1-delivery-runner.js';
import { v1ReturnActions } from '../../../v1-owner.js';
import { createV1ResourceGrants, v1GrantInput } from '../../../v1-resource-grant.js';
import type { V1Delivery } from '../v1-model.js';

it('grants only one exact local owner, summary, connection and binding', async () => {
  const records = new Map<string, { revision: number; value: unknown }>();
  const grants = createV1ResourceGrants({
    async get(key) { return records.get(key); },
    async set(key, value) { records.set(key, { revision: 1, value }); return { revision: 1 }; },
  });
  const target = {
    connectionId: 'con_owner', sessionId: 'ses_group', bindingId: 'bind_owner', catId: 'cat',
    scopeId: 'project-status', displayName: 'Project status', worktreeId: 'worktree-1', path: 'docs/status.md',
  };
  const delivery: V1Delivery = {
    ...target, eventId: 'evt_request', context: [], approvedOnce: false, authTier: 'delegated',
    allowedProjectPaths: [target.scopeId], text: 'What changed?',
    requestedAction: { targetResource: target.scopeId, summary: 'Share the project summary' },
  };

  await expect(grants.read(target.connectionId, delivery)).resolves.toBeUndefined();
  for (const path of ['C:\\secrets.md', '/secret.md', '../secret.md', 'docs\\..\\secret.md', 'docs/.env']) {
    expect(v1GrantInput.safeParse({ ...target, path }).success).toBe(false);
  }
  expect(v1GrantInput.safeParse({ ...target, displayName: 'C:\\secrets.md' }).success).toBe(false);
  const snapshot = { text: 'Pinned release notes', revision: 'revision-1' };
  await grants.grant(v1GrantInput.parse(target), 'local-owner', snapshot);
  await expect(grants.read(target.connectionId, delivery)).resolves.toMatchObject({ ...target, ownerUserId: 'local-owner', snapshot });
  await expect(grants.read('con_other', delivery)).resolves.toBeUndefined();
  await expect(grants.read(target.connectionId, { ...delivery, bindingId: 'bind_other' })).resolves.toBeUndefined();
  await expect(grants.read(target.connectionId, { ...delivery, catId: 'other' })).resolves.toBeUndefined();
  await expect(grants.read(target.connectionId, { ...delivery, allowedProjectPaths: [] })).resolves.toBeUndefined();
  await expect(grants.read(target.connectionId, { ...delivery, authTier: 'manual' })).resolves.toBeUndefined();
  await expect(grants.read(target.connectionId, { ...delivery, authTier: 'chat_only', approvedOnce: true })).resolves.toBeUndefined();
  await expect(grants.read(target.connectionId, { ...delivery, authTier: 'manual', approvedOnce: true })).resolves.toMatchObject(target);
});

it('resends a prepared reply when the connection drops without rerunning the Cat', async () => {
  const grant = createV1ResourceGrants({
    async get() { return undefined; },
    async set() { return { revision: 1 }; },
  });
  const delivery: V1Delivery = {
    sessionId: 'ses_group', bindingId: 'bind_owner', catId: 'cat', eventId: 'evt_request', text: 'How are you?',
    context: [], approvedOnce: false, authTier: 'chat_only', allowedProjectPaths: [],
  };
  const sent: Record<string, unknown>[] = [];
  let invocations = 0;
  const abort = new AbortController();
  const runner = createV1DeliveryRunner({
    getV1Owner() { return undefined; },
    async watchV1() {},
    async requestV1(_connectionId, path, body) {
      if (path === '/endpoints/register') return { deliveries: sent.length >= 2 ? [] : [delivery] };
      sent.push(body);
      if (sent.length === 1) throw new Error('Lost transport before commit');
      return { status: 'done' };
    },
  }, {
    isolatedText: {
      async listEligibleMemberIds() { return ['cat']; },
      async run() {
        invocations++;
        return { status: 'completed', text: 'A real reply as far as the delivery runner is concerned.' };
      },
    },
  }, grant, abort.signal);
  await runner.sync('con_owner', []);
  await runner.close();
  await runner.sync('con_owner', []);
  abort.abort();
  await runner.close();
  expect(sent).toEqual([
    { eventId: delivery.eventId, bindingId: delivery.bindingId, result: 'done', text: 'A real reply as far as the delivery runner is concerned.' },
    { eventId: delivery.eventId, bindingId: delivery.bindingId, result: 'done', text: 'A real reply as far as the delivery runner is concerned.' },
  ]);
  expect(invocations).toBe(1);
});

it('keeps the known local grant if publishing the changed resource fails', async () => {
  const grants = createV1ResourceGrants(memoryStorage());
  const target = {
    connectionId: 'con_owner', sessionId: 'ses_group', bindingId: 'bind_owner', catId: 'cat',
    scopeId: 'project-status', displayName: 'Project status', worktreeId: 'worktree-1', path: 'docs/status.md',
  };
  await grants.grant(target, 'local-owner', { text: 'Known summary', revision: 'revision-1' });
  const delivery: V1Delivery = {
    ...target, eventId: 'evt_request', context: [], approvedOnce: false, authTier: 'delegated',
    allowedProjectPaths: [target.scopeId], text: 'What changed?',
    requestedAction: { targetResource: target.scopeId, summary: 'Share status' },
  };
  let offline = true;
  const handlers = v1ReturnActions({
    connector: {
      async listConnections() { return []; },
      getV1Owner() { return 'local-owner'; },
      async requestV1(connectionId, path, body, owner) {
        expect([connectionId, path, body, owner]).toEqual([
          'con_owner', '/sessions/ses_group/cats/bind_owner/resources',
          { scopeId: 'project-status', displayName: 'New status' }, 'local-owner',
        ]);
        if (offline) throw new Error('Service unavailable');
        return {};
      },
    },
    assertActive() {},
    host: { workspaceRead: { async readText(locator) {
      expect(locator).toEqual({ worktreeId: 'worktree-1', path: 'docs/new.md', maxBytes: 16_000 });
      return { status: 'available', text: 'Private summary', revision: 'revision-2' };
    } } },
    resourceGrants: grants,
  });
  const update = ownerAction(handlers['collective.v1.owner.http']!, 'local-owner');
  const input = { request: {
    path: 'v1/resource-grant', method: 'POST',
    principal: { kind: 'owner', id: 'local-owner' },
    body: { ...target, path: 'docs/new.md', displayName: 'New status' },
  } };
  await expect(update(input)).rejects.toThrow('Service unavailable');
  await expect(grants.read(target.connectionId, delivery)).resolves.toMatchObject({ path: 'docs/status.md', snapshot: { revision: 'revision-1' } });
  offline = false;
  await expect(update(input)).resolves.toMatchObject({ status: 200 });
  await expect(grants.read(target.connectionId, delivery)).resolves.toMatchObject({
    path: 'docs/new.md', snapshot: { text: 'Private summary', revision: 'revision-2' },
  });
});

it('drains registered deliveries in FIFO order without another heartbeat or SSE notification', async () => {
  const deliveries: V1Delivery[] = ['first', 'second', 'third'].map(eventId => ({
    sessionId: 'ses_group', bindingId: 'bind_owner', catId: 'cat', eventId, text: eventId,
    context: [], approvedOnce: false, authTier: 'chat_only', allowedProjectPaths: [],
  }));
  const answered: string[] = [], sent: unknown[] = [];
  const abort = new AbortController();
  const runner = createV1DeliveryRunner({
    getV1Owner() { return undefined; },
    async watchV1() {},
    async requestV1(_connectionId, path, body) {
      if (path === '/endpoints/register') return { deliveries: deliveries.slice(sent.length) };
      expect(body.eventId).toEqual(deliveries[sent.length]?.eventId);
      sent.push(body.eventId);
      return { status: 'done' };
    },
  }, {
    isolatedText: {
      async listEligibleMemberIds() { return ['cat']; },
      async run({ text }) {
        const turn = JSON.parse(text);
        answered.push(turn.question);
        return { status: 'completed', text: turn.question };
      },
    },
  }, createV1ResourceGrants({
    async get() { return undefined; },
    async set() { return { revision: 1 }; },
  }), abort.signal);
  await runner.sync('con_owner', []);
  try {
    await expect.poll(() => sent, { timeout: 300 }).toEqual(['first', 'second', 'third']);
    expect(answered).toEqual(sent);
  } finally {
    abort.abort();
    await runner.close();
  }
});
