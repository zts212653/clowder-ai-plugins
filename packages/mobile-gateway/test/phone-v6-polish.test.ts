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

test('v6 polish: POST /v1/conversations honors explicit preferredCats=[] (no forced 「总」 cat) while omitting it preserves 「总」 default', async () => {
  const s = state();
  const GENERAL = 'lbl_demo_general';
  s.labels!.push({ id: GENERAL, name: '「总」', color: '#B05F45', sortOrder: 3, createdBy: 'default-user', createdAt: now - 5 * DAY });
  s.threads.find((t) => t.id === MAIN)!.labels.push(GENERAL);
  const g = await boot(s);
  try {
    const key = await pairDevice(g);

    // Explicit empty array (when first message starts with @cat): host thread must NOT bind preferredCats=[opus55].
    const explicitEmpty = await call(g.port, 'POST', '/v1/conversations', {
      key,
      body: { clientId: '11111111-1111-4111-8111-111111111111', preferredCats: [] },
    });
    assert.equal(explicitEmpty.status, 201);
    assert.equal(explicitEmpty.body.conversation.cat, null);
    assert.equal(g.upstream.createdThreads.at(-1).body.preferredCats, undefined);

    // Omitted preferredCats (plain message): still defaults to 「总」 conversation's leading cat.
    const omitted = await call(g.port, 'POST', '/v1/conversations', {
      key,
      body: { clientId: '22222222-2222-4222-8222-222222222222' },
    });
    assert.equal(omitted.status, 201);
    assert.equal(omitted.body.conversation.cat.id, 'opus55');
    assert.deepEqual(g.upstream.createdThreads.at(-1).body.preferredCats, ['opus55']);
  } finally {
    await g.close();
  }
});
