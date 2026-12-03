import assert from 'node:assert/strict';
import test from 'node:test';
import { patrol } from '../src/patrol.js';
import { editIndex, writeRecord } from '../src/state.js';
import { fixture } from './fixture.js';

function setup() {
  const f = fixture();
  const preferences = {
    ...f.preferences,
    v: 1 as const,
    started: true,
    coordinatorId: 'coordinator',
    workerIds: ['worker'],
    threadIds: ['source-a'],
  };
  async function addWork(title: string, status: 'doing' | 'blocked' = 'doing') {
    const thread = await f.host.threads.create({ title, parentThreadId: 'source-a', participants: ['worker'] });
    await f.host.threads.update(thread.id, { preferredCats: ['worker'] });
    const task = await f.host.tasks.create({
      kind: 'work',
      subjectKey: title,
      title,
      threadId: thread.id,
      ownerCatId: 'worker',
      entrustedWork: {
        sourceMessageId: 'source-message',
        intendedOutcome: title,
        closure: { condition: 'User acceptance', expectedSignal: 'owner-approved' },
      },
    });
    await f.host.tasks.update(task.id, { status });
    await writeRecord(f.host, 'work', task.id, {
      key: task.id,
      title,
      outcome: title,
      workerId: 'worker',
      threadId: thread.id,
      sourceThreadId: 'source-a',
      sourceMessageId: 'source-message',
      taskId: task.id,
    });
    await editIndex(f.host, 'work', task.id, true);
    return task;
  }
  return { ...f, addWork, patrol: (now = Date.now()) => patrol(f.host, preferences, now) };
}

test('historical participation does not count as present routability', async () => {
  const f = setup();
  const task = await f.addWork('Worker unavailable');
  const getCats = f.host.threads.getCats;
  f.host.threads.getCats = async (id) => ({ ...(await getCats(id)), routableNow: [] });
  const first = await f.patrol();
  assert.equal(first.open.find((row) => row.sourceRef === `cats:${task.threadId}`)?.workId, task.id);

  f.host.threads.getCats = async (id) => {
    const cats = await getCats(id);
    return { ...cats, routableNotJoined: cats.routableNow, routableNow: [], participants: [] };
  };
  const second = await f.patrol();
  assert.ok(second.resolved.some((row) => row.sourceRef === `cats:${task.threadId}`));
});

test('a stalled worker is reported once while unrelated messages and elapsed minutes change', async () => {
  const f = setup();
  const task = await f.addWork('Quiet worker');
  const now = Date.now();
  f.history.set(task.threadId, [
    { id: 'worker', timestamp: now - 91 * 60_000, content: 'Starting', sender: { kind: 'cat', catId: 'worker' } },
    { id: 'other', timestamp: now - 50, content: 'Unrelated update', sender: { kind: 'cat', catId: 'other' } },
  ]);
  const before = await f.patrol(now);
  assert.equal(before.created.find((row) => row.sourceRef === `stall:${task.threadId}`)?.workId, task.id);
  const after = await f.patrol(now + 60_000);
  assert.equal(after.created.length, 0);
  assert.ok(after.open.some((row) => row.sourceRef === `stall:${task.threadId}`));
});

test('an unavailable Work read preserves a question from its source conversation', async () => {
  const f = setup();
  const task = await f.addWork('Await owner', 'blocked');
  await writeRecord(f.host, 'question', 'review', {
    id: 'review', workId: task.id, sourceThreadId: 'source-a', content: 'Check the plan', resolved: false,
  });
  await editIndex(f.host, 'question', 'review', true);
  const now = Date.now();
  await f.patrol(now);
  f.host.tasks.get = async () => {
    throw new Error('Task authority unavailable');
  };
  const result = await f.patrol(now + 30_000);
  assert.equal(result.open.find((row) => row.sourceRef === 'question:review')?.verifiedAt, now);
  assert.deepEqual(result.resolved, []);
});

