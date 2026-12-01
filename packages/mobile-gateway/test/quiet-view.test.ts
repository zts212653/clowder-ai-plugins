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

function thread(id: string, parentId: string | null = null, catHints: string[] = [], title: string | null = null): QuietThread {
  return { id, title, parentId, lastActiveAt: NOW - DAY, catHints };
}

const lead = (id: string, title = `「指挥」${id}`, parentId: string | null = null) => thread(id, parentId, [], title);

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

test('compose target is the lead conversation the owner spoke in last, even a folded one; null without leads', () => {
  const threads = [thread('plain-newest'), lead('lead-a'), lead('lead-old')];
  assert.equal(buildQuietView(input({ threads, spoke: { 'plain-newest': NOW, 'lead-a': NOW - DAY, 'lead-old': NOW - 2 * DAY } })).composeTarget, 'lead-a');
  assert.equal(buildQuietView(input({ threads, spoke: { 'plain-newest': NOW, 'lead-old': NOW - 30 * DAY } })).composeTarget, 'lead-old');
  assert.equal(buildQuietView(input({ threads: [thread('a'), lead('never-spoken')], spoke: { a: NOW } })).composeTarget, null);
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

test('lead conversations are titles carrying a lead tag, with the host boundary', async () => {
  const { isLeadTitle, leadShortName, LEAD_TITLE_TAGS } = await import('../src/model/lead-title.ts');
  assert.deepEqual(LEAD_TITLE_TAGS, ['指挥', '学习']);
  assert.equal(isLeadTitle('「学习」示例'), true);
  assert.equal(isLeadTitle('这条不是「学习」线'), false);
  assert.equal(isLeadTitle('「总」「学习」示例'), true);
  assert.equal(isLeadTitle('「攻坚」示例'), false);
  assert.equal(isLeadTitle('「总」「指挥」「记忆」家里的大事'), true);
  assert.equal(isLeadTitle('「指挥」示例'), true);
  assert.equal(isLeadTitle('xx 「指挥」 yy'), true);
  assert.equal(isLeadTitle('前端性能 整理思考 「指挥」'), true);
  assert.equal(isLeadTitle('这条不是「指挥」线'), false);
  assert.equal(isLeadTitle(null), false);
  assert.equal(isLeadTitle(undefined), false);
  assert.equal(isLeadTitle(''), false);
  assert.equal(leadShortName('「总」「指挥」家里的大事'), '总');
  assert.equal(leadShortName('「指挥」「学习」示例'), '学习');
  assert.equal(leadShortName('「指挥」示例推理优化'), '「指挥」示例推理');
  assert.equal(leadShortName('前端性能 整理思考 「指挥」'), '前端性能 整理思');
});

test('every lead conversation is on home: active ones in lines, the rest in olderLines', () => {
  const threads = [
    lead('warm'),
    lead('cold'),
    lead('cold-busy'),
    thread('cold-busy-child', 'cold-busy'),
    lead('never'),
    thread('plain', null, [], '这条不是「指挥」线'),
  ];
  const view = buildQuietView(
    input({ threads, spoke: { warm: NOW - 6 * DAY, cold: NOW - 8 * DAY, 'cold-busy': NOW - 9 * DAY, plain: NOW }, running: [run('cold-busy-child')] }),
  );
  assert.deepEqual(view.lines.map((l) => l.threadId), ['warm', 'cold-busy']);
  assert.deepEqual(view.olderLines.map((l) => l.threadId), ['cold', 'never']);
  assert.deepEqual(view.lines[1]?.runningUnder, ['cold-busy-child']);
});

test('lines order: owner last message first, pinned first among equals, then most recently active', () => {
  const threads = [lead('a'), lead('b'), lead('c'), { ...lead('d'), lastActiveAt: NOW }];
  const view = buildQuietView(input({ threads, spoke: { a: NOW - 2000, b: NOW - 1000, c: NOW - 2000, d: NOW - 2000 }, pinned: new Set(['c']) }));
  assert.deepEqual(view.lines.map((l) => l.threadId), ['b', 'c', 'd', 'a']);
  const older = buildQuietView(input({ threads: [lead('x'), lead('y')], spoke: {}, pinned: new Set(['y']) }));
  assert.deepEqual(older.olderLines.map((l) => [l.threadId, l.pinned]), [['y', true], ['x', false]]);
});

test('lead conversations still take part in the corner list like any other', () => {
  const view = buildQuietView(input({ threads: [lead('main')], spoke: { main: NOW } }));
  assert.deepEqual(ids(view), ['main']);
});
