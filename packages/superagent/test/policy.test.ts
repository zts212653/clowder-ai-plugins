import assert from 'node:assert/strict';
import test from 'node:test';
import { isPluginDeliveryInput } from '@clowder-ai/plugin-contract';
import { confirmPolicyPlan, enqueueIntake } from '../src/inbox.js';
import { authorizationFor, completeWake, readPolicy, reserveWake, savePolicy } from '../src/policy.js';
import { startSuperagent } from '../src/runtime.js';
import { inboxSchema, workSchema } from '../src/state.js';
import { event, fixture } from './fixture.js';

test('policy keeps legacy managed defaults, rejects unsafe grants, and updates with an owner revision fence', async () => {
  const f = fixture();
  const original = await readPolicy(f.host);
  assert.equal(original.revision, null);
  assert.equal(original.policy.mode, 'assist');
  assert.equal(original.policy.wipLimit, 10);
  assert.equal(original.policy.cooldownMinutes, 15);
  assert.equal(original.policy.dailyMaxCoordinatorWakes, 80);
  assert.equal(authorizationFor(original.policy, 'route_work', 'source-a'), 'confirm');

  const policy = structuredClone(original.policy);
  policy.mode = 'auto';
  policy.actionPolicy.actionAuthorizationMap.delete_persistent_storage = 'confirm';
  await assert.rejects(savePolicy(f.host, { policy, expectedRevision: null }, () => {}));
  policy.actionPolicy.actionAuthorizationMap.delete_persistent_storage = 'deny';
  policy.actionPolicy.actionAuthorizationMap.route_work = 'auto';
  await assert.rejects(savePolicy(f.host, { policy, expectedRevision: null }, () => {}));
  policy.actionPolicy.actionAuthorizationMap.route_work = 'confirm';
  policy.sessionRules['source-a'] = { threadId: 'source-a', mode: 'managed', autoApproveActions: ['post_status_nudge'] };
  const changed = await savePolicy(f.host, { policy, expectedRevision: null }, () => {});
  assert.equal(authorizationFor(changed.policy, 'post_status_nudge', 'source-a'), 'auto');
  assert.equal(authorizationFor(changed.policy, 'post_status_nudge', 'source-b'), 'confirm');
  assert.equal(authorizationFor(changed.policy, 'delete_persistent_storage', 'source-a'), 'deny');
  await assert.rejects(savePolicy(f.host, { policy, expectedRevision: null }, () => {}), /策略已经更新/);
  assert.deepEqual(await readPolicy(f.host), changed);
});

test('observed sources never wake; muted sources unsubscribe and do not read their PR facts', async () => {
  const f = fixture();
  await f.seed();
  const original = await readPolicy(f.host);
  const policy = original.policy;
  policy.sessionRules['source-a'] = { threadId: 'source-a', mode: 'observe' };
  policy.sessionRules['source-b'] = { threadId: 'source-b', mode: 'muted' };
  await savePolicy(f.host, { policy, expectedRevision: original.revision }, () => {});
  const originalList = f.host.tasks.list;
  const readScopes: string[] = [];
  f.host.tasks.list = async (filter) => {
    if (filter.threadId) readScopes.push(filter.threadId);
    return originalList(filter);
  };
  const runtime = await startSuperagent(f.host);
  await runtime.actions['superagent.observe'](event('plain-observe'), undefined);
  await runtime.actions['superagent.observe'](event('plain-muted', 'source-b'), undefined);
  await runtime.actions['superagent.tick']({}, undefined);
  assert.ok(f.subscriptions.has('source-a'));
  assert.ok(!f.subscriptions.has('source-b'));
  assert.deepEqual(readScopes, ['source-a']);
  assert.equal([...f.sent.values()].filter((item) => item.wake).length, 0);
});

