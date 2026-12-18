import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { avatarUrl } from '../model/present.js';
import type {
  CatRef,
  TaskDetail,
  TaskExecutionStopState,
  TaskStatusKind,
  TaskStep,
  TaskStopActionKind,
  TaskStopOutcome,
  TaskSummary,
  WorkSummary,
} from '../model/protocol.js';
import type { DeviceRecord } from '../pairing/devices.js';
import type { GatewayStore } from '../state/store.js';
import { query, UpstreamError } from '../upstream/http.js';
import { HttpError, readJson, sendJson, str, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';
import { projectWorkArtifacts, type UpstreamWorkArtifact } from './works-routes.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STOP_STATES: ReadonlySet<string> = new Set([
  'not_requested',
  'not_running',
  'prevented_start',
  'stopped',
  'not_stopped',
  'unknown',
]);

interface UpstreamTaskFieldChange {
  readonly field?: string;
  readonly from?: string | null;
  readonly to?: string | null;
}

/** Matches host `TaskChangeEntry` (`packages/shared/src/types/task.ts`). */
interface UpstreamTaskChange {
  readonly at?: number;
  readonly by?: string;
  readonly threadId?: string;
  readonly changes?: readonly UpstreamTaskFieldChange[];
  readonly basisMessageId?: string;
}

