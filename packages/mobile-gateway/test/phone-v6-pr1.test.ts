// PR1 gateway contracts: 「总」 label & selection, desktop-ordered @ cats, new conversations, quote contextAttachments & files.
// All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { boot } from './integration-world.ts';
import { call, events } from './https-client.ts';
import { hostStar, type FakeState } from './fake-upstream.ts';

async function startTestGateway(fake: Omit<FakeState, 'cancel'> & Partial<Pick<FakeState, 'cancel'>>) {
  const b = await boot({ cancel: () => ({ status: 200, body: { ok: true, cancelled: true } }), ...fake });
  const { code } = await new DeviceRegistry(b.storage).createPairCode();
  const paired = await call(b.port, 'POST', '/v1/pair', { body: { code, deviceName: 'Test iPhone', platform: 'ios' } });
  const key = paired.body.deviceKey as string;
  assert.ok(key);
  return {
    ...b,
    key,
    home: async () => (await call(b.port, 'GET', '/v1/home', { key })).body,
  };
}

const NOW = 1_795_960_000_000;
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('「总」 label: resolves null until set, PUT /v1/conversations/:id/general tags exclusively, and multi-tag picks newest active', async () => {
  const g = await startTestGateway({
    threads: [
      { id: 'thread_demo_a', title: 'Alpha', lastActiveAt: NOW - 10_000, labels: [] },
      { id: 'thread_demo_b', title: 'Beta', lastActiveAt: NOW - 5_000, labels: [] },
    ],
    messages: new Map(),
    executions: [],
    groups: [],
    cats: [{ id: 'opus55', nickname: '宪宪', variantLabel: 'Opus 5.5', mentionPatterns: ['@opus55'] }],
    labels: [],
    constellation: {
      v: 1,
      generatedAt: NOW,
      allCount: 2,
      waiting: [],
      stars: [hostStar('thread_demo_a', 1, { lastActiveAt: NOW - 10_000 }), hostStar('thread_demo_b', 2, { lastActiveAt: NOW - 5_000 })],
    },
  });
  try {
    const initial = await g.home();
    assert.equal(initial.generalConversationId, null);
    assert.equal(initial.generalConversation, null);

    // Tag A as 「总」
    const setA = await call(g.port, 'PUT', '/v1/conversations/thread_demo_a/general', { key: g.key, body: {} });
    assert.equal(setA.status, 200);
    assert.equal(setA.body.conversationId, 'thread_demo_a');
    assert.equal(typeof setA.body.version, 'number');

    const afterA = await g.home();
    assert.equal(afterA.generalConversationId, 'thread_demo_a');
    assert.equal(afterA.generalConversation?.id, 'thread_demo_a');
    assert.equal(afterA.generalConversation?.isGeneral, true);
    assert.equal(g.upstream.labelWrites.some((w: any) => w.body.name === '「总」'), true);

    // Switch 「总」 to B: clears 「总」 from A
    const setB = await call(g.port, 'PUT', '/v1/conversations/thread_demo_b/general', { key: g.key, body: {} });
    assert.equal(setB.status, 200);
    assert.equal(setB.body.conversationId, 'thread_demo_b');

    const afterB = await g.home();
    assert.equal(afterB.generalConversationId, 'thread_demo_b');
    assert.equal(afterB.generalConversation?.isGeneral, true);
    const aAfter = (await call(g.port, 'GET', '/v1/conversations/thread_demo_a', { key: g.key })).body.conversation;
    assert.equal(aAfter.isGeneral, false);
    const clearPatch = g.upstream.threadPatches.find(
      (p: any) => p.threadId === 'thread_demo_a' && p.body.labelByName?.name === '「总」' && p.body.labelByName?.present === false,
    );
    assert.ok(clearPatch, 'switching 「总」 clears the label from the previous conversation');
  } finally {
    await g.close();
  }

  // Multi-tag fallback: when multiple threads carry 「总」, gateway picks the most recently active one.
  const g2 = await startTestGateway({
    labels: [{ id: 'lbl_gen', name: '「总」', color: '#B05F45', sortOrder: 0 }],
    threads: [
      { id: 'thread_demo_old', title: 'Old General', lastActiveAt: NOW - 20_000, labels: ['lbl_gen'] },
      { id: 'thread_demo_new', title: 'New General', lastActiveAt: NOW - 1_000, labels: ['lbl_gen'] },
    ],
    messages: new Map(),
    executions: [],
    groups: [],
    cats: [{ id: 'opus55', nickname: '宪宪', variantLabel: 'Opus 5.5', mentionPatterns: ['@opus55'] }],
    constellation: {
      v: 1,
      generatedAt: NOW,
      allCount: 2,
      waiting: [],
      stars: [hostStar('thread_demo_old', 1, { lastActiveAt: NOW - 20_000 }), hostStar('thread_demo_new', 2, { lastActiveAt: NOW - 1_000 })],
    },
  });
  try {
    const h = await g2.home();
    assert.equal(h.generalConversationId, 'thread_demo_new');
    assert.equal(h.generalConversation?.id, 'thread_demo_new');
  } finally {
    await g2.close();
  }
});

