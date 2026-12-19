import assert from 'node:assert/strict';
import test from 'node:test';
import {
  memberRecordId,
  type MemberSummary,
  type MessagingSendInput,
  type ModuleHost,
  type StorageEntry,
  type StorageHost,
  type ThreadSummary,
} from '../src/host.js';
import { PlansError, type LegacyBacklogItem } from '../src/model.js';
import { PlansService } from '../src/service.js';
import { buildBoardViewModel } from '../src/view-model.js';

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
  const sentMessages: MessagingSendInput[] = [];
  const createdThreads: ThreadSummary[] = [];
  const createdInputs: Array<{ title: string; projectRef?: string; participants?: readonly string[] }> = [];
  const addedParticipants: Array<{ threadId: string; catIds: readonly string[] }> = [];
  const threads = new Map<string, ThreadSummary>([
    ['thr_home', { id: 'thr_home', title: 'S0-3 专题', projectRef: '/repo/clowder-ai' }],
    ['thr_work', { id: 'thr_work', title: '执行线程', projectRef: '/repo/clowder-ai' }],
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
        createdInputs.push(input);
        const id = `thr_new_${createdThreads.length + 1}`;
        const summary: ThreadSummary = {
          id,
          title: input.title,
          projectRef: input.projectRef ?? null,
        };
        threads.set(id, summary);
        createdThreads.push(summary);
        return summary;
      },
      async addParticipants(input) {
        addedParticipants.push(input);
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
          { catId: 'cat_codex', displayName: 'Codex', handle: 'codex', available: true },
          { catId: 'cat_offline', displayName: 'OfflineCat', handle: 'offline', available: false },
        ];
      },
      async get(catId) {
        if (catId === 'cat_codex') return { catId: 'cat_codex', displayName: 'Codex', handle: 'codex', available: true };
        if (catId === 'cat_offline') return { catId: 'cat_offline', displayName: 'OfflineCat', handle: 'offline', available: false };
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
    createdInputs,
    addedParticipants,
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

test('tick handles combined prerequisites + when auto-start with concurrency limit and 4-tier escalation patrol', async () => {
  const { service, sentMessages, createdThreads, advanceMinutes } = createHarness(
    Date.parse('2026-12-08T08:00:00.000Z'),
  );
  const owner = { ownerId: 'owner_1', actorId: 'owner_1', isOwner: true, threadId: 'thr_home' };

  const prereq = await service.note(owner, { title: '前置底座' });
  const queued1 = await service.note(owner, {
    title: '自动开工任务 1',
    prerequisites: [prereq.id],
    when: '2026-12-08T08:10:00.000Z',
    dispatch: { mode: 'new', projectPath: '/repo/clowder-ai', member: 'cat_codex' },
  });
  const queued2 = await service.note(owner, {
    title: '自动开工任务 2（受并发上限排队）',
    prerequisites: [prereq.id],
    dispatch: { mode: 'existing', threadId: 'thr_work', member: 'cat_codex' },
  });

  // Before when and before prereq done -> nothing happens
  let tick = await service.tick();
  assert.deepEqual(tick.autoStarted, []);

  // Complete prereq and advance 15 minutes -> queued1 auto-starts in new thread; queued2 waits due to autoStartPerMember=1
  await service.set(owner, { id: prereq.id, state: 'done' });
  advanceMinutes(15);
  tick = await service.tick();
  assert.deepEqual(tick.autoStarted, [queued1.id]);
  assert.equal(createdThreads.length, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal((await service.get('owner_1', queued2.id)).state, 'later');

  // Advance 35 minutes -> queued1 stalls and triggers tier-1 escalation to handler (cat_codex)
  advanceMinutes(35);
  tick = await service.tick();
  assert.deepEqual(tick.reminded, [queued1.id]);
  assert.equal(tick.escalated[0]?.level, 1);
  assert.equal(tick.escalated[0]?.target, 'cat_codex');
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
    ['thr_active', { id: 'thr_active', title: '活跃线程', projectRef: '/repo', archived: false }],
    ['thr_archived', { id: 'thr_archived', title: '已归档线程', projectRef: '/repo', archived: true }],
  ]);
  const configValues = new Map<string, unknown>([
    ['stallMinutes', 30],
    ['autoStart', true],
    ['autoStartPerMember', 1],
    // omit autoStartQuotaPercent to verify default 100
  ]);
  const sent: MessagingSendInput[] = [];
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
        sent.push(input);
        return { messageId: `msg_${sent.length}` };
      },
    },
    members: {
      async list() {
        return [{ catId: 'cat_busy', displayName: 'BusyCat', handle: 'busy', available: true, quotaPercent: 95 }];
      },
      async get(catId) {
        return catId === 'cat_busy'
          ? { catId: 'cat_busy', displayName: 'BusyCat', handle: 'busy', available: true, quotaPercent: 95 }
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
  // Archived scheduled plan with elapsed when must stay silent
  const archivedScheduled = await service.note(owner, {
    title: '归档中定时规划',
    threadId: 'thr_archived',
    when: '2026-12-08T09:50:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_archived', member: 'cat_busy' },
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
  assert.deepEqual(tick.autoStarted, [readyPlan.id]);
  assert.equal(tick.reminded.includes(archivedDoing.id), false);
  assert.equal((await service.get('owner_q', archivedScheduled.id)).state, 'later');

  // Board ViewModel must surface concurrency hold reason on queuedByConcurrency
  const allPlans = await service.list('owner_q', { closed: true });
  const membersMap = new Map(
    (await host.members!.list()).flatMap((m) => {
      const k = memberRecordId(m);
      return k ? [[k, m] as const] : [];
    }),
  );
  const board1 = buildBoardViewModel({
    allPlans,
    tab: 'later',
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
    tab: 'later',
    query: '',
    threads,
    members: membersMap,
    config: await service.readConfig(),
    now: currentNow,
  });
  const quotaHeldRow = board2.items.find((r) => r.id === queuedByConcurrency.id);
  assert.match(quotaHeldRow?.autoStartHoldReason ?? '', /95% ≥ 90%/);
});

test('Host SDK contract: draft messaging, participant fields, projectRef, catId availability, timestamp stall check, effective assignee, and atomic start reservation', async () => {
  const baseNow = Date.parse('2026-12-08T12:00:00.000Z');
  let currentNow = baseNow;
  const sentMessages: MessagingSendInput[] = [];
  const createCalls: Array<{ title: string; projectRef?: string; participants?: readonly string[] }> = [];
  const addParticipantCalls: Array<{ threadId: string; catIds: readonly string[] }> = [];
  let failNextSend = false;
  let recentMessages: Array<{ id: string; timestamp: number }> = [];

  const threads = new Map<string, ThreadSummary>([
    ['thr_proj', { id: 'thr_proj', title: '子项目讨论', projectRef: '/repos/custom-app' }],
    ['thr_existing', { id: 'thr_existing', title: '已有执行对话', projectRef: '/repos/custom-app' }],
  ]);
  const host: ModuleHost = {
    pluginInstanceId: 'inst_sdk_contract',
    dataPath: '/tmp/plans-sdk-contract',
    config: {
      async get(key) {
        if (key === 'autoStart') return true;
        if (key === 'autoStartPerMember') return 1;
        if (key === 'stallMinutes') return 30;
        return undefined;
      },
    },
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return threads.get(id) ?? null;
      },
      async list(opts) {
        const all = [...threads.values()];
        return opts?.threadIds ? all.filter((t) => opts.threadIds!.includes(t.id)) : all;
      },
      async create(input) {
        // Yield microtask to verify concurrent start() calls cannot race into create()
        await new Promise((r) => setTimeout(r, 15));
        createCalls.push(input);
        const created: ThreadSummary = {
          id: `thr_created_${createCalls.length}`,
          title: input.title,
          projectRef: input.projectRef ?? null,
        };
        threads.set(created.id, created);
        return created;
      },
      async addParticipants(input) {
        addParticipantCalls.push(input);
        return threads.get(input.threadId) ?? { id: input.threadId, title: input.threadId };
      },
      async readMessages() {
        return recentMessages;
      },
    },
    messaging: {
      async send(input) {
        if (failNextSend) {
          failNextSend = false;
          throw new Error('simulated host send rejection');
        }
        sentMessages.push(input);
        return { messageId: `msg_sent_${sentMessages.length}` };
      },
    },
    members: {
      async list() {
        return [
          { catId: 'cat_alpha', displayName: 'Alpha', available: true },
          { catId: 'cat_down', displayName: 'DownCat', available: false },
        ];
      },
      async get(catId) {
        if (catId === 'cat_alpha') return { catId: 'cat_alpha', displayName: 'Alpha', available: true };
        if (catId === 'cat_down') return { catId: 'cat_down', displayName: 'DownCat', available: false };
        return null;
      },
    },
    log() {},
  };

  const service = new PlansService(host, () => currentNow);
  const owner = { ownerId: 'owner_sdk', actorId: 'owner_sdk', isOwner: true, threadId: 'thr_proj' };

  // 1. Preserves source project from Host `projectRef`
  const racePlan = await service.note(owner, {
    title: '并发防重与项目继承验证',
    dispatch: { mode: 'new', member: 'cat_alpha' },
  });
  assert.equal(racePlan.projectPath, '/repos/custom-app');
  const byProject = await service.list('owner_sdk', { projectPath: '/repos/custom-app' });
  assert.equal(byProject.some((p) => p.id === racePlan.id), true);

  // 2. Concurrent start() reserves atomically before creating threads or sending handoffs
  const [r1, r2] = await Promise.allSettled([
    service.start(owner, { id: racePlan.id }),
    service.start(owner, { id: racePlan.id }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(createCalls.length, 1);
  assert.deepEqual(createCalls[0]?.participants, ['cat_alpha']);
  assert.equal(createCalls[0]?.projectRef, '/repos/custom-app');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]?.identity, 'plans-coordinator');
  assert.deepEqual(sentMessages[0]?.wake, { catId: 'cat_alpha', exact: true });
  assert.ok(sentMessages[0]?.idempotencyKey.startsWith(`plans:start:${racePlan.id}:`));
  assert.equal(sentMessages[0]?.payload.provenance.epistemicStatus, 'observation');
  assert.equal(sentMessages[0]?.payload.elements[0]?.kind, 'text');
  assert.match(sentMessages[0]?.payload.elements[0]?.payload.text ?? '', /并发防重与项目继承验证/);

  // 3. Failed messaging.send rolls plan back to `later` instead of falsely reporting `doing`
  const failSendPlan = await service.note(owner, {
    title: '发送失败回滚验证',
    dispatch: { mode: 'existing', threadId: 'thr_existing', member: 'cat_alpha' },
  });
  failNextSend = true;
  await assert.rejects(
    () => service.start(owner, { id: failSendPlan.id }),
    (err: unknown) => err instanceof PlansError && err.status === 502,
  );
  assert.equal((await service.get('owner_sdk', failSendPlan.id)).state, 'later');
  // Existing-thread start uses `catIds` on addParticipants
  assert.deepEqual(addParticipantCalls[0], { threadId: 'thr_existing', catIds: ['cat_alpha'] });

  // 4. Recent thread message using Host `timestamp` suppresses stall reminder even after 40m
  currentNow += 40 * 60_000;
  recentMessages = [{ id: 'msg_recent', timestamp: currentNow - 1_000 }];
  const tickFresh = await service.tick();
  assert.deepEqual(tickFresh.reminded, []);

  // Without recent messages, stall reminder fires with Host draft contract
  recentMessages = [];
  const tickStale = await service.tick();
  assert.deepEqual(tickStale.reminded, [racePlan.id]);
  const remindMsg = sentMessages.at(-1)!;
  assert.equal(remindMsg.identity, 'plans-coordinator');
  assert.deepEqual(remindMsg.wake, { catId: 'cat_alpha', exact: true });
  assert.ok(remindMsg.idempotencyKey.startsWith(`plans:patrol:${racePlan.id}:`));
  assert.equal(remindMsg.payload.elements[0]?.kind, 'text');

  // 5. Close racePlan so cat_alpha has 0 active plans, then test:
  //    (a) unavailable member keyed by `catId` blocks auto-start
  //    (b) effective assignee from `plan.assignee` (with dispatch.member omitted) enforces autoStartPerMember=1
  await service.set(owner, { id: racePlan.id, state: 'done' });
  const unavailablePlan = await service.note(owner, {
    title: '不可用成员拦截',
    when: '2026-12-08T12:00:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_existing', member: 'cat_down' },
  });
  const eff1 = await service.note(owner, {
    title: '默认指派并发 1',
    assignee: 'cat_alpha',
    when: '2026-12-08T12:00:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_existing' },
  });
  const eff2 = await service.note(owner, {
    title: '默认指派并发 2',
    assignee: 'cat_alpha',
    when: '2026-12-08T12:00:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_existing' },
  });
  const tickEff = await service.tick();
  assert.deepEqual(tickEff.autoStarted, [eff1.id]);
  assert.equal((await service.get('owner_sdk', unavailablePlan.id)).state, 'later');
  assert.equal((await service.get('owner_sdk', eff2.id)).state, 'later');
});