test('unanswered intake questions surface for selected and commander conversations only', async () => {
  const f = setup();
  await f.host.storage.set('runtime', { mainThreadId: 'source-b' });
  for (const [id, sourceThreadId] of [['selected', 'source-a'], ['commander', 'source-b'], ['outside', 'outside']]) {
    await writeRecord(f.host, 'question', id, { id, sourceThreadId, content: 'Which work should I take?', resolved: false });
    await editIndex(f.host, 'question', id, true);
  }
  const first = await f.patrol();
  assert.deepEqual(first.open.map((row) => row.sourceRef).sort(), ['question:commander', 'question:selected']);
  assert.ok(first.open.every((row) => row.workId === undefined && row.kind === 'approval'));

  await writeRecord(f.host, 'question', 'selected', {
    id: 'selected', sourceThreadId: 'source-a', content: 'Which work should I take?', resolved: true,
  });
  const second = await f.patrol();
  assert.deepEqual(second.open.map((row) => row.sourceRef), ['question:commander']);
  assert.deepEqual(second.resolved.map((row) => row.sourceRef), ['question:selected']);
});

test('a result marker does not duplicate the Work acceptance card', async () => {
  const f = setup();
  const task = await f.addWork('Delivered result', 'blocked');
  await writeRecord(f.host, 'question', 'result', {
    id: 'result', workId: task.id, kind: 'result', sourceThreadId: 'source-a', content: 'The result is ready', resolved: false,
  });
  await editIndex(f.host, 'question', 'result', true);
  const result = await f.patrol();
  assert.deepEqual(result.open.map((row) => row.sourceRef), [`task:${task.id}`]);
});

test('a PR on a shared source appears once without guessing which worker should be nudged', async () => {
  const f = setup();
  await f.addWork('First task');
  await f.addWork('Second task');
  const pr = await f.host.tasks.create({ title: 'PR #1', kind: 'pr_tracking', threadId: 'source-a' });
  await f.host.tasks.update(pr.id, { status: 'blocked' });
  const list = f.host.tasks.list;
  let sourceReads = 0;
  f.host.tasks.list = async (filter) => {
    if (filter.threadId === 'source-a') sourceReads++;
    return (await list(filter)).filter((task) => task.threadId === filter.threadId && task.kind === filter.kind);
  };
  const before = await f.patrol();
  const rows = before.open.filter((row) => row.sourceRef === `pr:${pr.id}`);
  assert.equal(sourceReads, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].threadId, 'source-a');
  assert.equal(rows[0].workId, undefined);
  assert.equal(rows[0].actionKind, 'open_review');

  await f.host.tasks.update(pr.id, { status: 'done' });
  const after = await f.patrol();
  assert.ok(after.resolved.some((row) => row.id === rows[0].id));
  assert.equal(after.open.some((row) => row.sourceRef === `conflict:${pr.id}`), false);
});

test('a watched standalone PR offers nudge only for its assigned execution member', async () => {
  const f = setup();
  const assigned = await f.host.tasks.create({
    title: 'PR #2', subjectKey: 'pr:fixture/patrol#2', kind: 'pr_tracking', threadId: 'source-a', ownerCatId: 'worker',
  });
  const outside = await f.host.tasks.create({
    title: 'PR #3', subjectKey: 'pr:fixture/patrol#3', kind: 'pr_tracking', threadId: 'source-a', ownerCatId: 'outside',
  });
  await f.host.tasks.update(assigned.id, { status: 'blocked' });
  await f.host.tasks.update(outside.id, { status: 'blocked' });
  const result = await f.patrol();
  const actionable = result.open.find((row) => row.sourceRef === `pr:${assigned.id}`);
  assert.equal(actionable?.actionKind, 'nudge');
  assert.equal(actionable?.threadId, 'source-a');
  assert.equal(actionable?.workId, undefined);
  assert.equal(result.open.find((row) => row.sourceRef === `pr:${outside.id}`)?.actionKind, 'open_review');
});

test('dismissal survives repeated patrols until the source actually clears', async () => {
  const f = setup();
  const task = await f.addWork('Needs decision', 'blocked');
  const now = Date.now();
  const before = await f.patrol(now);
  const blocker = before.open.find((row) => row.sourceRef === `task:${task.id}`);
  assert.ok(blocker);
  await writeRecord(f.host, 'blocker', blocker.id, { ...blocker, status: 'resolved', dismissedAt: now });
  const repeat = await f.patrol(now + 30_000);
  assert.deepEqual(repeat.created, []);
  assert.equal(repeat.open.some((row) => row.id === blocker.id), false);

  await f.host.tasks.update(task.id, { status: 'doing' });
  await f.patrol(now + 60_000);
  await f.host.tasks.update(task.id, { status: 'blocked' });
  const renewed = await f.patrol(now + 90_000);
  assert.ok(renewed.created.some((row) => row.id === blocker.id && row.firstSeenAt === now + 90_000));
});