test('GET /v1/cats follows desktop catOrder, drops unavailable/unroutable cats, and GET /v1/conversations/:id includes inThreadCatIds', async () => {
  const g = await startTestGateway({
    threads: [{ id: 'thread_demo_chat', title: 'Chat', lastActiveAt: NOW, participants: ['opus55', 'gemini-neon'] }],
    messages: new Map([
      [
        'thread_demo_chat',
        [
          { id: 'msg_1', from: { kind: 'agent', catId: 'opus55' }, content: 'hi', timestamp: NOW - 5000 },
          { id: 'msg_2', from: { kind: 'agent', catId: 'gemini-neon' }, content: 'yo', timestamp: NOW - 1000 },
        ],
      ],
    ]),
    executions: [],
    groups: [],
    cats: [
      { id: 'codex61-sol', displayName: '缅因猫 Sol', nickname: '小太阳·砚砚', variantLabel: 'GPT-6.1 Sol', breedId: 'maine', breedDisplayName: '缅因猫', mentionPatterns: ['@codex61-sol', '@sol'], roster: { available: true, lead: false } },
      { id: 'opus55', displayName: '布偶猫 Opus 5.5', nickname: '宪宪', variantLabel: 'Opus 5.5', breedId: 'ragdoll', breedDisplayName: '布偶猫', mentionPatterns: ['@opus55'], roster: { available: true, lead: true } },
      { id: 'gemini-neon', displayName: '暹罗猫 Neon', nickname: '奶盖·烁烁', variantLabel: 'Gemini 4 Neon', breedId: 'siamese', breedDisplayName: '暹罗猫', mentionPatterns: ['@gemini-neon'], roster: { available: true, lead: false } },
      { id: 'retired-cat', displayName: '旧猫', nickname: '旧猫', mentionPatterns: ['@old'], roster: { available: false } },
      { id: 'no-pattern', displayName: '无句柄', mentionPatterns: [], roster: { available: true } },
    ],
    catOrder: ['opus55', 'gemini-neon'],
    constellation: { v: 1, generatedAt: NOW, allCount: 1, waiting: [], stars: [hostStar('thread_demo_chat', 1, { lastActiveAt: NOW })] },
  });
  try {
    const res = await call(g.port, 'GET', '/v1/cats', { key: g.key });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.cats.map((c: any) => [c.id, c.name, c.handle, c.isLead]),
      [
        ['opus55', '宪宪', '@opus55', true],
        ['gemini-neon', '奶盖', '@gemini-neon', false],
        ['codex61-sol', '小太阳', '@codex61-sol', false],
      ],
    );

    const conv = await call(g.port, 'GET', '/v1/conversations/thread_demo_chat', { key: g.key });
    assert.equal(conv.status, 200);
    assert.deepEqual(conv.body.inThreadCatIds, ['gemini-neon', 'opus55']);
  } finally {
    await g.close();
  }
});

