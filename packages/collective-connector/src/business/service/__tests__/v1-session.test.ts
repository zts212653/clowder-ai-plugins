import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startCollectiveServer, type RunningCollectiveServer } from '../http-server.js';
import { CollectiveServiceStore } from '../store.js';
import { participationFixture } from './participation-fixture.js';

const resources: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of resources.splice(0).reverse()) await close();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'collective-v1-'));
  resources.push(() => rm(root, { recursive: true }));
  let time = Date.now();
  const now = () => time;
  const advanceTime = (ms: number) => { time += ms; };
  const first = await participationFixture(root, { now });
  const { store, owner, coordinates, connection } = first;
  const invite = await store.createInvite({ sessionToken: owner.sessionToken, collectiveId: coordinates.collectiveId });
  const attempt = await store.beginHumanAuth({
    provider: 'github', intent: { kind: 'accept_invite', inviteToken: invite.inviteToken },
  });
  const login = await store.completeHumanAuth({ provider: 'github', state: attempt.state, code: 'member' });
  const member = await store.exchangeHumanAuthCompletion(login.completionToken);
  const intent = await store.createPairingIntent({
    sessionToken: member.sessionToken, collectiveId: coordinates.collectiveId,
    hostOrigin: 'http://localhost:5182', nonce: 'participation-test-nonce',
  });
  const memberConnection = await store.exchangePairingIntent({ ...intent, endpointLabel: 'Member' });
  const listen = async (store: CollectiveServiceStore) => {
    const server = await startCollectiveServer({ store, port: 0 });
    resources.push(() => server.close());
    return server;
  };
  const request = async (server: RunningCollectiveServer, path: string, token: string, method = 'GET', body?: unknown) => {
    const response = await fetch(server.url + '/api/v1' + path, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...first, root, owner, member, connection, memberConnection, listen, request, now, advanceTime };
}

it('lets the creator add active collective humans to a session and notifies the new member', async () => {
  const f = await fixture();
  const server = await f.listen(f.store);
  const owner = f.owner.sessionToken, member = f.member.sessionToken;
  const collectiveId = f.coordinates.collectiveId;
  const memberHumanId = f.member.human.humanId;
  const created = await f.request(server, '/sessions', owner, 'POST', {
    collectiveId, title: 'People only', memberHumanIds: [],
  });
  const path = '/sessions/' + created.body.session.sessionId;
  const add = (token: string, memberHumanIds: string[]) => f.request(server, path + '/members', token, 'POST', { memberHumanIds });
  await expect(f.request(server, path, member)).resolves.toMatchObject({ status: 404 });
  let notifications = 0;
  const unsubscribe = f.store.v1.subscribe(member, { collectiveId }, () => { notifications++; });
  resources.push(async () => unsubscribe());
  await expect(add(owner, ['human-unknown', memberHumanId])).resolves.toMatchObject({ status: 400 });
  expect(notifications).toBe(0);
  await expect(add(owner, [memberHumanId, memberHumanId])).resolves.toMatchObject({
    status: 200, body: { session: { memberHumanIds: [f.owner.human.humanId, memberHumanId] } },
  });
  expect(notifications).toBe(1);
  await expect(add(member, [f.owner.human.humanId])).resolves.toMatchObject({ status: 403 });
  await expect(add(owner, [memberHumanId])).resolves.toMatchObject({ status: 200 });
  expect(notifications).toBe(1);
  await expect(f.request(server, path, member)).resolves.toMatchObject({ status: 200, body: { bindings: [] } });
  await expect(f.request(server, path + '/messages', owner, 'POST', { text: 'For you', mentions: [memberHumanId] }))
    .resolves.toMatchObject({ status: 201, body: { event: { mentions: [memberHumanId] } } });
  await expect(f.request(server, path, member)).resolves.toMatchObject({ body: { messages: [{ mentions: [memberHumanId] }] } });
  await expect(f.request(server, path + '/lifecycle', owner, 'PATCH', { action: 'archive' })).resolves.toMatchObject({ status: 200 });
  await expect(add(owner, [memberHumanId])).resolves.toMatchObject({ status: 409 });
}, 40_000);

