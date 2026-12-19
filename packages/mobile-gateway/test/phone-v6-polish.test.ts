import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { call, events, until } from './https-client.ts';
import { boot, DAY, MAIN, msg, now, PLAIN, state } from './integration-world.ts';

// All IDs, names, and copy below are synthetic demo fixtures for the public repository.

async function pairDevice(g: Awaited<ReturnType<typeof boot>>): Promise<string> {
  const { code } = await new DeviceRegistry(g.storage).createPairCode();
  const res = await call(g.port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } });
  assert.equal(res.status, 200);
  return res.body.deviceKey;
}

function proposalCardMessage(
  threadId: string,
  proposalId: string,
  title: string,
  bodyMarkdown: string,
  firstMessageMarkdown: string,
  at: number,
) {
  return msg(threadId, 'opus55', at, {
    content: '',
    extra: {
      rich: {
        v: 1,
        blocks: [
          {
            v: 1,
            id: `proposal-${proposalId}`,
            kind: 'card',
            title,
            tone: 'info',
            bodyMarkdown,
            fields: [
              { label: '谁来做', value: '奶盖' },
              { label: '首条消息', value: firstMessageMarkdown },
            ],
            actions: [
              { label: '批准并创建', action: 'propose:approve', payload: { proposalId } },
              { label: '驳回', action: 'propose:reject', payload: { proposalId } },
            ],
            meta: {
              approval: {
                producerId: 'F128',
                canonicalProposalId: proposalId,
              },
            },
          },
        ],
      },
    },
  });
}

