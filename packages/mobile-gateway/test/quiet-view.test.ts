import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildQuietView,
  leadingCat,
  QUIET_VIEW_SLOTS,
  RETIRE_AFTER_DAYS,
  type QuietThread,
  type QuietViewInput,
  type RunningExecution,
} from '../src/model/quiet-view.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_795_960_000_000;

function thread(id: string, parentId: string | null = null, catHints: string[] = []): QuietThread {
  return { id, parentId, lastActiveAt: NOW - DAY, catHints };
}

function input(overrides: Partial<QuietViewInput> & { spoke?: Record<string, number | null>; counts?: Record<string, Record<string, number>> }): QuietViewInput {
  const ownerActivity = new Map(
    Object.entries(overrides.spoke ?? {}).map(([id, at]) => [id, { count: at === null ? 0 : 1, lastAt: at }] as const),
  );
  const catCounts = new Map(Object.entries(overrides.counts ?? {}).map(([id, c]) => [id, new Map(Object.entries(c))] as const));
  return {
    now: NOW,
    threads: overrides.threads ?? [],
    ownerActivity: overrides.ownerActivity ?? ownerActivity,
    catCounts: overrides.catCounts ?? catCounts,
    pinned: overrides.pinned ?? new Set(),
    groups: overrides.groups ?? [],
    running: overrides.running ?? [],
    frontDeskId: overrides.frontDeskId ?? null,
  };
}

const run = (threadId: string, startedAt = NOW - 60_000, catId = 'opus55'): RunningExecution => ({
  threadId,
  executionId: `exec_${threadId}`,
  catId,
  startedAt,
});

const ids = (view: ReturnType<typeof buildQuietView>) =>
  view.talking.map((s) => (s.kind === 'conversation' ? s.threadId : `group:${s.groupId}`));

test('the named constants are the object-model numbers', () => {
  assert.equal(QUIET_VIEW_SLOTS, 5);
  assert.equal(RETIRE_AFTER_DAYS, 7);
});

test('orders by the owner last message, newest first, and keeps at most five', () => {
  const threads = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => thread(id));
  const spoke = Object.fromEntries(threads.map((t, i) => [t.id, NOW - (i + 1) * 60_000]));
  const view = buildQuietView(input({ threads, spoke: { ...spoke, g: NOW - 10 } }));
  assert.deepEqual(ids(view), ['g', 'a', 'b', 'c', 'd']);
});

test('a conversation retires after 7 silent days unless something under it runs', () => {
  const threads = [thread('cold'), thread('warm'), thread('busy'), thread('busy-child', 'busy'), thread('busy-grandchild', 'busy-child')];
  const spoke = { cold: NOW - 8 * DAY, warm: NOW - 6 * DAY, busy: NOW - 9 * DAY };
  const view = buildQuietView(input({ threads, spoke, running: [run('busy-grandchild')] }));
  assert.deepEqual(ids(view), ['warm', 'busy']);
  assert.deepEqual(view.retired, ['cold']);
  const busy = view.talking.find((s) => s.kind === 'conversation' && s.threadId === 'busy');
  assert.deepEqual(busy?.runningUnder, ['busy-grandchild']);
});

test('exactly 7 days is still warm; a hair more retires', () => {
  const threads = [thread('edge'), thread('past')];
  const view = buildQuietView(input({ threads, spoke: { edge: NOW - 7 * DAY, past: NOW - 7 * DAY - 1 } }));
  assert.deepEqual(ids(view), ['edge']);
});

test('pinned conversations never retire but still sort by the owner last message', () => {
  const threads = [thread('pinned-old'), thread('pinned-silent'), thread('recent')];
  const view = buildQuietView(
    input({ threads, spoke: { 'pinned-old': NOW - 30 * DAY, recent: NOW - DAY }, pinned: new Set(['pinned-old', 'pinned-silent']) }),
  );
  assert.deepEqual(ids(view), ['recent', 'pinned-old', 'pinned-silent']);
});

test('a thread the owner never spoke in is not a talking candidate even if a child runs', () => {
  const threads = [thread('cat-made'), thread('child', 'cat-made')];
  const view = buildQuietView(input({ threads, running: [run('child')] }));
  assert.deepEqual(ids(view), []);
});

test('the leading cat is the one with most messages in the window; hints break ties and fill silence', () => {
  assert.equal(leadingCat(thread('t', null, ['sonnet']), new Map([['opus55', 3], ['sonnet', 2]])), 'opus55');
  assert.equal(leadingCat(thread('t', null, ['sonnet', 'opus55']), new Map([['opus55', 2], ['sonnet', 2]])), 'sonnet');
  assert.equal(leadingCat(thread('t', null, ['gemini-neon']), new Map()), 'gemini-neon');
  assert.equal(leadingCat(thread('t'), undefined), null);
  const view = buildQuietView(input({ threads: [thread('x', null, ['codex'])], spoke: { x: NOW }, counts: { x: { 'gemini-carbon': 5, opus55: 1 } } }));
  assert.equal(view.talking[0]?.kind === 'conversation' && view.talking[0].leadCatId, 'gemini-carbon');
});