it('publishes only explicitly labeled resource IDs from the owning paired endpoint', async () => {
  const f = await fixture();
  const server = await f.listen(f.store);
  const owner = f.owner.sessionToken, member = f.member.sessionToken;
  const post = (path: string, token: string, body: unknown) => f.request(server, path, token, 'POST', body);
  const created = await post('/sessions', owner, {
    collectiveId: f.coordinates.collectiveId, title: 'Resource choices', memberHumanIds: [f.member.human.humanId],
  });
  const path = '/sessions/' + created.body.session.sessionId;
  const key = f.memberConnection.endpointCredential;
  const connectionId = f.memberConnection.connectionId;
  await expect(post('/endpoints/register', key, {
    connectionId, isolatedText: true, cats: [{ catId: 'review-cat', catName: 'Reviewer' }],
  })).resolves.toMatchObject({ status: 200 });
  const bound = await post(path + '/cats', member, {
    connectionId, catId: 'review-cat', authTier: 'delegated', allowedProjectPaths: ['owner-only-scope', 'release-status'],
  });
  const publish = path + '/cats/' + bound.body.binding.bindingId + '/resources';
  const option = { scopeId: 'release-status', displayName: 'Release status' };
  await expect(post(publish, member, { connectionId, ...option })).resolves.toMatchObject({ status: 401 });
  await expect(post(publish, f.connection.endpointCredential, { connectionId: f.connection.connectionId, ...option }))
    .resolves.toMatchObject({ status: 403 });
  await expect(post(publish, key, { connectionId, ...option, path: 'private/status.md' })).resolves.toMatchObject({ status: 400 });
  await expect(post(publish, key, { connectionId, ...option, displayName: 'private/status.md' })).resolves.toMatchObject({ status: 400 });
  await expect(post(publish, key, { connectionId, ...option, scopeId: 'redis_configuration_status' }))
    .resolves.toMatchObject({ status: 400 });
  await expect(post(publish, key, { connectionId, ...option })).resolves.toMatchObject({ status: 200 });
  const renamed = { ...option, displayName: 'Release summary' };
  await expect(post(publish, key, { connectionId, ...renamed })).resolves.toMatchObject({ status: 200 });
  const view = await f.request(server, path, owner);
  expect(view.body.bindings[0].publicResources).toEqual([renamed]);
  expect(JSON.stringify(view)).not.toMatch(/owner-only-scope|private\/status|worktreeId/);
  await expect(post(path + '/messages', owner, {
    text: 'Summarize the release', mentions: [bound.body.binding.canonicalIdentity],
    requestedAction: { summary: renamed.displayName, targetResource: renamed.scopeId },
  })).resolves.toMatchObject({ status: 201, body: { event: { publicStage: 'executing' } } });
  await expect(f.request(server, path + '/cats/' + bound.body.binding.bindingId, member, 'DELETE'))
    .resolves.toMatchObject({ status: 200 });
  await expect(f.request(server, path, owner)).resolves.toMatchObject({ body: { bindings: [] } });
}, 40_000);