test('v6 polish: decided proposal cards strip buttons and hydrate resolution; pending keeps buttons; live proposal_updated refreshes open screens', async () => {
  const s = state();
  const approvedId = 'proposal_demo_approved';
  const rejectedId = 'proposal_demo_rejected';
  const pendingId = 'proposal_demo_pending';
  const childThreadId = 'thread_demo_opened_child';
  s.threads.push({
    id: childThreadId,
    title: '示例：已开出的子对话',
    parentThreadId: MAIN,
    lastActiveAt: now - 30_000,
    createdAt: now - 60_000,
    participants: ['gemini-neon'],
  });

  const mApproved = proposalCardMessage(
    MAIN,
    approvedId,
    '示例开线提议（已同意）',
    '原因：拆分独立验证。',
    '**分 PR**：\n- 第一批：修正卡片状态\n- 第二批：补全截图验证',
    now - 50_000,
  );
  const mRejected = proposalCardMessage(
    MAIN,
    rejectedId,
    '示例开线提议（已拒绝）',
    '原因：另开一条并行线。',
    '先不用开新线。',
    now - 40_000,
  );
  const mPending = proposalCardMessage(
    MAIN,
    pendingId,
    '示例开线提议（待审批）',
    '原因：需要确认是否建线。',
    '**验收**：跑完单测与截图。',
    now - 30_000,
  );
  s.messages.get(MAIN)!.push(mApproved, mRejected, mPending);

  s.proposals = new Map([
    [
      approvedId,
      {
        proposalId: approvedId,
        status: 'approved',
        title: '旧标题',
        sourceThreadId: MAIN,
        cardMessageId: mApproved.id,
        createdThreadId: childThreadId,
        approvedAt: now - 45_000,
      },
    ],
    [
      rejectedId,
      {
        proposalId: rejectedId,
        status: 'rejected',
        title: '示例开线提议（已拒绝）',
        sourceThreadId: MAIN,
        cardMessageId: mRejected.id,
        rejectedAt: now - 35_000,
        rejectionReason: '并入现有线一起改',
      },
    ],
    [
      pendingId,
      {
        proposalId: pendingId,
        status: 'pending',
        title: '示例开线提议（待审批）',
        sourceThreadId: MAIN,
        cardMessageId: mPending.id,
      },
    ],
  ]);

  const g = await boot(s);
  try {
    const key = await pairDevice(g);
    const detail = await call(g.port, 'GET', `/v1/conversations/${MAIN}`, { key });
    assert.equal(detail.status, 200);
    const byId = new Map<string, any>(detail.body.messages.map((m: any) => [m.id, m]));

    const approvedCard = byId.get(mApproved.id).blocks[0];
    assert.equal(approvedCard.actions, undefined, 'approved card must strip pending actions');
    assert.deepEqual(approvedCard.resolution, {
      status: 'approved',
      threadId: childThreadId,
      threadTitle: '示例：已开出的子对话',
      decidedAt: now - 45_000,
    });
    assert.equal(approvedCard.fields[1].label, '首条消息');
    assert.match(approvedCard.fields[1].value, /\*\*分 PR\*\*/);

    const rejectedCard = byId.get(mRejected.id).blocks[0];
    assert.equal(rejectedCard.actions, undefined, 'rejected card must strip pending actions');
    assert.deepEqual(rejectedCard.resolution, {
      status: 'rejected',
      reason: '并入现有线一起改',
      decidedAt: now - 35_000,
    });

    const pendingCard = byId.get(mPending.id).blocks[0];
    assert.equal(pendingCard.resolution, undefined, 'pending card must not carry resolution');
    assert.deepEqual(
      pendingCard.actions.map((a: any) => a.label),
      ['批准并创建', '驳回'],
    );

    // Terminal proposals are cached on repeat reads; only non-terminal proposals are re-read.
    const readsBefore = g.upstream.proposalReads.length;
    await call(g.port, 'GET', `/v1/conversations/${MAIN}`, { key });
    const newReads = g.upstream.proposalReads.slice(readsBefore);
    assert.ok(!newReads.includes(approvedId) && !newReads.includes(rejectedId));
    assert.ok(newReads.length >= 1 && newReads.every((id) => id === pendingId), JSON.stringify(newReads));

    // Live `proposal_updated` while phone has MAIN open pushes updated card without buttons.
    await call(g.port, 'POST', '/v1/focus', { key, body: { conversationId: MAIN } });
    const sse = events(g.port, key);
    await new Promise((r) => setTimeout(r, 50));
    const decided = {
      proposalId: pendingId,
      status: 'approved',
      title: '示例：现场批准的子对话',
      sourceThreadId: MAIN,
      cardMessageId: mPending.id,
      createdThreadId: 'thread_demo_live_child',
      approvedAt: now - 5_000,
    };
    s.proposals.set(pendingId, decided);
    g.upstream.io.emit('proposal_updated', decided);
    const pushed = await sse.waitFor((e) => e.event === 'message' && e.data.message?.id === mPending.id);
    const liveCard = pushed.data.message.blocks[0];
    assert.equal(liveCard.actions, undefined);
    assert.deepEqual(liveCard.resolution, {
      status: 'approved',
      threadId: 'thread_demo_live_child',
      threadTitle: '示例：现场批准的子对话',
      decidedAt: now - 5_000,
    });
    sse.close();
  } finally {
    await g.close();
  }
});

