// The lead presentation's routes (protocol v1, "What the app shows"): a reply's process detail, the
// process view remembered on the host thread, and the host composer draft shared with the desktop.
// All data is made up: the repository is public.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { startFakeUpstream, type FakeState } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call, until } from './https-client.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = Date.now();
const LEAD_LABEL = 'lbl_demo_lead'; // the owner's 「指挥」 label: LEAD is a lead conversation
const LEAD = 'thread_demo_lead';
const OTHER = 'thread_demo_other';
const OLD = 'thread_demo_old'; // quiet for weeks: not read at start, so its messages are not known to the gateway
/** Call arguments the host keeps on `tool_use` (and `inputDetail`); never sent to the phone. */
const ARGS = '{"command":"cat /demo/示例-参数不该到手机.txt"}';

const owner = (threadId: string, id: string, at: number, content = '示例：主人说') => ({
  id,
  timestamp: at,
  content,
  type: 'user',
  from: { kind: 'user', userId: 'default-user' },
  catId: null,
});
const cat = (threadId: string, id: string, at: number, extra: Record<string, unknown> = {}) => ({
  id,
  timestamp: at,
  content: '示例：猫回话',
  type: 'assistant',
  from: { kind: 'agent', catId: 'opus55' },
  catId: 'opus55',
  threadId,
  ...extra,
});

const NAMES = ['Bash', 'Read', 'Edit', 'mcp__demo-server__lookup'];
/** `n` calls with their results (the last `open` calls still running), one second apart from `start`. */
function tools(n: number, start: number, open = 0) {
  return Array.from({ length: n }, (_, i) => {
    const name = NAMES[i % NAMES.length]!;
    const use = { id: `use_${i}`, executionRef: 'inv_demo_1', type: 'tool_use', label: `opus55 → ${name}`, toolName: name, detail: ARGS, timestamp: start + i * 1000, toolUseId: `call_${i}` };
    if (i >= n - open) return [use];
    const at = start + i * 1000 + 400;
    return [use, { id: `res_${i}`, executionRef: 'inv_demo_1', type: 'tool_result', label: `opus55 → ${name}`, detail: `示例：第 ${i} 步的结果`, inputDetail: ARGS, timestamp: at, toolUseId: `call_${i}`, status: i === 1 ? 'error' : 'ok', endTimeMs: at }];
  }).flat();
}

function state(): FakeState {
  return {
    cats: [{ id: 'opus55', nickname: '宪宪', variantLabel: 'Opus 5.5' }],
    labels: [{ id: LEAD_LABEL, name: '「指挥」', color: '#3D7BE8', sortOrder: 0, createdBy: 'default-user', createdAt: now - 90 * DAY }],
    threads: [
      { id: LEAD, title: '示例：家里的大事', lastActiveAt: now - MIN, participants: ['opus55'], labels: [LEAD_LABEL] },
      { id: OTHER, title: '示例：普通的线', lastActiveAt: now - 2 * MIN, participants: ['opus55'], bubbleCli: 'collapsed' },
      { id: OLD, title: '示例：很久没说话的线', lastActiveAt: now - 40 * DAY, participants: ['opus55'] },
    ],
    messages: new Map<string, any[]>([
      [
        LEAD,
        [
          owner(LEAD, 'msg_demo_lead_1', now - 20 * MIN),
          cat(LEAD, 'msg_demo_lead_busy', now - 10 * MIN, { toolEvents: tools(85, now - 15 * MIN) }),
          cat(LEAD, 'msg_demo_lead_open', now - 5 * MIN, { toolEvents: tools(2, now - 6 * MIN, 1) }),
          cat(LEAD, 'msg_demo_lead_plain', now - 4 * MIN, { content: '示例：第一段。\n\n示例：第二段。' }),
        ],
      ],
      [OTHER, [owner(OTHER, 'msg_demo_other_1', now - 3 * MIN)]],
      [
        OLD,
        [
          cat(OLD, 'msg_demo_old_reply', now - 41 * DAY, { toolEvents: tools(1, now - 41 * DAY - 2000) }),
          ...Array.from({ length: 60 }, (_, i) => owner(OLD, `msg_demo_old_${i}`, now - 40 * DAY + i * 1000)),
        ],
      ],
    ]),
    drafts: new Map<string, any>([
      [LEAD, { revision: 3, text: '示例：草稿', contentBlocks: [{ type: 'image', url: '/uploads/demo.png' }], replyTo: 'msg_demo_lead_1', updatedAt: now - MIN }],
      [OTHER, { revision: 1, text: '示例：只有字', updatedAt: now - MIN }],
    ]),
    executions: [],
    groups: [],
    cancel: () => ({ status: 200, body: {} }),
  };
}

