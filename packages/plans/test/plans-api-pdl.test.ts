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
        return id === 'thr_1' ? { id: 'thr_1', title: '主开发线程', projectPath: '/repo' } : null;
      },
      async list() {
        return [{ id: 'thr_1', title: '主开发线程', projectPath: '/repo' }];
      },
    },
    members: {
      async list() {
        return [{ id: 'cat_codex', displayName: 'Codex', handle: 'codex', available: true }];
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
  const ctx = { kind: 'owner-http-request', userId: 'u_owner' } as const;

  // Create via quickNote from message action
  const quickRes = await activation.webhook!.handle(
    {
      contributionId: 'plans.api',
      request: {
        method: 'POST',
        body: { action: 'quickNote', mid: 'msg_42', text: '把旧 Backlog 导入桥补齐单测', threadId: 'thr_1' },
      },
    },
    ctx,
  );
  assert.equal(quickRes.status, 200);
  const quickPayload = JSON.parse(quickRes.body) as { ok: boolean; plan: { id: string; title: string } };
  assert.equal(quickPayload.ok, true);
  assert.equal(quickPayload.plan.title, '把旧 Backlog 导入桥补齐单测');

  // Import legacy JSON via dialog action
  const importRes = await activation.webhook!.handle(
    {
      contributionId: 'plans.api',
      request: {
        method: 'POST',
        body: {
          action: 'importLegacy',
          json: JSON.stringify([
            { id: 'bl_legacy_1', projectId: 'proj_old', title: '历史项目需求', status: 'open' },
          ]),
        },
      },
    },
    ctx,
  );
  assert.equal(importRes.status, 200);
  const importPayload = JSON.parse(importRes.body) as { imported: number; withLegacyProjectId: number };
  assert.equal(importPayload.imported, 1);
  assert.equal(importPayload.withLegacyProjectId, 1);

  // Read board view
  const boardRes = await activation.webhook!.handle(
    {
      contributionId: 'plans.api',
      request: { method: 'GET', query: { view: 'board', tab: 'open', q: 'proj_old' } },
    },
    ctx,
  );
  assert.equal(boardRes.status, 200);
  const board = JSON.parse(boardRes.body) as {
    counts: { open: number; legacyImported: number };
    items: Array<{ id: string; title: string; isLegacy: boolean; canStart: boolean }>;
  };
  assert.equal(board.counts.open, 2);
  assert.equal(board.counts.legacyImported, 1);
  assert.equal(board.items.length, 1);
  assert.equal(board.items[0]!.isLegacy, true);
  assert.equal(board.items[0]!.canStart, true);

  // Read beside view scoped to thr_1
  const besideRes = await activation.webhook!.handle(
    {
      contributionId: 'plans.api',
      request: { method: 'GET', query: { view: 'beside', threadId: 'thr_1' } },
    },
    ctx,
  );
  const beside = JSON.parse(besideRes.body) as { hasThread: boolean; openCount: number; items: Array<{ id: string }> };
  assert.equal(beside.hasThread, true);
  assert.equal(beside.openCount, 1);
  assert.equal(beside.items[0]!.id, quickPayload.plan.id);

  // Start & Done through webhook
  const startRes = await activation.webhook!.handle(
    {
      contributionId: 'plans.api',
      request: { method: 'POST', body: { action: 'start', id: quickPayload.plan.id } },
    },
    ctx,
  );
  assert.equal(startRes.status, 200);

  const doneRes = await activation.webhook!.handle(
    {
      contributionId: 'plans.api',
      request: { method: 'POST', body: { action: 'done', id: quickPayload.plan.id } },
    },
    ctx,
  );
  assert.equal(doneRes.status, 200);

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
      const dlg = def as { ok?: string; okAct?: string };
      if (dlg.okAct) assert.ok(dlg.ok, `dialog view ${viewId} missing ok submit label`);
    }
  }
});
