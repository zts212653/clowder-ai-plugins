import { createHash, randomUUID } from 'node:crypto';
import type { PluginTaskReadItem, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { SuperagentHost } from './runtime.js';
import { type Blocker, type Preferences, record, records, type Review, type WorkLink, workSchema } from './state.js';

const id = z.string().min(1).max(220);
const title = z.string().trim().min(1).max(180);
const revision = z.number().int().nonnegative().nullable();

const goalSchema = z.object({
  objective: z.string().trim().max(4000),
  nextStep: z.string().trim().max(2000),
  currentStageId: id.optional(),
  stages: z.array(z.object({
    id,
    title,
    status: z.enum(['pending', 'in_progress', 'blocked', 'completed']),
    gateCondition: z.string().trim().max(2000).optional(),
    checks: z.array(z.object({ id, title, kind: z.enum(['review', 'evidence']).optional() }).strict()).max(30).optional(),
  }).strict().refine((stage) => !stage.checks || new Set(stage.checks.map((check) => check.id)).size === stage.checks.length,
    '同一阶段内的检查项需要唯一标识。')).max(30),
}).strict().refine((goal) => {
  const stageIds = new Set(goal.stages.map((stage) => stage.id));
  return stageIds.size === goal.stages.length && (!goal.currentStageId || stageIds.has(goal.currentStageId));
}, '请选择目标计划中已有的阶段，每个阶段需要唯一标识。');

const themeSchema = z.object({ id, title, goal: goalSchema.nullable(), updatedAt: z.number() }).strict();
const bindingSchema = z.object({
  threadId: id,
  themeId: id.nullable(),
  updatedAt: z.number(),
  note: z.string().trim().max(1000).optional(),
}).strict();
const catalogSchema = z.object({
  themes: z.array(themeSchema),
  bindings: z.array(bindingSchema),
}).strict();

export const bindThemeSchema = z.union([
  z.object({ expectedRevision: revision, threadId: id, themeId: id, note: bindingSchema.shape.note }).strict(),
  z.object({ expectedRevision: revision, threadId: id, mode: z.literal('auto_suggested') }).strict(),
]);

export const saveThemeSchema = z.object({
  expectedRevision: revision,
  themeId: id.optional(),
  title,
  goal: goalSchema.nullable().optional(),
  bindThreadId: id.optional(),
}).strict();

export interface ThemeArtifact {
  id: string;
  title: string;
  sourceRef: string;
  revision: string;
  artifactKind?: string;
  kind?: string;
  threadId?: string;
  workId?: string;
  themeId?: string;
  statusKind?: string;
  updatedAt?: number;
}

interface ThemeEvidence {
  reviews?: readonly Review[];
  blockers?: readonly Blocker[];
  artifacts?: readonly ThemeArtifact[];
}

type ThemeStatus = 'need_me' | 'blocked' | 'waiting' | 'advancing' | 'unverified' | 'done';
type ThemeSource = 'owner' | 'host_project' | 'host_thread' | 'unknown';
type ThreadScope = 'selected' | 'work' | 'source';
const triageOrder: ThemeStatus[] = ['need_me', 'blocked', 'waiting', 'advancing', 'unverified', 'done'];
const catalogKey = 'theme-catalog';

async function readCatalog(host: SuperagentHost) {
  const current = await host.storage.get(catalogKey);
  const data = catalogSchema.parse(current?.value ?? { themes: [], bindings: [] });
  return { revision: current?.revision ?? null, ...data };
}

async function themeSources(host: SuperagentHost, pref: Preferences) {
  const [active, canonical] = await Promise.all([
    records(host, 'work', workSchema),
    host.tasks.list({ kind: 'work' }).catch(() => []),
  ]);
  const known = new Set(active.map((work) => work.key));
  const prefix = `superagent:${host.pluginInstanceId}:`;
  const durable = await Promise.all(canonical.flatMap((task) => {
    if (!task.subjectKey?.startsWith(prefix)) return [];
    const key = task.subjectKey.slice(prefix.length);
    if (known.has(key) || !/^[a-f0-9]{64}$/.test(key)) return [];
    return [record(host, 'work', key, workSchema).then((work) =>
      work?.taskId === task.id && work.threadId === task.threadId ? work : undefined)];
  }));
  const works = [...active, ...durable.filter((work): work is WorkLink => Boolean(work))];
  const workById = new Map(works.flatMap((work) => work.taskId ? [[work.taskId, work]] : []));
  const scope = new Map<string, ThreadScope>(pref.threadIds.map((threadId) => [threadId, 'selected']));
  const originByThread = new Map<string, string>();
  for (const work of works) {
    if (!scope.has(work.sourceThreadId)) scope.set(work.sourceThreadId, 'source');
    if (!scope.has(work.threadId)) scope.set(work.threadId, 'work');
    originByThread.set(work.threadId, work.sourceThreadId);
  }
  const threads = new Map(await Promise.all([...scope.keys()].map(async (threadId) =>
    [threadId, await host.threads.get(threadId).catch(() => null)] as const)));
  const recommendations = new Map([...scope.keys()].map((threadId) => {
    const sourceThreadId = originByThread.get(threadId);
    const original = sourceThreadId ? threads.get(sourceThreadId) : undefined;
    const thread = original ?? threads.get(threadId);
    const project = thread?.projectRef;
    const source = project ? 'host_project' : 'host_thread';
    const key = project ?? thread?.id ?? sourceThreadId ?? threadId;
    const hash = createHash('sha256').update(key).digest('hex');
    const label = project?.split(/[\\/]+/).filter(Boolean).at(-1) ?? thread?.title;
    return [threadId, { id: `${source}:${hash}`, title: label?.trim() || '会话来源待核实', source }] as const;
  }));
  return { scope, workById, threads, originByThread, recommendations };
}

async function writeCatalog(
  host: SuperagentHost,
  expectedRevision: number | null,
  data: z.infer<typeof catalogSchema>,
  assertCurrent?: () => Promise<void>,
) {
  await assertCurrent?.();
  const write = await host.storage.compareAndSet(catalogKey, expectedRevision, data);
  if (!write.applied) throw new Error('主题已被更新，请刷新看板后重试。');
  return write.revision ?? (await host.storage.get(catalogKey))?.revision ?? null;
}

export async function bindTheme(
  host: SuperagentHost,
  pref: Preferences,
  input: z.infer<typeof bindThemeSchema>,
  assertCurrent?: () => Promise<void>,
) {
  const [catalog, sources] = await Promise.all([readCatalog(host), themeSources(host, pref)]);
  if (catalog.revision !== input.expectedRevision) throw new Error('主题已被更新，请刷新看板后重试。');
  if (!sources.scope.has(input.threadId)) throw new Error('这条会话不在跟进范围内。');
  const bindings = catalog.bindings.filter((binding) => binding.threadId !== input.threadId);
  let themeId: string | undefined;
  if ('themeId' in input) {
    const exists = catalog.themes.some((theme) => theme.id === input.themeId) ||
      [...sources.recommendations].some(([id, recommendation]) =>
        recommendation.id === input.themeId && sources.threads.get(id));
    if (!exists || !sources.threads.get(input.threadId)) throw new Error('会话或目标主题暂不可用。');
    themeId = input.themeId;
    bindings.push({ threadId: input.threadId, themeId, updatedAt: Date.now(), ...(input.note ? { note: input.note } : {}) });
  } else if (sources.originByThread.has(input.threadId)) {
    // An explicit reset releases a Work thread from an inherited manual assignment too.
    bindings.push({ threadId: input.threadId, themeId: null, updatedAt: Date.now() });
  }
  return {
    themeId: themeId ?? sources.recommendations.get(input.threadId)?.id ?? null,
    revision: await writeCatalog(host, catalog.revision, { themes: catalog.themes, bindings }, assertCurrent),
  };
}

export async function saveTheme(
  host: SuperagentHost,
  pref: Preferences,
  input: z.infer<typeof saveThemeSchema>,
  assertCurrent?: () => Promise<void>,
) {
  const catalog = await readCatalog(host);
  if (catalog.revision !== input.expectedRevision) throw new Error('主题已被更新，请刷新看板后重试。');
  const current = catalog.themes.find((theme) => theme.id === input.themeId);
  if (input.bindThreadId || (input.themeId && !current)) {
    const { threads, recommendations } = await themeSources(host, pref);
    if (input.bindThreadId && !threads.get(input.bindThreadId)) throw new Error('会话暂不可用或超出跟进范围。');
    if (input.themeId && !current && ![...recommendations].some(([id, recommendation]) =>
      recommendation.id === input.themeId && threads.get(id))) throw new Error('这个主题已不存在。');
  }
  const themeId = input.themeId ?? `owner:${randomUUID()}`;
  const updatedAt = Date.now();
  const theme = {
    id: themeId,
    title: input.title,
    goal: input.goal !== undefined ? input.goal : current?.goal ?? null,
    updatedAt,
  };
  const themes = [...catalog.themes.filter((old) => old.id !== themeId), theme];
  const bindings = input.bindThreadId
    ? [...catalog.bindings.filter((binding) => binding.threadId !== input.bindThreadId), {
        threadId: input.bindThreadId, themeId, updatedAt,
      }]
    : catalog.bindings;
  return { themeId, revision: await writeCatalog(host, catalog.revision, { themes, bindings }, assertCurrent) };
}

function taskFact(task: PluginTaskReadItem, thread: PluginThreadSummary) {
  const remote = task.kind === 'work' ? null :
    /^(pr|issue):([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(task.subjectKey ?? '');
  const path = task.kind === 'pr_tracking' ? 'pull' : 'issues';
  const url = remote?.[1] === (task.kind === 'pr_tracking' ? 'pr' : 'issue') &&
    remote[2].split('/').every((segment) => segment !== '.' && segment !== '..')
    ? `https://github.com/${remote[2]}/${path}/${remote[3]}` : null;
  return {
    id: task.id,
    kind: task.kind,
    threadId: task.threadId,
    subjectKey: task.subjectKey,
    title: task.title,
    status: task.status,
    ownerCatId: task.ownerCatId,
    updatedAt: task.updatedAt,
    closure: task.entrustedWork?.closure.state ?? null,
    sourceRef: `task:${task.id}`,
    deepLinkUrl: thread.deepLinkUrl,
    url,
  };
}

function triage(
  tasks: readonly ReturnType<typeof taskFact>[],
  blockers: readonly Blocker[],
  reviews: readonly Review[],
  artifacts: readonly ThemeArtifact[],
  verified: boolean,
): ThemeStatus {
  const open = blockers.filter((blocker) => !blocker.snoozedUntil || blocker.snoozedUntil <= Date.now());
  if (reviews.some((review) => review.status === 'pending') || open.some((blocker) => blocker.kind === 'approval') ||
      artifacts.some((artifact) => artifact.statusKind === 'review')) return 'need_me';
  if (open.some((blocker) => blocker.kind !== 'external') ||
      tasks.some((task) => task.status === 'blocked' && task.kind === 'work') ||
      artifacts.some((artifact) => artifact.statusKind === 'blocked')) return 'blocked';
  if (open.some((blocker) => blocker.kind === 'external') ||
      tasks.some((task) => task.status === 'blocked') ||
      reviews.some((review) => review.status === 'deferred') ||
      artifacts.some((artifact) => artifact.statusKind === 'waiting')) return 'waiting';
  if (tasks.some((task) => task.status === 'doing')) return 'advancing';
  return verified && tasks.length > 0 && tasks.every((task) => task.status === 'done') ? 'done' : 'unverified';
}

export async function themeBoard(host: SuperagentHost, pref: Preferences, evidence: ThemeEvidence = {}) {
  const [catalog, sources] = await Promise.all([readCatalog(host), themeSources(host, pref)]);
  const bindingByThread = new Map(catalog.bindings.map((binding) => [binding.threadId, binding]));
  const definitions = new Map<string, {
    id: string; title: string; source: ThemeSource; goal: z.infer<typeof goalSchema> | null;
  }>();
  for (const [threadId, recommendation] of sources.recommendations) {
    if (sources.threads.get(threadId)) definitions.set(recommendation.id, { ...recommendation, goal: null });
  }
  for (const theme of catalog.themes) definitions.set(theme.id, { ...theme, source: 'owner' });

  const locateThread = (row: { threadId?: string; workId?: string }) =>
    row.threadId ?? (row.workId ? sources.workById.get(row.workId)?.threadId : undefined);
  const reviews = evidence.reviews ?? [];
  const blockers = (evidence.blockers ?? []).filter((blocker) => blocker.status === 'open' && blocker.dismissedAt === undefined);
  const artifacts = evidence.artifacts ?? [];
  const threads = await Promise.all([...sources.scope].map(async ([threadId, scope]) => {
    const thread = sources.threads.get(threadId);
    const recommendation = sources.recommendations.get(threadId)!;
    const origin = sources.originByThread.get(threadId);
    const ownBinding = bindingByThread.get(threadId);
    const binding = ownBinding ?? (origin ? bindingByThread.get(origin) : undefined);
    const themeId = binding?.themeId ?? recommendation.id;
    if (!definitions.has(themeId)) definitions.set(themeId, {
      id: themeId, title: binding ? '原归属暂不可核实' : recommendation.title, source: 'unknown', goal: null,
    });
    const rows = thread ? await host.tasks.list({ threadId }).catch(() => undefined) : undefined;
    const tasks = thread && rows ? rows.filter((task) => task.threadId === thread.id).map((task) => taskFact(task, thread)) : [];
    const threadReviews = thread ? reviews.filter((review) => locateThread(review) === threadId) : [];
    const threadBlockers = rows ? blockers.filter((blocker) => locateThread(blocker) === threadId) : [];
    const threadArtifacts = artifacts.filter((artifact) => thread && locateThread(artifact) === threadId &&
      (!artifact.themeId || artifact.themeId === themeId));
    const bindingView = binding?.themeId ? {
      mode: 'owner_locked' as const,
      note: binding.note,
      updatedAt: binding.updatedAt,
      ...(!ownBinding && origin ? { inheritedFrom: origin } : {}),
    } : { mode: 'auto_suggested' as const };
    return {
      id: threadId,
      title: thread?.title ?? '会话不可用',
      deepLinkUrl: thread?.deepLinkUrl ?? null,
      lastActiveAt: thread?.lastActiveAt ?? null,
      scope,
      themeId,
      binding: bindingView,
      recommendation,
      verified: Boolean(rows),
      status: definitions.get(themeId)?.source === 'unknown' ? 'unverified' as const :
        triage(tasks, threadBlockers, threadReviews, threadArtifacts, Boolean(rows)),
      tasks,
    };
  }));

  const themes = [...definitions.values()].flatMap((theme) => {
    const members = threads.filter((thread) => thread.themeId === theme.id);
    if (!members.length && theme.source !== 'owner') return [];
    const threadIds = members.map((thread) => thread.id);
    const included = new Set(members.filter((thread) => thread.deepLinkUrl).map((thread) => thread.id));
    const confirmed = new Set(members.filter((thread) => thread.verified).map((thread) => thread.id));
    const tasks = [...new Map(members.flatMap((thread) => thread.tasks).map((task) => [task.id, task])).values()];
    const themeBlockers = blockers.filter((blocker) => confirmed.has(locateThread(blocker) ?? ''));
    const themeArtifacts = artifacts.filter((artifact) => {
      const threadId = locateThread(artifact);
      if (threadId && !included.has(threadId)) return false;
      return artifact.themeId ? artifact.themeId === theme.id : Boolean(threadId);
    });
    const themeReviews = reviews.filter((review) => {
      const threadId = locateThread(review);
      return threadId ? included.has(threadId) : themeArtifacts.some((artifact) =>
        artifact.sourceRef === review.sourceRef && artifact.revision === review.revision);
    });
    const verified = members.length > 0 && members.every((thread) => thread.verified);
    return [{
      ...theme,
      status: theme.source === 'unknown' ? 'unverified' as const : triage(tasks, themeBlockers, themeReviews, themeArtifacts, verified),
      paused: pref.started && !pref.enabled,
      threadIds,
      work: tasks.filter((task) => task.kind === 'work'),
      prs: tasks.filter((task) => task.kind === 'pr_tracking'),
      issues: tasks.filter((task) => task.kind === 'issue_tracking'),
      reviews: themeReviews,
      blockers: themeBlockers,
      artifacts: themeArtifacts,
      verifiedAt: verified ? Date.now() : null,
    }];
  }).sort((left, right) => triageOrder.indexOf(left.status) - triageOrder.indexOf(right.status) ||
    left.title.localeCompare(right.title));

  return { revision: catalog.revision, themes, threads };
}
