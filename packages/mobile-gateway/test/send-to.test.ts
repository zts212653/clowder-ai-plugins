// Whom a message goes to is decided by its text alone, on the phone as on the desktop: the host reads the
// @s in it. The gateway never names recipients itself. All data is made up.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ASK, bootAsk } from './ask-world.ts';
import { call, events } from './https-client.ts';

const TEXT = '@示例宪宪\n> 示例：要不要先这样做？\n\n示例：好，就这样。';

test('a send carries only its text: the host decides whom it goes to; a `to` from an older app is ignored', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  const first = await g.send({ clientId, text: TEXT, to: ['codex61-sol'] });
  assert.equal(first.status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).body, { content: TEXT, threadId: ASK, idempotencyKey: clientId });
  const odd = await g.send({ clientId: randomUUID(), text: TEXT, to: 7 }); // not even a list: still only the text matters
  assert.equal(odd.status, 202);
  assert.ok(g.upstream.posts.every((p: any) => !Object.hasOwn(p.body, 'confirmedTargetCats')));
});

test('an @-ed cat the host cannot route to answers 409 target_unavailable with the host\'s words, and nothing is sent', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  // As the host, for the @s it reads in the text: an id it cannot admit (400), or a known cat it cannot run now (409).
  const refusals: Record<string, { status: number; body: unknown }> = {
    '@示例不在\n示例：在吗': { status: 400, body: { error: 'One or more selected member identities are invalid', code: 'INVALID_EXPLICIT_TARGETS' } },
    '@示例休息\n示例：在吗': { status: 409, body: { error: '示例：指定角色当前不可用，且没有有效接替成员。', code: 'ROUTING_TARGET_UNAVAILABLE' } },
    '@示例退休\n示例：在吗': { status: 409, body: { error: '示例：指定角色当前不可用，请确认实际接收者。', code: 'ROUTING_CONFIRMATION_REQUIRED', unavailable: [], targets: [] } },
  };
  g.upstream.state.refuseSend = (body) => refusals[body.content];
  const clientId = randomUUID();
  for (const [text, refusal] of Object.entries(refusals)) {
    const res = await g.send({ clientId, text });
    assert.deepEqual([res.status, res.body], [409, { code: 'target_unavailable', message: (refusal.body as { error: string }).error }], text);
  }
  assert.equal(g.upstream.state.messages.get(ASK)?.length ?? 0, 0); // the host sent nothing
  const retried = await g.send({ clientId, text: TEXT }); // a refused send can be sent again with the same clientId
  assert.equal(retried.status, 202);
});

// Round 5: what the owner saw is what is sent. The phone names the cats its preview showed (`expectTo`);
// the gateway checks the host's routing for that text now and sends to exactly those cats, or sends
// nothing and answers the new ones.
test('expectTo matching the host routing now: sent to exactly those cats (confirmed targets)', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol', 'opus55'], reason: { kind: 'current_message_mentions' } } });
  const clientId = randomUUID();
  const res = await g.send({ clientId, text: TEXT, expectTo: ['opus55', 'codex61-sol'] }); // order does not matter
  assert.equal(res.status, 202);
  assert.deepEqual(g.upstream.previews.at(-1), { scope: 'thread', threadId: ASK, content: TEXT });
  assert.deepEqual(g.upstream.posts.at(-1).body, { content: TEXT, threadId: ASK, idempotencyKey: clientId, confirmedTargetCats: ['opus55', 'codex61-sol'] });
});

test('expectTo no longer matching (an alias changed, another device spoke): nothing sent, 409 recipients_changed with the new cats', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'previous_user_mentions' } } });
  const postsBefore = g.upstream.posts.length;
  const res = await g.send({ clientId: randomUUID(), text: '示例：还在吗', expectTo: ['opus55'] });
  assert.deepEqual([res.status, res.body], [409, {
    code: 'recipients_changed',
    message: 'Whom this goes to changed since it was shown',
    targets: [{ catId: 'codex61-sol', name: '小太阳' }],
  }]);
  assert.equal(g.upstream.posts.length, postsBefore, 'nothing sent');
});

test('expectTo when the host would refuse the text: 409 target_unavailable, nothing sent', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({
    status: 200,
    body: { targetCats: [], reason: { kind: 'current_message_mentions' }, unavailableTargets: ['cat_demo_resting'], requiresConfirmation: true },
  });
  const res = await g.send({ clientId: randomUUID(), text: '@示例休息 在吗', expectTo: ['cat_demo_resting'] });
  assert.equal(res.status, 409);
  assert.equal((res.body as { code: string }).code, 'target_unavailable');
});

