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
