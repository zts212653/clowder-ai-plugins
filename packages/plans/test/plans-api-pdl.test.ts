import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { createPlansModule } from '../src/index.js';
import type { ModuleHost, StorageEntry, StorageHost } from '../src/host.js';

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

function createHost(): ModuleHost {
  return {
    pluginInstanceId: 'inst_api_test',
    dataPath: '/tmp/plans-api-test',
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return id === 'thr_1' ? { id: 'thr_1', title: '主开发线程', projectRef: '/repo' } : null;
      },
      async list() {
        return [{ id: 'thr_1', title: '主开发线程', projectRef: '/repo' }];
      },
    },
    members: {
      async list() {
        return [
          { catId: 'cat_codex', displayName: 'Codex', handle: 'codex', available: true },
          { catId: 'cat_offline', displayName: 'Offline', handle: 'offline', available: false },
        ];
      },
      async get() {
        return null;
      },
    },
    messaging: {
      async send() {
        return { messageId: 'msg_handoff_1' };
      },
    },
    log() {},
  };
}

test('webhook API drives full PDL board, beside panel, quickNote, and legacy JSON import flows', async () => {
  const host = createHost();
  const activation = await createPlansModule().create({}).start(host);
  assert.equal(activation.webhook, undefined, 'action-routed webhook plugins must not expose fixed webhook.handle');
  const ctx = { kind: 'owner-http-request', userId: 'u_owner' } as const;
  const callApi = async (request: Record<string, unknown>) =>
    (await activation.actions['plans.api']!({ request }, {}, ctx)) as { status: number; body: string };

  // Create via quickNote from message action
  const quickRes = await callApi({
    method: 'POST',
    body: { action: 'quickNote', mid: 'msg_42', text: '把旧 Backlog 导入桥补齐单测', threadId: 'thr_1' },
  });
  assert.equal(quickRes.status, 200);
  const quickPayload = JSON.parse(quickRes.body) as { ok: boolean; plan: { id: string; title: string } };
  assert.equal(quickPayload.ok, true);
  assert.equal(quickPayload.plan.title, '把旧 Backlog 导入桥补齐单测');

  // Import legacy JSON via dialog action
  const importRes = await callApi({
    method: 'POST',
    body: {
      action: 'importLegacy',
      json: JSON.stringify([
        { id: 'bl_legacy_1', projectId: 'proj_old', title: '历史项目需求', status: 'open' },
      ]),
    },
  });
  assert.equal(importRes.status, 200);
  const importPayload = JSON.parse(importRes.body) as { imported: number; withLegacyProjectId: number };
  assert.equal(importPayload.imported, 1);
  assert.equal(importPayload.withLegacyProjectId, 1);

  // Read board view (v2 3-tab grouped board: `later` / `doing` / `closed`)
  const boardRes = await callApi({
    method: 'GET',
    query: { view: 'board', tab: 'later', q: 'proj_old' },
  });
  assert.equal(boardRes.status, 200);
  const board = JSON.parse(boardRes.body) as {
    tab: string;
    counts: { open: number; later: number; doing: number; closed: number; legacyImported: number };
    memberIds: string[];
    memberOptions: Array<{ v: string; label: string }>;
    waitingOptions: Array<{ v: string; label: string }>;
    groups: Array<{ id: string; title: string; count: number; items: Array<{ id: string }> }>;
    items: Array<{
      id: string;
      title: string;
      isLegacy: boolean;
      canStart: boolean;
      laterBucket?: string;
      editMemberIds: string[];
      editMemberOptions: Array<{ v: string; label: string }>;
    }>;
  };
  assert.equal(board.tab, 'later');
  assert.equal(board.counts.open, 2);
  assert.equal(board.counts.later, 2);
  assert.equal(board.counts.legacyImported, 1);
  assert.deepEqual(board.memberIds, ['cat_codex']);
  assert.deepEqual(board.memberOptions, [
    { v: '', label: '不指派' },
    { v: 'cat_codex', label: 'Codex (@codex)' },
  ]);
  assert.deepEqual(board.waitingOptions, [
    { v: 'owner', label: '机主 (@owner)' },
    { v: 'cat_codex', label: 'Codex (@codex)' },
  ]);
  assert.equal(board.items.length, 1);
  assert.equal(board.items[0]!.isLegacy, true);
  assert.equal(board.items[0]!.canStart, true);
  assert.equal(board.items[0]!.laterBucket, 'parked');
  assert.equal(board.groups.length, 1);
  assert.equal(board.groups[0]!.title, '先不做');
  assert.deepEqual(board.items[0]!.editMemberIds, ['cat_codex']);
  assert.deepEqual(board.items[0]!.editMemberOptions, board.memberOptions);

  // Preserve an existing unavailable assignee in editMemberIds / editMemberOptions
  const editOfflineRes = await callApi({
    method: 'POST',
    body: { action: 'edit', id: quickPayload.plan.id, assignee: 'cat_offline' },
  });
  assert.equal(editOfflineRes.status, 200);
  const besideWithOfflineRes = await callApi({
    method: 'GET',
    query: { view: 'beside', besideTab: 'later', threadId: 'thr_1' },
  });
  const besideWithOffline = JSON.parse(besideWithOfflineRes.body) as {
    memberIds: string[];
    laterCount: number;
    items: Array<{ id: string; rawAssignee: string; editMemberIds: string[] }>;
  };
  assert.deepEqual(besideWithOffline.memberIds, ['cat_codex']);
  assert.equal(besideWithOffline.laterCount, 1);
  assert.equal(besideWithOffline.items[0]!.rawAssignee, 'cat_offline');
  assert.deepEqual(besideWithOffline.items[0]!.editMemberIds, ['cat_codex', 'cat_offline']);
  const clearAssigneeRes = await callApi({
    method: 'POST',
    body: { action: 'edit', id: quickPayload.plan.id, assignee: '' },
  });
  assert.equal(clearAssigneeRes.status, 200);

  // Read beside view scoped to thr_1
  const besideRes = await callApi({
    method: 'GET',
    query: { view: 'beside', besideTab: 'later', threadId: 'thr_1' },
  });
  const beside = JSON.parse(besideRes.body) as {
    hasThread: boolean;
    laterCount: number;
    doingCount: number;
    items: Array<{ id: string }>;
  };
  assert.equal(beside.hasThread, true);
  assert.equal(beside.laterCount, 1);
  assert.equal(beside.doingCount, 0);
  assert.equal(beside.items[0]!.id, quickPayload.plan.id);

  // Start -> Defer back to later -> Re-start -> Done through webhook
  const startRes = await callApi({
    method: 'POST',
    body: { action: 'start', id: quickPayload.plan.id, member: 'cat_codex' },
  });
  assert.equal(startRes.status, 200);
  const deferRes = await callApi({
    method: 'POST',
    body: { action: 'defer', id: quickPayload.plan.id, why: '等待下周窗口' },
  });
  assert.equal(deferRes.status, 200);
  const deferredPayload = JSON.parse(deferRes.body) as { plan: { state: string } };
  assert.equal(deferredPayload.plan.state, 'later');
  const restartRes = await callApi({
    method: 'POST',
    body: { action: 'start', id: quickPayload.plan.id, member: 'cat_codex' },
  });
  assert.equal(restartRes.status, 200);

  const doneRes = await callApi({
    method: 'POST',
    body: { action: 'done', id: quickPayload.plan.id },
  });
  assert.equal(doneRes.status, 200);

  // Owner-authorized acceptance check flow through HTTP API + board ViewModel
  const ownerAccRes = (await activation.actions['plans.mcp.note']!(
    {
      title: '机主验收闭环',
      acceptance: [{ entry: 'Console', action: 'owner sign-off', result: 'approved', by: 'owner' }],
    },
    {},
    ctx,
  )) as { plan: { id: string; acceptance: Array<{ id: string; state: string }> } };
  const ownerAccPlan = ownerAccRes.plan;
  const ownerAccId = ownerAccPlan.acceptance[0]!.id;

  // Before owner check passes, done must be rejected (400) and board exposes acceptanceItems with canPass=true
  const blockedDone = await callApi({
    method: 'POST',
    body: { action: 'done', id: ownerAccPlan.id },
  });
  assert.equal(blockedDone.status, 400);
  const accBoardRes = await callApi({ method: 'GET', query: { view: 'board', tab: 'later', q: '机主验收闭环' } });
  const accBoard = JSON.parse(accBoardRes.body) as {
    items: Array<{
      id: string;
      canDone: boolean;
      hasAcceptance: boolean;
      acceptanceItems: Array<{ id: string; planId: string; canPass: boolean; stateLabel: string }>;
    }>;
  };
  assert.equal(accBoard.items.length, 1);
  assert.equal(accBoard.items[0]!.canDone, false);
  assert.equal(accBoard.items[0]!.hasAcceptance, true);
  assert.equal(accBoard.items[0]!.acceptanceItems[0]!.id, ownerAccId);
  assert.equal(accBoard.items[0]!.acceptanceItems[0]!.planId, ownerAccPlan.id);
  assert.equal(accBoard.items[0]!.acceptanceItems[0]!.canPass, true);

  // Owner passes acceptance via HTTP action: 'check'
  const checkRes = await callApi({
    method: 'POST',
    body: { action: 'check', id: ownerAccPlan.id, itemId: ownerAccId, state: 'passed', note: 'Owner verified' },
  });
  assert.equal(checkRes.status, 200);
  const checkPayload = JSON.parse(checkRes.body) as {
    plan: { acceptance: Array<{ state: string; checked?: { note?: string } }> };
  };
  assert.equal(checkPayload.plan.acceptance[0]!.state, 'passed');
  assert.equal(checkPayload.plan.acceptance[0]!.checked?.note, 'Owner verified');

  // Now owner can complete the plan
  const doneAfterAcc = await callApi({
    method: 'POST',
    body: { action: 'done', id: ownerAccPlan.id },
  });
  assert.equal(doneAfterAcc.status, 200);

  // Operation status action
  const legacyStatus = (await activation.actions['plans.legacy-import.status']!({}, {}, ctx)) as {
    importedCount: number;
    withLegacyProjectIdCount: number;
  };
  assert.equal(legacyStatus.importedCount, 1);
  assert.equal(legacyStatus.withLegacyProjectIdCount, 1);

  await activation.stop();
});