interface UpstreamTaskWait {
  readonly await?: unknown;
  readonly invalidated?: unknown;
  readonly waitOutcome?: { readonly delivery?: string };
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
  readonly sourceMessageId?: string;
  readonly ordinaryFinalReport?: { readonly messageId?: string; readonly handoffMessageId?: string };
  readonly deploymentWait?: UpstreamTaskWait;
  readonly pluginWait?: UpstreamTaskWait;
  readonly changeLog?: readonly UpstreamTaskChange[];
  readonly entrustedWork?: {
    readonly revision?: number;
    readonly intendedOutcome?: string;
    readonly artifactRefs?: readonly string[];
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
    readonly completion?: {
      readonly artifactSnapshot?: {
        readonly artifactRef?: string;
        readonly contentRef?: string;
      };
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
    readonly verifiedMilestone?: { readonly kind?: string; readonly evidenceRef?: string };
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
  readonly preparedArtifact?: {
    readonly artifactRef?: string;
    readonly contentRef?: string;
  };
  readonly completion?: {
    readonly evidenceRefs?: readonly string[];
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

interface UpstreamHumanTerminalResponse {
  readonly status?: string;
  readonly task?: UpstreamTaskItem;
  readonly execution?: {
    readonly stop?: {
      readonly state?: string;
      readonly reasonCode?: string;
    };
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

/** Matches host `selectCancelableWait` (`packages/api/src/routes/tasks.ts`). */
function hasActiveCancelableWait(task: UpstreamTaskItem): boolean {
  if (task.entrustedWork && task.entrustedWork.closure?.state !== 'open') return false;
  if (
    task.kind === 'work' &&
    task.status !== 'done' &&
    Boolean(task.deploymentWait?.await || task.deploymentWait?.waitOutcome?.delivery === 'pending')
  ) {
    return true;
  }
  const wait = task.pluginWait;
  return Boolean(
    !task.entrustedWork &&
      wait &&
      !wait.invalidated &&
      (wait.await || wait.waitOutcome?.delivery === 'pending'),
  );
}

function formatFieldChange(store: GatewayStore, change: UpstreamTaskFieldChange): string | null {
  const to = typeof change.to === 'string' ? change.to.trim() : '';
  switch (change.field) {
    case 'status':
      if (to === 'doing') return '开始处理';
      if (to === 'blocked') return '等待确认';
      if (to === 'done') return '已完成';
      if (to === 'todo') return '回到待开始';
      return to ? `状态更新为 ${to}` : null;
    case 'ownerCatId':
      if (!to) return '取消负责猫';
      return `交由 ${store.cats.get(to)?.name ?? to} 处理`;
    case 'result':
      return to || null;
    case 'why':
      return to || null;
    case 'title':
      return to ? `更新任务名：${to}` : null;
    default:
      return null;
  }
}

function projectTaskSteps(
  store: GatewayStore,
  task: UpstreamTaskItem,
  ownerRead: UpstreamOwnerRead | null,
  status: TaskStatusKind,
): TaskStep[] {
  const steps: TaskStep[] = [];
  const seen = new Set<string>();
  const push = (step: TaskStep) => {
    const key = step.title.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    steps.push({ ...step, title: key });
  };

  for (const entry of task.changeLog ?? []) {
    if (!Array.isArray(entry.changes) || entry.changes.length === 0) continue;
    const parts = entry.changes
      .map((change) => formatFieldChange(store, change))
      .filter((line): line is string => Boolean(line));
    if (parts.length === 0) continue;
    push({
      title: parts.join(' · '),
      status: 'done',
      ...(typeof entry.at === 'number' ? { at: entry.at } : {}),
    });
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
      ...(status === 'done' || status === 'cancelled' ? {} : { note: '需要你确认' }),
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

function collectTaskAttributedRefs(task: UpstreamTaskItem, ownerRead: UpstreamOwnerRead | null): {
  readonly refs: Set<string>;
  readonly messageIds: Set<string>;
} {
  const refs = new Set<string>();
  const messageIds = new Set<string>();
  const addRef = (raw: string | undefined | null) => {
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (!v) return;
    refs.add(v);
    // Support refs wrapped with revision or prefix (e.g. `work:<64-hex>#2` or `publication:work:<64-hex>`).
    const match = v.match(/work:[0-9a-f]{64}/);
    if (match) refs.add(match[0]);
  };
  const addMsg = (raw: string | undefined | null) => {
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (v) messageIds.add(v);
  };

  for (const r of task.entrustedWork?.artifactRefs ?? []) addRef(r);
  addRef(task.entrustedWork?.completion?.artifactSnapshot?.artifactRef);
  addRef(task.entrustedWork?.completion?.artifactSnapshot?.contentRef);
  addRef(ownerRead?.preparedArtifact?.artifactRef);
  addRef(ownerRead?.preparedArtifact?.contentRef);
  addRef(ownerRead?.brief?.verifiedMilestone?.evidenceRef);
  for (const r of ownerRead?.completion?.evidenceRefs ?? []) addRef(r);

  addMsg(task.sourceMessageId);
  addMsg(task.ordinaryFinalReport?.messageId);
  addMsg(task.ordinaryFinalReport?.handoffMessageId);
  return { refs, messageIds };
}

function artifactAttributedToTask(
  item: UpstreamWorkArtifact,
  attributed: { readonly refs: Set<string>; readonly messageIds: Set<string> },
): boolean {
  const contentRef = item.work?.contentRef;
  if (contentRef && attributed.refs.has(contentRef)) return true;
  if (item.artifactRef && attributed.refs.has(item.artifactRef)) return true;
  if (item.id && attributed.refs.has(item.id)) return true;
  if (item.sourceMessageId && attributed.messageIds.has(item.sourceMessageId)) return true;
  return false;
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

function parseExpectedRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new HttpError(400, 'missing_expected_revision', 'expectedRevision must be a positive integer matching the viewed task version');
  }
  return raw;
}

function parseDecisionId(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return randomUUID();
  if (typeof raw !== 'string' || !UUID_RE.test(raw.trim())) {
    throw new HttpError(400, 'bad_request', 'decisionId must be a valid UUID');
  }
  return raw.trim().toLowerCase();
}

function mapHumanTerminalConflict(body: unknown, fallbackMessage: string): HttpError {
  const rec = (body && typeof body === 'object' ? body : null) as { code?: unknown; error?: unknown } | null;
  const hostCode = typeof rec?.code === 'string' ? rec.code : undefined;
  const hostMessage = typeof rec?.error === 'string' && rec.error ? rec.error : fallbackMessage;
  if (hostCode === 'HUMAN_TERMINAL_REVISION_CONFLICT') {
    return new HttpError(409, 'revision_conflict', hostMessage);
  }
  if (hostCode === 'HUMAN_TERMINAL_EXECUTION_NOT_IDLE') {
    return new HttpError(409, 'task_running', hostMessage);
  }
  if (hostCode === 'HUMAN_TERMINAL_ALREADY_CLOSED') {
    return new HttpError(409, 'already_closed', hostMessage);
  }
  return new HttpError(409, 'task_conflict', hostMessage);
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
    const steps = projectTaskSteps(s.store, task, ownerRead, summary.status);
    const progress = ownerRead?.work?.progress ?? task.entrustedWork?.progress;

    let works: WorkSummary[] = [];
    let threadWorks: WorkSummary[] = [];
    if (summary.targetThreadId) {
      try {
        const resp = await s.upstream.json<{ artifacts?: readonly UpstreamWorkArtifact[] }>(
          'GET',
          `/api/threads/${encodeURIComponent(summary.targetThreadId)}/artifacts${query({ view: 'works' })}`,
        );
        const rawArtifacts = Array.isArray(resp.artifacts) ? resp.artifacts : [];
        const attributed = collectTaskAttributedRefs(task, ownerRead);
        const ownRaw: UpstreamWorkArtifact[] = [];
        const otherRaw: UpstreamWorkArtifact[] = [];
        for (const item of rawArtifacts) {
          if (artifactAttributedToTask(item, attributed)) {
            ownRaw.push(item);
          } else {
            otherRaw.push(item);
          }
        }
        const fallbackThread = { id: summary.targetThreadId, title: summary.targetThreadTitle };
        works = await projectWorkArtifacts(s, ownRaw, fallbackThread);
        const ownRefs = new Set(works.map((w) => w.contentRef));
        threadWorks = (await projectWorkArtifacts(s, otherRaw, fallbackThread)).filter((w) => !ownRefs.has(w.contentRef));
      } catch {
        works = [];
        threadWorks = [];
      }
    }

    const terminal = summary.status === 'done' || summary.status === 'cancelled';
    const entrustedRevision = ownerRead?.envelope?.revision ?? task.entrustedWork?.revision;
    const canAccept =
      !terminal &&
      (!summary.isEntrusted ||
        (ownerRead?.execution?.canConfirmSatisfied !== false && ownerRead?.execution?.state !== 'running'));
    let stopAction: TaskStopActionKind | undefined;
    if (!terminal) {
      if (summary.isEntrusted) {
        stopAction = 'cancel_entrusted';
      } else if (hasActiveCancelableWait(task)) {
        stopAction = 'cancel_wait';
      }
    }

    return {
      ...summary,
      steps,
      works,
      ...(threadWorks.length > 0 ? { threadWorks } : {}),
      ...(progress?.blockerReason?.trim() ? { blocker: progress.blockerReason.trim() } : {}),
      ...(progress?.nextStep?.trim() ? { nextStep: progress.nextStep.trim() } : {}),
      canAccept,
      canStop: Boolean(stopAction),
      ...(stopAction ? { stopAction } : {}),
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

  /**
   * `POST /v1/tasks/:taskId/accept`: owner marks the task accepted («收下»).
   * For entrusted work, requires `expectedRevision` matching the exact version the person viewed
   * and forwards the caller's sticky `decisionId` so retries are idempotent without silently
   * confirming a newer unseen version.
   */
  async function acceptTask(taskId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    deps.requireNotRevoked(device);
    const current = await fetchTask(taskId);

    if (current.entrustedWork) {
      const expectedRevision = parseExpectedRevision(body.expectedRevision);
      const decisionId = parseDecisionId(body.decisionId);
      deps.requireNotRevoked(device);
      const answer = await s.upstream.send(
        'POST',
        `/api/tasks/${encodeURIComponent(taskId)}/entrusted-work/human-terminal`,
        {
          v: 1,
          decisionId,
          expectedRevision,
          decision: { state: 'satisfied' },
        },
      );
      if (answer.status === 409) {
        throw mapHumanTerminalConflict(answer.body, 'Task is still running or changed; refresh and try again');
      }
      if (answer.status === 403) throw new HttpError(403, 'forbidden', 'Not allowed to confirm this task');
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

  /**
   * `POST /v1/tasks/:taskId/stop`: owner cancels entrusted work (bound to viewed `expectedRevision`
   * and sticky `decisionId`, reporting real `execution.stop.state`) or cancels an active wait on
   * an ordinary task. Never converts a non-stoppable ordinary task into `done`.
   */
  async function stopTask(taskId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const reason = str(body.reason, 500)?.trim() || '在手机上停下了这件事';
    deps.requireNotRevoked(device);
    const current = await fetchTask(taskId);

    if (current.entrustedWork) {
      const expectedRevision = parseExpectedRevision(body.expectedRevision);
      const decisionId = parseDecisionId(body.decisionId);
      deps.requireNotRevoked(device);
      const answer = await s.upstream.send(
        'POST',
        `/api/tasks/${encodeURIComponent(taskId)}/entrusted-work/human-terminal`,
        {
          v: 1,
          decisionId,
          expectedRevision,
          decision: { state: 'cancelled', reason },
        },
      );
      if (answer.status === 409) {
        throw mapHumanTerminalConflict(answer.body, 'Task changed; refresh and try again');
      }
      if (answer.status === 403) throw new HttpError(403, 'forbidden', 'Not allowed to stop this task');
      if (answer.status === 404) throw new HttpError(404, 'task_not_found', 'No such task');
      if (answer.status < 200 || answer.status >= 300) {
        throw new HttpError(502, 'upstream_error', `Cat Café answered ${answer.status}`);
      }
      const payload = (answer.body && typeof answer.body === 'object' ? answer.body : null) as UpstreamHumanTerminalResponse | null;
      const rawStopState = payload?.execution?.stop?.state;
      const executionStopState =
        typeof rawStopState === 'string' && VALID_STOP_STATES.has(rawStopState)
          ? (rawStopState as TaskExecutionStopState)
          : undefined;
      const executionStopReasonCode =
        typeof payload?.execution?.stop?.reasonCode === 'string' && payload.execution.stop.reasonCode
          ? payload.execution.stop.reasonCode
          : undefined;
      const stopOutcome: TaskStopOutcome = {
        kind: 'entrusted_cancelled',
        ...(executionStopState ? { executionStopState } : {}),
        ...(executionStopReasonCode ? { executionStopReasonCode } : {}),
      };
      const fresh = await fetchTask(taskId);
      sendJson(res, 200, { task: await buildTaskDetail(fresh), stopOutcome });
      return;
    }

    // Ordinary task: only cancel an active wait; never silently mark the task `done`.
    deps.requireNotRevoked(device);
    const answer = await s.upstream.send('POST', `/api/tasks/${encodeURIComponent(taskId)}/cancel-wait`, {});
    if (answer.status === 404) throw new HttpError(404, 'task_not_found', 'No such task');
    if (answer.status === 403) throw new HttpError(403, 'forbidden', 'Not allowed to cancel wait on this task');
    if (answer.status === 409) {
      const msg = (answer.body as { error?: unknown } | null)?.error;
      throw new HttpError(
        409,
        'task_not_stoppable',
        typeof msg === 'string' && msg ? msg : 'This task has no active wait to stop',
      );
    }
    if (answer.status === 503) throw new HttpError(503, 'upstream_error', 'Wait cancellation is currently unavailable');
    if (answer.status < 200 || answer.status >= 300) {
      throw new HttpError(502, 'upstream_error', `Cat Café answered ${answer.status}`);
    }
    const fresh = await fetchTask(taskId);
    const stopOutcome: TaskStopOutcome = { kind: 'wait_cancelled' };
    sendJson(res, 200, { task: await buildTaskDetail(fresh), stopOutcome });
  }

  return { listConversationTasks, taskDetail, renameTask, acceptTask, stopTask };
}