test('review round 2: duplicate acceptance IDs, reservation-id rollback with concurrent edits, member alias eligibility, and thread requirement on start', async () => {
  let currentNow = Date.parse('2026-12-10T08:00:00.000Z');
  let sendGate: (() => void) | undefined;
  let rejectNextSend = false;
  const createdThreads: Array<{ title: string; projectRef?: string; participants?: readonly string[] }> = [];
  const sentMessages: MessagingSendInput[] = [];
  const threads = new Map<string, ThreadSummary>([
    ['thr_main', { id: 'thr_main', title: '主线', projectRef: '/repo/app' }],
  ]);

  const host: ModuleHost = {
    pluginInstanceId: 'inst_r2_test',
    dataPath: '/tmp/plans-r2-test',
    config: {
      async get(key) {
        if (key === 'autoStart') return true;
        if (key === 'autoStartPerMember') return 1;
        if (key === 'stallMinutes') return 30;
        return undefined;
      },
    },
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return threads.get(id) ?? null;
      },
      async list(opts) {
        const all = [...threads.values()];
        return opts?.threadIds ? all.filter((t) => opts.threadIds!.includes(t.id)) : all;
      },
      async create(input) {
        createdThreads.push(input);
        const created: ThreadSummary = {
          id: `thr_auto_${createdThreads.length}`,
          title: input.title,
          projectRef: input.projectRef ?? null,
        };
        threads.set(created.id, created);
        return created;
      },
      async addParticipants() {
        return { ok: true };
      },
    },
    messaging: {
      async send(input) {
        if (sendGate) {
          const wait = new Promise<void>((resolve) => {
            const release = sendGate!;
            sendGate = () => {
              release();
              resolve();
            };
          });
          await wait;
        }
        if (rejectNextSend) {
          rejectNextSend = false;
          throw new Error('delayed dispatch rejected');
        }
        sentMessages.push(input);
        return { messageId: `msg_r2_${sentMessages.length}` };
      },
    },
    members: {
      async list() {
        return [
          { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', handle: 'alpha_h', available: true },
          { catId: 'cat_down', displayName: 'DownCat', nickname: 'downcat', available: false },
        ];
      },
      async get(catId) {
        if (catId === 'cat_alpha') {
          return { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', handle: 'alpha_h', available: true };
        }
        if (catId === 'cat_down') {
          return { catId: 'cat_down', displayName: 'DownCat', nickname: 'downcat', available: false };
        }
        return null;
      },
    },
    log() {},
  };

  const service = new PlansService(host, () => currentNow);
  const owner = { ownerId: 'owner_r2', actorId: 'owner_r2', isOwner: true };
  const memberActor = { ownerId: 'owner_r2', actorId: 'cat_alpha', isOwner: false };

  // 1. Duplicate acceptance IDs must be rejected before owner protection / checkAcceptance
  const accPlan = await service.note(
    { ...owner, threadId: 'thr_main' },
    {
      title: '验收保护防重',
      acceptance: [{ entry: 'UI', action: 'owner verify', result: 'approved', by: 'owner' }],
    },
  );
  const ownerItem = accPlan.acceptance![0]!;
  await service.set(owner, { id: accPlan.id, check: { id: ownerItem.id, state: 'passed', note: 'ok' } });
  await assert.rejects(
    () =>
      service.set(memberActor, {
        id: accPlan.id,
        acceptance: [
          { id: ownerItem.id, entry: 'UI', action: 'tampered', result: 'tampered', by: 'self' },
          { id: ownerItem.id, entry: 'UI', action: 'owner verify', result: 'approved', by: 'owner' },
        ],
        check: { id: ownerItem.id, state: 'passed' },
      }),
    (err: unknown) => err instanceof PlansError && err.status === 400 && /重复/.test(err.message),
  );
  const afterAttempt = await service.get('owner_r2', accPlan.id);
  assert.equal(afterAttempt.acceptance?.[0]?.action, 'owner verify');
  assert.equal(afterAttempt.acceptance?.[0]?.state, 'passed');

  // 2. Concurrent edit (both later-ms and same-ms) while dispatch is pending + rejected:
  //    must still roll back to `later` AND preserve concurrent metadata edits
  const rollbackPlan = await service.note(
    { ...owner, threadId: 'thr_main' },
    { title: '原标题', dispatch: { mode: 'existing', threadId: 'thr_main', member: 'cat_alpha' } },
  );
  rejectNextSend = true;
  sendGate = () => {};
  const startPromise = service.start(owner, { id: rollbackPlan.id });
  // Wait for reservation to land in storage
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await service.get('owner_r2', rollbackPlan.id)).state, 'doing');
  // Perform a concurrent edit at a later timestamp
  currentNow += 5_000;
  await service.set(owner, { id: rollbackPlan.id, title: '并发改后的标题', description: '不能丢' });
  // Release delayed send so it rejects
  const release1 = sendGate!;
  sendGate = undefined;
  release1();
  await assert.rejects(() => startPromise, (err: unknown) => err instanceof PlansError && err.status === 502);
  const rolled1 = await service.get('owner_r2', rollbackPlan.id);
  assert.equal(rolled1.state, 'later');
  assert.equal(rolled1.title, '并发改后的标题');
  assert.equal(rolled1.description, '不能丢');
  assert.equal(rolled1.pendingStartClaimId, undefined);

  // Same-millisecond concurrent edit must ALSO be preserved on rollback
  rejectNextSend = true;
  sendGate = () => {};
  const startPromise2 = service.start(owner, { id: rollbackPlan.id });
  await new Promise((r) => setTimeout(r, 10));
  await service.set(owner, { id: rollbackPlan.id, title: '同毫秒并发标题' });
  const release2 = sendGate!;
  sendGate = undefined;
  release2();
  await assert.rejects(() => startPromise2, (err: unknown) => err instanceof PlansError && err.status === 502);
  const rolled2 = await service.get('owner_r2', rollbackPlan.id);
  assert.equal(rolled2.state, 'later');
  assert.equal(rolled2.title, '同毫秒并发标题');

  // 3. Member nickname/handle alias resolution in auto-start eligibility & concurrency accounting
  const aliasUnavailable = await service.note(
    { ...owner, threadId: 'thr_main' },
    {
      title: '别名不可用拦截',
      when: '2026-12-10T07:00:00.000Z',
      dispatch: { mode: 'existing', threadId: 'thr_main', member: 'downcat' },
    },
  );
  const alias1 = await service.note(
    { ...owner, threadId: 'thr_main' },
    {
      title: '别名并发 1',
      when: '2026-12-10T07:00:00.000Z',
      dispatch: { mode: 'existing', threadId: 'thr_main', member: 'alpha' },
    },
  );
  const alias2 = await service.note(
    { ...owner, threadId: 'thr_main' },
    {
      title: '别名并发 2',
      when: '2026-12-10T07:00:00.000Z',
      dispatch: { mode: 'existing', threadId: 'thr_main', member: 'alpha_h' },
    },
  );
  const tickAlias = await service.tick();
  assert.deepEqual(tickAlias.autoStarted, [alias1.id]);
  assert.equal((await service.get('owner_r2', aliasUnavailable.id)).state, 'later');
  assert.equal((await service.get('owner_r2', alias2.id)).state, 'later');

  // 4. Imported open Backlog item without dispatchedThreadId started from Console (no actor.threadId):
  //    auto-creates an execution thread (without invalid legacy-project:* projectRef) and delivers handoff
  const imported = await service.importLegacyBacklog(owner, [
    { id: 'bl_console_start', projectId: 'proj_legacy', title: '无线程旧 Backlog', status: 'open' },
  ]);
  const importedId = imported.importedIds[0]!;
  const startedImported = await service.start(owner, { id: importedId });
  assert.ok(startedImported.threadId);
  assert.ok(startedImported.handoffMessageId);
  assert.equal(startedImported.plan.state, 'doing');
  assert.equal(createdThreads.length, 1);
  assert.equal(createdThreads[0]?.projectRef, undefined);

  // Without host.threads.create and no threadId, start() must fail closed (400) and stay `later`
  const noCreateHost: ModuleHost = {
    pluginInstanceId: 'inst_no_create',
    dataPath: '/tmp/plans-no-create',
    storage: createMemoryStorage(),
    threads: {
      async get() { return null; },
      async list() { return []; },
    },
    log() {},
  };
  const noCreateService = new PlansService(noCreateHost, () => currentNow);
  const orphanImport = await noCreateService.importLegacyBacklog(owner, [
    { id: 'bl_orphan', title: '无法建线程的旧条目', status: 'open' },
  ]);
  await assert.rejects(
    () => noCreateService.start(owner, { id: orphanImport.importedIds[0]! }),
    (err: unknown) => err instanceof PlansError && err.status === 400,
  );
  assert.equal((await noCreateService.get('owner_r2', orphanImport.importedIds[0]!)).state, 'later');
});