test('expectTo must be 1 to 50 distinct cat ids (the host\'s own limit)', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  for (const expectTo of [[], ['a', 'a'], [''], [7], 'opus55', Array.from({ length: 51 }, (_, i) => `cat${i}`), ['x'.repeat(201)]]) {
    const res = await g.send({ clientId: randomUUID(), text: TEXT, expectTo });
    assert.deepEqual([res.status, (res.body as { code: string }).code], [400, 'bad_request'], JSON.stringify(expectTo));
  }
});

// Round 6.
test('a cat named earlier that cannot run now does not stop a plain message the host routes elsewhere', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: {
    targetCats: ['codex61-sol'], reason: { kind: 'previous_user_mentions' }, unavailableTargets: ['opus55'],
  } });
  const res = await g.send({ clientId: randomUUID(), text: '收到', expectTo: ['codex61-sol'] });
  assert.equal(res.status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).body.confirmedTargetCats, ['codex61-sol']);
});

test('a group of more than 10 cats the line showed can be sent to', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const targets = Array.from({ length: 13 }, (_, i) => `cat-demo-${i}`);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: targets, reason: { kind: 'current_message_mentions' } } });
  const res = await g.send({ clientId: randomUUID(), text: '@all 一起看看', expectTo: targets });
  assert.equal(res.status, 202);
});

// Round 8. A retry (`retry: true`: the phone sent this clientId before and does not know what came of it)
// finishes that send and is never checked anew: what the host received decides; else the request goes again
// as it was, to the cats it named first, and the host's idempotent admission keeps it one message.
test('a retry after a lost answer, with the routing moved since: the receipt says it was received, so 202 with the same message', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  let selected = ['opus55'];
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: selected, reason: { kind: 'previous_user_mentions' } } });
  g.upstream.state.dropResponseAfterSendOnce = true;
  const clientId = randomUUID();
  const first = await g.send({ clientId, text: '收到', expectTo: ['opus55'] });
  assert.notEqual(first.status, 202);
  assert.equal(g.upstream.state.messages.get(ASK)?.length, 1, 'the host has it');
  selected = ['codex61-sol']; // the routing moves meanwhile
  const postsBefore = g.upstream.posts.length;
  const retry = await g.send({ clientId, text: '收到', expectTo: ['opus55'], retry: true });
  const kept = g.upstream.state.messages.get(ASK)![0];
  assert.deepEqual([retry.status, retry.body], [202, { clientId, messageId: kept.id, status: 'accepted', draftRevision: null }]);
  assert.equal(g.upstream.posts.length, postsBefore, 'not sent again');
  assert.deepEqual(g.upstream.receipts.at(-1), { threadId: ASK, key: clientId });
});

test('received but still queued (not in the history read): found by the receipt, never reported as not sent', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  g.upstream.state.queued = new Map([[ASK, [{ id: '0000000000000009-000001-00000009', clientMessageId: clientId, timestamp: Date.now() }]]]);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'recent_replier' } } });
  const postsBefore = g.upstream.posts.length;
  const res = await g.send({ clientId, text: '收到', expectTo: ['opus55'], retry: true });
  assert.deepEqual([res.status, (res.body as { messageId: string }).messageId], [202, '0000000000000009-000001-00000009']);
  assert.equal(g.upstream.posts.length, postsBefore);
});

test('received long ago (past any page): the receipt finds it too', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  const later = Array.from({ length: 40 }, (_, i) => ({ id: `00000000000001${String(i).padStart(2, '0')}-000001-00000001`, type: 'assistant', from: { kind: 'cat' }, catId: 'opus55', content: `示例 ${i}`, timestamp: Date.now() + i }));
  g.upstream.state.messages.set(ASK, [
    { id: '0000000000000001-000001-00000001', type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, content: '收到', timestamp: Date.now() - 1000, clientMessageId: clientId },
    ...later,
  ]);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'recent_replier' } } });
  const res = await g.send({ clientId, text: '收到', expectTo: ['opus55'], retry: true });
  assert.deepEqual([res.status, (res.body as { messageId: string }).messageId], [202, '0000000000000001-000001-00000001']);
});

test('a first send whose cats changed: 409 recipients_changed without asking for a receipt (nothing with this clientId was sent)', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'recent_replier' } } });
  const res = await g.send({ clientId: randomUUID(), text: '收到', expectTo: ['opus55'] });
  assert.equal(res.status, 409);
  assert.equal((res.body as { code: string }).code, 'recipients_changed');
  assert.equal(g.upstream.receipts.length, 0);
});

