import assert from 'node:assert/strict';
import test from 'node:test';
import {
  blockerDetail,
  board,
  createConsole,
  decideReview,
  dismissBlocker,
  propose,
  requestReview,
  snapshot,
  snoozeBlocker,
} from '../src/console.js';
import { audit, patrol } from '../src/patrol.js';
import { auditSchema, blockerSchema, type Preferences, reviewSchema, runtimeSchema } from '../src/state.js';
import { event, fixture } from './fixture.js';

const owner = (f: ReturnType<typeof fixture>) => ({
  kind: 'owner-http-request' as const,
  userId: 'owner',
  pluginInstanceId: f.host.pluginInstanceId,
  operation: 'write' as const,
  contributionId: 'page',
  declaredPath: 'panel',
  method: 'POST',
  signal: new AbortController().signal,
  assertCurrent: async () => {},
});

/** A fully valid Preferences object for direct console/patrol calls. */
function pref(overrides: Partial<Preferences> = {}): Preferences {
  return {
    v: 1 as const,
    name: '我的助手',
    enabled: true,
    started: true,
    responsibility: 'Investigate, implement and verify entrusted sample work. Ask for decisions.',
    coordinatorId: 'coordinator',
    workerIds: ['worker'],
    threadIds: ['source-a'],
    ...overrides,
  };
}

async function started() {
  const f = fixture();
  await f.seed();
  return f;
}

/** Create one canonical work through the real intake path so the fixture stays honest. */
async function withWork(f: ReturnType<typeof fixture>) {
  const { startSuperagent } = await import('../src/runtime.js');
  const runtime = await startSuperagent(f.host);
  await runtime.actions['superagent.observe'](event('console-work'));
  await runtime.actions['superagent.tick']({});
  const coordinator = [...f.sent.values()].find((m) => m.wake)!.threadId;
  await runtime.actions['superagent.route'](
    {
      eventId: 'console-work',
      decisions: [{ kind: 'start', title: '导出修复', outcome: '修复导出', workerId: 'worker' }],
    },
    f.caller(coordinator),
  );
  await runtime.actions['superagent.tick']({});
  const main = runtimeSchema.parse(f.rows.get('runtime')?.value).mainThreadId!;
  return { runtime, main, task: [...f.tasks.values()][0] };
}

function blockersIn(host: ReturnType<typeof fixture>['host']) {
  return import('../src/state.js').then(({ records }) => records(host, 'blocker', blockerSchema));
}

test('a blocker closes itself when its source stops being true', async () => {
  const f = await started();
  const { runtime, task } = await withWork(f);

  // A worker report puts the work into "blocked": that is a real, derived blocker.
  await runtime.actions['superagent.report'](
    { workId: task.id, reportId: 'r1', kind: 'result', content: '结果好了，请验收。' },
    f.caller(task.threadId, 'worker'),
  );
  await runtime.actions['superagent.tick']({});
  const first = await patrol(f.host, pref());
  const firstIds = first.open.map((row) => row.id).sort();
  assert.ok(first.open.length >= 1, 'a delivered result is something the owner must act on');
  assert.ok(
    first.open.some((row) => row.workId === task.id && row.kind === 'approval'),
    'the blocker is bound to canonical Work',
  );

  // Nothing in the source changed: a second pass must not create a duplicate row.
  const second = await patrol(f.host, pref());
  assert.deepEqual(second.open.map((row) => row.id).sort(), firstIds, 'the same source yields the same rows');
  assert.equal(second.created.length, 0, 'an unchanged source creates nothing new');

  // The owner accepts the work; the source is no longer true, so the row retires itself
  // without the owner touching the blocker at all.
  const before = f.tasks.get(task.id)!;
  await f.host.tasks.update(task.id, {
    entrustedWork: {
      expectedRevision: before.entrustedWork!.revision,
      closure: {
        state: 'satisfied',
        condition: '用户接受交付结果',
        expectedSignal: 'explicit-owner-acceptance',
        evidenceRefs: ['message:accepted'],
      },
    },
  });
  const third = await patrol(f.host, pref());
  assert.ok(third.resolved.length >= 1, 'a merged/accepted source must close its own blocker');
  assert.equal(third.open.some((row) => row.workId === task.id), false);
  const open = await blockersIn(f.host);
  assert.equal(open.some((row) => row.status === 'open' && row.workId === task.id), false);
  await runtime.stop({ reason: 'test' });
});