test('POST /v1/conversations creates a new conversation idempotently and allows sending right away', async () => {
  const g = await startTestGateway({
    threads: [],
    messages: new Map(),
    executions: [],
    groups: [],
    cats: [{ id: 'opus55', nickname: '宪宪', mentionPatterns: ['@opus55'] }],
    constellation: { v: 1, generatedAt: NOW, allCount: 0, waiting: [], stars: [] },
  });
  try {
    const createKey = '11111111-1111-4111-8111-111111111111';
    const first = await call(g.port, 'POST', '/v1/conversations', { key: g.key, body: { clientId: createKey } });
    assert.equal(first.status, 201);
    const id = first.body.conversation.id;
    assert.ok(id.startsWith('thread_demo_created_'));

    // Same clientId replays the same conversation without duplicating.
    const replay = await call(g.port, 'POST', '/v1/conversations', { key: g.key, body: { clientId: createKey } });
    assert.equal(replay.status, 201);
    assert.equal(replay.body.conversation.id, id);

    // Sending a message to the brand-new conversation works immediately.
    const send = await call(g.port, 'POST', `/v1/conversations/${id}/messages`, {
      key: g.key,
      body: { clientId: '22222222-2222-4222-8222-222222222222', text: 'hello new thread' },
    });
    assert.equal(send.status, 202);
    assert.equal(g.upstream.posts.at(-1).body.threadId, id);
  } finally {
    await g.close();
  }
});

