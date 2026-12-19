import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { call, events } from './https-client.ts';
import { boot, MAIN, now, state } from './integration-world.ts';

// All IDs, names, and copy below are synthetic demo fixtures for the public repository.

async function pairDevice(g: Awaited<ReturnType<typeof boot>>): Promise<{ deviceId: string; key: string }> {
  const { code } = await new DeviceRegistry(g.storage).createPairCode();
  const res = await call(g.port, 'POST', '/v1/pair', { body: { code, deviceName: 'Example Phone', platform: 'ios' } });
  assert.equal(res.status, 200);
  return { deviceId: res.body.deviceId, key: res.body.deviceKey };
}

test('to-do passthrough: forwards owner-attention, approval-hub, shell-copy ETag/304, F128/F139/F221/F225/F231 producers, and SSE attention events losslessly', async () => {
  const s = state();
  s.groups = [{ id: 'attention_demo_1', name: '示例分组', threadIds: [MAIN] }];
  s.drafts = new Map([[MAIN, { revision: 3, text: '示例草稿全文，包含多行。\n第二行内容。', updatedAt: now - 5_000 }]]);
  const copyEtag = '"sha256-demo-copy-v1"';
  const copyPayload = {
    v: 1,
    version: 'sha256-demo-copy-v1',
    entries: {
      'proposalCardCopy.agree': {
        parameters: [],
        zh: { op: 'literal', value: '同意' },
        en: { op: 'literal', value: 'Approve' },
      },
    },
  };
  let settledPreparing = true;

  s.todoRoute = ({ method, path, query, headers, body }) => {
    if (method === 'GET' && path === '/api/ui/shell-copy') {
      const baseHeaders = { etag: copyEtag, 'cache-control': 'private, no-cache' };
      if (headers['if-none-match'] === copyEtag) return { status: 304, headers: baseHeaders };
      return { status: 200, body: copyPayload, headers: baseHeaders };
    }
    if (method === 'GET' && path === '/api/owner-attention') {
      return {
        status: 200,
        body: {
          v: 1,
          ownerUserId: 'example-owner',
          snapshotVersion: query.get('fresh') === '1' ? 43 : 42,
          generatedAt: now,
          status: 'available',
          sources: {
            decisions: { status: 'available', exhaustiveness: 'complete' },
            mentions: { status: 'available', exhaustiveness: 'complete' },
            asks: { status: 'available', exhaustiveness: 'complete' },
            drafts: { status: 'available', exhaustiveness: 'complete' },
            reminders: { status: 'available', exhaustiveness: 'complete' },
          },
          consistency: { state: 'verified', reasons: [] },
          counts: { badge: { count: 2, known: 2 }, groups: { decisions: 2, other: 0, mentions: 1, stale_mentions: 0, drafts: 1, reminders: 0, quiet: 0 } },
          items: [{ id: 'approval:F128:example-prop-1', version: 'v1', group: 'decisions', kind: 'decision', customPreservedField: 'keep-me' }],
        },
      };
    }
    if (method === 'GET' && path.startsWith('/api/owner-attention/items/')) {
      const id = decodeURIComponent(path.slice('/api/owner-attention/items/'.length));
      return {
        status: 200,
        body: {
          v: 1,
          ownerUserId: 'example-owner',
          id,
          readAt: now,
          state: 'settled',
          attempt: query.get('intent') ? { outcome: 'done' } : undefined,
        },
      };
    }
    if (method === 'POST' && path === '/api/owner-attention/actions') {
      return { status: 200, body: { ok: true, action: body.action, undoId: '11111111-1111-4111-8111-111111111111', items: [] } };
    }
    if (method === 'GET' && path === '/api/approval-hub/pending') {
      return {
        status: 200,
        body: {
          items: [],
          count: 0,
          identity: { ownerUserId: 'example-owner' },
          manifest: [
            { id: 'F128', cardContractVersion: 2 },
            { id: 'F139', cardContractVersion: 2 },
            { id: 'F221', cardContractVersion: 1 },
          ],
          coverage: { state: 'complete' },
        },
      };
    }
    if (method === 'GET' && path === '/api/approval-hub/settled/page') {
      if (settledPreparing) {
        settledPreparing = false;
        return { status: 503, body: { code: 'APPROVAL_HISTORY_PREPARING', error: 'Preparing' } };
      }
      return {
        status: 200,
        body: {
          items: [],
          count: 0,
          identity: { ownerUserId: 'example-owner' },
          manifest: [{ id: 'F128' }],
          page: { limit: Number(query.get('limit') ?? 30), nextCursor: null, hasMore: false },
          coverage: { state: 'complete', orderVersion: 1, sources: ['F128'] },
        },
      };
    }
    if (method === 'GET' && path === '/api/concierge/work/decisions') {
      return {
        status: 200,
        body: {
          v: 1,
          personalView: query.get('personalView'),
          mentionPeriod: query.get('mentionPeriod'),
          offset: Number(query.get('offset') ?? 0),
          limit: Number(query.get('limit') ?? 20),
          items: [],
          page: { offset: Number(query.get('offset') ?? 0), limit: Number(query.get('limit') ?? 20), hasMore: false },
        },
      };
    }
    if (method === 'POST' && path === '/api/concierge/work/mentions/restore') {
      return {
        status: 200,
        body: { restored: true, threadId: body.threadId, messageId: body.messageId, expectedRevision: body.expectedRevision },
      };
    }
    if (method === 'POST' && path === '/api/proposals/example-prop-1/approve') {
      return { status: 200, body: { proposal: { proposalId: 'example-prop-1', status: 'approved' }, receivedBody: body } };
    }
    if (method === 'POST' && path === '/api/proposals/example-prop-1/reject') {
      return { status: 200, body: { proposal: { proposalId: 'example-prop-1', status: 'rejected' } } };
    }
    if (method === 'POST' && path === '/api/proposals/example-prop-1/request-revision') {
      return { status: 200, body: { ok: true, instruction: body.instruction } };
    }
    if (method === 'POST' && path === '/api/proposals/request-revision') {
      return { status: 200, body: { ok: true, proposalIds: body.proposalIds, instruction: body.instruction } };
    }
    if (method === 'GET' && path === '/api/schedule-proposals/example-sched-1') {
      return { status: 200, body: { proposal: { proposalId: 'example-sched-1', status: 'pending' } } };
    }
    if (method === 'POST' && path === '/api/schedule-proposals/example-sched-1/approve') {
      return { status: 200, body: { proposal: { proposalId: 'example-sched-1', status: 'approved' } } };
    }
    for (const route of ['session-handoff', 'profile-updates']) {
      const id = 'example-original';
      const base = '/api/' + route + '/' + id;
      if (method === 'GET' && path === base) {
        const proposal = { proposalId: id, status: 'pending' };
        return { status: 200, body: route === 'session-handoff' ? { proposal } : proposal };
      }
      if (method === 'POST' && (path === base + '/approve' || path === base + '/reject')) {
        return { status: 200, body: { path, body } };
      }
    }
    if (method === 'GET' && path === '/api/taste-proposals/example-taste-1') {
      return { status: 200, body: { proposal: { proposalId: 'example-taste-1', status: 'pending' } } };
    }
    if (method === 'GET' && path === '/api/taste-proposals/example-taste-1/decision-preview') {
      return { status: 200, body: { decisionDigest: 'example-digest' } };
    }
    if (method === 'POST' && path === '/api/taste-proposals/example-taste-1/approve') {
      return { status: 200, body: { proposal: { proposalId: 'example-taste-1', status: 'approved' }, digest: body.decisionDigest } };
    }
    return undefined;
  };

  const g = await boot(s);
  try {
    const { deviceId, key } = await pairDevice(g);

    // 1. Shell-copy GET + ETag / If-None-Match 304.
    const copy1 = await call(g.port, 'GET', '/v1/ui/shell-copy', { key });
    assert.equal(copy1.status, 200);
    assert.equal(copy1.headers.etag, copyEtag);
    assert.equal(copy1.body.version, 'sha256-demo-copy-v1');
    const copy304 = await call(g.port, 'GET', '/v1/ui/shell-copy', { key, headers: { 'if-none-match': copyEtag } });
    assert.equal(copy304.status, 304);
    assert.equal(copy304.headers.etag, copyEtag);

    // 2. Owner-attention snapshot preserves unknown fields and forwards ?fresh=1.
    const todo = await call(g.port, 'GET', '/v1/todo', { key });
    assert.equal(todo.status, 200);
    assert.equal(todo.body.snapshotVersion, 42);
    assert.equal(todo.body.items[0].customPreservedField, 'keep-me');
    const todoFresh = await call(g.port, 'GET', '/v1/todo?fresh=1', { key });
    assert.equal(todoFresh.status, 200);
    assert.equal(todoFresh.body.snapshotVersion, 43);

    // 3. Item by-id read with colon id and allowlisted attempt query params.
    const itemRead = await call(g.port, 'GET', '/v1/todo/items/approval%3AF128%3Aexample-prop-1?intent=approve&decisionDigest=d1', { key });
    assert.equal(itemRead.status, 200);
    assert.equal(itemRead.body.id, 'approval:F128:example-prop-1');
    assert.deepEqual(itemRead.body.attempt, { outcome: 'done' });

    // 4. Owner-attention actions write forwards CSRF + loopback Origin.
    const actionRes = await call(g.port, 'POST', '/v1/todo/actions', {
      key,
      body: { action: 'ignore', items: [{ id: 'mention:t1:m1', version: 'v1' }] },
    });
    assert.equal(actionRes.status, 200);
    const actionCall = g.upstream.todoCalls.at(-1)!;
    assert.equal(actionCall.path, '/api/owner-attention/actions');
    assert.ok(actionCall.csrf);
    assert.match(actionCall.origin ?? '', /^http:\/\/(127\.0\.0\.1|localhost)/);

    // 5. Approval Hub pending (with cardContractVersion) & settled page (preserves 503 preparing, then 200).
    const hubPending = await call(g.port, 'GET', '/v1/approval-hub/pending', { key });
    assert.equal(hubPending.status, 200);
    assert.equal(hubPending.body.manifest[0].cardContractVersion, 2);
    assert.equal(hubPending.body.manifest[1].cardContractVersion, 2);
    assert.equal(hubPending.body.manifest[2].cardContractVersion, 1);

    const settled503 = await call(g.port, 'GET', '/v1/approval-hub/settled/page?limit=30', { key });
    assert.equal(settled503.status, 503);
    assert.equal(settled503.body.code, 'APPROVAL_HISTORY_PREPARING');
    const settled200 = await call(g.port, 'GET', '/v1/approval-hub/settled/page?limit=30&producer=F128', { key });
    assert.equal(settled200.status, 200);
    assert.equal(settled200.body.page.limit, 30);

    // 6. Handled mentions read-only + explicit restore passthrough.
    const handled = await call(g.port, 'GET', '/v1/todo/history/mentions?personalView=ignored&mentionPeriod=all&offset=20&limit=20', { key });
    assert.equal(handled.status, 200);
    assert.equal(handled.body.personalView, 'ignored');
    assert.equal(handled.body.offset, 20);
    assert.equal(g.upstream.conciergeWrites.length, 0);

    const restored = await call(g.port, 'POST', '/v1/todo/history/mentions/restore', {
      key,
      body: { threadId: 't-1', messageId: 'm-1', expectedRevision: 2 },
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.restored, true);
    assert.equal(restored.body.messageId, 'm-1');
    assert.equal(restored.body.expectedRevision, 2);
    assert.equal(g.upstream.conciergeWrites.length, 0);

    // 7. Dynamic option sources + full draft text read.
    const groups = await call(g.port, 'GET', '/v1/config/thread-attention', { key });
    assert.equal(groups.status, 200);
    assert.equal(groups.body.groups[0].id, 'attention_demo_1');
    const catsMeta = await call(g.port, 'GET', '/v1/cats/metadata', { key });
    assert.equal(catsMeta.status, 200);
    assert.ok(Array.isArray(catsMeta.body.cats));
    const draft = await call(g.port, 'GET', `/v1/conversations/${MAIN}/draft`, { key });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.draft.revision, 3);
    assert.match(draft.body.draft.text, /第二行内容/);

    // 8. Producer F128 / F139 / F221 GET & POST endpoints carry CSRF + Origin and exact bodies.
    const f128Approve = await call(g.port, 'POST', '/v1/proposals/example-prop-1/approve', {
      key,
      body: { projectPath: '/example/project', attentionGroupId: 'attention_demo_1', pinned: true },
    });
    assert.equal(f128Approve.status, 200);
    assert.equal(f128Approve.body.receivedBody.pinned, true);
    const f128RoundRev = await call(g.port, 'POST', '/v1/proposals/request-revision', {
      key,
      body: { proposalIds: ['example-prop-1', 'example-prop-2'], instruction: '改为分两步' },
    });
    assert.equal(f128RoundRev.status, 200);
    assert.deepEqual(f128RoundRev.body.proposalIds, ['example-prop-1', 'example-prop-2']);

    const f139Get = await call(g.port, 'GET', '/v1/schedule-proposals/example-sched-1', { key });
    assert.equal(f139Get.status, 200);
    const f139Approve = await call(g.port, 'POST', '/v1/schedule-proposals/example-sched-1/approve', { key, body: {} });
    assert.equal(f139Approve.status, 200);

    const f221Get = await call(g.port, 'GET', '/v1/taste-proposals/example-taste-1', { key });
    assert.equal(f221Get.status, 200);
    const f221Preview = await call(g.port, 'GET', '/v1/taste-proposals/example-taste-1/decision-preview', { key });
    assert.equal(f221Preview.status, 200);
    const f221Approve = await call(g.port, 'POST', '/v1/taste-proposals/example-taste-1/approve', {
      key,
      body: { decisionDigest: 'example-digest' },
    });
    assert.equal(f221Approve.status, 200);
    assert.equal(f221Approve.body.digest, 'example-digest');
    assert.ok(g.upstream.todoCalls.at(-1)!.origin);

    for (const route of ['session-handoff', 'profile-updates']) {
      const path = '/' + route + '/example-original';
      const read = await call(g.port, 'GET', '/v1' + path, { key });
      assert.equal(read.status, 200, path);
      assert.equal((route === 'session-handoff' ? read.body.proposal : read.body).status, 'pending');
      for (const verb of ['approve', 'reject']) {
        const body = route === 'session-handoff' && verb === 'reject'
          ? { feedback: { reasonCode: 'other', detail: 'Keep the current checkpoint.' } } : {};
        const result = await call(g.port, 'POST', '/v1' + path + '/' + verb, { key, body });
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { path: '/api' + path + '/' + verb, body });
        assert.ok(g.upstream.todoCalls.at(-1)!.origin);
        assert.ok(g.upstream.todoCalls.at(-1)!.csrf);
      }
      assert.equal((await call(g.port, 'GET', '/v1' + path + '/approve', { key })).status, 405);
      assert.equal((await call(g.port, 'POST', '/v1' + path, { key, body: {} })).status, 405);
      assert.equal((await call(g.port, 'POST', '/v1' + path + '/restore', { key, body: {} })).status, 404);
    }

    // 9. SSE forwards `owner_attention_changed` as `attention` event.
    const sse = events(g.port, key);
    await new Promise((r) => setTimeout(r, 50));
    g.upstream.io.emit('owner_attention_changed', { ownerUserId: 'example-owner', snapshotVersion: 44, generatedAt: now + 100 });
    const ev = await sse.waitFor((e) => e.event === 'attention' && e.data.snapshotVersion === 44);
    assert.equal(ev.data.snapshotVersion, 44);
    sse.close();

    // 10. Strict allowlist rejects unknown query params, encoded slash/traversal/malformed ids, unlisted routes, unauthenticated calls, and revoked devices.
    assert.equal((await call(g.port, 'GET', '/v1/todo?fresh=2', { key })).status, 400);
    assert.equal((await call(g.port, 'GET', '/v1/todo/items/%2e%2e%2fx', { key })).status, 400);
    assert.equal((await call(g.port, 'GET', '/v1/todo/items/a%2fb', { key })).status, 400);
    assert.equal((await call(g.port, 'GET', '/v1/todo/items/%E0%A4%A', { key })).status, 400);
    assert.equal((await call(g.port, 'GET', '/v1/approval-hub/settled/page?evil=1', { key })).status, 400);
    assert.equal((await call(g.port, 'GET', '/v1/unlisted/host-route', { key })).status, 404);
    assert.equal((await call(g.port, 'GET', '/v1/proposals/request-revision', { key })).status, 405);
    assert.equal((await call(g.port, 'GET', '/v1/todo')).status, 401);

    await g.settings.actions['mobile.revoke']!({ input: { deviceId } });
    assert.equal((await call(g.port, 'POST', '/v1/proposals/example-prop-1/approve', { key, body: {} })).status, 401);
  } finally {
    await g.close();
  }
});