test('a patrol row records how it is verified and when it closes itself', async () => {
  const f = await started();
  const { runtime, task } = await withWork(f);
  await runtime.actions['superagent.report'](
    { workId: task.id, reportId: 'r1', kind: 'result', content: '请安排本地开窗验收。' },
    f.caller(task.threadId, 'worker'),
  );
  await runtime.actions['superagent.tick']({});
  // The patrol reads the work thread's real message history; a request for local
  // verification arrives as the worker's latest message.
  f.history.set(task.threadId, [
    {
      id: 'worker-message-1',
      timestamp: Date.now(),
      content: '请安排本地开窗验收。',
      sender: { kind: 'cat', catId: 'worker' },
    },
  ]);
  const result = await patrol(f.host, pref());
  // Several rows can point at one Work (its question, its task). The task-derived
  // row is the one whose evidence is the work thread's latest message.
  const row = result.open.find((entry) => entry.sourceRef === `task:${task.id}`)!;
  assert.ok(row.verifyRule.length > 0, 'every row names the source re-read on the next pass');
  assert.ok(row.autoCloseWhen.length > 0, 'every row names the condition that closes it');
  assert.equal(row.kind, 'window', 'a request for local verification is a window blocker, not a generic approval');
  assert.ok(row.verifiedAt > 0);
  await runtime.stop({ reason: 'test' });
});

test('the console snapshot counts each blocker once and keeps reviews in "needs me"', async () => {
  const f = await started();
  await f.host.storage.set('blocker:b1', {
    id: 'b1',
    kind: 'external',
    title: 'PR 待审核',
    detail: '',
    actionLabel: '催办',
    actionKind: 'nudge',
    sourceRef: 'pr:1',
    verifyRule: '重读 PR 状态',
    autoCloseWhen: 'PR 离开阻塞',
    verifiedAt: Date.now(),
    firstSeenAt: Date.now(),
    status: 'open',
  });
  await f.host.storage.set('queue', {
    inbox: [],
    plans: [],
    reports: [],
    works: [],
    questions: [],
    blockers: ['b1'],
    closedBlockers: [],
    reviews: [],
    proposals: [],
    audits: [],
  });
  // Register the review after seeding the index so its id is appended, not clobbered.
  await requestReview(f.host, {
    title: '融合方案',
    artifactKind: 'plan',
    revision: 'v3',
    sourceRef: 'artifact:plan-v3',
  });
  const snap = await snapshot(f.host, pref());
  assert.equal(snap.reviews.length, 1);
  assert.equal(snap.counts.needMe, 1, 'the pending review counts once');
  assert.equal(snap.counts.waiting, 1, 'the external wait is in the waiting group, not "needs me"');
  assert.equal(snap.status, 'listening');
  assert.equal(snap.blockers.length, 1);
});

test('a snoozed blocker is verified but hidden from the rail until its deadline', async () => {
  const f = await started();
  await f.host.storage.set('blocker:b1', {
    id: 'b1',
    kind: 'approval',
    title: '等你拍板',
    detail: '',
    actionLabel: '去看',
    actionKind: 'open_review',
    sourceRef: 'task:t1',
    verifyRule: '重读任务',
    autoCloseWhen: '任务不再等待',
    verifiedAt: Date.now(),
    firstSeenAt: Date.now(),
    status: 'open',
  });
  await f.host.storage.set('queue', {
    inbox: [],
    plans: [],
    reports: [],
    works: [],
    questions: [],
    blockers: ['b1'],
    closedBlockers: [],
    reviews: [],
    proposals: [],
    audits: [],
  });
  assert.equal((await snapshot(f.host, pref())).blockers.length, 1);
  await snoozeBlocker(f.host, 'b1', 60);
  assert.equal((await snapshot(f.host, pref())).blockers.length, 0, 'a snooze hides the row without deleting it');
  const row = await blockerDetail(f.host, 'b1');
  assert.ok(row.blocker.snoozedUntil! > Date.now());
});