test('v6 polish: status.cat follows actually running non-lead cat and GET /v1/conversations/:id returns host defaultRecipients', async () => {
  const s = state();
  s.cats.push({
    id: 'codex63-astra',
    displayName: '示例星星',
    nickname: '小星星',
    variantLabel: 'GPT-6.3 Astra',
    avatar: '/avatars/none.png',
    mentionPatterns: ['@codex63-astra', '@小星星'],
  });
  s.routingPreview = (body: any) => {
    if (body.scope === 'thread' && body.threadId === PLAIN && body.content === '') {
      return {
        status: 200,
        body: {
          targetCats: ['codex63-astra'],
          reason: { kind: 'recent_replier' },
          unavailableTargets: [],
          requiresConfirmation: false,
        },
      };
    }
    return {
      status: 200,
      body: {
        targetCats: ['opus55'],
        reason: { kind: 'default_cat' },
        unavailableTargets: [],
        requiresConfirmation: false,
      },
    };
  };

  const g = await boot(s);
  try {
    const key = await pairDevice(g);
    await call(g.port, 'POST', '/v1/focus', { key, body: { conversationId: PLAIN } });
    await until(async () => (await g.upstream.roomSize(`thread:${PLAIN}`)) > 0);
    const sse = events(g.port, key);
    await new Promise((r) => setTimeout(r, 50));

    // PLAIN's lead cat is opus55, yet codex63-astra is the cat actually running right now.
    g.upstream.io.to(`thread:${PLAIN}`).emit('spawn_started', {
      threadId: PLAIN,
      targetCats: ['codex63-astra'],
      invocationId: 'exec_demo_astra',
    });
    const activeEvent = await sse.waitFor(
      (e) => e.event === 'status' && e.data.conversationId === PLAIN && e.data.status.kind === 'thinking',
    );
    assert.deepEqual(activeEvent.data.status.cat, {
      id: 'codex63-astra',
      name: '小星星',
      model: 'GPT-6.3 Astra',
      avatarUrl: '/v1/avatars/codex63-astra',
    });

    // GET /v1/conversations/:id returns both live status.cat and host defaultRecipients (from content: "").
    const detail = await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.conversation.cat.id, 'opus55');
    assert.equal(detail.body.conversation.status.cat.id, 'codex63-astra');
    assert.deepEqual(detail.body.defaultRecipients, [
      {
        id: 'codex63-astra',
        name: '小星星',
        model: 'GPT-6.3 Astra',
        avatarUrl: '/v1/avatars/codex63-astra',
      },
    ]);

    // Once codex63-astra finishes, status.cat is omitted on `replied`.
    g.upstream.io.to(`thread:${PLAIN}`).emit('agent_message', {
      type: 'done',
      catId: 'codex63-astra',
      threadId: PLAIN,
      isFinal: true,
      invocationId: 'exec_demo_astra',
    });
    const doneEvent = await sse.waitFor(
      (e) => e.event === 'status' && e.data.conversationId === PLAIN && e.data.status.kind === 'replied',
    );
    assert.equal(doneEvent.data.status.cat, undefined);
    sse.close();
  } finally {
    await g.close();
  }
});

test('v6 polish P1-1: new conversations delegate plain & @ first messages to host routing (never forcing 「总」 cat)', async () => {
  const s = state();
  const GENERAL = 'lbl_demo_general';
  s.labels!.push({ id: GENERAL, name: '「总」', color: '#B05F45', sortOrder: 3, createdBy: 'default-user', createdAt: now - 5 * DAY });
  s.threads.find((t) => t.id === MAIN)!.labels.push(GENERAL);
  s.cats.push({ id: 'tiger', displayName: '示例虎猫', nickname: '虎猫', mentionPatterns: ['@tiger'] });
  s.routingPreview = (body: any) => {
    const pref = body.scope === 'new-thread' ? body.preferredCats : s.threads.find((t) => t.id === body.threadId)?.preferredCats;
    const content = String(body.content ?? '');
    const id = content.startsWith('@tiger') ? 'tiger' : pref?.[0] ?? 'tiger';
    return {
      status: 200,
      body: {
        targetCats: [id],
        reason: { kind: content.startsWith('@tiger') ? 'current_message_mentions' : pref?.length ? 'preferred_cat' : 'default_cat' },
        requiresConfirmation: false,
        unavailableTargets: [],
      },
    };
  };
  const g = await boot(s);
  try {
    const key = await pairDevice(g);

    // Omitted preferredCats: preview, create, and plain first send all follow host default (tiger), NOT 「总」 (opus55).
    const pvImplicit = await call(g.port, 'POST', '/v1/conversations/routing-preview', { key, body: { text: '你好' } });
    assert.equal(pvImplicit.status, 200);
    assert.deepEqual(pvImplicit.body.targets.map((t: any) => t.catId), ['tiger']);
    const createdImplicit = await call(g.port, 'POST', '/v1/conversations', {
      key,
      body: { clientId: '11111111-1111-4111-8111-111111111111' },
    });
    assert.equal(createdImplicit.status, 201);
    assert.equal(createdImplicit.body.conversation.cat, null);
    assert.equal(g.upstream.createdThreads.at(-1).body.preferredCats, undefined);
    const sentImplicit = await call(g.port, 'POST', `/v1/conversations/${createdImplicit.body.conversation.id}/messages`, {
      key,
      body: { clientId: '11111111-2222-4111-8111-111111111111', text: '你好', expectTo: ['tiger'] },
    });
    assert.equal(sentImplicit.status, 202);
    assert.deepEqual(g.upstream.posts.at(-1).body.confirmedTargetCats, ['tiger']);

    // Explicit preferredCats: [] on both plain and @tiger messages routes to tiger without binding opus55.
    const pvEmpty = await call(g.port, 'POST', '/v1/conversations/routing-preview', {
      key,
      body: { text: '你好', preferredCats: [] },
    });
    assert.deepEqual(pvEmpty.body.targets.map((t: any) => t.catId), ['tiger']);
    const createdEmpty = await call(g.port, 'POST', '/v1/conversations', {
      key,
      body: { clientId: '22222222-1111-4222-8222-222222222222', preferredCats: [] },
    });
    assert.equal(createdEmpty.status, 201);
    assert.equal(g.upstream.createdThreads.at(-1).body.preferredCats, undefined);
    const sentEmpty = await call(g.port, 'POST', `/v1/conversations/${createdEmpty.body.conversation.id}/messages`, {
      key,
      body: { clientId: '22222222-2222-4222-8222-222222222222', text: '你好', expectTo: ['tiger'] },
    });
    assert.equal(sentEmpty.status, 202);
    assert.deepEqual(g.upstream.posts.at(-1).body.confirmedTargetCats, ['tiger']);
  } finally {
    await g.close();
  }
});