test('review round 3: canonical assignee member acceptance, preserve concurrent destination edits on start finalize, and silence Host-omitted archived threads', async () => {
  let currentNow = Date.parse('2026-12-10T10:00:00.000Z');
  let sendGate: (() => void) | undefined;
  let throwThreadList = false;
  const visibleThreads = new Map<string, ThreadSummary>([
    ['thr_main', { id: 'thr_main', title: '主线', projectRef: '/repo/main' }],
    ['thr_other', { id: 'thr_other', title: '切换目标', projectRef: '/repo/other' }],
  ]);

  const host: ModuleHost = {
    pluginInstanceId: 'inst_r3_test',
    dataPath: '/tmp/plans-r3-test',
    config: {
      async get(key) {
        if (key === 'autoStart') return true;
        if (key === 'autoStartPerMember') return 2;
        if (key === 'stallMinutes') return 30;
        return undefined;
      },
    },
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return visibleThreads.get(id) ?? null;
      },
      async list(opts) {
        if (throwThreadList) throw new Error('host threads temporarily unavailable');
        const all = [...visibleThreads.values()];
        return opts?.threadIds ? all.filter((t) => opts.threadIds!.includes(t.id)) : all;
      },
      async create(input) {
        const created: ThreadSummary = {
          id: 'thr_created_r3',
          title: input.title,
          projectRef: input.projectRef ?? null,
        };
        visibleThreads.set(created.id, created);
        return created;
      },
      async addParticipants() {
        return { ok: true };
      },
    },
    messaging: {
      async send() {
        if (sendGate) {
          const wait = new Promise<void>((resolve) => {
            const release = sendGate!;
            sendGate = () => {
              release();
              resolve();
            };
          });
          await wait;
        }
        return { messageId: 'msg_r3_handoff' };
      },
    },
    members: {
      async list() {
        return [
          { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', available: true },
          { catId: 'cat_beta', displayName: 'Beta', nickname: 'beta', available: true },
        ];
      },
      async get(catId) {
        if (catId === 'cat_alpha') return { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', available: true };
        if (catId === 'cat_beta') return { catId: 'cat_beta', displayName: 'Beta', nickname: 'beta', available: true };
        return null;
      },
    },
    log() {},
  };

  const service = new PlansService(host, () => currentNow);
  const owner = { ownerId: 'owner_r3', actorId: 'owner_r3', isOwner: true, threadId: 'thr_main' };
  const alphaActor = { ownerId: 'owner_r3', actorId: 'cat_alpha', isOwner: false, threadId: 'thr_main' };
  const betaActor = { ownerId: 'owner_r3', actorId: 'cat_beta', isOwner: false, threadId: 'thr_main' };

  // 1. Canonicalize nickname assignee in note()/set()/imported plans before enforcing `by: 'member'` peer review
  const aliasImported = await service.importLegacyBacklog(owner, [
    { id: 'bl_alias_acc', title: '别名指派验收', status: 'dispatched', claimedBy: 'alpha', dispatchedThreadId: 'thr_main' },
  ]);
  const aliasPlanId = aliasImported.importedIds[0]!;
  const withMemberCheck = await service.set(owner, {
    id: aliasPlanId,
    acceptance: [{ entry: 'PR', action: 'peer review', result: 'approved', by: 'member' }],
  });
  const memberAccId = withMemberCheck.acceptance![0]!.id;
  await assert.rejects(
    () => service.set(alphaActor, { id: aliasPlanId, check: { id: memberAccId, state: 'passed' } }),
    (err: unknown) => err instanceof PlansError && err.status === 403,
  );
  // Another member (cat_beta) can pass the peer review
  await service.set(betaActor, { id: aliasPlanId, check: { id: memberAccId, state: 'passed', note: 'LGTM' } });

  // Also verify note() canonicalizes nickname assignee immediately
  const notedAlias = await service.note(owner, { title: 'note 别名指派', assignee: 'alpha' });
  assert.equal(notedAlias.assignee, 'cat_alpha');

  // 2. Concurrent `plan_set({ at: 'thr_other' })` while start handoff is awaiting send() must be preserved on finalize
  const destPlan = await service.note(owner, {
    title: '并发改目标线程保留',
    dispatch: { mode: 'existing', threadId: 'thr_main', member: 'cat_alpha' },
  });
  sendGate = () => {};
  const startPromise = service.start(owner, { id: destPlan.id });
  await new Promise((r) => setTimeout(r, 10));
  await service.set(owner, { id: destPlan.id, at: 'thr_other' });
  const release = sendGate!;
  sendGate = undefined;
  release();
  const startedDest = await startPromise;
  assert.equal(startedDest.plan.atThreadId, 'thr_other');
  assert.equal(startedDest.plan.projectPath, '/repo/other');
  assert.equal(startedDest.threadId, 'thr_other');
  assert.equal(startedDest.plan.pendingStartClaimId, undefined);

  // 3. SDK-shaped Host omitting an archived/deleted thread from threads.list({ threadIds }) keeps tick() silent
  const omittedPlan = await service.note(
    { ...owner, threadId: 'thr_archived_omitted' },
    {
      title: '宿主已省略归档线程',
      when: '2026-12-10T09:50:00.000Z',
      dispatch: { mode: 'new', member: 'cat_alpha' },
    },
  );
  const tickOmitted = await service.tick();
  assert.equal(tickOmitted.autoStarted.includes(omittedPlan.id), false);
  assert.equal((await service.get('owner_r3', omittedPlan.id)).state, 'later');

  // When threads.list() throws (Host thread visibility unavailable), tick() fails safe and stays silent
  const liveScheduled = await service.note(owner, {
    title: '线程查询失败时静默',
    when: '2026-12-10T09:50:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_main', member: 'cat_beta' },
  });
  throwThreadList = true;
  const tickUnavailable = await service.tick();
  assert.equal(tickUnavailable.autoStarted.includes(liveScheduled.id), false);
  assert.equal((await service.get('owner_r3', liveScheduled.id)).state, 'later');
  throwThreadList = false;
  const tickRecovered = await service.tick();
  assert.equal(tickRecovered.autoStarted.includes(liveScheduled.id), true);
});

