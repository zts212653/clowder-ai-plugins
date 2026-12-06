// Whom a message goes to is decided by its text alone, on the phone as on the desktop: the host reads the
// @s in it. The gateway never names recipients itself. All data is made up.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ASK, bootAsk } from './ask-world.ts';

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

test('a retry after a lost answer, with the routing moved since: the receipt says it was received, so 202 with the same message', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  let selected = ['opus55'];
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: selected, reason: { kind: 'previous_user_mentions' } } });
  g.upstream.state.dropResponseAfterSendOnce = true;
  const clientId = randomUUID();
  const body = { clientId, text: '收到', expectTo: ['opus55'] };
  const first = await g.send(body);
  assert.notEqual(first.status, 202);
  assert.equal(g.upstream.state.messages.get(ASK)?.length, 1, 'the host has it');
  selected = ['codex61-sol']; // the routing moves meanwhile
  const postsBefore = g.upstream.posts.length;
  const retry = await g.send(body);
  assert.deepEqual([retry.status, (retry.body as { messageId: string }).messageId], [202, g.upstream.state.messages.get(ASK)![0].id]);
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
  const res = await g.send({ clientId, text: '收到', expectTo: ['opus55'] });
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
  const res = await g.send({ clientId, text: '收到', expectTo: ['opus55'] });
  assert.deepEqual([res.status, (res.body as { messageId: string }).messageId], [202, '0000000000000001-000001-00000001']);
});

test('the receipt does not know it: 409 recipients_changed (nothing was sent by this request)', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'recent_replier' } } });
  const res = await g.send({ clientId: randomUUID(), text: '收到', expectTo: ['opus55'] });
  assert.equal(res.status, 409);
  assert.equal((res.body as { code: string }).code, 'recipients_changed');
});

test('the receipt cannot be read: the outcome stays unknown (502), never "not sent"', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'recent_replier' } } });
  g.upstream.state.receipt = () => ({ status: 503, body: { error: 'Message acceptance lookup unavailable' } });
  const res = await g.send({ clientId: randomUUID(), text: '收到', expectTo: ['opus55'] });
  assert.equal(res.status, 502);
});
