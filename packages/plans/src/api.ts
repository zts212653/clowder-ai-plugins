import {
  memberRecordId,
  type HttpWebhookRequest,
  type HttpWebhookResponse,
  type MemberSummary,
  type ModuleHost,
  type OwnerHttpContext,
  type ThreadSummary,
} from './host.js';
import {
  DEFAULT_OWNER_ID,
  PlansError,
  type LegacyBacklogItem,
  type Plan,
} from './model.js';
import {
  resolveOwnerId,
  type PlansService,
  type ServiceActor,
  type ThreadArchiveLookup,
} from './service.js';
import {
  buildBesideViewModel,
  buildBoardViewModel,
  formatPlanReference,
  normalizeBesideTab,
  normalizeBoardTab,
  normalizeGroupBy,
  normalizeViewMode,
  resolvePlanDiscussTarget,
} from './view-model.js';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const;

function json(status: number, payload: unknown): HttpWebhookResponse {
  return { status, headers: JSON_HEADERS, body: JSON.stringify(payload) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const raw = obj[key];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  return undefined;
}

function parseBody(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return asRecord(raw);
}

function ownerActorFromHttp(context?: OwnerHttpContext): ServiceActor {
  const ownerId = resolveOwnerId(context?.userId ?? context?.ownerUserId ?? DEFAULT_OWNER_ID);
  return { ownerId, actorId: ownerId, isOwner: true };
}

async function resolveMetadataMaps(
  host: ModuleHost,
  plans: readonly Plan[],
  extraThreadId?: string,
): Promise<{
  readonly threads: Map<string, ThreadSummary>;
  readonly threadStatus: ThreadArchiveLookup;
  readonly members: Map<string, MemberSummary>;
}> {
  const threadIds = new Set<string>();
  if (extraThreadId) threadIds.add(extraThreadId);
  for (const p of plans) {
    if (p.homeThreadId) threadIds.add(p.homeThreadId);
    if (p.atThreadId) threadIds.add(p.atThreadId);
    if (p.from.threadId) threadIds.add(p.from.threadId);
    if (p.dispatch?.threadId) threadIds.add(p.dispatch.threadId);
  }

  const threads = new Map<string, ThreadSummary>();
  let threadStatus: ThreadArchiveLookup = { queriedIds: new Set<string>(), unavailable: false };
  if (host.threads && threadIds.size > 0) {
    try {
      const list = await host.threads.list({ threadIds: [...threadIds] });
      for (const t of list) threads.set(t.id, t);
      threadStatus = { queriedIds: threadIds, unavailable: false };
    } catch {
      threadStatus = { queriedIds: threadIds, unavailable: true };
    }
  }

  const members = new Map<string, MemberSummary>();
  if (host.members) {
    try {
      const list = await host.members.list();
      for (const m of list) {
        const key = memberRecordId(m);
        if (key) members.set(key, m);
      }
    } catch {
      // Ignore host member lookup failures.
    }
  }

  return { threads, threadStatus, members };
}

function extractLegacyItems(body: Record<string, unknown>): LegacyBacklogItem[] {
  if (Array.isArray(body.items)) return body.items as LegacyBacklogItem[];
  const rawJson = readString(body, 'json') ?? readString(body, 'payload');
  if (!rawJson?.trim()) {
    throw new PlansError(400, '请粘贴旧 Backlog JSON 数据（数组或包含 items 字段的对象）');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new PlansError(400, '旧 Backlog JSON 格式无效，请检查后重试');
  }
  if (Array.isArray(parsed)) return parsed as LegacyBacklogItem[];
  const record = asRecord(parsed);
  if (Array.isArray(record.items)) return record.items as LegacyBacklogItem[];
  throw new PlansError(400, 'JSON 必须是条目数组或包含 items 数组字段的对象');
}

export async function handlePlansApi(
  service: PlansService,
  host: ModuleHost,
  request: HttpWebhookRequest,
  context?: OwnerHttpContext,
): Promise<HttpWebhookResponse> {
  try {
    if (context?.assertCurrent) await context.assertCurrent();
    const actor = ownerActorFromHttp(context);
    const method = (request.method ?? 'GET').toUpperCase();
    const query = asRecord(request.query);
    const body = parseBody(request.body);

    if (method === 'GET') {
      const view = readString(query, 'view') ?? 'board';
      if (view === 'detail') {
        const id = readString(query, 'id');
        if (!id) throw new PlansError(400, '缺少规划编号 id');
        const plan = await service.get(actor.ownerId, id);
        return json(200, { plan });
      }
      if (view === 'legacy-status') {
        const status = await service.legacyImportStatus(actor.ownerId);
        return json(200, status);
      }

      const allPlans = await service.list(actor.ownerId, { closed: true });
      const threadId = readString(query, 'threadId');
      const [{ threads, threadStatus, members }, config, patrolEntries] = await Promise.all([
        resolveMetadataMaps(host, allPlans, threadId),
        service.readConfig(),
        service.readPatrol(actor.ownerId),
      ]);

      if (view === 'beside') {
        const besideTab = normalizeBesideTab(readString(query, 'besideTab'));
        const besideQ = readString(query, 'q') ?? '';
        return json(
          200,
          buildBesideViewModel({
            allPlans,
            threadId,
            tab: besideTab,
            query: besideQ,
            threads,
            threadStatus,
            members,
            patrolEntries,
            config,
          }),
        );
      }

      const tab = normalizeBoardTab(readString(query, 'tab'));
      const q = readString(query, 'q') ?? '';
      const groupBy = normalizeGroupBy(readString(query, 'groupBy'));
      const viewMode = normalizeViewMode(readString(query, 'viewMode'));
      const memberFilter = readString(query, 'member') ?? '';
      const scope = readString(query, 'scope') ?? 'all';
      return json(
        200,
        buildBoardViewModel({
          allPlans,
          tab,
          query: q,
          groupBy,
          viewMode,
          memberFilter,
          scope,
          currentThreadId: threadId,
          threads,
          threadStatus,
          members,
          patrolEntries,
          config,
        }),
      );
    }

    if (method === 'POST') {
      const action = readString(body, 'action') ?? readString(query, 'action') ?? '';

      if (action === 'note') {
        const plan = await service.note(actor, {
          title: readString(body, 'title') ?? '',
          description: readString(body, 'description'),
          state: readString(body, 'state') === 'doing' ? 'doing' : 'later',
          threadId: readString(body, 'threadId'),
          message: readString(body, 'messageId'),
          assignee: readString(body, 'assignee'),
          when: readString(body, 'when'),
          dependencies: readString(body, 'dependencies'),
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'quickNote') {
        const rawText = (readString(body, 'text') ?? '').trim();
        const firstLine = rawText.split('\n')[0]?.trim() ?? '';
        const title = firstLine
          ? firstLine.length > 80
            ? `${firstLine.slice(0, 79)}…`
            : firstLine
          : `来自消息 ${readString(body, 'mid') ?? '对话'} 的规划`;
        const plan = await service.note(actor, {
          title,
          description: rawText.length > 80 ? rawText : undefined,
          threadId: readString(body, 'threadId'),
          message: readString(body, 'mid'),
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'start') {
        const id = readString(body, 'id') ?? '';
        const started = await service.start(actor, {
          id,
          threadId: readString(body, 'threadId'),
          member: readString(body, 'member'),
          note: readString(body, 'note'),
        });
        return json(200, { ok: true, ...started });
      }

      if (action === 'done') {
        const id = readString(body, 'id') ?? '';
        const plan = await service.set(actor, {
          id,
          state: 'done',
          where: readString(body, 'where'),
          why: readString(body, 'why'),
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'reopen') {
        const id = readString(body, 'id') ?? '';
        const plan = await service.set(actor, { id, state: 'later' });
        return json(200, { ok: true, plan });
      }

      if (action === 'drop') {
        const id = readString(body, 'id') ?? '';
        const plan = await service.set(actor, {
          id,
          state: 'dropped',
          why: readString(body, 'why') ?? '已在看板取消',
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'pin') {
        const id = readString(body, 'id') ?? '';
        const current = await service.get(actor.ownerId, id);
        const plan = await service.set(actor, { id, pinned: !current.pinned });
        return json(200, { ok: true, plan });
      }

      if (action === 'defer') {
        const id = readString(body, 'id') ?? '';
        const when = readString(body, 'when');
        const why = readString(body, 'why');
        const plan = await service.set(actor, {
          id,
          state: 'later',
          ...(when !== undefined ? { when } : {}),
          ...(why !== undefined ? { why } : {}),
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'edit') {
        const id = readString(body, 'id') ?? '';
        const plan = await service.set(actor, {
          id,
          ...(body.title !== undefined ? { title: readString(body, 'title') ?? '' } : {}),
          ...(body.description !== undefined ? { description: readString(body, 'description') ?? '' } : {}),
          ...(body.assignee !== undefined ? { member: readString(body, 'assignee') ?? '' } : {}),
          ...(body.dependencies !== undefined ? { dependencies: readString(body, 'dependencies') ?? '' } : {}),
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'setWaiting') {
        const id = readString(body, 'id') ?? '';
        const on = readString(body, 'on') ?? '';
        const why = readString(body, 'why') ?? '';
        const until = readString(body, 'until');
        const where = readString(body, 'where');
        const plan = await service.set(actor, {
          id,
          waiting: {
            on,
            why,
            ...(until?.trim() ? { until } : {}),
            ...(where?.trim() ? { where } : {}),
          },
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'clearWaiting') {
        const id = readString(body, 'id') ?? '';
        const plan = await service.set(actor, { id, waiting: null });
        return json(200, { ok: true, plan });
      }

      if (action === 'check') {
        const id = readString(body, 'id') ?? '';
        const itemId = readString(body, 'itemId') ?? readString(body, 'acceptanceId') ?? '';
        const rawState = readString(body, 'state') ?? 'passed';
        if (rawState !== 'passed' && rawState !== 'failed' && rawState !== 'pending') {
          throw new PlansError(400, `无效的验收状态：${rawState}`);
        }
        const evidence = Array.isArray(body.evidence)
          ? body.evidence.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : undefined;
        const note = readString(body, 'note');
        const plan = await service.set(actor, {
          id,
          check: {
            id: itemId,
            state: rawState,
            ...(note !== undefined ? { note } : {}),
            ...(evidence?.length ? { evidence } : {}),
          },
        });
        return json(200, { ok: true, plan });
      }

      if (action === 'discuss') {
        const id = readString(body, 'id') ?? '';
        const plan = await service.get(actor.ownerId, id);
        const target = resolvePlanDiscussTarget(plan);
        if (!target.threadId) {
          throw new PlansError(400, '当前规划尚未关联对话，请先编辑或开工指定承接对话');
        }
        const reference = formatPlanReference(plan);
        return json(200, {
          ok: true,
          threadId: target.threadId,
          reference,
          acts: [
            { act: 'close', args: { node: 'plans.page' } },
            { act: 'go', args: { page: 'chat' } },
            {
              act: 'thread',
              args: {
                id: target.threadId,
                insert: `${reference} `,
                dedupe: `#plans/${plan.id}`,
              },
            },
          ],
        });
      }

      if (action === 'importLegacy') {
        const items = extractLegacyItems(body);
        const summary = await service.importLegacyBacklog(actor, items);
        return json(200, { ok: true, ...summary });
      }

      throw new PlansError(400, `未知操作：${action || '(empty)'}`);
    }

    return json(405, { error: `不支持的 HTTP 方法：${method}` });
  } catch (error) {
    if (error instanceof PlansError) {
      return json(error.status, { error: error.message });
    }
    host.log('error', 'plans.api.failed', {
      message: error instanceof Error ? error.message : 'unknown',
    });
    return json(500, { error: '规划服务处理失败' });
  }
}