test('POST .../messages supports quote contextAttachments (unique vs ambiguous coordinates, quote-only) and multipart files', async () => {
  const sourceText = '第一句唯一片段在这里，重复词重复词在后面。';
  const g = await startTestGateway({
    threads: [{ id: 'thread_demo_q', title: 'Quote test', lastActiveAt: NOW }],
    messages: new Map([
      [
        'thread_demo_q',
        [{ id: 'msg_demo_src', from: { kind: 'agent', catId: 'opus55' }, content: sourceText, timestamp: NOW - 2000 }],
      ],
    ]),
    executions: [],
    groups: [],
    cats: [{ id: 'opus55', nickname: '宪宪', mentionPatterns: ['@opus55'] }],
    constellation: { v: 1, generatedAt: NOW, allCount: 1, waiting: [], stars: [hostStar('thread_demo_q', 1, { lastActiveAt: NOW })] },
  });
  try {
    // Open conversation so raw message content is ingested, and focus it to check SSE echo.
    await call(g.port, 'GET', '/v1/conversations/thread_demo_q', { key: g.key });
    await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: 'thread_demo_q' } });
    const sse = events(g.port, g.key);
    try {
      // 1. Unique substring quote -> carries selectionStart & selectionEnd + echoes quote on SSE.
      const cid1 = '33333333-3333-4333-8333-333333333333';
      const r1 = await call(g.port, 'POST', '/v1/conversations/thread_demo_q/messages', {
        key: g.key,
        body: {
          clientId: cid1,
          text: '同意这一句',
          quote: { messageId: 'msg_demo_src', text: '唯一片段', senderCatId: 'opus55' },
        },
      });
      assert.equal(r1.status, 202);
      const post1 = g.upstream.posts.at(-1).body;
      assert.equal(post1.contextAttachments.length, 1);
      const att1 = post1.contextAttachments[0];
      assert.equal(att1.v, 1);
      assert.equal(att1.kind, 'quote');
      assert.equal(att1.text, '唯一片段');
      assert.equal(att1.selectionStart, sourceText.indexOf('唯一片段'));
      assert.equal(att1.selectionEnd, sourceText.indexOf('唯一片段') + '唯一片段'.length);
      assert.deepEqual(att1.source, {
        kind: 'message',
        threadId: 'thread_demo_q',
        messageId: 'msg_demo_src',
        senderCatId: 'opus55',
        selectionBasis: 'body',
      });
      const echoed = await sse.waitFor((e: any) => e.event === 'message' && e.data.message?.clientId === cid1);
      assert.deepEqual(echoed.data.message.quote, { text: '唯一片段', sourceMessageId: 'msg_demo_src' });

      // 2. Ambiguous substring ("重复词" occurs twice) -> omits selectionStart/selectionEnd.
      const cid2 = '44444444-4444-4444-8444-444444444444';
      const r2 = await call(g.port, 'POST', '/v1/conversations/thread_demo_q/messages', {
        key: g.key,
        body: { clientId: cid2, text: '', quote: { messageId: 'msg_demo_src', text: '重复词' } },
      });
      assert.equal(r2.status, 202);
      const post2 = g.upstream.posts.at(-1).body;
      assert.equal(post2.content, '');
      assert.equal(post2.contextAttachments[0].selectionStart, undefined);
      assert.equal(post2.contextAttachments[0].selectionEnd, undefined);

      // 3. Multipart send with quote + image + generic file -> forwards all parts and maps file block back.
      const cid3 = '55555555-5555-4555-8555-555555555555';
      const r3 = await call(g.port, 'POST', '/v1/conversations/thread_demo_q/messages', {
        key: g.key,
        body: {
          clientId: cid3,
          text: '附一个笔记',
          quote: { messageId: 'msg_demo_src', text: '唯一片段' },
          images: [{ type: 'image/png', data: PNG_1X1.toString('base64') }],
          files: [{ name: 'notes.txt', type: 'text/plain', data: Buffer.from('hello file').toString('base64') }],
        },
      });
      assert.equal(r3.status, 202);
      const post3 = g.upstream.posts.at(-1);
      assert.ok(post3.contentType.startsWith('multipart/form-data'));
      assert.equal(post3.body.contextAttachments.length, 1);
      assert.equal(post3.files.length, 2);
      assert.equal(post3.files[1].filename, 'notes.txt');

      const detail = await call(g.port, 'GET', '/v1/conversations/thread_demo_q', { key: g.key });
      const sent3 = detail.body.messages.find((m: any) => m.clientId === cid3);
      assert.ok(sent3);
      assert.equal(sent3.quote?.text, '唯一片段');
      assert.equal(sent3.blocks.some((b: any) => b.kind === 'images'), true);
      const fileBlock = sent3.blocks.find((b: any) => b.kind === 'files');
      assert.deepEqual(fileBlock, { kind: 'files', items: [{ name: 'notes.txt', mimeType: 'text/plain', size: 10 }] });

      // 4. Validation errors: bad quote & too many combined attachments.
      const badQuote = await call(g.port, 'POST', '/v1/conversations/thread_demo_q/messages', {
        key: g.key,
        body: { clientId: '66666666-6666-4666-8666-666666666666', text: 'hi', quote: { messageId: 'm', text: '   ' } },
      });
      assert.equal(badQuote.status, 400);
      assert.equal(badQuote.body.code, 'bad_quote');

      const tooMany = await call(g.port, 'POST', '/v1/conversations/thread_demo_q/messages', {
        key: g.key,
        body: {
          clientId: '77777777-7777-4777-8777-777777777777',
          text: 'hi',
          images: Array.from({ length: 3 }, () => ({ type: 'image/png', data: PNG_1X1.toString('base64') })),
          files: Array.from({ length: 3 }, (_, i) => ({ name: `f${i}.txt`, type: 'text/plain', data: Buffer.from('x').toString('base64') })),
        },
      });
      assert.equal(tooMany.status, 400);
      assert.equal(tooMany.body.code, 'bad_files');

      // 5. UTF-16 quote length check: 10,001 surrogate-pair emojis (20,002 UTF-16 units) rejected, 10,000 accepted.
      const overQuote = await call(g.port, 'POST', '/v1/conversations/thread_demo_q/messages', {
        key: g.key,
        body: {
          clientId: '88888888-8888-4888-8888-888888888888',
          text: 'hi',
          quote: { messageId: 'msg_demo_src', text: '📌'.repeat(10_001) },
        },
      });
      assert.equal(overQuote.status, 400);
      assert.equal(overQuote.body.code, 'bad_quote');

      const exactQuote = await call(g.port, 'POST', '/v1/conversations/thread_demo_q/messages', {
        key: g.key,
        body: {
          clientId: '99999999-9999-4999-8999-999999999999',
          text: 'hi',
          quote: { messageId: 'msg_demo_src', text: '📌'.repeat(10_000) },
        },
      });
      assert.equal(exactQuote.status, 202);
    } finally {
      sse.close();
    }
  } finally {
    await g.close();
  }
});

