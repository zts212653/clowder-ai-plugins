import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { avatarUrl } from '../model/present.js';
import type { CatRef, TaskDetail, TaskStatusKind, TaskStep, TaskSummary, WorkSummary } from '../model/protocol.js';
import type { DeviceRecord } from '../pairing/devices.js';
import type { GatewayStore } from '../state/store.js';
import { query, UpstreamError } from '../upstream/http.js';
import { HttpError, readJson, sendJson, str, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';
import { projectWorkArtifacts, type UpstreamWorkArtifact } from './works-routes.js';

interface UpstreamTaskChange {
  readonly at?: number;
  readonly summary?: string;
  readonly reason?: string;
  readonly status?: string;
  readonly field?: string;
  readonly to?: unknown;
}

interface UpstreamTaskItem {
  readonly id?: string;
  readonly kind?: string;
  readonly threadId?: string;
  readonly title?: string;
  readonly ownerCatId?: string | null;
  readonly status?: string;
  readonly why?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly changeLog?: readonly UpstreamTaskChange[];
  readonly entrustedWork?: {
    readonly revision?: number;
    readonly intendedOutcome?: string;
    readonly executionDelegation?: {
      readonly destination?: {
        readonly threadId?: string;
        readonly targetTitle?: string;
        readonly workLabel?: string;
        readonly catId?: string;
      };
    };
    readonly progress?: {
      readonly summary?: string;
      readonly nextStep?: string;
      readonly blockerReason?: string;
    };
    readonly closure?: {
      readonly state?: string;
    };
  };
}

interface UpstreamOwnerRead {
  readonly envelope?: { readonly revision?: number };
  readonly brief?: {
    readonly outcome?: { readonly state?: string; readonly value?: string };
    readonly current?: { readonly state?: string };
    readonly verifiedMilestone?: { readonly kind?: string };
    readonly needsMe?: { readonly state?: string };
  };
  readonly work?: {
    readonly title?: string;
    readonly ownerCatId?: string | null;
    readonly threadId?: string;
    readonly ownerNote?: string;
    readonly progress?: {
      readonly summary?: string;
      readonly nextStep?: string;
      readonly blockerReason?: string;
    };
  };
  readonly execution?: {
    readonly state?: string;
    readonly canConfirmSatisfied?: boolean;
    readonly binding?: {
      readonly threadId?: string;
      readonly catId?: string;
    };
  };
  readonly terminal?: {
    readonly state?: string;
  };
}

function catRefOf(store: GatewayStore, catId: string | null | undefined): CatRef | null {
  if (!catId || typeof catId !== 'string') return null;
  const known = store.cats.get(catId);
  return {
    id: catId,
    name: known?.name ?? catId,
    model: known?.model ?? null,
    avatarUrl: avatarUrl(catId),
  };
}

function taskStatusLabel(status: TaskStatusKind): string {
  switch (status) {
    case 'awaiting_review':
      return '等你看';
    case 'doing':
      return '进行中';
    case 'todo':
      return '待开始';
    case 'done':
      return '已完成';
    case 'cancelled':
      return '已停下';
  }
}

function resolveTaskStatus(task: UpstreamTaskItem, ownerRead: UpstreamOwnerRead | null): TaskStatusKind {
  const closure = ownerRead?.terminal?.state ?? task.entrustedWork?.closure?.state;
  if (closure === 'cancelled' || closure === 'abandoned') return 'cancelled';
  if (closure === 'satisfied' || task.status === 'done') return 'done';

  const milestone = ownerRead?.brief?.verifiedMilestone?.kind;
  const needsMe = ownerRead?.brief?.needsMe?.state;
  if (needsMe === 'needed' || milestone === 'artifact_ready' || milestone === 'needs_judgment') {
    return 'awaiting_review';
  }
  const execState = ownerRead?.execution?.state;
  if (execState === 'running' || execState === 'queued' || task.status === 'doing') {
    return 'doing';
  }
  if (task.status === 'blocked') return 'awaiting_review';
  return 'todo';
}

function projectTaskSteps(task: UpstreamTaskItem, ownerRead: UpstreamOwnerRead | null, status: TaskStatusKind): TaskStep[] {
  const steps: TaskStep[] = [];
  const seen = new Set<string>();
  const push = (step: TaskStep) => {
    const key = step.title.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    steps.push({ ...step, title: key });
  };

  for (const entry of task.changeLog ?? []) {
    const line = (entry.summary ?? entry.reason ?? '').trim();
    if (!line) continue;
    push({ title: line, status: 'done', ...(typeof entry.at === 'number' ? { at: entry.at } : {}) });
  }

  const progress = ownerRead?.work?.progress ?? task.entrustedWork?.progress;
  if (progress?.summary?.trim()) {
    push({
      title: progress.summary.trim(),
      status: status === 'done' || status === 'awaiting_review' ? 'done' : 'doing',
    });
  }
  if (progress?.nextStep?.trim()) {
    push({
      title: progress.nextStep.trim(),
      status: status === 'done' ? 'done' : status === 'awaiting_review' ? 'doing' : 'todo',
    });
  }
  if (progress?.blockerReason?.trim()) {
    push({
      title: progress.blockerReason.trim(),
      status: status === 'done' ? 'done' : 'doing',
      note: '需要你确认',
    });
  }

  if (steps.length === 0) {
    const fallback = (task.why ?? ownerRead?.brief?.outcome?.value ?? task.title ?? '').trim();
    if (fallback) {
      push({
        title: fallback,
        status: status === 'done' ? 'done' : status === 'doing' || status === 'awaiting_review' ? 'doing' : 'todo',
      });
    }
  }
  return steps;
}

function projectTaskSummary(
  store: GatewayStore,
  task: UpstreamTaskItem,
  ownerRead: UpstreamOwnerRead | null,
): TaskSummary {
  const id = task.id ?? '';
  const threadId = task.threadId ?? ownerRead?.work?.threadId ?? '';
  const delegated = task.entrustedWork?.executionDelegation?.destination;
  const targetThreadId = ownerRead?.execution?.binding?.threadId ?? delegated?.threadId ?? threadId;
  const targetThreadTitle =
    store.threads.get(targetThreadId)?.title ??
    delegated?.targetTitle ??
    delegated?.workLabel ??
    store.threads.get(threadId)?.title ??
    '对话';
  const status = resolveTaskStatus(task, ownerRead);
  const title = (task.title ?? ownerRead?.work?.title ?? '').trim() || '未命名任务';
  const plan =
    (ownerRead?.brief?.outcome?.state === 'known' ? ownerRead.brief.outcome.value : undefined) ??
    task.entrustedWork?.intendedOutcome ??
    task.why ??
    '';
  const catId =
    ownerRead?.execution?.binding?.catId ??
    delegated?.catId ??
    ownerRead?.work?.ownerCatId ??
    task.ownerCatId ??
    null;
  return {
    id,
    title,
    plan: plan.trim(),
    status,
    statusLabel: taskStatusLabel(status),
    updatedAt: task.updatedAt ?? task.createdAt ?? 0,
    threadId,
    targetThreadId,
    targetThreadTitle,
    ownerCat: catRefOf(store, catId),
    isEntrusted: Boolean(task.entrustedWork || ownerRead),
  };
}

function statusSortRank(status: TaskStatusKind): number {
  switch (status) {
    case 'awaiting_review':
      return 0;
    case 'doing':
      return 1;
    case 'todo':
      return 2;
    case 'done':
      return 3;
    case 'cancelled':
      return 4;
  }
}

export function createTasksRoutes(
  s: RouteServices,
  deps: {
    readonly requireNotRevoked: (device: DeviceRecord) => void;
    readonly requireConversation: (id: string) => Promise<void>;
  },
) {
  async function readOwnerProjection(taskId: string): Promise<UpstreamOwnerRead | null> {
    try {
      const got = await s.upstream.json<{ ownerRead?: UpstreamOwnerRead }>(
        'GET',
        `/api/entrusted-work/${encodeURIComponent(taskId)}/owner-read${query({ includeCompleted: 'true', includeCancelled: 'true' })}`,
      );
      return got?.ownerRead ?? null;
    } catch {
      return null;
    }
  }

  async function buildTaskDetail(task: UpstreamTaskItem): Promise<TaskDetail> {
    const id = task.id ?? '';
    const ownerRead = task.entrustedWork ? await readOwnerProjection(id) : null;
    const summary = projectTaskSummary(s.store, task, ownerRead);
    const steps = projectTaskSteps(task, ownerRead, summary.status);
    const progress = ownerRead?.work?.progress ?? task.entrustedWork?.progress;

    let works: WorkSummary[] = [];
    if (summary.targetThreadId) {
      try {
        const resp = await s.upstream.json<{ artifacts?: readonly UpstreamWorkArtifact[] }>(
          'GET',
          `/api/threads/${encodeURIComponent(summary.targetThreadId)}/artifacts${query({ view: 'works' })}`,
        );
        works = await projectWorkArtifacts(s, resp.artifacts ?? [], {
          id: summary.targetThreadId,
          title: summary.targetThreadTitle,
        });
      } catch {
        works = [];
      }
    }

    const terminal = summary.status === 'done' || summary.status === 'cancelled';
    const entrustedRevision = ownerRead?.envelope?.revision ?? task.entrustedWork?.revision;
    const canAccept =
      !terminal &&
      (!summary.isEntrusted ||
        (ownerRead?.execution?.canConfirmSatisfied !== false && ownerRead?.execution?.state !== 'running'));

    return {
      ...summary,
      steps,
      works,
      ...(progress?.blockerReason?.trim() ? { blocker: progress.blockerReason.trim() } : {}),
      ...(progress?.nextStep?.trim() ? { nextStep: progress.nextStep.trim() } : {}),
      canAccept,
      canStop: !terminal,
      ...(entrustedRevision ? { entrustedRevision } : {}),
    };
  }

  async function fetchTask(taskId: string): Promise<UpstreamTaskItem> {
    try {
      return await s.upstream.json<UpstreamTaskItem>('GET', `/api/tasks/${encodeURIComponent(taskId)}`);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) {
        throw new HttpError(404, 'task_not_found', 'No such task');
      }
      throw upstreamFailure(error);
    }
  }

  /** `GET /v1/conversations/:id/tasks` */
  async function listConversationTasks(threadId: string, res: ServerResponse): Promise<void> {
    await deps.requireConversation(threadId);
    let rawTasks: UpstreamTaskItem[];
    try {
      const resp = await s.upstream.json<{ tasks?: UpstreamTaskItem[] }>(
        'GET',
        `/api/tasks${query({ threadId, kind: 'work' })}`,
      );
      rawTasks = Array.isArray(resp.tasks) ? resp.tasks : [];
    } catch (error) {
      throw upstreamFailure(error);
    }

    const summaries: TaskSummary[] = new Array(rawTasks.length);
    const workerCount = Math.min(4, rawTasks.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < rawTasks.length) {
          const idx = cursor++;
          const task = rawTasks[idx]!;
          const ownerRead = task.entrustedWork && task.id ? await readOwnerProjection(task.id) : null;
          summaries[idx] = projectTaskSummary(s.store, task, ownerRead);
        }
      }),
    );

    const sorted = summaries
      .filter((t) => Boolean(t?.id))
      .sort((a, b) => statusSortRank(a.status) - statusSortRank(b.status) || b.updatedAt - a.updatedAt);

    sendJson(res, 200, { tasks: sorted });
  }

  /** `GET /v1/tasks/:taskId` */
  async function taskDetail(taskId: string, res: ServerResponse): Promise<void> {
    const task = await fetchTask(taskId);
    sendJson(res, 200, { task: await buildTaskDetail(task) });
  }

  /** `PATCH /v1/tasks/:taskId` `{"title"}`: rename a task. */
  async function renameTask(taskId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const title = str(body.title, 200)?.trim();
    if (!title) throw new HttpError(400, 'bad_request', 'title must be 1 to 200 non-blank characters');
    deps.requireNotRevoked(device);
    let updated: UpstreamTaskItem;
    try {
      updated = await s.upstream.json<UpstreamTaskItem>('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { title });
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) throw new HttpError(404, 'task_not_found', 'No such task');
      if (error instanceof UpstreamError && error.status === 409) throw new HttpError(409, 'task_conflict', 'Task changed; refresh and try again');
      throw upstreamFailure(error);
    }
    sendJson(res, 200, { task: await buildTaskDetail(updated) });
  }

  /** `POST /v1/tasks/:taskId/accept`: owner marks the task accepted («收下»). */
  async function acceptTask(taskId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    await readJson(req);
    deps.requireNotRevoked(device);
    const current = await fetchTask(taskId);

    if (current.entrustedWork) {
      const ownerRead = await readOwnerProjection(taskId);
      if (ownerRead?.execution?.canConfirmSatisfied === false || ownerRead?.execution?.state === 'running') {
        throw new HttpError(409, 'task_conflict', 'Task is still running; cannot accept yet');
      }
      const expectedRevision = ownerRead?.envelope?.revision ?? current.entrustedWork.revision;
      if (!expectedRevision) {
        throw new HttpError(409, 'task_conflict', 'Task revision unavailable');
      }
      deps.requireNotRevoked(device);
      const answer = await s.upstream.send(
        'POST',
        `/api/tasks/${encodeURIComponent(taskId)}/entrusted-work/human-terminal`,
        {
          v: 1,
          decisionId: randomUUID(),
          expectedRevision,
          decision: { state: 'satisfied' },
        },
      );
      if (answer.status === 409) {
        const msg = (answer.body as { error?: unknown } | null)?.error;
        throw new HttpError(
          409,
          'task_conflict',
          typeof msg === 'string' && msg ? msg : 'Task is still running or changed; cannot accept yet',
        );
      }
      if (answer.status === 404) throw new HttpError(404, 'task_not_found', 'No such task');
      if (answer.status < 200 || answer.status >= 300) {
        throw new HttpError(502, 'upstream_error', `Cat Café answered ${answer.status}`);
      }
      const fresh = await fetchTask(taskId);
      sendJson(res, 200, { task: await buildTaskDetail(fresh) });
      return;
    }

    const answer = await s.upstream.send('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'done' });
    if (answer.status === 404) throw new HttpError(404, 'task_not_found', 'No such task');
    if (answer.status === 409) throw new HttpError(409, 'task_conflict', 'Task changed; refresh and try again');
    if (answer.status < 200 || answer.status >= 300) {
      throw new HttpError(502, 'upstream_error', `Cat Café answered ${answer.status}`);
    }
    sendJson(res, 200, { task: await buildTaskDetail(answer.body as UpstreamTaskItem) });
  }

  /** `POST /v1/tasks/:taskId/stop`: owner stops/cancels the task («停下这件事»). */
  async function stopTask(taskId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const reason = str(body.reason, 500)?.trim() || '在手机上停下了这件事';
    deps.requireNotRevoked(device);
    const current = await fetchTask(taskId);

    if (current.entrustedWork) {
      const ownerRead = await readOwnerProjection(taskId);
      const expectedRevision = ownerRead?.envelope?.revision ?? current.entrustedWork.revision;
      if (!expectedRevision) {
        throw new HttpError(409, 'task_conflict', 'Task revision unavailable');
      }
      deps.requireNotRevoked(device);
      const answer = await s.upstream.send(
        'POST',
        `/api/tasks/${encodeURIComponent(taskId)}/entrusted-work/human-terminal`,
        {
          v: 1,
          decisionId: randomUUID(),
          expectedRevision,
          decision: { state: 'cancelled', reason },
        },
      );
      if (answer.status === 409) {
        const msg = (answer.body as { error?: unknown } | null)?.error;
        throw new HttpError(409, 'task_conflict', typeof msg === 'string' && msg ? msg : 'Task changed; refresh and try again');
      }
      if (answer.status === 404) throw new HttpError(404, 'task_not_found', 'No such task');
      if (answer.status < 200 || answer.status >= 300) {
        throw new HttpError(502, 'upstream_error', `Cat Café answered ${answer.status}`);
      }
      const fresh = await fetchTask(taskId);
      sendJson(res, 200, { task: await buildTaskDetail(fresh) });
      return;
    }

    // Plain task: cancel any active wait first (best-effort), then mark done.
    try {
      await s.upstream.send('POST', `/api/tasks/${encodeURIComponent(taskId)}/cancel-wait`, {});
    } catch {
      // Ignore when no wait exists.
    }
    const answer = await s.upstream.send('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { status: 'done' });
    if (answer.status === 404) throw new HttpError(404, 'task_not_found', 'No such task');
    if (answer.status === 409) throw new HttpError(409, 'task_conflict', 'Task changed; refresh and try again');
    if (answer.status < 200 || answer.status >= 300) {
      throw new HttpError(502, 'upstream_error', `Cat Café answered ${answer.status}`);
    }
    sendJson(res, 200, { task: await buildTaskDetail(answer.body as UpstreamTaskItem) });
  }

  return { listConversationTasks, taskDetail, renameTask, acceptTask, stopTask };
}