test('a retry whose receipt cannot be read: the outcome stays unknown (502), never "not sent"', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'recent_replier' } } });
  g.upstream.state.receipt = () => ({ status: 503, body: { error: 'Message acceptance lookup unavailable' } });
  const postsBefore = g.upstream.posts.length;
  const res = await g.send({ clientId: randomUUID(), text: '收到', expectTo: ['opus55'], retry: true });
  assert.equal(res.status, 502);
  assert.equal(g.upstream.posts.length, postsBefore, 'nothing sent while the outcome is unknown');
});

/** A send straight to the host, as a gateway that has since restarted made it; its answer is never read. */
/** Waits until the host has had `n` sends; fails after a few seconds rather than hanging. */
async function sendsArrived(g: Awaited<ReturnType<typeof bootAsk>>, n: number): Promise<void> {
  for (const stop = Date.now() + 5000; g.upstream.posts.length < n; await new Promise((r) => setTimeout(r, 10)))
    if (Date.now() > stop) assert.fail(`the host had ${g.upstream.posts.length} sends, not ${n}`);
}

async function sendAsOldGateway(hostUrl: string, body: Record<string, unknown>): Promise<void> {
  const session = await fetch(`${hostUrl}/api/session`);
  const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
  void fetch(`${hostUrl}/api/messages`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
}

test('the first send is still on its way into the host when a restarted gateway gets the retry, and the routing moved: sent again as it was, and the host keeps one message', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  t.after(() => release());
  g.upstream.state.holdBeforeSend = () => gate; // every send waits here before the host stores it
  const clientId = randomUUID();
  await sendAsOldGateway(g.upstream.url, { content: '收到', threadId: ASK, idempotencyKey: clientId, confirmedTargetCats: ['opus55'] });
  await sendsArrived(g, 1);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'previous_user_mentions' } } });
  const retry = g.send({ clientId, text: '收到', expectTo: ['opus55'], retry: true });
  await sendsArrived(g, 2);
  assert.deepEqual(g.upstream.posts[1].body, { content: '收到', threadId: ASK, idempotencyKey: clientId, confirmedTargetCats: ['opus55'] }, 'as it was, to the cats it named first');
  release();
  const res = await retry;
  const stored = g.upstream.state.messages.get(ASK)!;
  assert.equal(stored.length, 1, 'one message');
  assert.deepEqual([res.status, (res.body as { messageId: string }).messageId], [202, stored[0].id]);
  assert.equal(g.upstream.previews.length, 0, 'a retry is not checked anew');
});

test('a retry the host refuses and still has no receipt for: 409 send_unsettled, never "not sent"', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.refuseSend = () => ({ status: 409, body: { error: '示例：指定角色当前不可用，且没有有效接替成员。', code: 'ROUTING_TARGET_UNAVAILABLE' } });
  const res = await g.send({ clientId: randomUUID(), text: '收到', expectTo: ['opus55'], retry: true });
  assert.equal(res.status, 409);
  assert.equal((res.body as { code: string }).code, 'send_unsettled');
});

test('a retry the host refuses, while the first attempt lands meanwhile: the receipt then settles it (202)', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  let landed = false;
  g.upstream.state.refuseSend = () => {
    landed = true; // the first attempt is stored just as this one is refused
    return { status: 409, body: { error: '示例：指定角色当前不可用。', code: 'ROUTING_TARGET_UNAVAILABLE' } };
  };
  g.upstream.state.receipt = () =>
    landed ? { status: 200, body: { status: 'delivered', userMessage: { id: '0000000000000007-000001-00000007', timestamp: 1_700_000_000_000 } } } : { status: 200, body: { status: 'unknown' } };
  const res = await g.send({ clientId, text: '收到', expectTo: ['opus55'], retry: true });
  assert.deepEqual([res.status, res.body], [202, { clientId, messageId: '0000000000000007-000001-00000007', status: 'delivered', draftRevision: null }]);
});

test('a retry for a message removed or canceled since: 202 with that status, and its words are not published again', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const removedKey = randomUUID();
  const canceledKey = randomUUID();
  const removedId = '0000000000000005-000001-00000005';
  const canceledId = '0000000000000006-000001-00000006';
  const at = Date.now() - 60_000;
  // Canceled: the host took it into the queue and it was withdrawn before any cat got it; its history does not show it.
  g.upstream.state.receipt = (_t, key) => ({
    status: 200,
    body: key === removedKey ? { status: 'removed', userMessage: { id: removedId, timestamp: at } } : { status: 'canceled', userMessage: { id: canceledId, timestamp: at } },
  });
  const sse = events(g.port, g.key);
  t.after(sse.close);
  await sse.waitFor((e) => e.event === 'home');
  const removed = await g.send({ clientId: removedKey, text: '示例：这条已删除', expectTo: ['opus55'], retry: true });
  assert.deepEqual([removed.status, removed.body], [202, { clientId: removedKey, messageId: removedId, status: 'removed', draftRevision: null }]);
  const canceled = await g.send({ clientId: canceledKey, text: '示例：这条取消了', expectTo: ['opus55'], retry: true });
  assert.deepEqual([canceled.status, canceled.body], [202, { clientId: canceledKey, messageId: canceledId, status: 'canceled', draftRevision: null }]);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!sse.list().some((e) => e.event === 'message' && [removedId, canceledId].includes(e.data.message.id)), 'neither is published');
  assert.equal(g.upstream.posts.length, 0);
});