test('review round 4: re-select assignee across delayed member lookup, keep destination edits on new-thread rollback, and resolve existing thread project', async () => {
  const threads = new Map<string, ThreadSummary>([
    ['thr_source', { id: 'thr_source', title: 'Source', projectRef: '/repo/source' }],
    ['thr_dest', { id: 'thr_dest', title: 'Destination', projectRef: '/repo/destination' }],
  ]);
  const sentWakes: Array<string | undefined> = [];
  let delayAlphaLookup: (() => void) | undefined;
  let alphaLookupReached: (() => void) | undefined;
  let sendGate: (() => void) | undefined;
  let sendReached: (() => void) | undefined;
  let failSend = false;

  const host: ModuleHost = {
    pluginInstanceId: 'inst_plans_r4',
    dataPath: '/tmp/plans-r4',
    config: {
      async get(key: string) {
        if (key === 'autoStartQuotaPercent') return 100;
        return undefined;
      },
    },
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return threads.get(id) ?? null;
      },
      async list(opts) {
        const all = [...threads.values()];
        return opts?.threadIds ? all.filter((t) => opts.threadIds!.includes(t.id)) : all;
      },
      async create(input) {
        const created: ThreadSummary = {
          id: 'thr_new_r4',
          title: input.title,
          projectRef: input.projectRef ?? '/repo/source',
        };
        threads.set(created.id, created);
        return created;
      },
      async addParticipants() {
        return { ok: true };
      },
    },
    messaging: {
      async send(input) {
        if (sendReached) {
          const notify = sendReached;
          sendReached = undefined;
          notify();
        }
        if (sendGate) {
          await new Promise<void>((resolve) => {
            const prev = sendGate!;
            sendGate = () => {
              prev();
              resolve();
            };
          });
        }
        if (failSend) {
          throw new Error('handoff send rejected');
        }
        sentWakes.push(input.wake && typeof input.wake === 'object' ? input.wake.catId : undefined);
        return { messageId: 'msg_r4_handoff' };
      },
    },
    members: {
      async list() {
        return [
          { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', available: true },
          { catId: 'cat_beta', displayName: 'Beta', nickname: 'beta', available: true },
        ];
      },
      async get(catId) {
        if (catId === 'cat_alpha' && delayAlphaLookup) {
          const notify = alphaLookupReached;
          alphaLookupReached = undefined;
          notify?.();
          await new Promise<void>((resolve) => {
            const prev = delayAlphaLookup!;
            delayAlphaLookup = () => {
              prev();
              resolve();
            };
          });
        }
        if (catId === 'cat_alpha') return { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', available: true };
        if (catId === 'cat_beta') return { catId: 'cat_beta', displayName: 'Beta', nickname: 'beta', available: true };
        return null;
      },
    },
    log() {},
  };

  const service = new PlansService(host, () => 1_760_000_000_000);
  const owner = { ownerId: 'owner_r4', actorId: 'owner_r4', isOwner: true, threadId: 'thr_source' };

  // 1. Concurrent set({ member: 'cat_beta' }) while start() awaits #resolveMember('cat_alpha')
  // must re-read and wake cat_beta instead of overwriting with stale cat_alpha.
  const reassignPlan = await service.note(owner, {
    title: '延迟查询期间转派',
    assignee: 'cat_alpha',
  });
  const alphaReachedPromise = new Promise<void>((resolve) => {
    alphaLookupReached = resolve;
  });
  delayAlphaLookup = () => {};
  const startReassignPromise = service.start(owner, { id: reassignPlan.id });
  await alphaReachedPromise;
  await service.set(owner, { id: reassignPlan.id, member: 'cat_beta' });
  const releaseAlpha = delayAlphaLookup!;
  delayAlphaLookup = undefined;
  releaseAlpha();
  const startedReassign = await startReassignPromise;
  assert.equal(startedReassign.plan.assignee, 'cat_beta');
  assert.equal(sentWakes[sentWakes.length - 1], 'cat_beta');

  // 2. For dispatch.mode='new', concurrent set({ at: 'thr_dest' }) while handoff send is pending
  // must be preserved even if send() rejects and rolls back.
  const rollbackPlan = await service.note(owner, {
    title: '新线程回滚保留并发改目标',
    dispatch: { mode: 'new', member: 'cat_alpha' },
  });
  const sendReachedPromise = new Promise<void>((resolve) => {
    sendReached = resolve;
  });
  sendGate = () => {};
  failSend = true;
  const startRollbackPromise = service.start(owner, { id: rollbackPlan.id });
  await sendReachedPromise;
  await service.set(owner, { id: rollbackPlan.id, at: 'thr_dest' });
  const releaseSend = sendGate!;
  sendGate = undefined;
  releaseSend();
  await assert.rejects(() => startRollbackPromise, (err: unknown) => err instanceof PlansError && err.status === 502);
  failSend = false;
  const afterRollback = await service.get('owner_r4', rollbackPlan.id);
  assert.equal(afterRollback.state, 'later');
  assert.equal(afterRollback.atThreadId, 'thr_dest');
  assert.equal(afterRollback.projectPath, '/repo/destination');

  // 3. Starting with an existing execution thread in /repo/destination resolves its projectPath
  // so plan_list({ projectPath: '/repo/destination' }) includes the running plan.
  const crossProjectPlan = await service.note(owner, {
    title: '跨项目已有线程开工',
    dispatch: { mode: 'existing', threadId: 'thr_dest', member: 'cat_beta' },
  });
  assert.equal(crossProjectPlan.projectPath, '/repo/source');
  const startedCross = await service.start(owner, { id: crossProjectPlan.id });
  assert.equal(startedCross.plan.atThreadId, 'thr_dest');
  assert.equal(startedCross.plan.projectPath, '/repo/destination');
  const destPlans = await service.list('owner_r4', { projectPath: '/repo/destination', state: 'doing' });
  assert.equal(destPlans.some((p) => p.id === crossProjectPlan.id), true);
});