test('PUT /v1/conversations/:id/general fails cleanly and rolls back when clearing old or adding new 「总」 fails (no dual-tag 200)', async () => {
  let failClearOnce = true;
  let failAddOnce = false;
  const g = await startTestGateway({
    labels: [{ id: 'lbl_gen', name: '「总」', color: '#B05F45', sortOrder: 0 }],
    threads: [
      { id: 'thread_demo_a', title: 'More Active A', lastActiveAt: NOW - 1_000, labels: ['lbl_gen'] },
      { id: 'thread_demo_b', title: 'Older B', lastActiveAt: NOW - 10_000, labels: [] },
    ],
    messages: new Map(),
    executions: [],
    groups: [],
    cats: [{ id: 'opus55', nickname: '宪宪', mentionPatterns: ['@opus55'] }],
    constellation: {
      v: 1,
      generatedAt: NOW,
      allCount: 2,
      waiting: [],
      stars: [
        hostStar('thread_demo_a', 1, { lastActiveAt: NOW - 1_000 }),
        hostStar('thread_demo_b', 2, { lastActiveAt: NOW - 10_000 }),
      ],
    },
    threadPatchStatus(threadId, body) {
      if (failClearOnce && threadId === 'thread_demo_a' && body.labelByName?.present === false) {
        failClearOnce = false;
        return 503;
      }
      if (failAddOnce && threadId === 'thread_demo_b' && body.labelByName?.present === true) {
        failAddOnce = false;
        return 503;
      }
      return undefined;
    },
  });
  try {
    // 1. Clearing old 「总」 A returns 503 -> PUT /B/general must fail, never tag B, Home still shows A.
    const failedClear = await call(g.port, 'PUT', '/v1/conversations/thread_demo_b/general', { key: g.key, body: {} });
    assert.ok(failedClear.status >= 500, `expected 5xx when clearing old general fails, got ${failedClear.status}`);
    assert.equal((await g.home()).generalConversationId, 'thread_demo_a');
    assert.deepEqual(g.upstream.state.threads.find((t: any) => t.id === 'thread_demo_a')?.labels, ['lbl_gen']);
    assert.deepEqual(g.upstream.state.threads.find((t: any) => t.id === 'thread_demo_b')?.labels, []);

    // 2. Clearing A succeeds, adding B returns 503 -> rolls back A, PUT fails, Home still shows A.
    failAddOnce = true;
    const failedAdd = await call(g.port, 'PUT', '/v1/conversations/thread_demo_b/general', { key: g.key, body: {} });
    assert.ok(failedAdd.status >= 500, `expected 5xx when adding new general fails, got ${failedAdd.status}`);
    assert.equal((await g.home()).generalConversationId, 'thread_demo_a');
    assert.deepEqual(g.upstream.state.threads.find((t: any) => t.id === 'thread_demo_a')?.labels, ['lbl_gen']);
    assert.deepEqual(g.upstream.state.threads.find((t: any) => t.id === 'thread_demo_b')?.labels, []);

    // 3. Retry once healthy -> succeeds with B as sole 「总」.
    const ok = await call(g.port, 'PUT', '/v1/conversations/thread_demo_b/general', { key: g.key, body: {} });
    assert.equal(ok.status, 200);
    assert.equal((await g.home()).generalConversationId, 'thread_demo_b');
    assert.deepEqual(g.upstream.state.threads.find((t: any) => t.id === 'thread_demo_a')?.labels, []);
    assert.deepEqual(g.upstream.state.threads.find((t: any) => t.id === 'thread_demo_b')?.labels, ['lbl_gen']);
  } finally {
    await g.close();
  }
});