test('a retry for a message still there: echoed at the time the host received it, not now', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  const keptId = '0000000000000004-000001-00000004';
  const at = Date.now() - 60_000;
  g.upstream.state.receipt = () => ({ status: 200, body: { status: 'delivered', userMessage: { id: keptId, timestamp: at } } });
  const sse = events(g.port, g.key);
  t.after(sse.close);
  await sse.waitFor((e) => e.event === 'home');
  const res = await g.send({ clientId, text: '示例：送到了', expectTo: ['opus55'], retry: true });
  assert.deepEqual([res.status, (res.body as { status: string }).status], [202, 'delivered']);
  const echo = await sse.waitFor((e) => e.event === 'message' && e.data.message.id === keptId);
  assert.equal(echo.data.message.at, at);
});

test('a retry sent again is answered by the receipt after it: the host replays a message removed in between (202), and that is what the phone hears', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  // ① the receipt does not know it yet; ② the first attempt lands and is removed on another device; ③ the
  // retry's send is the host's idempotent replay of it (202, its id); ④ the receipt now says removed.
  let lookups = 0;
  g.upstream.state.receipt = (_t, key) => {
    lookups += 1;
    if (lookups === 1) return { status: 200, body: { status: 'unknown' } };
    const stored = g.upstream.state.messages.get(ASK)!.find((m: any) => m.clientMessageId === key);
    return { status: 200, body: { status: 'removed', userMessage: { id: stored.id, timestamp: stored.timestamp } } };
  };
  const sse = events(g.port, g.key);
  t.after(sse.close);
  await sse.waitFor((e) => e.event === 'home');
  const res = await g.send({ clientId, text: '示例：中间删掉了', expectTo: ['opus55'], retry: true });
  const stored = g.upstream.state.messages.get(ASK)![0];
  assert.deepEqual([res.status, res.body], [202, { clientId, messageId: stored.id, status: 'removed', draftRevision: null }]);
  assert.equal(lookups, 2, 'asked again after the send');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!sse.list().some((e) => e.event === 'message' && e.data.message.id === stored.id), 'not published');
});

test('a retry after a send this gateway answered is read through the receipt, not the answer it gave then', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['opus55'], reason: { kind: 'recent_replier' } } });
  for (const status of ['canceled', 'removed'] as const) {
    const clientId = randomUUID();
    g.upstream.state.receipt = undefined;
    const first = await g.send({ clientId, text: `示例：先发出去再${status}`, expectTo: ['opus55'] });
    assert.deepEqual([first.status, (first.body as { status: string }).status], [202, 'accepted']);
    // The phone never got that answer; on another device the message is then withdrawn.
    const stored = g.upstream.state.messages.get(ASK)!.find((m: any) => m.clientMessageId === clientId);
    g.upstream.state.receipt = () => ({ status: 200, body: { status, userMessage: { id: stored.id, timestamp: stored.timestamp } } });
    const lookups = g.upstream.receipts.length;
    const retry = await g.send({ clientId, text: `示例：先发出去再${status}`, expectTo: ['opus55'], retry: true });
    assert.deepEqual([retry.status, (retry.body as { status: string }).status], [202, status], status);
    assert.equal(g.upstream.receipts.length, lookups + 1, `${status}: the receipt was read`);
  }
});

test('a first send is new to the host: its 202 is taken as it is, with no receipt lookup', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const res = await g.send({ clientId: randomUUID(), text: TEXT });
  assert.deepEqual([res.status, (res.body as { status: string }).status], [202, 'accepted']);
  assert.equal(g.upstream.receipts.length, 0);
});

test('retry must be true or left out', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  for (const retry of ['yes', 1, null, false]) {
    const res = await g.send({ clientId: randomUUID(), text: TEXT, retry });
    assert.deepEqual([res.status, (res.body as { code: string }).code], retry === false ? [202, undefined] : [400, 'bad_request'], JSON.stringify(retry));
  }
});