test('review round 5: revalidate auto-start eligibility inside CAS reservation and preserve moved destination project on existing-thread rollback', async () => {
  const threads = new Map<string, ThreadSummary>([
    ['thr_source', { id: 'thr_source', title: 'Source', projectRef: '/repo/source' }],
    ['thr_dest_a', { id: 'thr_dest_a', title: 'Destination A', projectRef: '/repo/destination' }],
    ['thr_dest_b', { id: 'thr_dest_b', title: 'Destination B', projectRef: '/repo/destination' }],
  ]);
  const sentMessages: Array<{ threadId: string; wake?: unknown }> = [];
  let delayAlphaLookup: (() => void) | undefined;
  let alphaLookupReached: (() => void) | undefined;
  let sendGate: (() => void) | undefined;
  let sendReached: (() => void) | undefined;
  let failSend = false;

  const host: ModuleHost = {
    pluginInstanceId: 'inst_plans_r5',
    dataPath: '/tmp/plans-r5',
    config: {
      async get(key: string) {
        if (key === 'autoStart') return true;
        if (key === 'autoStartQuotaPercent') return 100;
        return undefined;
      },
    },
    storage: createMemoryStorage(),
    threads: {
      async get(id) {
        return threads.get(id) ?? null;
      },
      async list(opts) {
        const all = [...threads.values()];
        return opts?.threadIds ? all.filter((t) => opts.threadIds!.includes(t.id)) : all;
      },
      async create(input) {
        const created: ThreadSummary = {
          id: `thr_new_r5_${threads.size}`,
          title: input.title,
          projectRef: input.projectRef ?? '/repo/source',
        };
        threads.set(created.id, created);
        return created;
      },
      async addParticipants() {
        return { ok: true };
      },
    },
    messaging: {
      async send(input) {
        if (sendReached) {
          const notify = sendReached;
          sendReached = undefined;
          notify();
        }
        if (sendGate) {
          await new Promise<void>((resolve) => {
            const prev = sendGate!;
            sendGate = () => {
              prev();
              resolve();
            };
          });
        }
        if (failSend) {
          throw new Error('handoff rejected');
        }
        sentMessages.push({ threadId: input.threadId, wake: input.wake });
        return { messageId: `msg_r5_${sentMessages.length}` };
      },
    },
    members: {
      async list() {
        return [
          { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', available: true },
          { catId: 'cat_offline', displayName: 'Offline', nickname: 'offline', available: false },
        ];
      },
      async get(catId) {
        if (catId === 'cat_alpha' && delayAlphaLookup) {
          const notify = alphaLookupReached;
          alphaLookupReached = undefined;
          notify?.();
          await new Promise<void>((resolve) => {
            const prev = delayAlphaLookup!;
            delayAlphaLookup = () => {
              prev();
              resolve();
            };
          });
        }
        if (catId === 'cat_alpha') {
          return { catId: 'cat_alpha', displayName: 'Alpha', nickname: 'alpha', available: true };
        }
        if (catId === 'cat_offline') {
          return { catId: 'cat_offline', displayName: 'Offline', nickname: 'offline', available: false };
        }
        return null;
      },
    },
    log() {},
  };

  const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
  const service = new PlansService(host, () => nowMs);
  const owner = { ownerId: 'owner_r5', actorId: 'owner_r5', isOwner: true, threadId: 'thr_source' };

  // 1a. Postponing `when` during a delayed auto-start lookup must abort reservation inside CAS.
  const postponePlan = await service.note(owner, {
    title: '自动开工前被延后',
    when: '2026-12-10T09:55:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_dest_a', member: 'cat_alpha' },
  });
  let reached = new Promise<void>((resolve) => {
    alphaLookupReached = resolve;
  });
  delayAlphaLookup = () => {};
  let tickPromise = service.tick();
  await reached;
  await service.set(owner, { id: postponePlan.id, when: '2026-12-11T10:00:00.000Z' });
  let releaseAlpha = delayAlphaLookup!;
  delayAlphaLookup = undefined;
  releaseAlpha();
  let tickRes = await tickPromise;
  assert.equal(tickRes.autoStarted.includes(postponePlan.id), false);
  assert.equal((await service.get('owner_r5', postponePlan.id)).state, 'later');
  assert.equal(sentMessages.length, 0);

  // 1b. Reassigning to an unavailable member during a delayed auto-start lookup must abort inside CAS.
  const unavailablePlan = await service.note(owner, {
    title: '自动开工前改派离线成员',
    when: '2026-12-10T09:55:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_dest_a', member: 'cat_alpha' },
  });
  reached = new Promise<void>((resolve) => {
    alphaLookupReached = resolve;
  });
  delayAlphaLookup = () => {};
  tickPromise = service.tick();
  await reached;
  await service.set(owner, {
    id: unavailablePlan.id,
    dispatch: { mode: 'existing', threadId: 'thr_dest_a', member: 'cat_offline' },
  });
  releaseAlpha = delayAlphaLookup!;
  delayAlphaLookup = undefined;
  releaseAlpha();
  tickRes = await tickPromise;
  assert.equal(tickRes.autoStarted.includes(unavailablePlan.id), false);
  assert.equal((await service.get('owner_r5', unavailablePlan.id)).state, 'later');
  assert.equal(sentMessages.length, 0);

  // 1c. Adding an unmet prerequisite during a delayed auto-start lookup must abort inside CAS.
  const blocker = await service.note(owner, { title: '未完成前置' });
  const prereqPlan = await service.note(owner, {
    title: '自动开工前新增未完成前置',
    when: '2026-12-10T09:55:00.000Z',
    dispatch: { mode: 'existing', threadId: 'thr_dest_a', member: 'cat_alpha' },
  });
  reached = new Promise<void>((resolve) => {
    alphaLookupReached = resolve;
  });
  delayAlphaLookup = () => {};
  tickPromise = service.tick();
  await reached;
  await service.set(owner, { id: prereqPlan.id, prerequisites: [blocker.id] });
  releaseAlpha = delayAlphaLookup!;
  delayAlphaLookup = undefined;
  releaseAlpha();
  tickRes = await tickPromise;
  assert.equal(tickRes.autoStarted.includes(prereqPlan.id), false);
  assert.equal((await service.get('owner_r5', prereqPlan.id)).state, 'later');
  assert.equal(sentMessages.length, 0);

  // 2. Existing-thread rollback must keep the moved destination's projectPath even when
  // the concurrent move stays inside the same destination project (/repo/destination).
  const movePlan = await service.note(owner, {
    title: '已有线程回滚保留同项目新目标',
    dispatch: { mode: 'existing', threadId: 'thr_dest_a', member: 'cat_alpha' },
  });
  assert.equal(movePlan.projectPath, '/repo/source');
  const sendReachedPromise = new Promise<void>((resolve) => {
    sendReached = resolve;
  });
  sendGate = () => {};
  failSend = true;
  const startPromise = service.start(owner, { id: movePlan.id });
  await sendReachedPromise;
  await service.set(owner, { id: movePlan.id, at: 'thr_dest_b' });
  const releaseSend = sendGate!;
  sendGate = undefined;
  releaseSend();
  await assert.rejects(
    () => startPromise,
    (err: unknown) => err instanceof PlansError && err.status === 502,
  );
  failSend = false;
  const rolledBack = await service.get('owner_r5', movePlan.id);
  assert.equal(rolledBack.state, 'later');
  assert.equal(rolledBack.atThreadId, 'thr_dest_b');
  assert.equal(rolledBack.projectPath, '/repo/destination');
  const destList = await service.list('owner_r5', { projectPath: '/repo/destination' });
  assert.equal(destList.some((p) => p.id === movePlan.id), true);
});