it('keeps queued work across restart and exposes private approvals exclusively to the owning member', async () => {
  const f = await fixture();
  const server = await f.listen(f.store);
  const owner = f.owner.sessionToken, member = f.member.sessionToken;
  const post = (path: string, token: string, body: unknown) => f.request(server, path, token, 'POST', body);
  const created = await post('/sessions', owner, {
    collectiveId: f.coordinates.collectiveId, title: 'Release', memberHumanIds: [f.member.human.humanId],
  });
  expect(created).toMatchObject({
    status: 201, body: { session: { memberHumanIds: [f.owner.human.humanId, f.member.human.humanId] } },
  });
  const path = '/sessions/' + created.body.session.sessionId;
  await expect(f.request(server, path, owner)).resolves.toMatchObject({ body: { bindings: [] } });
  const register = {
    connectionId: f.memberConnection.connectionId,
    isolatedText: true,
    cats: [{ catId: 'review-cat', catName: 'Release Reviewer' }],
  };
  await expect(post('/endpoints/register', f.memberConnection.endpointCredential, register)).resolves.toMatchObject({ status: 200 });
  const bind = { connectionId: register.connectionId, catId: 'review-cat', authTier: 'manual' };
  await expect(post(path + '/cats', owner, bind)).resolves.toMatchObject({ status: 403 });
  const bound = await post(path + '/cats', member, bind);
  expect(bound).toMatchObject({ status: 200 });

  await server.close();
  const reopened = await CollectiveServiceStore.open({
    dataDirectory: f.root, humanAuthProvider: f.humanAuthProvider, now: f.now,
  });
  const second = await f.listen(reopened.store);
  const send = (text: string) => f.request(second, path + '/messages', owner, 'POST', {
    text, mentions: [bound.body.binding.canonicalIdentity],
    requestedAction: { summary: 'Read config', targetResource: 'owner-only-fixture' },
  });
  const sent = await send('Can you summarize the configuration?');
  expect(sent).toMatchObject({ status: 201, body: { event: { publicStage: 'queued_offline' } } });
  expect(JSON.stringify(sent)).not.toContain('owner-only-fixture');
  const registerAgain = await f.request(second, '/endpoints/register', f.memberConnection.endpointCredential, 'POST', register);
  expect(registerAgain).toMatchObject({ status: 200, body: { deliveries: [] } });
  const publicView = await f.request(second, path, owner);
  expect(publicView).toMatchObject({ body: { approvals: [], messages: [{ publicStage: 'awaiting_owner_approval' }] } });
  expect(JSON.stringify(publicView)).not.toContain('owner-only-fixture');
  const privateView = await f.request(second, path, member);
  expect(privateView).toMatchObject({ body: { approvals: [{ requestedAction: { targetResource: 'owner-only-fixture' } }] } });
  const decide = '/approvals/' + privateView.body.approvals[0].approvalId + '/decide';
  await expect(f.request(second, decide, owner, 'POST', { decision: 'approved_once' })).resolves.toMatchObject({ status: 403 });
  f.advanceTime(8_000);
  await expect(f.request(second, decide, member, 'POST', { decision: 'approved_once' })).resolves.toMatchObject({ status: 200 });
  await expect(f.request(second, path, owner)).resolves.toMatchObject({ body: { messages: [{ publicStage: 'queued_offline' }] } });
  await expect(f.request(second, '/endpoints/register', f.memberConnection.endpointCredential, 'POST', register)).resolves.toMatchObject({
    body: { deliveries: [{ eventId: sent.body.event.eventId, approvedOnce: true }] },
  });
  await expect(f.request(second, path, member)).resolves.toMatchObject({
    body: { approvals: [{ decision: 'approved_once' }], messages: [{ publicStage: 'executing' }] },
  });
  f.advanceTime(8_000);
  await expect(f.request(second, path, owner)).resolves.toMatchObject({ body: { messages: [{ publicStage: 'queued_offline' }] } });
  let reconnectNotifications = 0;
  const unsubscribe = reopened.store.v1.subscribe(owner, { collectiveId: f.coordinates.collectiveId }, () => {
    reconnectNotifications++;
  });
  await expect(f.request(second, '/endpoints/register', f.memberConnection.endpointCredential, 'POST', register)).resolves.toMatchObject({
    body: { deliveries: [{ eventId: sent.body.event.eventId, approvedOnce: true }] },
  });
  expect(reconnectNotifications).toBe(1);
  unsubscribe();

  await expect(f.request(second, path + '/lifecycle', member, 'PATCH', { action: 'collapse' })).resolves.toMatchObject({ status: 200 });
  const collapsed = await f.request(second, path, member);
  expect(collapsed.body.session.collapsedByHumanIds).toEqual([f.member.human.humanId]);
  await expect(f.request(second, path + '/lifecycle', member, 'PATCH', { action: 'leave' })).resolves.toMatchObject({ status: 200 });
  await expect(f.request(second, path, member)).resolves.toMatchObject({ status: 404 });
  await expect(f.request(second, path, owner)).resolves.toMatchObject({ body: { bindings: [], messages: [{ eventId: sent.body.event.eventId }] } });
  await expect(f.request(second, path + '/lifecycle', owner, 'PATCH', { action: 'archive' })).resolves.toMatchObject({ status: 200 });
  await expect(send('Closed?')).resolves.toMatchObject({ status: 409 });
  await expect(f.request(second, path + '/lifecycle', owner, 'PATCH', { action: 'delete' })).resolves.toMatchObject({ status: 200 });
  await expect(f.request(second, path, owner)).resolves.toMatchObject({ status: 404 });
}, 40_000);

