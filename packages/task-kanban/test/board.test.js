import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../index.js';

const owner = { kind: 'owner-http-request', pluginInstanceId: 'current', assertCurrent: async () => {} };

test('joins owner-visible tasks with canonical threads and strips Host-only data', async () => {
  const task = {
    id: 'task-a', kind: 'work', threadId: 'a', title: 'Alpha task', status: 'doing',
    ownerCatId: 'codex', createdAt: 10, updatedAt: 20, why: 'An owner-provided note', userId: 'owner',
    entrustedWork: {
      admission: { sourceRefs: ['message:msg-a'], receiptRef: 'internal-ref' },
      closure: { state: 'open' },
    },
  };
  const actions = plugin.create().start({
    pluginInstanceId: 'current',
    tasks: { async list(filter) {
      assert.deepEqual(filter, {});
      return [task, { ...task, id: 'deleted-task', threadId: 'deleted' }, {
        ...task, id: 'task-b', threadId: 'b', ownerCatId: null, entrustedWork: undefined,
      }];
    } },
    threads: { async list(filter) {
      assert.deepEqual(filter.threadIds, ['a', 'deleted', 'b']);
      return [
        { id: 'a', title: 'Alpha', projectRef: 'project-a', deepLinkUrl: 'http://localhost:3003//elsewhere.test/unsafe' },
        { id: 'b', title: null, deepLinkUrl: 'http://localhost:3003/thread/b' },
      ];
    } },
    members: { async list() { return [{ catId: 'codex', displayName: 'Codex' }]; } },
  }).actions;
  const response = await actions['task-kanban.read'](null, null, owner);
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const { asOf, items } = JSON.parse(response.body);
  assert.ok(asOf >= 20);
  assert.deepEqual(items.map(({ id, threadTitle, ownerName, hasSourceThread }) => ({ id, threadTitle, ownerName, hasSourceThread })), [
    { id: 'task-a', threadTitle: 'Alpha', ownerName: 'Codex', hasSourceThread: true },
    { id: 'deleted-task', threadTitle: null, ownerName: 'Codex', hasSourceThread: false },
    { id: 'task-b', threadTitle: null, ownerName: null, hasSourceThread: true },
  ]);
  assert.equal(items[0].note, 'An owner-provided note');
  assert.ok(!Object.hasOwn(items[0], 'endState'));
  assert.ok(!response.body.includes('internal-ref'));
  assert.ok(!Object.hasOwn(items[0], 'userId'));
});

test('detail reads only the selected Task and preserves missing fields and exact provenance', async () => {
  const base = {
    id: 'one', kind: 'work', status: 'blocked', threadId: 'thread', title: 'Review',
    ownerCatId: null, createdAt: 10, updatedAt: 20, why: 'Task brief',
    entrustedWork: {
      progress: { summary: 'Review requested', blockerReason: 'Waiting for sign-off', nextStep: 'Read the receipt', sourceRef: 'message:progress' },
      admission: { sourceRefs: ['message:one', 'message:two'] },
      closure: { state: 'open' },
    },
  };
  const other = {
    ...base, id: 'two', threadId: 'other-thread', status: 'done', sourceMessageId: 'canonical-source', why: '',
    entrustedWork: { ...base.entrustedWork, progress: undefined, closure: { state: 'cancelled' } },
  };
  const tasks = new Map([[base.id, base], [other.id, other]]);
  const selectors = [];
  const actions = plugin.create().start({
    pluginInstanceId: 'current',
    tasks: {
      list: async () => [base, other],
      get: async (selector) => { selectors.push(selector); return tasks.get(selector.id); },
    },
    threads: {
      list: async () => [{ id: 'thread', title: 'Source' }],
      get: async (id) => ({ id, title: 'Source', deepLinkUrl: 'https://elsewhere.test/' }),
    },
  }).actions;
  const { items: [blocked, cancelled] } = JSON.parse((await actions['task-kanban.read'](null, null, owner)).body);
  assert.equal(blocked.note, 'Task brief');
  assert.ok(!Object.hasOwn(blocked, 'progress'));
  assert.equal(cancelled.endState, 'cancelled');
  const read = (id) => actions['task-kanban.detail']({ request: { query: { id } } }, null, owner);
  const [first, second] = await Promise.all([read('one'), read('two')]);
  assert.deepEqual(selectors, [{ id: 'one' }, { id: 'two' }]);
  assert.deepEqual(JSON.parse(first.body), {
    id: 'one', background: 'Task brief', solution: null, progress: 'Review requested',
    blocker: 'Waiting for sign-off', nextStep: 'Read the receipt', progressSourceRef: 'message:progress',
    sourcePath: '/thread/thread',
  });
  assert.deepEqual(JSON.parse(second.body), {
    id: 'two', background: null, solution: null, progress: null, blocker: null, nextStep: null, progressSourceRef: null,
    sourcePath: '/thread/other-thread?message=canonical-source',
  });
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal((await read('missing')).status, 404);
  assert.equal((await read(['one', 'two'])).status, 400);
  assert.equal(selectors.length, 3);
});

test('rejects missing, wrong-installation or stale owner requests before reading', async () => {
  const { actions, stop } = plugin.create().start({ pluginInstanceId: 'current' });
  await assert.rejects(actions['task-kanban.read'](null, null, undefined), /所有者会话/);
  await assert.rejects(actions['task-kanban.detail'](null, null, { ...owner, pluginInstanceId: 'other' }), /所有者会话/);
  const expired = { ...owner, assertCurrent: async () => { throw new Error('expired'); } };
  await assert.rejects(actions['task-kanban.read'](null, null, expired), /expired/);
  assert.doesNotThrow(stop);
});