test('the coordinator wakes reserve a daily slot atomically, retry the same ID, and enforce auto per-card cooldown', async () => {
  const f = fixture();
  const { policy } = await readPolicy(f.host);
  policy.dailyMaxCoordinatorWakes = 1;
  const now = Date.UTC(2026, 11, 3, 14);
  const [left, right] = await Promise.all([
    reserveWake(f.host, policy, { id: 'first', coordinatorThreadId: 'main', automatic: true }, now),
    reserveWake(f.host, policy, { id: 'second', coordinatorThreadId: 'main', automatic: true }, now),
  ]);
  assert.equal([left, right].filter(({ allowed }) => allowed).length, 1);
  const winner = left.allowed ? 'first' : 'second';
  assert.deepEqual(await reserveWake(f.host, policy, { id: winner, coordinatorThreadId: 'main', automatic: true }, now), {
    allowed: true,
  });
  assert.deepEqual(await reserveWake(f.host, { ...policy, dailyMaxCoordinatorWakes: 0 },
    { id: winner, coordinatorThreadId: 'main', automatic: true }, now), { allowed: false, reason: 'daily_limit' });
  await completeWake(f.host, winner, 'host-message');
  await completeWake(f.host, winner, 'host-message');
  await assert.rejects(completeWake(f.host, winner, 'different-message'));
  assert.deepEqual(await reserveWake(f.host, policy, { id: 'next-day', coordinatorThreadId: 'main', automatic: true }, now + 86_400_000), {
    allowed: true,
  });
  assert.deepEqual(await reserveWake(f.host, policy, { id: 'nudge-1', card: 'pr:a', automatic: true }, now), { allowed: true });
  assert.deepEqual(await reserveWake(f.host, policy, { id: 'nudge-2', card: 'pr:a', automatic: true }, now + 60_000), {
    allowed: false, reason: 'cooldown',
  });
  assert.deepEqual(await reserveWake(f.host, policy, { id: 'manual-nudge', card: 'pr:a', automatic: false }, now + 60_000), {
    allowed: true,
  });
});

test('observe mode keeps verification and audit while posting no automatic patrol notice', async () => {
  const f = fixture();
  await f.seed();
  const saved = await readPolicy(f.host);
  await savePolicy(f.host, { policy: { ...saved.policy, mode: 'observe' }, expectedRevision: saved.revision }, () => {});
  const pr = await f.host.tasks.create({ threadId: 'source-a', kind: 'pr_tracking', title: 'fixture PR' });
  await f.host.tasks.update(pr.id, { status: 'blocked' });
  const runtime = await startSuperagent(f.host);
  await runtime.actions['superagent.observe'](event('observation-only'), undefined);
  await runtime.actions['superagent.tick']({}, undefined);
  assert.ok([...f.rows.keys()].some((key) => key.startsWith('blocker:')));
  assert.ok([...f.rows.values()].some(({ value }) => typeof value === 'object' && value !== null &&
    'action' in value && value.action === 'patrol_reconciled'));
  assert.equal(f.sent.size, 0);
});

test('WIP leaves later decisions queued and resumes them without recreating earlier Work', async () => {
  const f = fixture();
  await f.seed();
  const snapshot = await readPolicy(f.host);
  snapshot.policy.wipLimit = 2;
  await savePolicy(f.host, { policy: snapshot.policy, expectedRevision: snapshot.revision }, () => {});
  const runtime = await startSuperagent(f.host);
  const main = [...f.threads.values()].find((thread) => thread.title === '我的助手')!.id;
  const ownerRequest = event('confirmed-wip', main);
  assert.ok(isPluginDeliveryInput(ownerRequest) && ownerRequest.kind === 'message');
  await enqueueIntake(f.host, ownerRequest, { confirmedBy: 'owner', consoleIntent: 'route_work' });
  await runtime.actions['superagent.tick']({}, undefined);
  const decisions = ['一', '二', '三'].map((number) => ({
    kind: 'start', title: `任务${number}`, outcome: 'write the isolated receipt', workerId: 'worker',
  }));
  await runtime.actions['superagent.route']({ eventId: 'confirmed-wip', decisions }, f.caller(main));
  await runtime.actions['superagent.tick']({}, undefined);
  assert.deepEqual([...f.tasks.values()].map(({ title }) => title), ['任务一', '任务二']);
  const first = [...f.tasks.values()][0]!;
  await f.host.tasks.update(first.id, { status: 'done' });
  await runtime.actions['superagent.tick']({}, undefined);
  assert.deepEqual([...f.tasks.values()].map(({ title }) => title), ['任务一', '任务二', '任务三']);
  assert.equal([...f.sent.values()].filter((row) => typeof row.wake === 'object' && row.wake.catId === 'worker').length, 3);
});