it('retires a previously bound cat when its isolated-text capability is withdrawn', async () => {
  const f = await fixture();
  const server = await f.listen(f.store);
  const owner = f.owner.sessionToken, member = f.member.sessionToken;
  const post = (path: string, token: string, body: unknown) => f.request(server, path, token, 'POST', body);
  const created = await post('/sessions', owner, {
    collectiveId: f.coordinates.collectiveId, title: 'Capability change', memberHumanIds: [f.member.human.humanId],
  });
  const path = '/sessions/' + created.body.session.sessionId;
  const { connectionId, endpointCredential } = f.memberConnection;
  const cat = { catId: 'review-cat', catName: 'Reviewer' };
  const register = (cats: typeof cat[]) => post('/endpoints/register', endpointCredential, { connectionId, isolatedText: true, cats });
  await post('/endpoints/register', endpointCredential, { connectionId, cats: [cat] });
  await expect(post(path + '/cats', member, { connectionId, catId: cat.catId, authTier: 'delegated' }))
    .resolves.toMatchObject({ status: 404 });
  await register([cat]);
  const bound = await post(path + '/cats', member, { connectionId, catId: cat.catId, authTier: 'delegated' });
  expect(bound.status).toBe(200);
  const send = () => post(path + '/messages', owner, { text: 'Can you respond?', mentions: [bound.body.binding.canonicalIdentity] });
  f.advanceTime(8_000);
  await expect(send()).resolves.toMatchObject({ status: 201, body: { event: { publicStage: 'queued_offline' } } });
  await expect(register([])).resolves.toMatchObject({ status: 200, body: { deliveries: [] } });
  const view = await f.request(server, path, owner);
  expect(view.body.bindings[0]).toMatchObject({ acceptsMention: false });
  expect(view.body.messages[0]).toMatchObject({ publicStage: 'unavailable' });
  await expect(send()).resolves.toMatchObject({ status: 409 });
  await expect(post(path + '/cats', member, { connectionId, catId: cat.catId, authTier: 'delegated' }))
    .resolves.toMatchObject({ status: 404 });
  await register([cat]);
  await expect(f.request(server, path, owner)).resolves.toMatchObject({ body: { bindings: [{ acceptsMention: true }] } });
  await expect(send()).resolves.toMatchObject({ status: 201 });
}, 40_000);