async function boot(fake: FakeState) {
  const upstream = await startFakeUpstream(fake);
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-lead-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  assert.ok(key);
  return {
    upstream,
    open: async (id: string) => (await call(port, 'GET', `/v1/conversations/${id}`, { key })).body,
    get: (path: string) => call(port, 'GET', path, { key }),
    send: (method: string, path: string, body?: unknown) => call(port, method, path, { key, body }),
    draft: (id: string) => upstream.state.drafts!.get(id),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

test('lead presentation: process detail, process view and the host draft', async (t) => {
  const g = await boot(state());
  t.after(g.close);

  await t.test('messages carry bubbles and the process card; the conversation carries processView and draft', async () => {
    const body = await g.open(LEAD);
    const byId = new Map(body.messages.map((m: any) => [m.id, m]));
    const busy = byId.get('msg_demo_lead_busy') as any;
    assert.deepEqual(busy.process, {
      toolCalls: 85, durationMs: 84 * 1000 + 400, brief: ['运行命令 ×22 · 读文件 ×21 · 改文件 ×21 · lookup ×21'],
      briefTools: [
        { tool: '运行命令', toolCopyKey: 'replyLayersCopy.status.compact.run', count: 22 },
        { tool: '读文件', toolCopyKey: 'replyLayersCopy.status.compact.read', count: 21 },
        { tool: '改文件', toolCopyKey: 'replyLayersCopy.status.compact.edit', count: 21 },
        { tool: 'lookup', count: 21 },
      ],
    });
    assert.deepEqual((byId.get('msg_demo_lead_plain') as any).bubbles, ['示例：第一段。', '示例：第二段。']);
    assert.equal((byId.get('msg_demo_lead_plain') as any).process, null);
    assert.deepEqual([(byId.get('msg_demo_lead_1') as any).bubbles, (byId.get('msg_demo_lead_1') as any).process], [[], null]);
    assert.deepEqual([body.processView, body.draft], ['brief', { text: '示例：草稿', revision: 3 }]);
    assert.deepEqual([body.conversation.presentation, (await g.open(OTHER)).conversation.presentation], ['lead', 'plain']);
    assert.ok(!JSON.stringify(body).includes('参数不该到手机'), 'call arguments never reach the phone');
  });

  await t.test('process detail: one step per call in time order, results paired, at most 80, never the arguments', async () => {
    // The start-up reads (the backfill, then once the socket is up a catch-up of each watched conversation) must be
    // over before the reads below are counted: wait for the socket in this conversation's room, then for quiet.
    await until(async () => (await g.upstream.roomSize(`thread:${LEAD}`)) > 0);
    await until(() => {
      const last = g.upstream.messageReads.at(-1);
      return last?.endedAt !== undefined && Date.now() - last.endedAt > 500;
    });
    const reads = g.upstream.messageReads.length;
    const res = await g.get(`/v1/conversations/${LEAD}/messages/msg_demo_lead_busy/process`);
    assert.equal(res.status, 200);
    // A message the gateway has read is fetched with one small read up to its time, not by paging the thread.
    assert.deepEqual(g.upstream.messageReads.slice(reads).map(({ threadId, limit, before }) => ({ threadId, limit, before })), [{ threadId: LEAD, limit: 5, before: String(now - 10 * MIN + 1) }]);
    assert.equal(res.body.messageId, 'msg_demo_lead_busy');
    assert.equal(res.body.steps.length, 80);
    assert.equal(res.body.more, 5);
    assert.deepEqual(res.body.steps.slice(0, 4), [
      { tool: '运行命令', toolCopyKey: 'replyLayersCopy.status.compact.run', summary: '示例：第 0 步的结果', status: 'ok', at: now - 15 * MIN },
      { tool: '读文件', toolCopyKey: 'replyLayersCopy.status.compact.read', summary: '示例：第 1 步的结果', status: 'error', at: now - 15 * MIN + 1000 },
      { tool: '改文件', toolCopyKey: 'replyLayersCopy.status.compact.edit', summary: '示例：第 2 步的结果', status: 'ok', at: now - 15 * MIN + 2000 },
      { tool: 'lookup', summary: '示例：第 3 步的结果', status: 'ok', at: now - 15 * MIN + 3000 },
    ]);
    assert.ok(!JSON.stringify(res.body).includes('参数不该到手机'));
    const open = await g.get(`/v1/conversations/${LEAD}/messages/msg_demo_lead_open/process`);
    assert.deepEqual(open.body.steps.map((s: any) => [s.tool, s.status, s.summary]), [
      ['运行命令', 'ok', '示例：第 0 步的结果'],
      ['读文件', 'running', ''],
    ]);
    const none = await g.get(`/v1/conversations/${LEAD}/messages/msg_demo_lead_plain/process`);
    assert.deepEqual(none.body, { messageId: 'msg_demo_lead_plain', steps: [], more: 0 });
  });

  await t.test('process detail of a message the gateway never read is found by paging the thread', async () => {
    const res = await g.get(`/v1/conversations/${OLD}/messages/msg_demo_old_reply/process`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.steps.map((s: any) => [s.tool, s.status]), [['运行命令', 'ok']]);
    const missing = await g.get(`/v1/conversations/${LEAD}/messages/msg_demo_nowhere/process`);
    assert.deepEqual([missing.status, missing.body.code], [404, 'message_not_found']);
    const otherThread = await g.get(`/v1/conversations/${OTHER}/messages/msg_demo_lead_busy/process`);
    assert.deepEqual([otherThread.status, otherThread.body.code], [404, 'message_not_found']);
    const noThread = await g.get(`/v1/conversations/thread_demo_missing/messages/msg_demo_lead_busy/process`);
    assert.deepEqual([noThread.status, noThread.body.code], [404, 'conversation_not_found']);
    assert.equal((await g.send('POST', `/v1/conversations/${LEAD}/messages/msg_demo_lead_busy/process`, {})).status, 405);
  });

  await t.test('process view is stored on the host thread (bubbleCli) and read back on the next open', async () => {
    const before = g.upstream.threadPatches.length;
    const detail = await g.send('PUT', `/v1/conversations/${LEAD}/process-view`, { view: 'detail' });
    assert.deepEqual([detail.status, detail.body], [200, { conversationId: LEAD, processView: 'detail' }]);
    assert.deepEqual(g.upstream.threadPatches.at(-1).body, { bubbleCli: 'expanded' });
    assert.ok(g.upstream.threadPatches.at(-1).csrf);
    assert.equal((await g.open(LEAD)).processView, 'detail');
    // The desktop puts it back to its global setting: the next open shows brief.
    g.upstream.state.threads.find((x) => x.id === LEAD).bubbleCli = 'global';
    assert.equal((await g.open(LEAD)).processView, 'brief');
    const brief = await g.send('PUT', `/v1/conversations/${OTHER}/process-view`, { view: 'brief' });
    assert.deepEqual(brief.body, { conversationId: OTHER, processView: 'brief' });
    assert.deepEqual(g.upstream.threadPatches.at(-1).body, { bubbleCli: 'collapsed' });
    for (const bad of [{ view: 'expanded' }, {}, { view: null }]) {
      const res = await g.send('PUT', `/v1/conversations/${LEAD}/process-view`, bad);
      assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(bad));
    }
    const missing = await g.send('PUT', '/v1/conversations/thread_demo_missing/process-view', { view: 'detail' });
    assert.deepEqual([missing.status, missing.body.code], [404, 'conversation_not_found']);
    assert.equal(g.upstream.threadPatches.length, before + 2);
  });

  await t.test('draft PUT replaces only the text: attachments and reply target are written back unchanged', async () => {
    const res = await g.send('PUT', `/v1/conversations/${LEAD}/draft`, { text: '示例：改过的草稿', expectedRevision: 3 });
    assert.deepEqual([res.status, res.body], [200, { text: '示例：改过的草稿', revision: 4 }]);
    const write = g.upstream.draftWrites.at(-1);
    assert.deepEqual([write.method, write.body], [
      'PUT',
      { expectedRevision: 3, text: '示例：改过的草稿', contentBlocks: [{ type: 'image', url: '/uploads/demo.png' }], replyTo: 'msg_demo_lead_1' },
    ]);
    assert.ok(write.csrf);
    assert.deepEqual((await g.open(LEAD)).draft, { text: '示例：改过的草稿', revision: 4 });
    // Empty text on a draft that still has an attachment keeps the draft (and the attachment).
    const emptied = await g.send('PUT', `/v1/conversations/${LEAD}/draft`, { text: '', expectedRevision: 4 });
    assert.deepEqual(emptied.body, { text: '', revision: 5 });
    assert.deepEqual([g.upstream.draftWrites.at(-1).method, g.draft(LEAD).contentBlocks, g.draft(LEAD).replyTo], ['PUT', [{ type: 'image', url: '/uploads/demo.png' }], 'msg_demo_lead_1']);
    // Empty text on a text-only draft clears it.
    const cleared = await g.send('PUT', `/v1/conversations/${OTHER}/draft`, { text: '', expectedRevision: 1 });
    assert.deepEqual(cleared.body, { text: '', revision: 2 });
    assert.deepEqual([g.upstream.draftWrites.at(-1).method, g.upstream.draftWrites.at(-1).body], ['DELETE', { expectedRevision: 1 }]);
  });

  await t.test('draft PUT answers draft_changed with the current draft when another device typed, before or during the write', async () => {
    const writes = g.upstream.draftWrites.length;
    const stale = await g.send('PUT', `/v1/conversations/${LEAD}/draft`, { text: '示例：手机上打的字', expectedRevision: 3 });
    assert.deepEqual([stale.status, stale.body.code, stale.body.draft], [409, 'draft_changed', { text: '', revision: 5 }]);
    assert.equal(g.upstream.draftWrites.length, writes, 'nothing is written when the revision is already stale');
    // The desktop saves between the gateway's read and its write: the host answers 409.
    g.upstream.state.beforeDraftWrite = (threadId) => {
      g.upstream.state.drafts!.set(threadId, { revision: 6, text: '示例：电脑上打的字', updatedAt: Date.now() });
      g.upstream.state.beforeDraftWrite = undefined;
    };
    const raced = await g.send('PUT', `/v1/conversations/${LEAD}/draft`, { text: '示例：手机上打的字', expectedRevision: 5 });
    assert.deepEqual([raced.status, raced.body.code, raced.body.draft], [409, 'draft_changed', { text: '示例：电脑上打的字', revision: 6 }]);
    assert.equal(g.draft(LEAD).text, '示例：电脑上打的字');
    for (const bad of [{ text: 1, expectedRevision: 6 }, { text: 'a', expectedRevision: -1 }, { text: 'a' }, { text: 'a', expectedRevision: 1.5 }]) {
      const res = await g.send('PUT', `/v1/conversations/${LEAD}/draft`, bad);
      assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(bad));
    }
  });

  await t.test('a send with draftRevision takes the sent text out of that draft; attachments and reply target stay; the 202 says the revision after', async () => {
    const drafts = g.upstream.state.drafts!;
    const image = { type: 'image', url: '/uploads/demo.png' };
    const sendTo = (id: string, draftRevision?: unknown) =>
      g.send('POST', `/v1/conversations/${id}/messages`, { clientId: randomUUID(), text: '示例：发出去的字', ...(draftRevision === undefined ? {} : { draftRevision }) });
    const lastWrite = () => g.upstream.draftWrites.at(-1);
    // The desktop draft holds an image and a reply target besides the text the phone sends.
    drafts.set(LEAD, { revision: 10, text: '示例：发出去的字', contentBlocks: [image], replyTo: 'msg_demo_lead_1', updatedAt: Date.now() });
    const sent = await sendTo(LEAD, 10);
    assert.deepEqual([sent.status, sent.body.draftRevision], [202, 11]);
    assert.deepEqual([lastWrite().method, lastWrite().body], ['PUT', { expectedRevision: 10, text: '', contentBlocks: [image], replyTo: 'msg_demo_lead_1' }]);
    assert.deepEqual([g.draft(LEAD).revision, g.draft(LEAD).text, g.draft(LEAD).contentBlocks, g.draft(LEAD).replyTo], [11, '', [image], 'msg_demo_lead_1']);
    // A draft with only text is cleared.
    drafts.set(LEAD, { revision: 12, text: '示例：发出去的字', updatedAt: Date.now() });
    const textOnly = await sendTo(LEAD, 12);
    assert.deepEqual([textOnly.status, textOnly.body.draftRevision], [202, 13]);
    assert.deepEqual([lastWrite().method, lastWrite().body], ['DELETE', { expectedRevision: 12 }]);
    // Someone typed since the phone read the draft: nothing is written, the 202 carries where the draft is.
    drafts.set(LEAD, { revision: 20, text: '示例：又打了字', contentBlocks: [image], updatedAt: Date.now() });
    let writes = g.upstream.draftWrites.length;
    const stale = await sendTo(LEAD, 13);
    assert.deepEqual([stale.status, stale.body.draftRevision, g.upstream.draftWrites.length], [202, 20, writes]);
    assert.deepEqual([g.draft(LEAD).text, g.draft(LEAD).contentBlocks], ['示例：又打了字', [image]]);
    // Someone typed between the gateway's read and its write: the host answers 409 and their words stay.
    drafts.set(LEAD, { revision: 21, text: '示例：发出去的字', updatedAt: Date.now() });
    g.upstream.state.beforeDraftWrite = (threadId) => {
      drafts.set(threadId, { revision: 22, text: '示例：电脑上又打的字', updatedAt: Date.now() });
      g.upstream.state.beforeDraftWrite = undefined;
    };
    const raced = await sendTo(LEAD, 21);
    assert.deepEqual([raced.status, raced.body.draftRevision, lastWrite().status, g.draft(LEAD).text], [202, 22, 409, '示例：电脑上又打的字']);
    // Nothing in the draft (no draft at all, or one already cleared): no write, and no empty record made.
    writes = g.upstream.draftWrites.length;
    const none = await sendTo(OLD, 0);
    assert.deepEqual([none.status, none.body.draftRevision, g.draft(OLD)], [202, 0, undefined]);
    const empty = await sendTo(OTHER, 2);
    assert.deepEqual([empty.status, empty.body.draftRevision], [202, 2]);
    assert.equal(g.upstream.draftWrites.length, writes);
    // Without draftRevision nothing touches the draft and the 202 says null.
    const plain = await sendTo(LEAD);
    assert.deepEqual([plain.status, plain.body.draftRevision, g.upstream.draftWrites.length], [202, null, writes]);
    // The host draft cannot be read: the send still succeeds, the 202 says null.
    g.upstream.state.draftStatus = 503;
    const unread = await sendTo(LEAD, 22);
    g.upstream.state.draftStatus = undefined;
    assert.deepEqual([unread.status, unread.body.draftRevision, g.draft(LEAD).text], [202, null, '示例：电脑上又打的字']);
    const bad = await sendTo(LEAD, 'latest');
    assert.deepEqual([bad.status, bad.body.code], [400, 'bad_request']);
  });

  await t.test('a draft the host cannot give never fails the conversation read; a draft write that fails says so', async () => {
    for (const status of [404, 503]) {
      g.upstream.state.draftStatus = status;
      const res = await g.get(`/v1/conversations/${LEAD}`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.draft, { text: '', revision: 0 });
      assert.ok(res.body.messages.length);
    }
    const write = await g.send('PUT', `/v1/conversations/${LEAD}/draft`, { text: 'x', expectedRevision: 0 });
    assert.deepEqual([write.status, write.body.code], [502, 'upstream_error']);
    g.upstream.state.draftStatus = undefined;
  });
});
