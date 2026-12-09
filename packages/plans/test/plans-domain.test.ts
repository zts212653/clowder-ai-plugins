import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModuleHost, StorageEntry, StorageHost, ThreadSummary } from '../src/host.js';
import { PlansError, type LegacyBacklogItem } from '../src/model.js';
import { PlansService } from '../src/service.js';

function createMemoryStorage(): StorageHost {
  const map = new Map<string, StorageEntry>();
  return {
    async get(key) {
      return map.get(key);
    },
    async compareAndSet(key, expectedRevision, value) {
      const current = map.get(key);
      const currentRev = current?.revision ?? null;
      if (currentRev !== expectedRevision) return { applied: false };
      const nextRev = (current?.revision ?? 0) + 1;
      map.set(key, { revision: nextRev, value: structuredClone(value) });
      return { applied: true, revision: nextRev };
    },
  };
}

function createHarness(initialNow = Date.parse('2026-12-08T08:00:00.000Z')) {
  let currentNow = initialNow;
  const sentMessages: Array<{ threadId: string; content: string; identityId?: string; mentionIds?: readonly string[] }> = [];
  const createdThreads: ThreadSummary[] = [];
  const threads = new Map<string, ThreadSummary>([
    ['thr_home', { id: 'thr_home', title: 'S0-3 专题', projectPath: '/repo/clowder-ai' }],
    ['thr_work', { id: 'thr_work', title: '执行线程', projectPath: '/repo/clowder-ai' }],
  ]);
  const configValues = new Map<string, unknown>([
    ['stallMinutes', 30],
    ['autoStart', true],
    ['autoStartPerMember', 1],
  ]);

  const host: ModuleHost = {
    pluginInstanceId: 'inst_plans_1',
    dataPath: '/tmp/plans-test',
    config: {
      async get(key) {
        return configValues.get(key);
      },
    },
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return threads.get(id) ?? null;
      },
      async list(opts) {
        const list = [...threads.values()];
        if (opts?.threadIds) {
          const set = new Set(opts.threadIds);
          return list.filter((t) => set.has(t.id));
        }
        return list;
      },
      async create(input) {
        const id = `thr_new_${createdThreads.length + 1}`;
        const summary: ThreadSummary = {
          id,
          title: input.title ?? id,
          projectPath: input.projectRef ?? null,
        };
        threads.set(id, summary);
        createdThreads.push(summary);
        return summary;
      },
      async addParticipants() {
        return { ok: true };
      },
      async readMessages() {
        return [];
      },
    },
    messaging: {
      async send(input) {
        sentMessages.push(input);
        return { messageId: `msg_${sentMessages.length}` };
      },
    },
    members: {
      async list() {
        return [
          { id: 'cat_codex', name: 'Codex', handle: 'codex', available: true },
          { id: 'cat_offline', name: 'OfflineCat', handle: 'offline', available: false },
        ];
      },
      async get(id) {
        if (id === 'cat_codex') return { id: 'cat_codex', name: 'Codex', handle: 'codex', available: true };
        if (id === 'cat_offline') return { id: 'cat_offline', name: 'OfflineCat', handle: 'offline', available: false };
        return null;
      },
    },
    log() {},
  };

  const service = new PlansService(host, () => currentNow);
  return {
    service,
    host,
    sentMessages,
    createdThreads,
    advanceMinutes(min: number) {
      currentNow += min * 60_000;
    },
    setNow(iso: string) {
      currentNow = Date.parse(iso);
    },
  };
}