it('streams session changes and carries explicit works and cat replies to both human views', async () => {
  const f = await fixture();
  const server = await f.listen(f.store);
  const owner = f.owner.sessionToken, member = f.member.sessionToken;
  const post = (path: string, token: string, body: unknown) => f.request(server, path, token, 'POST', body);
  const stream = await fetch(server.url + '/api/v1/events/stream?collectiveId=' + f.coordinates.collectiveId, {
    headers: { authorization: 'Bearer ' + member },
  });
  expect(stream.headers.get('content-type')).toBe('text/event-stream');
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  resources.push(async () => { await reader.cancel(); });
  expect((await reader.read()).value).toContain('event: changed');

  const create = await post('/sessions', owner, {
    collectiveId: f.coordinates.collectiveId, title: 'Works', memberHumanIds: [f.member.human.humanId],
  });
  const path = '/sessions/' + create.body.session.sessionId;
  expect((await reader.read()).value).toContain('event: changed');
  const works = [
    { format: 'html', title: 'Demo', content: '<button>test</button>' },
    { format: 'markdown', title: 'Notes', content: '# Notes' },
    { format: 'pr_diff', title: 'Diff', content: '-before\n+after' },
  ];
  for (const artifact of works) {
    await expect(post(path + '/works', owner, {
      connectionId: f.connection.connectionId, artifact,
    })).resolves.toMatchObject({ status: 401 });
    await expect(post(path + '/works', f.connection.endpointCredential, {
      connectionId: f.connection.connectionId, artifact: { ...artifact, sourceThreadLabel: 'My Café' },
    })).resolves.toMatchObject({ status: 201 });
  }
  await expect(f.request(server, path, member)).resolves.toMatchObject({
    body: { messages: works.map(workAttachment => ({ workAttachment })) },
  });

  const register = { connectionId: f.memberConnection.connectionId, isolatedText: true, cats: [{ catId: 'chat-cat', catName: 'Chat' }] };
  const key = f.memberConnection.endpointCredential;
  const endpointStream = '/api/v1/events/stream?connectionId=' + register.connectionId;
  await expect(fetch(server.url + endpointStream, { headers: { authorization: 'Bearer ' + owner } }))
    .resolves.toMatchObject({ status: 401 });
  const endpoint = await fetch(server.url + endpointStream, { headers: { authorization: 'Bearer ' + key } });
  const endpointReader = endpoint.body!.pipeThrough(new TextDecoderStream()).getReader();
  resources.push(async () => { await endpointReader.cancel(); });
  expect((await endpointReader.read()).value).toContain('event: changed');
  await expect(post('/endpoints/register', key, register)).resolves.toMatchObject({ status: 200 });
  const bound = await post(path + '/cats', member, {
    connectionId: register.connectionId, catId: 'chat-cat', authTier: 'delegated',
    allowedProjectPaths: ['redis_configuration_status'],
  });
  expect((await endpointReader.read()).value).toContain('event: changed');
  const sensitive = await post(path + '/messages', owner, {
    text: 'Is Redis configured?', mentions: [bound.body.binding.canonicalIdentity],
    requestedAction: { summary: 'Check Redis configuration', targetResource: 'redis_configuration_status' },
  });
  expect(sensitive).toMatchObject({ status: 201, body: { event: { publicStage: 'awaiting_owner_approval' } } });
  const approvals = await f.request(server, path, member);
  const decision = '/approvals/' + approvals.body.approvals[0].approvalId + '/decide';
  await expect(post(decision, member, { decision: 'rejected' })).resolves.toMatchObject({ status: 200 });
  const sent = await post(path + '/messages', owner, { text: 'Explain these works', mentions: [bound.body.binding.canonicalIdentity] });
  expect(sent).toMatchObject({ body: { event: { publicStage: 'executing' } } });
  await expect(post('/endpoints/register', key, register)).resolves.toMatchObject({
    body: { deliveries: [{ eventId: sent.body.event.eventId, approvedOnce: false }] },
  });
  const finish = {
    connectionId: register.connectionId, eventId: sent.body.event.eventId, bindingId: bound.body.binding.bindingId,
    result: 'done', text: 'These works span a prototype, notes and a diff.',
  };
  await expect(post(path + '/deliveries', f.connection.endpointCredential, finish)).resolves.toMatchObject({ status: 401 });
  await expect(post(path + '/deliveries', key, finish)).resolves.toMatchObject({ status: 200, body: { status: 'done' } });
  await expect(post(path + '/deliveries', key, finish)).resolves.toMatchObject({ status: 200, body: { status: 'already_settled' } });
  const view = await f.request(server, path, owner);
  expect(view.body.messages.filter((message: { senderType: string }) => message.senderType === 'cat')).toEqual([
    expect.objectContaining({ text: finish.text, replyToEventId: finish.eventId }),
  ]);
}, 40_000);