test('a decision on one review closes only that review', async () => {
  const f = await started();
  await requestReview(f.host, { title: '融合方案', artifactKind: 'plan', revision: 'v3', sourceRef: 'artifact:plan' });
  await requestReview(f.host, { title: '驾驶舱原型', artifactKind: 'prototype', revision: 'v2', sourceRef: 'artifact:proto' });
  const pending = await snapshot(f.host, pref());
  assert.equal(pending.reviews.length, 2);
  await decideReview(f.host, { reviewId: pending.reviews[0].id, decision: 'approved' });
  const after = await snapshot(f.host, pref());
  assert.equal(after.reviews.length, 1, 'approving one review leaves the other pending');
});

test('a new revision of the same artifact reopens review, and the old decision is kept', async () => {
  const f = await started();
  const first = await requestReview(f.host, {
    title: '融合方案',
    artifactKind: 'plan',
    revision: 'v3',
    sourceRef: 'artifact:plan',
  });
  await decideReview(f.host, { reviewId: first.review.id, decision: 'changes_requested', note: '补上回执链路' });
  const second = await requestReview(f.host, {
    title: '融合方案',
    artifactKind: 'plan',
    revision: 'v4',
    sourceRef: 'artifact:plan',
  });
  assert.notEqual(second.review.id, first.review.id, 'a new revision is a new review row');
  assert.equal(second.review.status, 'pending');
  const old = await f.host.storage.get(`review:${first.review.id}`);
  assert.equal((old!.value as { status: string }).status, 'changes_requested', 'the old decision stays readable');
  const rows = await import('../src/state.js').then(({ records }) => records(f.host, 'review', reviewSchema));
  assert.ok(rows.some((row) => row.id === second.review.id && row.revision === 'v4'));
});

test('a chat command is only recorded; nothing runs before the owner confirms', async () => {
  const f = await started();
  const sentBefore = f.sent.size;
  const { proposal } = await propose(f.host, {
    command: '催一下鲸鲸',
    kind: 'nudge',
    summary: '向执行成员发一条催办',
    payload: { workId: 'w1' },
  });
  assert.equal(proposal.status, 'pending');
  assert.equal(f.sent.size, sentBefore, 'proposing a command sends nothing');
  const snap = await snapshot(f.host, pref());
  assert.equal(snap.proposals.length, 1);
});

test('the console HTTP surface refuses non-owner requests and never invents rows', async () => {
  const f = await started();
  const actions = createConsole(f.host, async () => pref(), () => {});
  await assert.rejects(
    async () =>
      actions['superagent.page']({ request: { method: 'POST', path: 'panel', body: { op: 'snapshot' } } }),
    /插件页面/,
  );
  const ok = await actions['superagent.page'](
    { request: { method: 'POST', path: 'panel', body: { op: 'snapshot' } } },
    undefined,
    owner(f),
  );
  assert.equal((ok as { status: number }).status, 200);
  const unknown = await actions['superagent.page'](
    { request: { method: 'POST', path: 'panel', body: { op: 'drop_database' } } },
    undefined,
    owner(f),
  );
  assert.equal((unknown as { status: number }).status, 400, 'an unknown operation is refused, not guessed');
});

test('the activated runtime exposes the owner console and activity webhooks', async () => {
  const f = await started();
  const { startSuperagent } = await import('../src/runtime.js');
  const runtime = await startSuperagent(f.host);
  try {
    const page = await runtime.actions['superagent.page'](
      { request: { method: 'POST', body: { op: 'snapshot' } } },
      undefined,
      owner(f),
    );
    assert.equal((page as { status: number }).status, 200);
    const activity = await runtime.actions['superagent.activity'](
      { request: { method: 'GET' } },
      undefined,
      { ...owner(f), operation: 'read' },
    );
    assert.equal((activity as { status: number }).status, 200);
  } finally {
    await runtime.stop({ reason: 'test' });
  }
});