test('plan lifecycle, prerequisite cycle detection, and role-guarded acceptance checks', async () => {
  const { service } = createHarness();
  const owner = { ownerId: 'owner_1', actorId: 'owner_1', isOwner: true, threadId: 'thr_home', messageId: 'msg_src' };
  const dev = { ownerId: 'owner_1', actorId: 'cat_codex', isOwner: false, threadId: 'thr_work' };
  const reviewer = { ownerId: 'owner_1', actorId: 'cat_claude', isOwner: false, threadId: 'thr_work' };

  const p1 = await service.note(owner, { title: '前置任务 A' });
  const p2 = await service.note(owner, { title: '依赖任务 B', prerequisites: [p1.id] });

  // Cycle A -> B -> A must be rejected
  await assert.rejects(
    () => service.set(owner, { id: p1.id, prerequisites: [p2.id] }),
    (err: unknown) => err instanceof PlansError && err.status === 400 && /循环/.test(err.message),
  );

  // Acceptance checks enforce self / member / owner role separation
  const withChecks = await service.set(owner, {
    id: p1.id,
    state: 'doing',
    member: 'cat_codex',
    acceptance: [
      { entry: 'CLI', action: 'run pnpm test', result: 'all green', by: 'self' },
      { entry: 'PR', action: 'peer review', result: 'approved', by: 'member' },
      { entry: 'UI', action: 'owner dogfood', result: 'confirmed', by: 'owner' },
    ],
  });
  const [selfAcc, memberAcc, ownerAcc] = withChecks.acceptance!;

  // Cannot mark done while acceptance checks remain pending
  await assert.rejects(
    () => service.set(dev, { id: p1.id, state: 'done' }),
    (err: unknown) => err instanceof PlansError && err.status === 400,
  );

  // Self check by assignee succeeds
  await service.set(dev, { id: p1.id, check: { id: selfAcc!.id, state: 'passed', note: 'unit tests green' } });

  // Member check cannot be self-approved by assignee
  await assert.rejects(
    () => service.set(dev, { id: p1.id, check: { id: memberAcc!.id, state: 'passed' } }),
    (err: unknown) => err instanceof PlansError && err.status === 403,
  );
  // Another member can pass member check
  await service.set(reviewer, { id: p1.id, check: { id: memberAcc!.id, state: 'passed', note: 'LGTM' } });

  // Non-owner cannot pass owner check
  await assert.rejects(
    () => service.set(reviewer, { id: p1.id, check: { id: ownerAcc!.id, state: 'passed' } }),
    (err: unknown) => err instanceof PlansError && err.status === 403,
  );
  // Owner passes owner check
  await service.set(owner, { id: p1.id, check: { id: ownerAcc!.id, state: 'passed', note: 'verified in UI' } });

  // Non-owner cannot clear or alter an already owner-passed check
  await assert.rejects(
    () => service.set(dev, { id: p1.id, acceptance: null }),
    (err: unknown) => err instanceof PlansError && err.status === 403,
  );

  // Now p1 can be marked done
  const closed = await service.set(owner, { id: p1.id, state: 'done', where: 'msg_receipt' });
  assert.equal(closed.state, 'done');

  // Dropped requires why
  await assert.rejects(
    () => service.set(owner, { id: p2.id, state: 'dropped' }),
    (err: unknown) => err instanceof PlansError && err.status === 400,
  );
});