test('v6 polish P1-2: terminal proposal beats delayed pending GET; failed lookup renders unknown without stale buttons', async () => {
  const s = state();
  const proposalId = 'proposal_demo_race';
  const mCard = proposalCardMessage(
    MAIN,
    proposalId,
    '示例开线提议（乱序与容错）',
    '验证乱序与查失败时不回退待批按钮。',
    '**重点**：终态优先。',
    now - 20_000,
  );
  s.messages.get(MAIN)!.push(mCard);

  const pending = {
    proposalId,
    status: 'pending',
    title: '示例子对话',
    sourceThreadId: MAIN,
    cardMessageId: mCard.id,
  };
  const approved = {
    ...pending,
    status: 'approved',
    createdThreadId: 'thread_demo_race_child',
    approvedAt: now - 5_000,
  };
  s.proposals = new Map(); // Start missing (404) to verify unconfirmed != confirmed pending.

  const held: { release?: () => void } = {};
  let heldReadStarted = false;
  let holdNextRead = false;
  s.onProposalRead = async (id) => {
    if (id === proposalId && holdNextRead) {
      holdNextRead = false;
      heldReadStarted = true;
      await new Promise<void>((resolve) => {
        held.release = resolve;
      });
    }
  };

  const g = await boot(s);
  try {
    const key = await pairDevice(g);
    await call(g.port, 'POST', '/v1/focus', { key, body: { conversationId: MAIN } });
    await until(async () => (await g.upstream.roomSize(`thread:${MAIN}`)) > 0);
    const sse = events(g.port, key);
    await new Promise((r) => setTimeout(r, 50));

    const readCard = async () => {
      const r = await call(g.port, 'GET', `/v1/conversations/${MAIN}`, { key });
      return r.body.messages.find((m: any) => m.id === mCard.id).blocks[0];
    };

    // 1. Cold lookup failure (404): MUST strip pending buttons and emit resolution.status='unknown' (not confirmed pending).
    const unknownCard = await readCard();
    assert.equal(unknownCard.actions, undefined, 'failed proposal lookup must not expose stale pending buttons');
    assert.deepEqual(unknownCard.resolution, { status: 'unknown' });

    // 2. Host recovers with confirmed pending -> buttons appear cleanly.
    s.proposals.set(proposalId, pending);
    const pendingCard = await readCard();
    assert.equal(pendingCard.resolution, undefined);
    assert.equal(pendingCard.actions.length, 2);

    // 2a. Warm cache (previously pending) followed by 404 MUST invalidate stale pending buttons.
    s.proposals.delete(proposalId);
    const after404 = await readCard();
    assert.equal(after404.actions, undefined, 'a warm pending entry must not survive a 404 verification failure');
    assert.deepEqual(after404.resolution, { status: 'unknown' });
    s.proposals.set(proposalId, pending);
    assert.equal((await readCard()).actions.length, 2);

    // 2b. Warm cache followed by 503 MUST also invalidate stale pending buttons, then recover on next 200 pending.
    s.proposalReadStatus = () => 503;
    const after503 = await readCard();
    assert.equal(after503.actions, undefined, 'a warm pending entry must not survive a 503 verification failure');
    assert.deepEqual(after503.resolution, { status: 'unknown' });
    s.proposalReadStatus = undefined;
    assert.equal((await readCard()).actions.length, 2);

    // 2c. In-flight `approving` strips buttons (desktop ProposalCardV2 only shows buttons on `pending`) and stays non-terminal.
    s.proposals.set(proposalId, { ...pending, status: 'approving' });
    const deciding = await readCard();
    assert.equal(deciding.actions, undefined, 'approving proposal must not expose pending buttons');
    assert.deepEqual(deciding.resolution, { status: 'unknown' });
    s.proposals.set(proposalId, pending);
    assert.equal((await readCard()).actions.length, 2, 'approving must not be cached as terminal');

    // 2d. Delayed failed refresh started on warm pending MUST NOT wipe a newer proposal state arrived in flight.
    holdNextRead = true;
    s.proposalReadStatus = () => 503;
    const delayed503Promise = call(g.port, 'GET', `/v1/conversations/${MAIN}`, { key });
    await until(() => heldReadStarted, 2000);
    heldReadStarted = false;
    s.proposalReadStatus = undefined;
    const freshPending = await readCard();
    assert.equal(freshPending.actions.length, 2);
    held.release?.();
    const delayed503Response = await delayed503Promise;
    const delayed503Card = delayed503Response.body.messages.find((m: any) => m.id === mCard.id).blocks[0];
    assert.equal(delayed503Card.resolution, undefined, 'delayed failed refresh must not erase a fresher cached pending state');
    assert.equal(delayed503Card.actions.length, 2, 'delayed failed refresh must preserve buttons from fresher pending read');

    // 3. Out-of-order race: hold an earlier pending GET while live proposal_updated approves it.
    holdNextRead = true;
    const delayedGetPromise = call(g.port, 'GET', `/v1/conversations/${MAIN}`, { key });
    await until(() => heldReadStarted, 2000);

    s.proposals.set(proposalId, approved);
    g.upstream.io.emit('proposal_updated', approved);
    const liveEvent = await sse.waitFor((e) => e.event === 'message' && e.data.message?.id === mCard.id);
    const liveCard = liveEvent.data.message.blocks[0];
    assert.equal(liveCard.resolution.status, 'approved');
    assert.equal(liveCard.actions, undefined);

    // Now release the earlier GET carrying the stale `pending` snapshot.
    held.release?.();
    const delayedResponse = await delayedGetPromise;
    const delayedCard = delayedResponse.body.messages.find((m: any) => m.id === mCard.id).blocks[0];
    assert.equal(delayedCard.resolution?.status, 'approved', 'delayed pending GET must not regress terminal approved card');
    assert.equal(delayedCard.actions, undefined, 'delayed pending GET must not bring back pending buttons');

    // Subsequent read remains approved.
    const afterRead = await call(g.port, 'GET', `/v1/conversations/${MAIN}`, { key });
    const afterCard = afterRead.body.messages.find((m: any) => m.id === mCard.id).blocks[0];
    assert.equal(afterCard.resolution?.status, 'approved');
    assert.equal(afterCard.actions, undefined);
    sse.close();
  } finally {
    held.release?.();
    await g.close();
  }
});