test('New conversation routing preview & POST /v1/conversations bind preferredCats to 「总」 cat, honor explicit @, unavailable fallback, and 「总」 switch', async () => {
  const available = new Set(['opus55', 'gemini-neon', 'codex61-sol']);
  const g = await startTestGateway({
    labels: [{ id: 'lbl_gen', name: '「总」', color: '#B05F45', sortOrder: 0 }],
    threads: [
      { id: 'thread_gen_a', title: 'General A', lastActiveAt: NOW - 1_000, labels: ['lbl_gen'] },
      { id: 'thread_gen_b', title: 'General B', lastActiveAt: NOW - 2_000, labels: [] },
    ],
    messages: new Map([
      ['thread_gen_a', [{ id: 'm_a1', from: { kind: 'agent', catId: 'gemini-neon' }, content: 'hi', timestamp: NOW - 1_000 }]],
      ['thread_gen_b', [{ id: 'm_b1', from: { kind: 'agent', catId: 'codex61-sol' }, content: 'hi', timestamp: NOW - 2_000 }]],
    ]),
    executions: [],
    groups: [],
    cats: [
      { id: 'opus55', nickname: '宪宪', mentionPatterns: ['@opus55'], roster: { available: true, lead: true } },
      { id: 'gemini-neon', nickname: '奶盖', mentionPatterns: ['@gemini-neon'], roster: { available: true } },
      { id: 'codex61-sol', nickname: '小太阳', mentionPatterns: ['@codex61-sol'], roster: { available: true } },
    ],
    constellation: {
      v: 1,
      generatedAt: NOW,
      allCount: 2,
      waiting: [],
      stars: [
        hostStar('thread_gen_a', 1, { lastActiveAt: NOW - 1_000, leadCatId: 'gemini-neon' }),
        hostStar('thread_gen_b', 2, { lastActiveAt: NOW - 2_000, leadCatId: 'codex61-sol' }),
      ],
    },
    routingPreview(body) {
      const content = String(body.content ?? '');
      if (content.includes('@opus55')) {
        return { status: 200, body: { targetCats: ['opus55'], reason: { kind: 'current_message_mentions' }, unavailableTargets: [] } };
      }
      const pref: string[] =
        body.scope === 'new-thread'
          ? (Array.isArray(body.preferredCats) ? body.preferredCats : [])
          : (g.upstream.state.threads.find((t: any) => t.id === body.threadId)?.preferredCats ?? []);
      const validPref = pref.filter((id) => available.has(id));
      if (validPref.length > 0) {
        return { status: 200, body: { targetCats: [validPref[0]], reason: { kind: 'preferred_cat' }, unavailableTargets: [] } };
      }
      return { status: 200, body: { targetCats: ['opus55'], reason: { kind: 'default_cat' }, unavailableTargets: [] } };
    },
  });
  try {
    // 1. Default new-thread preview uses 「总」 cat (gemini-neon), NOT host default (opus55).
    const p1 = await call(g.port, 'POST', '/v1/conversations/routing-preview', { key: g.key, body: { text: '你好' } });
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.body.targets.map((t: any) => t.catId), ['gemini-neon']);
    assert.equal(p1.body.reason, 'preferred_cat');
    assert.deepEqual(g.upstream.previews.at(-1), { scope: 'new-thread', preferredCats: ['gemini-neon'], content: '你好' });

    // 2. Explicit @opus55 overrides preferredCats.
    const p2 = await call(g.port, 'POST', '/v1/conversations/routing-preview', { key: g.key, body: { text: '@opus55 看一下' } });
    assert.equal(p2.status, 200);
    assert.deepEqual(p2.body.targets.map((t: any) => t.catId), ['opus55']);
    assert.equal(p2.body.reason, 'current_message_mentions');

    // 3. Creating new conversation forwards preferredCats and first send with expectTo confirms gemini-neon.
    const created = await call(g.port, 'POST', '/v1/conversations', {
      key: g.key,
      body: { clientId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', preferredCats: ['gemini-neon'] },
    });
    assert.equal(created.status, 201);
    assert.deepEqual(g.upstream.createdThreads.at(-1).body.preferredCats, ['gemini-neon']);
    const cid = created.body.conversation.id;
    const sent = await call(g.port, 'POST', `/v1/conversations/${cid}/messages`, {
      key: g.key,
      body: { clientId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', text: '你好', expectTo: ['gemini-neon'] },
    });
    assert.equal(sent.status, 202);
    assert.deepEqual(g.upstream.posts.at(-1).body.confirmedTargetCats, ['gemini-neon']);

    // 4. Default cat becomes unavailable -> preview truthfully falls back to default_cat (opus55).
    available.delete('gemini-neon');
    const pUnavail = await call(g.port, 'POST', '/v1/conversations/routing-preview', {
      key: g.key,
      body: { text: '你好', preferredCats: ['gemini-neon'] },
    });
    assert.equal(pUnavail.status, 200);
    assert.deepEqual(pUnavail.body.targets.map((t: any) => t.catId), ['opus55']);
    assert.equal(pUnavail.body.reason, 'default_cat');

    // 5. Switch 「总」 to thread_gen_b (codex61-sol) -> omitted preferredCats follows the new 「总」 cat.
    const sw = await call(g.port, 'PUT', '/v1/conversations/thread_gen_b/general', { key: g.key, body: {} });
    assert.equal(sw.status, 200);
    const pSwitch = await call(g.port, 'POST', '/v1/conversations/routing-preview', { key: g.key, body: { text: '你好' } });
    assert.equal(pSwitch.status, 200);
    assert.deepEqual(pSwitch.body.targets.map((t: any) => t.catId), ['codex61-sol']);
    assert.equal(pSwitch.body.reason, 'preferred_cat');
  } finally {
    await g.close();
  }
});

test('GET /v1/conversations?q= searches across all conversations beyond the 50-item first page', async () => {
  const threads = Array.from({ length: 51 }, (_, i) => ({
    id: `thread_demo_${String(i + 1).padStart(2, '0')}`,
    title: i === 50 ? 'Jasper Secret Finding' : `Routine Thread ${i + 1}`,
    lastActiveAt: NOW - i * 1_000,
    labels: [],
  }));
  const g = await startTestGateway({
    threads,
    messages: new Map(),
    executions: [],
    groups: [],
    cats: [{ id: 'opus55', nickname: '宪宪', mentionPatterns: ['@opus55'] }],
    constellation: { v: 1, generatedAt: NOW, allCount: 51, waiting: [], stars: [] },
  });
  try {
    const firstPage = await call(g.port, 'GET', '/v1/conversations?scope=all', { key: g.key });
    assert.equal(firstPage.status, 200);
    assert.equal(firstPage.body.conversations.length, 50);
    assert.equal(firstPage.body.nextCursor, '50');
    assert.equal(firstPage.body.conversations.some((c: any) => c.id === 'thread_demo_51'), false);

    const search = await call(g.port, 'GET', '/v1/conversations?scope=all&q=jasper', { key: g.key });
    assert.equal(search.status, 200);
    assert.deepEqual(search.body.conversations.map((c: any) => c.id), ['thread_demo_51']);
    assert.equal(search.body.nextCursor, null);
  } finally {
    await g.close();
  }
});