test('v2: three-role model, defer semantics, versioned waiting-wake, 4-tier escalation patrol, 3-tab grouped UI, and idempotent v1 migration', async () => {
  let now = Date.parse('2026-12-16T08:00:00.000Z');
  const storageMap = new Map<string, StorageEntry>();
  const storage: StorageHost = {
    async get(key) {
      return storageMap.get(key);
    },
    async compareAndSet(key, expectedRevision, value) {
      const cur = storageMap.get(key);
      if ((cur?.revision ?? null) !== expectedRevision) return { applied: false };
      const rev = (cur?.revision ?? 0) + 1;
      storageMap.set(key, { revision: rev, value: structuredClone(value) });
      return { applied: true, revision: rev };
    },
  };
  const sent: Array<{ threadId: string; wake?: unknown; text: string }> = [];
  const members: MemberSummary[] = [
    { catId: 'cat_creator', displayName: 'Creator', handle: 'creator', available: true },
    { catId: 'cat_assignee', displayName: 'Assignee', handle: 'assignee', available: true },
    { catId: 'cat_reviewer', displayName: 'Reviewer', handle: 'reviewer', available: true },
    { catId: 'cat_offline', displayName: 'Offline', handle: 'offline', available: false },
  ];
  const threads = new Map<string, ThreadSummary>([
    ['thr_v2', { id: 'thr_v2', title: 'v2 开发线程', projectRef: '/repo/v2' }],
  ]);
  const host: ModuleHost = {
    pluginInstanceId: 'inst_v2',
    dataPath: '/tmp/plans-v2',
    storage,
    threads: {
      async get(id) {
        return threads.get(id) ?? null;
      },
      async list({ threadIds } = {}) {
        return threadIds ? threadIds.map((id) => threads.get(id)).filter((t): t is ThreadSummary => Boolean(t)) : [...threads.values()];
      },
      async readMessages() {
        return [
          // Self escalation messages must be ignored as work progress
          { id: 'msg_self', senderId: 'plans-coordinator', timestamp: now - 60_000 },
        ];
      },
    },
    members: {
      async list() {
        return members;
      },
      async get(id) {
        return members.find((m) => m.catId === id) ?? null;
      },
    },
    messaging: {
      async send(input) {
        const text = input.payload.elements.map((e) => e.payload.text).join('\n');
        sent.push({ threadId: input.threadId, wake: input.wake, text });
        return { messageId: `msg_${sent.length}` };
      },
    },
    config: {
      async get(key) {
        if (key === 'stallMinutes') return 30;
        if (key === 'autoStart') return true;
        return undefined;
      },
    },
    log() {},
  };

  // 1. Seed a legacy v1 book with doing+suspended (scheduled & indefinite), later+suspended, and active waiting without seq
  storageMap.set('plans:owners:v1', { revision: 1, value: { owners: ['owner_v2'], updatedAt: now } });
  storageMap.set('plans:book:v1:owner_v2', {
    revision: 1,
    value: {
      schemaVersion: 1,
      updatedAt: now - 3 * 3_600_000,
      plans: [
        {
          id: 'plan_v1_sched',
          title: '定时暂挂旧规划',
          state: 'doing',
          homeThreadId: 'thr_v2',
          atThreadId: 'thr_v2',
          from: { threadId: 'thr_v2' },
          assignee: 'cat_assignee',
          suspended: true,
          resumeAt: '2026-12-16T14:00:00.000Z',
          trail: [{ at: now - 7_200_000, by: 'cat_creator', what: 'noted' }],
          createdAt: now - 7_200_000,
          updatedAt: now - 7_200_000,
        },
        {
          id: 'plan_v1_indef',
          title: '无期限暂挂旧规划',
          state: 'doing',
          homeThreadId: 'thr_v2',
          atThreadId: 'thr_v2',
          from: { threadId: 'thr_v2' },
          assignee: 'cat_assignee',
          dispatch: { mode: 'existing', threadId: 'thr_v2', member: 'cat_assignee' },
          suspended: true,
          trail: [{ at: now - 7_200_000, by: 'cat_creator', what: 'noted' }],
          createdAt: now - 7_200_000,
          updatedAt: now - 7_200_000,
        },
        {
          id: 'plan_v1_active',
          title: '存量在办旧规划',
          state: 'doing',
          homeThreadId: 'thr_v2',
          atThreadId: 'thr_v2',
          from: { threadId: 'thr_v2' },
          waiting: { on: 'cat_reviewer', why: '等待复核', since: now - 7_200_000 },
          trail: [
            { at: now - 7_200_000, by: 'cat_creator', what: 'noted' },
            { at: now - 7_100_000, by: 'owner_v2', what: 'started', assignee: 'cat_assignee' },
          ],
          createdAt: now - 7_200_000,
          updatedAt: now - 7_200_000,
        },
      ],
    },
  });

  const service = new PlansService(host, () => now);
  const migration = await service.migrateOnStart();
  assert.equal(migration.ownersMigrated, 1);
  assert.equal(migration.doingSuspendedScheduled, 1);
  assert.equal(migration.doingSuspendedIndefinite, 1);
  assert.equal(migration.createdByBackfilled, 3);
  assert.equal(migration.assigneesBackfilled, 1);
  assert.equal(migration.waitingNormalized, 1);
  assert.equal(migration.patrolBaselinesSeeded, 1);
  // Pre-write backup snapshot created in storage
  assert.equal([...storageMap.keys()].some((k) => k.startsWith('plans:backup:v1:owner_v2:')), true);

  // Idempotent on second run
  const migration2 = await service.migrateOnStart();
  assert.equal(migration2.ownersMigrated, 0);

  const migratedSched = await service.get('owner_v2', 'plan_v1_sched');
  assert.equal(migratedSched.state, 'later');
  assert.equal(migratedSched.when, '2026-12-16T14:00:00.000Z');
  assert.equal(migratedSched.dispatch?.threadId, 'thr_v2');
  assert.equal(migratedSched.createdBy, 'cat_creator');

  const migratedIndef = await service.get('owner_v2', 'plan_v1_indef');
  assert.equal(migratedIndef.state, 'later');
  assert.equal(migratedIndef.dispatch, undefined);

  const migratedActive = await service.get('owner_v2', 'plan_v1_active');
  assert.equal(migratedActive.assignee, 'cat_assignee');
  assert.equal(migratedActive.waiting?.seq, 1);

  // Immediately ticking after migration must NOT burst reminders because baselineAt was seeded to `now`
  let tick = await service.tick();
  assert.deepEqual(tick.reminded, []);

  // 2. Unified 4-tier escalation chain: handler(cat_reviewer) -> assignee(cat_assignee) -> createdBy(cat_creator) -> owner
  now += 31 * 60_000;
  tick = await service.tick();
  assert.deepEqual(tick.escalated, [{ planId: 'plan_v1_active', level: 1, target: 'cat_reviewer' }]);
  assert.deepEqual(sent.at(-1)?.wake, { catId: 'cat_reviewer', exact: true });

  now += 31 * 60_000;
  tick = await service.tick();
  assert.deepEqual(tick.escalated, [{ planId: 'plan_v1_active', level: 2, target: 'cat_assignee' }]);
  assert.deepEqual(sent.at(-1)?.wake, { catId: 'cat_assignee', exact: true });

  now += 31 * 60_000;
  tick = await service.tick();
  assert.deepEqual(tick.escalated, [{ planId: 'plan_v1_active', level: 3, target: 'cat_creator' }]);
  assert.deepEqual(sent.at(-1)?.wake, { catId: 'cat_creator', exact: true });

  now += 31 * 60_000;
  tick = await service.tick();
  assert.deepEqual(tick.escalated, [{ planId: 'plan_v1_active', level: 4, target: 'owner' }]);
  assert.equal(sent.at(-1)?.wake, undefined);
  assert.match(sent.at(-1)?.text ?? '', /@owner/);

  // After tier 4, subsequent ticks must NOT spam again in the same round
  now += 60 * 60_000;
  tick = await service.tick();
  assert.deepEqual(tick.escalated, []);

  // 3. Re-declaring the same waiting preserves `since` & `seq`; clearing waiting by reviewer wakes assignee
  const prevSince = migratedActive.waiting!.since;
  const redeclared = await service.set(
    { ownerId: 'owner_v2', actorId: 'cat_assignee', isOwner: false },
    { id: 'plan_v1_active', waiting: { on: 'cat_reviewer', why: '等待复核' } },
  );
  assert.equal(redeclared.waiting?.seq, 1);
  assert.equal(redeclared.waiting?.since, prevSince);

  const sentBeforeClear = sent.length;
  const cleared = await service.set(
    { ownerId: 'owner_v2', actorId: 'cat_reviewer', isOwner: false },
    { id: 'plan_v1_active', waiting: null },
  );
  assert.equal(cleared.waiting, undefined);
  assert.equal(sent.length, sentBeforeClear + 1);
  assert.deepEqual(sent.at(-1)?.wake, { catId: 'cat_assignee', exact: true });
  assert.match(sent.at(-1)?.text ?? '', /等待已由/);

  // 4. Owner-waiting jumps straight to tier 4 without nudging member tiers, and board groups it under 「等你」
  const ownerWaitPlan = await service.note(
    { ownerId: 'owner_v2', actorId: 'cat_creator', isOwner: false, threadId: 'thr_v2' },
    { title: '等机主拍板', state: 'doing', assignee: 'cat_assignee' },
  );
  await service.set(
    { ownerId: 'owner_v2', actorId: 'cat_assignee', isOwner: false },
    { id: ownerWaitPlan.id, waiting: { on: 'owner', why: '请确认发布方案' } },
  );
  const memberMap = new Map(members.map((m) => [m.catId!, m]));
  const doingBoard = buildBoardViewModel({
    allPlans: await service.list('owner_v2', { closed: true }),
    tab: 'doing',
    query: '',
    threads,
    members: memberMap,
    patrolEntries: await service.readPatrol('owner_v2'),
    config: await service.readConfig(),
    now,
  });
  assert.equal(doingBoard.groups[0]?.title, '等你');
  assert.equal(doingBoard.groups[0]?.items[0]?.id, ownerWaitPlan.id);
  assert.equal(doingBoard.counts.ownerWaiting, 1);

  now += 31 * 60_000;
  tick = await service.tick();
  const ownerEsc = tick.escalated.find((e) => e.planId === ownerWaitPlan.id);
  assert.deepEqual(ownerEsc, { planId: ownerWaitPlan.id, level: 4, target: 'owner' });

  // 5. Deferring doing -> later without future `when` cancels auto-start dispatch so next tick does not auto-restart
  await service.set(
    { ownerId: 'owner_v2', actorId: 'owner_v2', isOwner: true },
    { id: ownerWaitPlan.id, state: 'later', why: '先搁置' },
  );
  const deferred = await service.get('owner_v2', ownerWaitPlan.id);
  assert.equal(deferred.state, 'later');
  assert.equal(deferred.waiting, undefined);
  assert.equal(deferred.dispatch, undefined);
  // Also add a due-now later plan so all 3 mutually exclusive later buckets are verified
  await service.note(
    { ownerId: 'owner_v2', actorId: 'owner_v2', isOwner: true, threadId: 'thr_v2' },
    {
      title: '已到期可开工规划',
      when: '2026-12-16T08:00:00.000Z',
      dispatch: { mode: 'existing', threadId: 'thr_v2', member: 'cat_assignee' },
    },
  );
  const laterBoard = buildBoardViewModel({
    allPlans: await service.list('owner_v2', { closed: true }),
    tab: 'later',
    query: '',
    threads,
    members: memberMap,
    patrolEntries: await service.readPatrol('owner_v2'),
    config: await service.readConfig(),
    now,
  });
  assert.deepEqual(
    laterBoard.groups.map((g) => g.title),
    ['可开工', '等条件', '先不做'],
  );
});
