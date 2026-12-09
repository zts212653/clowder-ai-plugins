import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ModuleHost, StorageEntry, StorageHost } from '../src/host.js';
import { createPlansModule } from '../src/index.js';
import { createPlansMcpServer } from '../src/plans-mcp-server.js';

function createMemoryStorage(): StorageHost {
  const map = new Map<string, StorageEntry>();
  return {
    async get(key) {
      return map.get(key);
    },
    async compareAndSet(key, expectedRevision, value) {
      const current = map.get(key);
      if ((current?.revision ?? null) !== expectedRevision) return { applied: false };
      const nextRev = (current?.revision ?? 0) + 1;
      map.set(key, { revision: nextRev, value: structuredClone(value) });
      return { applied: true, revision: nextRev };
    },
  };
}

test('sharedFactory creates isolated MCP servers and exposes plan_note / plan_list / plan_set / plan_start end-to-end', async () => {
  const beforeListeners = process.eventNames().map((n) => [n, process.listenerCount(n)]);
  const host: ModuleHost = {
    pluginInstanceId: 'inst_mcp_test',
    dataPath: '/tmp/plans-mcp-test',
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return { id, title: `Thread ${id}`, projectPath: '/repo' };
      },
      async list() {
        return [];
      },
    },
    messaging: {
      async send() {
        return { messageId: 'msg_handoff_mcp' };
      },
    },
    members: {
      async list() {
        return [{ id: 'cat_codex', handle: 'codex', available: true }];
      },
      async get() {
        return { id: 'cat_codex', handle: 'codex', available: true };
      },
    },
    log() {},
  };

  const activation = await createPlansModule().create({}).start(host);

  const openClient = async (ownerUserId: string, catId: string) => {
    const server = createPlansMcpServer({
      invoke: (method, input) =>
        activation.actions[method]!(input, {}, { ownerUserId, catId, threadId: 'thr_alpha' }),
    });
    const client = new Client({ name: `${ownerUserId}:${catId}`, version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    return { server, client };
  };

  const a = await openClient('owner_a', 'cat_codex');
  const b = await openClient('owner_b', 'cat_codex');

  try {
    const toolsA = (await a.client.listTools()).tools.map((t) => t.name).sort();
    const toolsB = (await b.client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(toolsA, ['plan_list', 'plan_note', 'plan_set', 'plan_start']);
    assert.deepEqual(toolsA, toolsB);

    // Owner A notes a plan
    const notedRes = await a.client.callTool({
      name: 'plan_note',
      arguments: { title: '迁移规划插件并验收', description: 'MCP + PDL 端到端闭环' },
    });
    assert.equal(notedRes.isError, undefined);
    const notedText = (notedRes.content as Array<{ text: string }>)[0]!.text;
    const noted = JSON.parse(notedText) as { ok: boolean; plan: { id: string; state: string } };
    assert.equal(noted.ok, true);
    assert.equal(noted.plan.state, 'later');

    // Owner B is isolated and sees 0 plans
    const listBRes = await b.client.callTool({ name: 'plan_list', arguments: {} });
    const listB = JSON.parse((listBRes.content as Array<{ text: string }>)[0]!.text) as { count: number };
    assert.equal(listB.count, 0);

    // Owner A starts and completes the plan
    const startRes = await a.client.callTool({
      name: 'plan_start',
      arguments: { id: noted.plan.id, member: 'cat_codex' },
    });
    const started = JSON.parse((startRes.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean;
      plan: { state: string; assignee: string };
    };
    assert.equal(started.ok, true);
    assert.equal(started.plan.state, 'doing');
    assert.equal(started.plan.assignee, 'cat_codex');

    const doneRes = await a.client.callTool({
      name: 'plan_set',
      arguments: { id: noted.plan.id, state: 'done', where: 'msg_done_1' },
    });
    const done = JSON.parse((doneRes.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean;
      plan: { state: string };
    };
    assert.equal(done.ok, true);
    assert.equal(done.plan.state, 'done');

    const afterListeners = process.eventNames().map((n) => [n, process.listenerCount(n)]);
    assert.deepEqual(afterListeners, beforeListeners);
  } finally {
    await a.client.close();
    await b.client.close();
    await activation.stop();
  }
});