test('tick handles resumeAt auto-resume, prerequisite-unlocked auto-start with concurrency limit, and stall reminders', async () => {
  const { service, sentMessages, createdThreads, advanceMinutes } = createHarness(
    Date.parse('2026-12-08T08:00:00.000Z'),
  );
  const owner = { ownerId: 'owner_1', actorId: 'owner_1', isOwner: true, threadId: 'thr_home' };

  const prereq = await service.note(owner, { title: '前置底座' });
  const queued1 = await service.note(owner, {
    title: '自动开工任务 1',
    prerequisites: [prereq.id],
    suspended: true,
    resumeAt: '2026-12-08T08:10:00.000Z',
    dispatch: { mode: 'new', projectPath: '/repo/clowder-ai', member: 'cat_codex' },
  });
  const queued2 = await service.note(owner, {
    title: '自动开工任务 2（受并发上限排队）',
    prerequisites: [prereq.id],
    dispatch: { mode: 'existing', threadId: 'thr_work', member: 'cat_codex' },
  });

  // Before resumeAt and before prereq done -> nothing happens
  let tick = await service.tick();
  assert.deepEqual(tick.resumed, []);
  assert.deepEqual(tick.autoStarted, []);

  // Complete prereq and advance 15 minutes -> queued1 resumes AND auto-starts in new thread; queued2 waits due to autoStartPerMember=1
  await service.set(owner, { id: prereq.id, state: 'done' });
  advanceMinutes(15);
  tick = await service.tick();
  assert.deepEqual(tick.resumed, [queued1.id]);
  assert.deepEqual(tick.autoStarted, [queued1.id]);
  assert.equal(createdThreads.length, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal((await service.get('owner_1', queued2.id)).state, 'later');

  // Advance 35 minutes -> queued1 stalls and triggers one reminder
  advanceMinutes(35);
  tick = await service.tick();
  assert.deepEqual(tick.reminded, [queued1.id]);
  assert.equal(sentMessages.length, 2);

  // Immediately ticking again must not spam reminders
  tick = await service.tick();
  assert.deepEqual(tick.reminded, []);
});

test('legacy Mission Hub Backlog import preserves historical projectId items and is strictly idempotent', async () => {
  const { service } = createHarness();
  const owner = { ownerId: 'owner_1', actorId: 'owner_1', isOwner: true };

  const legacyItems: LegacyBacklogItem[] = [
    {
      id: 'bl_001',
      projectId: 'proj_legacy_alpha',
      title: '历史项目任务：旧 projectId 条目',
      summary: '在 #2285 之后原本被过滤不可见',
      priority: 'p1',
      tags: ['feature:f076', 'legacy'],
      status: 'open',
      createdAt: 1733600000000,
      updatedAt: 1733600000000,
    },
    {
      id: 'bl_002',
      title: '已派发旧条目',
      status: 'dispatched',
      claimedBy: 'cat_codex',
      dispatchedThreadId: 'thr_work',
    },
    {
      id: 'bl_003',
      projectId: 'proj_legacy_beta',
      title: '已完成历史条目',
      status: 'done',
    },
  ];

  const first = await service.importLegacyBacklog(owner, legacyItems);
  assert.equal(first.imported, 3);
  assert.equal(first.skippedDuplicates, 0);
  assert.equal(first.withLegacyProjectId, 2);

  // Re-running import must skip all 3 duplicates
  const second = await service.importLegacyBacklog(owner, legacyItems);
  assert.equal(second.imported, 0);
  assert.equal(second.skippedDuplicates, 3);

  const status = await service.legacyImportStatus('owner_1');
  assert.equal(status.importedCount, 3);
  assert.equal(status.withLegacyProjectIdCount, 2);
  assert.equal(status.openImportedCount, 2);

  const all = await service.list('owner_1', { closed: true });
  const legacyProjPlan = all.find((p) => p.legacy?.legacyItemId === 'bl_001');
  assert.ok(legacyProjPlan);
  assert.equal(legacyProjPlan.state, 'later');
  assert.equal(legacyProjPlan.legacy?.projectId, 'proj_legacy_alpha');
  assert.match(legacyProjPlan.description ?? '', /legacyProjectId:proj_legacy_alpha/);

  const dispatchedPlan = all.find((p) => p.legacy?.legacyItemId === 'bl_002');
  assert.equal(dispatchedPlan?.state, 'doing');
  assert.equal(dispatchedPlan?.atThreadId, 'thr_work');
  assert.equal(dispatchedPlan?.assignee, 'cat_codex');
});

test('autoStartQuotaPercent defaults to 100 (no quota hold), respects lower thresholds, surfaces hold reasons, and silences archived threads', async () => {
  const { buildBoardViewModel } = await import('../src/view-model.js');
  const now = Date.parse('2026-12-08T10:00:00.000Z');
  let currentNow = now;
  const threads = new Map<string, ThreadSummary>([
    ['thr_active', { id: 'thr_active', title: '活跃线程', projectPath: '/repo', archived: false }],
    ['thr_archived', { id: 'thr_archived', title: '已归档线程', projectPath: '/repo', archived: true }],
  ]);
  const configValues = new Map<string, unknown>([
    ['stallMinutes', 30],
    ['autoStart', true],
    ['autoStartPerMember', 1],
    // omit autoStartQuotaPercent to verify default 100
  ]);
  const sent: Array<{ threadId: string; content: string }> = [];
  const host: ModuleHost = {
    pluginInstanceId: 'inst_hold_test',
    dataPath: '/tmp/plans-hold-test',
    config: { async get(k) { return configValues.get(k); } },
    storage: createMemoryStorage(),
    threads: {
      async get(id) { return threads.get(id) ?? null; },
      async list(opts) {
        const list = [...threads.values()];
        return opts?.threadIds ? list.filter((t) => opts.threadIds!.includes(t.id)) : list;
      },
    },
    messaging: {
      async send(input) {
        sent.push({ threadId: input.threadId, content: input.content });
        return { messageId: `msg_${sent.length}` };
      },
    },
    members: {
      async list() {
        return [{ id: 'cat_busy', displayName: 'BusyCat', handle: 'busy', available: true, quotaPercent: 95 }];
      },
      async get(id) {
        return id === 'cat_busy'
          ? { id: 'cat_busy', displayName: 'BusyCat', handle: 'busy', available: true, quotaPercent: 95 }
          : null;
      },
    },
    log() {},
  };

  const service = new PlansService(host, () => currentNow);
  const owner = { ownerId: 'owner_q', actorId: 'owner_q', isOwner: true, threadId: 'thr_active' };

  // Archived doing plan must NOT consume concurrency slot and must NOT trigger stall reminders
  const archivedDoing = await service.note(owner, {
    title: '归档中任务',
    state: 'doing',
    threadId: 'thr_archived',
    assignee: 'cat_busy',
  });
  // Archived suspended plan with expired resumeAt must stay suspended
  const archivedHeld = await service.note(owner, {
    title: '归档中暂挂任务',
    threadId: 'thr_archived',
    suspended: true,
    resumeAt: '2026-12-08T09:50:00.000Z',
  });

  // Ready plan for 95%-quota member: default autoStartQuotaPercent=100 must NOT block it
  const readyPlan = await service.note(owner, {
    title: '默认 100% 不因额度拦截的任务',
    when: '2026-12-08T09:55:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_active', member: 'cat_busy' },
  });
  // Second ready plan hits autoStartPerMember=1 once first starts
  const queuedByConcurrency = await service.note(owner, {
    title: '受并行上限排队任务',
    when: '2026-12-08T09:55:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_active', member: 'cat_busy' },
  });

  // Advance 40 min so archivedDoing would stall if not silenced
  currentNow += 40 * 60_000;
  const tick = await service.tick();
  assert.deepEqual(tick.resumed, []);
  assert.deepEqual(tick.autoStarted, [readyPlan.id]);
  assert.equal(tick.reminded.includes(archivedDoing.id), false);
  assert.equal((await service.get('owner_q', archivedHeld.id)).suspended, true);

  // Board ViewModel must surface concurrency hold reason on queuedByConcurrency
  const allPlans = await service.list('owner_q', { closed: true });
  const membersMap = new Map((await host.members!.list()).map((m) => [m.id, m]));
  const board1 = buildBoardViewModel({
    allPlans,
    tab: 'open',
    query: '',
    threads,
    members: membersMap,
    config: await service.readConfig(),
    now: currentNow,
  });
  const queuedRow = board1.items.find((r) => r.id === queuedByConcurrency.id);
  assert.match(queuedRow?.autoStartHoldReason ?? '', /并行上限（1\/1）/);
  assert.match(queuedRow?.sub ?? '', /并行上限（1\/1）/);

  // Lower threshold to 90% and close readyPlan -> queuedByConcurrency is now held by quota threshold and surfaced in ViewModel
  configValues.set('autoStartQuotaPercent', 90);
  await service.set(owner, { id: readyPlan.id, state: 'done' });
  const tick2 = await service.tick();
  assert.deepEqual(tick2.autoStarted, []);
  const board2 = buildBoardViewModel({
    allPlans: await service.list('owner_q', { closed: true }),
    tab: 'open',
    query: '',
    threads,
    members: membersMap,
    config: await service.readConfig(),
    now: currentNow,
  });
  const quotaHeldRow = board2.items.find((r) => r.id === queuedByConcurrency.id);
  assert.match(quotaHeldRow?.autoStartHoldReason ?? '', /95% ≥ 90%/);
});