test('a confirmed plan held before execution cannot wake or create work after its scope becomes observe', async () => {
  const f = fixture();
  await f.seed();
  const runtime = await startSuperagent(f.host);
  const main = [...f.threads.values()].find((thread) => thread.title === '我的助手')!.id;
  const incoming = event('revoked-plan', 'source-a');
  assert.ok(isPluginDeliveryInput(incoming) && incoming.kind === 'message');
  await enqueueIntake(f.host, incoming, { confirmedBy: 'owner', consoleIntent: 'route_work' });
  await runtime.actions['superagent.tick']({}, undefined);
  await runtime.actions['superagent.route']({
    eventId: incoming.deliveryId,
    decisions: [{ kind: 'start', title: 'Held', outcome: 'test', workerId: 'worker' }],
  }, f.caller(main));
  const before = await readPolicy(f.host);
  before.policy.sessionRules['source-a'] = { threadId: 'source-a', mode: 'observe' };
  await savePolicy(f.host, { policy: before.policy, expectedRevision: before.revision }, () => {});
  await runtime.actions['superagent.tick']({}, undefined);
  assert.equal(f.tasks.size, 0);
  assert.equal([...f.sent.values()].filter((row) => typeof row.wake === 'object' && row.wake.catId === 'worker').length, 0);
  assert.ok((f.rows.get('plan:revoked-plan')?.value as { applied: boolean }).applied === false);
});

test('configured confirmation resumes the exact original source and one saved plan, without a second work or wake', async () => {
  const f = fixture();
  await f.seed();
  const saved = await readPolicy(f.host);
  await savePolicy(f.host, { policy: saved.policy, expectedRevision: saved.revision }, () => {});
  const runtime = await startSuperagent(f.host);
  const main = [...f.threads.values()].find((thread) => thread.title === '我的助手')!.id;
  const plan = { eventId: 'held', decisions: [{ kind: 'start', title: 'Held work', outcome: 'verified outcome', workerId: 'worker' }] };
  await runtime.actions['superagent.observe'](event('held'), undefined);
  await runtime.actions['superagent.tick']({}, undefined);
  const requested = await runtime.actions['superagent.route'](plan, f.caller(main));
  assert.ok(requested && typeof requested === 'object' && 'proposalId' in requested && typeof requested.proposalId === 'string');
  assert.ok('requiresOwnerConfirmation' in requested && requested.requiresOwnerConfirmation);
  assert.equal(inboxSchema.parse(f.rows.get('inbox:held')?.value).phase, 'confirming');
  const replay = await runtime.actions['superagent.route'](plan, f.caller(main));
  assert.deepEqual(replay, requested);
  await runtime.actions['superagent.tick']({}, undefined);
  assert.equal(f.tasks.size, 0);
  assert.equal([...f.sent.values()].filter((row) => row.wake).length, 1);
  const confirmed = await confirmPolicyPlan(f.host, requested.proposalId, 'held', 'owner', () => {});
  assert.equal(confirmed.proposal.result, 'source-held');
  await runtime.actions['superagent.tick']({}, undefined);
  const recorded = [...f.rows.entries()].find(([key]) => key.startsWith('work:'));
  assert.ok(recorded);
  assert.equal(workSchema.parse(recorded[1].value).sourceThreadId, 'source-a');
  assert.equal(workSchema.parse(recorded[1].value).sourceMessageId, 'source-held');
  assert.deepEqual(await confirmPolicyPlan(f.host, requested.proposalId, 'held', 'owner', () => {}), confirmed);
  await runtime.actions['superagent.tick']({}, undefined);
  assert.equal(f.tasks.size, 1);
  assert.equal([...f.sent.values()].filter((row) => row.wake).length, 2);
});

test('explicit route denial closes interpretation without creating a blocked intake failure', async () => {
  const f = fixture();
  await f.seed();
  const saved = await readPolicy(f.host);
  saved.policy.actionPolicy.actionAuthorizationMap.route_work = 'deny';
  await savePolicy(f.host, { policy: saved.policy, expectedRevision: saved.revision }, () => {});
  const runtime = await startSuperagent(f.host);
  const main = [...f.threads.values()].find((thread) => thread.title === '我的助手')!.id;
  await runtime.actions['superagent.observe'](event('denied'), undefined);
  await runtime.actions['superagent.tick']({}, undefined);
  const denied = await runtime.actions['superagent.route']({
    eventId: 'denied', decisions: [{ kind: 'start', title: 'Never starts', outcome: 'denied', workerId: 'worker' }],
  }, f.caller(main));
  assert.deepEqual(denied, { accepted: false, reason: 'policy_denied', eventId: 'denied' });
  assert.equal(inboxSchema.parse(f.rows.get('inbox:denied')?.value).phase, 'done');
  assert.ok(!f.rows.has('plan:denied'));
  assert.equal(f.tasks.size, 0);
  await runtime.actions['superagent.observe'](event('next-source', 'source-b'), undefined);
  await runtime.actions['superagent.tick']({}, undefined);
  assert.equal(inboxSchema.parse(f.rows.get('inbox:next-source')?.value).phase, 'routed');
});
