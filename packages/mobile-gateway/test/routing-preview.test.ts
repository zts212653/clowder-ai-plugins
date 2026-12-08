// The composer says whom its text would go to, from the host's own routing preview (the desktop
// composer's): read-only, by the text alone. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { call } from './https-client.ts';
import { ASK, bootAsk } from './ask-world.ts';

const preview = (g: Awaited<ReturnType<typeof bootAsk>>, body: unknown, id = ASK) =>
  call(g.port, 'POST', `/v1/conversations/${id}/routing-preview`, { key: g.key, body });

test('the preview asks the host for this conversation and this text, and answers with names', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({
    status: 200,
    body: { targetCats: ['opus55', 'codex61-sol'], reason: { kind: 'current_message_mentions' }, unavailableTargets: ['cat_demo_resting'], requiresConfirmation: true, routingWarnings: [] },
  });
  const res = await preview(g, { text: '@示例宪宪 @示例小太阳 @示例休息 示例：一起看看' });
  assert.equal(res.status, 200);
  assert.deepEqual(g.upstream.previews.at(-1), { scope: 'thread', threadId: ASK, content: '@示例宪宪 @示例小太阳 @示例休息 示例：一起看看' });
  assert.deepEqual(res.body, {
    targets: [
      { catId: 'opus55', name: '宪宪' },
      { catId: 'codex61-sol', name: '小太阳' },
    ],
    reason: 'current_message_mentions',
    unavailable: [{ catId: 'cat_demo_resting', name: 'cat_demo_resting' }], // a cat the gateway does not know keeps its id as name
    requiresConfirmation: true,
  });
});

test('no @: the conversation\'s rule; thread_policy says its base reason when the host gives one; defaults fill in', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const answers = [
    { targetCats: ['codex61-sol'], reason: { kind: 'recent_replier' } },
    { targetCats: ['opus55'], reason: { kind: 'thread_policy', baseKind: 'preferred_cat' } },
    { targetCats: ['opus55'], reason: { kind: 'thread_policy' } },
  ];
  let n = 0;
  g.upstream.state.routingPreview = () => ({ status: 200, body: answers[n++] });
  const got = [];
  for (let i = 0; i < answers.length; i++) got.push((await preview(g, { text: '示例：在吗' })).body);
  assert.deepEqual(got, [
    { targets: [{ catId: 'codex61-sol', name: '小太阳' }], reason: 'recent_replier', unavailable: [], requiresConfirmation: false },
    { targets: [{ catId: 'opus55', name: '宪宪' }], reason: 'preferred_cat', unavailable: [], requiresConfirmation: false },
    { targets: [{ catId: 'opus55', name: '宪宪' }], reason: 'thread_policy', unavailable: [], requiresConfirmation: false },
  ]);
});

test('the preview body is {text}: a string of at most 50 000 characters (empty is fine); else 400 and nothing is asked', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  for (const body of [{}, { text: 7 }, { text: null }, { text: 'x'.repeat(50_001) }]) {
    const res = await preview(g, body);
    assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(body).slice(0, 40));
  }
  assert.equal(g.upstream.previews.length, 0);
  assert.equal((await preview(g, { text: '' })).status, 200);
  assert.equal((await preview(g, { text: 'x'.repeat(50_000) })).status, 200);
});

test('host answers map as other reads: an unknown conversation 404, a host error 502, an answer of the wrong shape 502', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const missing = await preview(g, { text: '示例' }, 'thread_demo_missing');
  assert.deepEqual([missing.status, missing.body.code], [404, 'conversation_not_found']);
  g.upstream.state.routingPreview = () => ({ status: 404, body: { error: 'Thread not found' } });
  assert.deepEqual((await preview(g, { text: '示例' })).body.code, 'conversation_not_found');
  g.upstream.state.routingPreview = () => ({ status: 500, body: { error: 'boom' } });
  const failed = await preview(g, { text: '示例' });
  assert.deepEqual([failed.status, failed.body.code], [502, 'upstream_error']);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { reason: 'default_cat' } });
  const odd = await preview(g, { text: '示例' });
  assert.deepEqual([odd.status, odd.body.code], [502, 'upstream_error']);
});
