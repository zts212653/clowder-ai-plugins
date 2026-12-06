import { expect, it } from 'vitest';
import { createV1DeliveryRunner } from '../../../v1-delivery-runner.js';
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
    scopeId: 'project-status', worktreeId: 'worktree-1', path: 'docs/status.md',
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
  await grants.grant(v1GrantInput.parse(target), 'local-owner');
  await expect(grants.read(target.connectionId, delivery)).resolves.toMatchObject({ ...target, ownerUserId: 'local-owner' });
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
    async getHostRoute() { return undefined; },
    async watchV1() {},
    async requestV1(_connectionId, path, body) {
      if (path === '/endpoints/register') return { deliveries: [delivery] };
      sent.push(body);
      if (sent.length === 1) throw new Error('Lost transport before commit');
      return { status: 'done' };
    },
  }, {
    async answerSessionMessage() {
      invocations++;
      return { status: 'answered', text: 'A real reply as far as the delivery runner is concerned.' };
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