test('console/pdl.yaml and i18n bundles are structurally complete and all referenced keys/requests exist', async () => {
  const pkgRoot = resolve(import.meta.dirname, '..');
  const pdlRaw = await readFile(resolve(pkgRoot, 'console/pdl.yaml'), 'utf8');
  const zhRaw = await readFile(resolve(pkgRoot, 'console/i18n/zh.yaml'), 'utf8');
  const enRaw = await readFile(resolve(pkgRoot, 'console/i18n/en.yaml'), 'utf8');
  const manifestRaw = await readFile(resolve(pkgRoot, 'plugin.yaml'), 'utf8');

  const pdl = parse(pdlRaw) as {
    ns: string;
    inserts: Array<{ id: string; anchor: string }>;
    views: Record<string, unknown>;
    requests: Record<string, unknown>;
  };
  const zh = parse(zhRaw) as Record<string, string>;
  const en = parse(enRaw) as Record<string, string>;
  const manifest = parse(manifestRaw) as { pluginId: string; contractVersion: string };

  assert.equal(manifest.pluginId, 'official.plans');
  assert.equal(manifest.contractVersion, '0.4.0-candidate.0');
  assert.equal(pdl.ns, 'plans');
  assert.equal(typeof zh.plans, 'undefined', 'console/i18n/zh.yaml must use flat keys under pdl.ns');
  assert.equal(typeof en.plans, 'undefined', 'console/i18n/en.yaml must use flat keys under pdl.ns');
  assert.deepEqual(
    pdl.inserts.map((i) => i.anchor),
    ['nav.cafe', 'panel.tools', 'chat.message.actions'],
  );

  // Every t:plans.<key> referenced in pdl.yaml must exist in both zh.yaml and en.yaml (flat under ns)
  const i18nRefs = [...pdlRaw.matchAll(/t:plans\.([a-zA-Z0-9_]+)/g)].map((m) => m[1]!);
  assert.ok(i18nRefs.length > 0);
  for (const key of new Set(i18nRefs)) {
    assert.ok(zh[key], `missing zh i18n key: ${key}`);
    assert.ok(en[key], `missing en i18n key: ${key}`);
  }

  // Every request: <name> referenced in pdl.yaml must exist under pdl.requests
  const requestRefs = [...pdlRaw.matchAll(/request:\s*([a-zA-Z0-9_]+)/g)].map((m) => m[1]!);
  assert.ok(requestRefs.length > 0);
  for (const reqName of new Set(requestRefs)) {
    assert.ok(pdl.requests[reqName], `missing PDL request definition: ${reqName}`);
  }

  // Every dlg.* view with okAct must declare an `ok` submit label so PDL renders a submittable form
  for (const [viewId, def] of Object.entries(pdl.views)) {
    if (viewId.startsWith('dlg.')) {
      const dlg = def as { ok?: string; okAct?: string; fields?: Array<Record<string, unknown>> };
      if (dlg.okAct) assert.ok(dlg.ok, `dialog view ${viewId} missing ok submit label`);
      if (viewId === 'dlg.plans.create' || viewId === 'dlg.plans.edit') {
        const assigneeField = dlg.fields?.find((f) => f.arg === 'assignee');
        assert.ok(assigneeField, `${viewId} missing assignee field`);
        assert.equal(assigneeField.members, '$.memberIds');
        assert.equal(assigneeField.options, '$.memberOptions');
        assert.equal(assigneeField.none, 't:plans.assigneeNone');
      }
      if (viewId === 'dlg.plans.waiting') {
        const waitOnField = dlg.fields?.find((f) => f.arg === 'on');
        assert.ok(waitOnField, 'dlg.plans.waiting missing on field');
        assert.equal(waitOnField.options, '$.waitingOptions');
      }
      if (viewId === 'dlg.plans.defer') {
        const whyField = dlg.fields?.find((f) => f.arg === 'why');
        const whenField = dlg.fields?.find((f) => f.arg === 'when');
        assert.ok(whyField && whenField, 'dlg.plans.defer must declare why and when fields');
      }
    }
  }
});