test('confirmed console commands dispatch once to the real commander or assigned worker', async () => {
  const f = await started();
  const { runtime, main, task } = await withWork(f);
  const post = async (body: Record<string, unknown>) => {
    const result = await runtime.actions['superagent.page']({ request: { method: 'POST', body } }, undefined, owner(f));
    const response = result as { status: number; body: string };
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  };
  try {
    const before = f.sent.size;
    const ask = await post({ op: 'propose', command: '请告诉我导出修复的进度', kind: 'reply', summary: '查询进度' });
    assert.equal(f.sent.size, before);
    const receipt = await post({ op: 'confirm_proposal', id: ask.proposal.id });
    assert.equal(receipt.proposal.status, 'applied');
    assert.deepEqual(await post({ op: 'confirm_proposal', id: ask.proposal.id }), receipt);
    await runtime.actions['superagent.tick']({});
    const reads = await runtime.actions['superagent.inspect']({}, f.caller(main)) as {
      inbox: { confirmedBy?: string; delivery: { deliveryId: string; envelope: { actor: { kind: string } } } }[];
    };
    assert.equal(reads.inbox[0].confirmedBy, 'owner');
    assert.equal(reads.inbox[0].delivery.envelope.actor.kind, 'plugin');
    await assert.rejects(async () => runtime.actions['superagent.route']({
      eventId: reads.inbox[0].delivery.deliveryId,
      decisions: [{ kind: 'start', title: '未授权派发', outcome: '这次只问进展', workerId: 'worker' }],
    }, f.caller(main)), /仅授权对话回复/);
    assert.equal(f.sent.get(`${main}:console:${ask.proposal.id}`)?.wake, undefined);
    const wake = f.sent.get(`${main}:coordinate:console:${ask.proposal.id}:0`);
    assert.deepEqual(wake?.wake, { catId: 'coordinator', exact: true });
    const content = wake?.payload.elements[0];
    assert.equal(content?.kind, 'text');
    assert.match(content?.kind === 'text' ? content.payload.text : '', /请告诉我导出修复的进度/);

    const nudge = await post({
      op: 'propose', command: '请回报进展', kind: 'nudge', summary: '催一下执行成员', payload: { workId: task.id },
    });
    assert.equal(f.sent.get(`${task.threadId}:console:${nudge.proposal.id}`), undefined);
    await post({ op: 'confirm_proposal', id: nudge.proposal.id });
    assert.deepEqual(
      f.sent.get(`${task.threadId}:console:${nudge.proposal.id}`)?.wake,
      { catId: 'worker', exact: true },
    );

    const pr = { ...task, id: 'pr-1', kind: 'pr_tracking' as const, status: 'blocked' as const };
    f.tasks.set(pr.id, pr);
    const blocker = (await patrol(f.host, pref())).open.find((row) => row.sourceRef === 'pr:pr-1')!;
    const stale = await post({
      op: 'propose', command: '催办仍待审核的 PR', kind: 'nudge', summary: '催办审核',
      payload: { workId: task.id, blockerId: blocker.id },
    });
    f.tasks.set(pr.id, { ...pr, status: 'done' });
    const refused = await runtime.actions['superagent.page']({
      request: { method: 'POST', body: { op: 'confirm_proposal', id: stale.proposal.id } },
    }, undefined, owner(f)) as { status: number };
    assert.equal(refused.status, 409);
    assert.equal(f.sent.get(`${task.threadId}:console:${stale.proposal.id}`), undefined);
  } finally {
    await runtime.stop({ reason: 'test' });
  }
});

