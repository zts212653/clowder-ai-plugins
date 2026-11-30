import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../console/components/board.js', import.meta.url), 'utf8');
const task = (id, kind, status = 'doing', endState) => ({
  id, kind, status, endState, title: id, threadId: 'source', threadTitle: 'Source',
  hasSourceThread: true, createdAt: 100, updatedAt: Date.now(), note: '',
});
const tick = () => new Promise(resolve => setImmediate(resolve));

async function openBoard(read, saved) {
  const nodes = new Map();
  const element = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {
      innerHTML: '', dataset: {}, classList: { toggle() {} }, getClientRects: () => [1], closest: () => null,
      contains: () => false, querySelector: element, querySelectorAll: () => [], addEventListener() {}, setAttribute() {},
    });
    return nodes.get(selector);
  };
  let root = Object.assign(element('root'), { firstElementChild: {}, isConnected: true });
  let sync;
  const ctx = {
    document: { documentElement: { lang: 'zh' }, visibilityState: 'visible', querySelectorAll: () => [root], addEventListener() {} },
    sessionStorage: { getItem: () => saved ? JSON.stringify(saved) : null, setItem() {} },
    A: { plugin: read }, PDL_COMPONENTS: {}, pv: () => ({ id: 'source' }),
    onRender: fn => { sync = fn; }, treeMatch() {}, queueMicrotask, requestAnimationFrame() {},
  };
  vm.runInNewContext(source, ctx);
  ctx.PDL_COMPONENTS['plugin:official.task-kanban/board']({}, {}, {});
  sync();
  await tick();
  return {
    html: selector => element(selector).innerHTML,
    async reopen() {
      nodes.clear();
      root = Object.assign(element('root'), { firstElementChild: {}, isConnected: true });
      sync();
      await tick();
    },
    select: value => root.onchange({ target: { closest: () => ({ dataset: { filter: 'kind' }, value }) } }),
    async click(selector, dataset = {}) {
      root.onclick({ preventDefault() {}, target: { closest: query => query === selector ? { dataset } : null } });
      await tick();
    },
  };
}

test('first view shows work, offers separate counts and uses tracking language on ended subscriptions', async () => {
  const items = [task('ordinary-work', 'work'), task('closed-pr', 'pr_tracking', 'done'), task('watched-issue', 'issue_tracking')];
  const board = await openBoard(async () => ({ asOf: Date.now(), items }));
  assert.match(board.html('#tb-filters'), /value="work" selected/);
  assert.match(board.html('#tb-results'), /ordinary-work/);
  assert.doesNotMatch(board.html('#tb-results'), /closed-pr|watched-issue/);
  assert.match(board.html('#tb-filters'), /PR 跟踪（1）/);
  assert.match(board.html('#tb-filters'), /Issue 跟踪（1）/);
  board.select('pr_tracking');
  assert.match(board.html('#tb-results'), /跟踪已结束/);
  assert.doesNotMatch(board.html('#tb-results'), /已完成/);
  board.select('all');
  assert.match(board.html('#tb-statusline'), /3 项/);
  assert.doesNotMatch(board.html('#tb-statusline'), /毛线球/);
});

test('tracking-only installations retain a usable work filter and allow switching to their subscriptions', async () => {
  const board = await openBoard(async () => ({ asOf: Date.now(), items: [task('watched', 'issue_tracking')] }));
  assert.match(board.html('#tb-filters'), /value="work" selected/);
  assert.doesNotMatch(board.html('#tb-results'), /data-open-task="watched"/);
  board.select('issue_tracking');
  assert.match(board.html('#tb-results'), /data-open-task="watched"/);
});

test('reattaching the other entry rebuilds its type selector for the same tasks', async () => {
  const board = await openBoard(async () => ({ asOf: Date.now(), items: [task('same-task', 'work')] }));
  assert.match(board.html('#tb-filters'), /普通任务（1）/);
  await board.reopen();
  assert.match(board.html('#tb-filters'), /普通任务（1）/);
  assert.match(board.html('#tb-results'), /same-task/);
});

test('details are on demand, distinguish missing progress from read failure, and report a stale read', async () => {
  const calls = [];
  let listFail = false;
  let detailFail = false;
  const board = await openBoard(async ({ request, id }) => {
    calls.push(request);
    if (request === 'board') {
      if (listFail) throw Error('unavailable');
      return { asOf: Date.now(), items: [task('plain', 'work')] };
    }
    if (detailFail) throw Error('unavailable');
    return { id, background: 'original brief', progress: null, blocker: null, nextStep: null, sourcePath: '/thread/source' };
  });
  assert.deepEqual(calls, ['board']);
  await board.click('[data-open-task]', { openTask: 'plain' });
  assert.match(board.html('#tb-results'), /original brief/);
  assert.match(board.html('#tb-results'), /这条任务尚无进展记录/);
  assert.doesNotMatch(board.html('#tb-results'), /data-field="detailSolution"/);
  listFail = true;
  await board.click('[data-retry]');
  assert.ok(board.html('#tb-notice').includes('刷新失败'));
  assert.match(board.html('#tb-results'), /original brief/);
  listFail = false;
  detailFail = true;
  await board.click('[data-retry]');
  assert.match(board.html('#tb-results'), /任务详情暂时读不到/);
  assert.doesNotMatch(board.html('#tb-results'), /这条任务尚无进展记录/);
  assert.deepEqual(calls, ['board', 'detail', 'board', 'board', 'detail']);
});

test('cancelled and abandoned work retain distinct outcomes', async () => {
  const board = await openBoard(async () => ({ asOf: Date.now(), items: [
    task('cancel', 'work', 'done', 'cancelled'), task('abandon', 'work', 'done', 'abandoned'),
  ] }));
  assert.match(board.html('#tb-results'), /已取消/);
  assert.match(board.html('#tb-results'), /已放弃/);
});

test('legacy items and saved selections survive the default change', async () => {
  const items = [task('legacy-item'), task('tracked-pr', 'pr_tracking')];
  for (const [savedKind, selected, visible] of [
    ['', 'work', ['legacy-item']], ['pr_tracking', 'pr_tracking', ['tracked-pr']], ['all', 'all', ['legacy-item', 'tracked-pr']],
  ]) {
    const board = await openBoard(async () => ({ asOf: Date.now(), items }), { view: { kind: savedKind } });
    assert.ok(board.html('#tb-filters').includes('value="' + selected + '" selected'));
    const results = board.html('#tb-results');
    for (const { id } of items) assert.equal(results.includes('data-open-task="' + id + '"'), visible.includes(id));
  }
});

test('a first read failure can recover to an empty mixed view without claiming there are work items', async () => {
  let first = true;
  const board = await openBoard(async () => {
    if (first) {
      first = false;
      throw Error('unavailable');
    }
    return { asOf: Date.now(), items: [] };
  }, { view: { kind: 'all' } });
  assert.match(board.html('#tb-results'), /任务暂时不可读/);
  assert.doesNotMatch(board.html('#tb-results'), /还没有/);
  await board.click('[data-retry]');
  assert.match(board.html('#tb-results'), /还没有事项/);
  assert.match(board.html('#tb-statusline'), /0 项/);
});