test('working lists running threads opened from talking ones, all the way down, newest start first', () => {
  const threads = [thread('main'), thread('c1', 'main'), thread('c2', 'c1'), thread('idle-child', 'main'), thread('other')];
  const view = buildQuietView(
    input({ threads, spoke: { main: NOW, other: NOW - DAY }, running: [run('c1', NOW - 5000), run('c2', NOW - 1000), run('c2', NOW - 9000, 'sonnet'), run('other')] }),
  );
  assert.deepEqual(
    view.working.map((w) => [w.threadId, w.parentId, w.startedAt]),
    [
      ['c1', 'main', NOW - 5000],
      ['c2', 'c1', NOW - 9000],
    ],
  );
  const main = view.talking[0];
  assert.equal(main?.kind === 'conversation' && main.runningUnder.length, 2); // threads, not cats
});

test('compose target is the conversation the owner spoke in last, even if it retired from the slots', () => {
  const threads = [thread('a'), thread('b')];
  assert.equal(buildQuietView(input({ threads, spoke: { a: NOW - DAY, b: NOW - 2 * DAY } })).composeTarget, 'a');
  assert.equal(buildQuietView(input({ threads, spoke: {} })).composeTarget, null);
});

test('a group takes one slot for all its members; its time is the latest member message', () => {
  const threads = [thread('g1'), thread('g2'), thread('g3'), thread('solo')];
  const view = buildQuietView(
    input({
      threads,
      spoke: { g1: NOW - 3 * DAY, g2: NOW - 1000, solo: NOW - 500 },
      groups: [{ id: 'attention_x', threadIds: ['g1', 'g2', 'g3'] }],
    }),
  );
  assert.deepEqual(ids(view), ['solo', 'group:attention_x']);
  const group = view.talking[1];
  assert.equal(group?.kind, 'group');
  if (group?.kind !== 'group') return;
  assert.equal(group.latestId, 'g2');
  assert.equal(group.lastHumanAt, NOW - 1000);
  assert.deepEqual(group.memberIds, ['g1', 'g2', 'g3']);
});

test('a group retires as a whole, stays while a member or anything under a member runs', () => {
  const threads = [thread('m1'), thread('m2'), thread('m2-child', 'm2')];
  const groups = [{ id: 'attention_cold', threadIds: ['m1', 'm2'] }];
  const spoke = { m1: NOW - 9 * DAY, m2: NOW - 8 * DAY };
  assert.deepEqual(ids(buildQuietView(input({ threads, spoke, groups }))), []);
  assert.deepEqual(buildQuietView(input({ threads, spoke, groups })).retired, ['group:attention_cold']);
  const memberRuns = buildQuietView(input({ threads, spoke, groups, running: [run('m1')] }));
  assert.deepEqual(ids(memberRuns), ['group:attention_cold']);
  const childRuns = buildQuietView(input({ threads, spoke, groups, running: [run('m2-child')] }));
  assert.deepEqual(ids(childRuns), ['group:attention_cold']);
  assert.deepEqual(
    childRuns.working.map((w) => [w.threadId, w.parentId, w.groupId]),
    [['m2-child', 'm2', 'attention_cold']],
  );
  const pinnedMember = buildQuietView(input({ threads, spoke, groups, pinned: new Set(['m2']) }));
  assert.equal(pinnedMember.talking[0]?.kind === 'group' && pinnedMember.talking[0].pinned, true);
});

test('working includes running group members; a member with no parent points at the group', () => {
  const threads = [thread('m1'), thread('m2')];
  const view = buildQuietView(
    input({ threads, spoke: { m1: NOW }, groups: [{ id: 'attention_y', threadIds: ['m1', 'm2'] }], running: [run('m2')] }),
  );
  assert.deepEqual(view.working.map((w) => [w.threadId, w.parentId]), [['m2', 'group:attention_y']]);
});

test('groups with fewer than two known members are ignored', () => {
  const threads = [thread('only')];
  const view = buildQuietView(input({ threads, spoke: { only: NOW }, groups: [{ id: 'attention_z', threadIds: ['only', 'missing'] }] }));
  assert.deepEqual(ids(view), ['only']);
});

test('the front desk is the home itself: never a slot, never a group member, its children not working on its account', () => {
  const threads = [thread('desk'), thread('desk-child', 'desk'), thread('main'), thread('main-child', 'main'), thread('g1'), thread('g2')];
  const view = buildQuietView(
    input({
      threads,
      spoke: { desk: NOW, main: NOW - 60_000, g1: NOW - 120_000 },
      pinned: new Set(['desk']),
      groups: [{ id: 'demo_with_desk', threadIds: ['desk', 'g1', 'g2'] }],
      running: [run('desk-child'), run('main-child')],
      frontDeskId: 'desk',
    }),
  );
  assert.deepEqual(ids(view), ['main', 'group:demo_with_desk']);
  const group = view.talking[1];
  assert.deepEqual(group?.kind === 'group' && group.memberIds, ['g1', 'g2']);
  assert.deepEqual(view.working.map((w) => w.threadId), ['main-child']);
  assert.ok(!view.retired.includes('desk'));
});

test('a group left with one member once the front desk is taken out is not a group', () => {
  const threads = [thread('desk'), thread('solo')];
  const view = buildQuietView(
    input({ threads, spoke: { desk: NOW, solo: NOW - 1000 }, groups: [{ id: 'demo_pair', threadIds: ['desk', 'solo'] }], frontDeskId: 'desk' }),
  );
  assert.deepEqual(ids(view), ['solo']);
});