test('the phone says what it showed: the owner\'s read position on the host follows; opening the page alone reads nothing', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const at = Date.now();
  g.upstream.state.messages.set(ASK, [
    { id: '0000000000000001-000001-0000000a', type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, content: '示例：在吗', timestamp: at - 2000 },
    { id: '0000000000000002-000001-0000000b', type: 'assistant', from: { kind: 'agent', catId: 'opus55' }, catId: 'opus55', content: '示例：在', timestamp: at - 1000 },
  ]);
  const res = await call(g.port, 'GET', `/v1/conversations/${ASK}`, { key: g.key });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(g.upstream.readAcks.length, 0, 'a page is not read until the phone shows it');
  const read = await call(g.port, 'POST', `/v1/conversations/${ASK}/read`, { key: g.key, body: { seen: ['0000000000000002-000001-0000000b'] } });
  assert.equal(read.status, 202);
  for (const stop = Date.now() + 3000; g.upstream.readAcks.length === 0 && Date.now() < stop; ) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(g.upstream.readAcks.map((a: any) => [a.threadId, a.upToMessageId]), [[ASK, '0000000000000002-000001-0000000b']], 'the host moves it to the message the phone showed');
  assert.ok(g.upstream.readAcks[0].csrf, 'with the session CSRF');
});

test('To-do inline reply forwards replyTo and mentions to host even when previous thread recipient differs', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['opus55'], reason: { kind: 'previous_user_mentions' } } });
  const clientId = randomUUID();
  const res = await g.send({ clientId, text: '收到，继续', replyTo: 'm20', mentions: ['codex61-sol'] });
  assert.equal(res.status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).body, {
    content: '收到，继续',
    threadId: ASK,
    idempotencyKey: clientId,
    replyTo: 'm20',
    mentions: ['codex61-sol'],
  });
  assert.equal(g.upstream.previews.length, 0, 'mentions overrides ordinary thread routing without expectTo check');
});

test('To-do inline reply with explicit @ sends replyTo without mentions and surfaces 409 target_unavailable', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.refuseSend = (body) =>
    body.content === '@示例休息 在吗'
      ? { status: 409, body: { code: 'ROUTING_TARGET_UNAVAILABLE', error: 'Target unavailable' } }
      : undefined;
  const refused = await g.send({ clientId: randomUUID(), text: '@示例休息 在吗', replyTo: 'm20' });
  assert.deepEqual([refused.status, refused.body], [409, { code: 'target_unavailable', message: 'Target unavailable' }]);

  const acceptedId = randomUUID();
  const ok = await g.send({ clientId: acceptedId, text: '@opus55 帮我看下', replyTo: 'm20' });
  assert.equal(ok.status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).body, {
    content: '@opus55 帮我看下',
    threadId: ASK,
    idempotencyKey: acceptedId,
    replyTo: 'm20',
  });
});

test('To-do inline reply rejects invalid replyTo/mentions, rejects expectTo+mentions together, and preserves both on retry', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  for (const bad of [
    { replyTo: '' },
    { replyTo: '   ' },
    { replyTo: 'bad\nid' },
    { replyTo: 'x'.repeat(101) },
    { mentions: [] },
    { mentions: ['codex61-sol', 'codex61-sol'] },
    { expectTo: ['opus55'], mentions: ['codex61-sol'] },
  ]) {
    const res = await g.send({ clientId: randomUUID(), text: '收到', ...bad });
    assert.deepEqual([res.status, (res.body as { code: string }).code], [400, 'bad_request'], JSON.stringify(bad));
  }

  g.upstream.state.refuseSend = (body) =>
    Array.isArray(body.mentions) && body.mentions.includes('cat_demo_resting')
      ? { status: 409, body: { code: 'ROUTING_TARGET_UNAVAILABLE', error: 'Asking cat unavailable' } }
      : undefined;
  const unavailable = await g.send({ clientId: randomUUID(), text: '收到', replyTo: 'm20', mentions: ['cat_demo_resting'] });
  assert.deepEqual([unavailable.status, unavailable.body], [409, { code: 'target_unavailable', message: 'Asking cat unavailable' }]);

  g.upstream.state.refuseSend = undefined;
  const retryId = randomUUID();
  const retry = await g.send({ clientId: retryId, text: '收到', replyTo: 'm20', mentions: ['codex61-sol'], retry: true });
  assert.equal(retry.status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).body, {
    content: '收到',
    threadId: ASK,
    idempotencyKey: retryId,
    replyTo: 'm20',
    mentions: ['codex61-sol'],
  });
});