test('the board shows every known work with its live task state', async () => {
  const f = await started();
  const { runtime, task } = await withWork(f);
  const rows = await board(f.host, pref());
  assert.equal(rows.works.length, 1);
  assert.equal(rows.works[0].workId, task.id);
  assert.equal(rows.works[0].status, 'todo');
  await runtime.actions['superagent.report'](
    { workId: task.id, reportId: 'board-failure', kind: 'error', content: '还没交付。' },
    f.caller(task.threadId, 'worker'),
  );
  await runtime.actions['superagent.tick']({});
  const noDelivery = await runtime.actions['superagent.page'](
    { request: { method: 'POST', body: { op: 'accept_work', workId: task.id, accepted: true } } },
    undefined, owner(f),
  );
  assert.equal((noDelivery as { status: number }).status, 409);
  await runtime.actions['superagent.report'](
    { workId: task.id, reportId: 'board-result', kind: 'result', content: '已交付，请验收。' },
    f.caller(task.threadId, 'worker'),
  );
  await runtime.actions['superagent.tick']({});
  const accepted = await runtime.actions['superagent.page'](
    { request: { method: 'POST', body: { op: 'accept_work', workId: task.id, accepted: true } } },
    undefined, owner(f),
  );
  assert.equal((accepted as { status: number }).status, 200);
  const finished = await board(f.host, pref());
  assert.equal(finished.works[0].status, 'done');
  assert.equal(finished.works[0].closure, 'satisfied');
  await runtime.stop({ reason: 'test' });
});

test('patrol retries a lost notification receipt without duplicating the real conversation message', async () => {
  const f = await started();
  const { runtime, main, task } = await withWork(f);
  try {
    f.tasks.set('pr-fixture', { ...task, id: 'pr-fixture', kind: 'pr_tracking', status: 'blocked' });
    const data = await f.host.storage.get('runtime');
    await f.host.storage.set('runtime', { ...data?.value as object, lastPatrolAt: 0 });
    const send = f.host.messaging.send;
    let lost = false;
    f.host.messaging.send = async (draft) => {
      const receipt = await send(draft);
      if (!lost && draft.idempotencyKey.startsWith('patrol:')) {
        lost = true;
        throw new Error('Notification receipt lost');
      }
      return receipt;
    };
    await assert.rejects(async () => runtime.actions['superagent.tick']({}), /Notification receipt lost/);
    await runtime.actions['superagent.tick']({});
    const notices = [...f.sent.values()].filter((row) => row.idempotencyKey.startsWith('patrol:'));
    assert.equal(notices.length, 1);
    assert.equal(notices[0].threadId, main);
    assert.equal(notices[0].wake, undefined);
  } finally {
    await runtime.stop({ reason: 'test' });
  }
});

test('the audit trail records what happened, in order, without duplicates', async () => {
  const f = await started();
  await audit(f.host, { actor: 'patrol', action: 'patrol_reconciled', summary: '巡检复核阻塞：新增 1 项。' });
  await audit(f.host, { actor: 'owner', action: 'blocker_dismissed', summary: '关闭待办。' });
  const snap = await snapshot(f.host, pref());
  assert.equal(snap.timeline.length, 2);
  assert.equal(snap.timeline[0].actor, 'owner', 'newest first');
});

test('dismissing a blocker keeps the reason in audit and removes it from the rail', async () => {
  const f = await started();
  await f.host.storage.set('blocker:b1', {
    id: 'b1',
    kind: 'approval',
    title: '等你拍板',
    detail: '',
    actionLabel: '去看',
    actionKind: 'open_review',
    sourceRef: 'task:t1',
    verifyRule: '重读任务',
    autoCloseWhen: '任务不再等待',
    verifiedAt: Date.now(),
    firstSeenAt: Date.now(),
    status: 'open',
  });
  await f.host.storage.set('queue', {
    inbox: [],
    plans: [],
    reports: [],
    works: [],
    questions: [],
    blockers: ['b1'],
    closedBlockers: [],
    reviews: [],
    proposals: [],
    audits: [],
  });
  await dismissBlocker(f.host, 'b1', '这是我自己处理的，不用跟');
  assert.equal((await snapshot(f.host, pref())).blockers.length, 0);
  const audits = await import('../src/state.js').then(({ records }) => records(f.host, 'audit', auditSchema));
  assert.ok(audits.some((row) => row.summary.includes('这是我自己处理的')));
});
