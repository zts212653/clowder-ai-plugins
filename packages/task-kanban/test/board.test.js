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
        { id: 'a', title: 'Alpha', projectRef: 'project-a', deepLinkUrl: 'http://localhost:3003/thread/a' },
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
  assert.deepEqual(items.map(({ id, threadTitle, ownerName, sourcePath }) => ({ id, threadTitle, ownerName, sourcePath })), [
    { id: 'task-a', threadTitle: 'Alpha', ownerName: 'Codex', sourcePath: '/thread/a?message=msg-a' },
    { id: 'task-b', threadTitle: null, ownerName: null, sourcePath: '/thread/b' },
  ]);
  assert.equal(items[0].note, 'An owner-provided note');
  assert.equal(items[0].endState, 'open');
  assert.ok(!response.body.includes('internal-ref'));
  assert.ok(!Object.hasOwn(items[0], 'userId'));
});

test('rejects missing or stale owner requests and refresh never writes Task state', async () => {
  const { actions, stop } = plugin.create().start({ pluginInstanceId: 'current' });
  await assert.rejects(actions['task-kanban.read'](null, null, undefined), /所有者会话/);
  await assert.rejects(actions['task-kanban.refresh'](null, null, { ...owner, pluginInstanceId: 'other' }), /所有者会话/);
  const expired = { ...owner, assertCurrent: async () => { throw new Error('expired'); } };
  await assert.rejects(actions['task-kanban.read'](null, null, expired), /expired/);
  assert.equal((await actions['task-kanban.refresh'](null, null, owner)).status, 200);
  assert.doesNotThrow(stop);
});