test('v6 polish P1-3: callback/cross-post notices never hijack local active cat or stop ids; sparse activity never borrows another cat execution', async () => {
  const s = state();
  s.cats.push({ id: 'tiger', displayName: '示例虎猫', nickname: '虎猫', mentionPatterns: ['@tiger'] });
  s.executions.push({
    executionId: 'exec_here',
    turnInvocationId: 'turn_here',
    threadId: PLAIN,
    catId: 'opus55',
    startedAt: now - 18_000,
    cancelability: { state: 'cancelable' },
  });

  const g = await boot(s);
  try {
    const key = await pairDevice(g);
    await call(g.port, 'POST', '/v1/focus', { key, body: { conversationId: PLAIN } });
    await until(async () => (await g.upstream.roomSize(`thread:${PLAIN}`)) > 0);
    const sse = events(g.port, key);
    await new Promise((r) => setTimeout(r, 50));

    // Initial local execution belongs to opus55 (exec_here / turn_here).
    const before = await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key });
    assert.equal(before.body.conversation.status.cat?.id, 'opus55');
    assert.equal(before.body.conversation.status.executionId, 'exec_here');
    assert.equal(before.body.conversation.status.invocationId, 'turn_here');

    // Deliver a cross-thread callback persisted post from tiger (matching host callbacks.ts shape).
    const postExtra = { isExplicitPost: true, crossPost: { sourceThreadId: 'thread_demo_other', sourceInvocationId: 'exec_there' } };
    const post = msg(PLAIN, 'tiger', Date.now(), {
      content: '跨线同步：已完成外线检查。',
      extra: postExtra,
    });
    s.messages.get(PLAIN)!.push(post);
    const room = g.upstream.io.to(`thread:${PLAIN}`);
    room.emit('agent_message', {
      type: 'text',
      threadId: PLAIN,
      catId: 'tiger',
      content: post.content,
      origin: 'callback',
      messageId: post.id,
      invocationId: 'exec_there',
      turnInvocationId: 'turn_there',
      extra: postExtra,
      timestamp: post.timestamp,
    });
    room.emit('thread_message_appended', { threadId: PLAIN, messageId: post.id });

    // Wait for persisted post message event to land on the phone.
    await sse.waitFor((e) => e.event === 'message' && e.data.message?.id === post.id);
    await new Promise((r) => setTimeout(r, 150));

    // Callback post must NOT emit delta fragments or hijack status to tiger / exec_there.
    assert.equal(
      sse.list().filter((e) => e.event === 'delta' && e.data.catId === 'tiger').length,
      0,
      'persisted callback post must not stream delta fragments',
    );
    assert.equal(
      sse.list().filter((e) => e.event === 'status' && e.data.conversationId === PLAIN && e.data.status.cat?.id === 'tiger').length,
      0,
      'persisted callback post must not push tiger as active status',
    );
    const afterCallback = await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key });
    assert.equal(afterCallback.body.conversation.status.cat?.id, 'opus55');
    assert.equal(afterCallback.body.conversation.status.executionId, 'exec_here');
    assert.equal(afterCallback.body.conversation.status.invocationId, 'turn_here');
    assert.ok(afterCallback.body.messages.some((m: any) => m.id === post.id));

    // Sparse live activity from tiger WITHOUT executionId must NEVER borrow opus55's exec_here/turn_here.
    room.emit('agent_message', {
      type: 'status',
      catId: 'tiger',
      threadId: PLAIN,
      content: '查看外线进展',
    });
    const sparseStatus = await sse.waitFor(
      (e) => e.event === 'status' && e.data.conversationId === PLAIN && e.data.status.kind === 'working',
    );
    assert.equal(sparseStatus.data.status.cat?.id, 'tiger');
    assert.equal(sparseStatus.data.status.executionId, undefined, 'sparse activity must not borrow opus55 executionId');
    assert.equal(sparseStatus.data.status.invocationId, undefined, 'sparse activity must not borrow opus55 invocationId');
    sse.close();
  } finally {
    await g.close();
  }
});
