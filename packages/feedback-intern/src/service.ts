import { randomUUID } from 'node:crypto';
import { FeedbackAnalysis, type Analysis } from './analysis.js';
import {
  analysisKey, digest, feedbackKey, feedbackTitle, indexKey, readSettings, record, selectionKey, text,
  type InternSettings,
} from './config.js';
import { configureAllowedOrigins, sanitize } from './sanitize.js';
import type { GeneratedReport, Host, InternDraft, OwnerContext, Report, StoredDraft } from './types.js';

export class RevisionConflictError extends Error { readonly code = 'revision_conflict'; }

interface DraftRow { draft: InternDraft; revision: number }

/** The fields this package reads from the analysed run when deriving a report
 * for a draft that predates the persisted `generatedReport` field. */
interface AnalysisProjection {
  state?: string; title?: unknown; body?: unknown; journalDigest?: unknown; completedAt?: unknown;
}

export class InternService {
  private readonly analysis: FeedbackAnalysis;
  constructor(private readonly host: Host) { this.analysis = new FeedbackAnalysis(host); }

  async receiveDelivery(input: unknown) {
    const settings = await readSettings(this.host);
    configureAllowedOrigins([settings.issueCreateUrl]);
    return this.analysis.receiveDelivery(input);
  }

  async activity(context: OwnerContext) {
    if (context?.kind !== 'owner-http-request' || context.operation !== 'read' ||
        context.pluginInstanceId !== this.host.pluginInstanceId) throw new Error('反馈动态仅对已登录用户可见');
    await context.assertCurrent();
    const settings = await readSettings(this.host);
    configureAllowedOrigins([settings.issueCreateUrl]);
    const messages = new Map();
    const rows = await this.rows(context.userId);
    const runs = await Promise.all(rows.map(({ draft }) => this.analysis.status(context.userId, false, draft.id, messages)));
    return {
      running: runs.filter(run => run?.state === 'preparing' || run?.state === 'starting' || run?.state === 'running').length,
      unread: runs.filter(run => run?.state === 'ready' && !run.viewed).length,
    };
  }

  async dispatch(input: unknown, context: OwnerContext | undefined): Promise<unknown> {
    if (context?.kind !== 'owner-http-request' || context.operation !== 'write' ||
        !context.requestIdentity?.requestId || context.pluginInstanceId !== this.host.pluginInstanceId) {
      throw new Error('反馈仅能由已登录用户在插件面板中操作');
    }
    await context.assertCurrent();
    const settings = await readSettings(this.host);
    configureAllowedOrigins([settings.issueCreateUrl]);
    const data = record(input);
    const op = text(data.op, 40);
    if (op === 'new') { await this.remember(context.userId, null); return {}; }
    if (op === 'bootstrap') return this.bootstrap(context, data, settings);
    if (op === 'history') return { items: await this.history(context.userId) };
    if (op === 'save') return this.save(context, data, settings);
    const draft = await this.current(context.userId, data.feedbackId);
    if (!draft) throw new Error('请先保存草稿');
    if (op === 'delete-draft') return this.remove(context, draft, data);
    if (op === 'prepare-analysis') {
      if (data.revision !== draft.revision) throw new RevisionConflictError('草稿已有更新，请重新打开');
      const clientId = text(data.clientId, 200);
      await this.availableMember(clientId);
      return this.analysis.dispatch({
        op: 'prepare-analysis', feedbackId: draft.draft.id, report: draft.draft.report,
        logs: draft.draft.report.kind !== 'feat', clientId, journalDigest: digest(draft.draft.report),
      }, context);
    }
    if (op === 'analyze') {
      const clientId = text(data.clientId, 200);
      await this.availableMember(clientId);
      return this.analysis.dispatch({
        op: 'analyze', feedbackId: draft.draft.id, clientId, hash: text(data.hash, 64), confirmed: data.confirmed === true,
        journalDigest: digest(draft.draft.report),
      }, context);
    }
    if (op === 'analysis-status') return { analysis: await this.analysis.status(context.userId, false, draft.draft.id) };
    if (op === 'cancel-analysis') return this.analysis.dispatch({ op: 'cancel-analysis', feedbackId: draft.draft.id }, context);
    if (op === 'view-analysis') return this.analysis.dispatch({ op: 'view-analysis', feedbackId: draft.draft.id, runId: text(data.runId, 80) }, context);
    throw new Error('不支持的反馈操作');
  }

  private async bootstrap(context: OwnerContext, data: Record<string, unknown>, settings: InternSettings) {
    configureAllowedOrigins([settings.issueCreateUrl]);
    const selected = data.feedbackId === undefined
      ? (await this.host.storage.get(selectionKey(context.userId)))?.value : undefined;
    const id = data.feedbackId === undefined
      ? (typeof selected === 'string' ? selected : undefined) : text(data.feedbackId, 80);
    let row: DraftRow | undefined;
    if (id !== undefined) {
      if (!/^[\w-]{1,80}$/.test(id)) throw new Error('草稿 ID 无效');
      row = await this.current(context.userId, id);
      if (!row) throw new Error('草稿不存在或不属于当前用户');
    } else {
      const rows = await this.rows(context.userId);
      row = rows.sort((a, b) => b.draft.updatedAt - a.draft.updatedAt)[0];
      if (row) await this.remember(context.userId, row.draft.id);
    }
    const [members, runtime] = await Promise.allSettled([
      this.host.members?.list() ?? Promise.resolve([]),
      this.host.runtimeInfo?.get(),
    ]);
    const clients = members.status === 'fulfilled'
      ? members.value.filter(member => member.available)
        .map(member => ({ id: member.catId, label: member.displayName, model: member.defaultModel })) : [];
    const analysis = row ? await this.analysis.status(context.userId, true, row.draft.id).catch(() => undefined) : undefined;
    const generatedReport = row ? this.generatedReportView(row.draft, analysis) : undefined;
    return {
      settings: { project: settings.project, issueCreateUrl: settings.issueCreateUrl },
      draft: row?.draft, revision: row?.revision, items: await this.history(context.userId), clients,
      projectRoot: runtime.status === 'fulfilled' ? runtime.value?.projectRoot : undefined,
      analysis,
      ...(row === undefined || generatedReport === undefined
        ? { reportStale: false }
        : { generatedReport, reportStale: this.reportIsStale(row.draft, generatedReport) }),
    };
  }

  private async save(context: OwnerContext, data: Record<string, unknown>, settings: InternSettings) {
    const requested = data.feedbackId === undefined || data.feedbackId === null || data.feedbackId === ''
      ? undefined : text(data.feedbackId, 80);
    if (requested !== undefined && !/^[\w-]{1,80}$/.test(requested)) throw new Error('草稿 ID 无效');
    const id = requested ?? randomUUID();
    const key = feedbackKey(context.userId, id);
    const stored = await this.host.storage.get(key);
    const existing = stored?.value as StoredDraft | undefined;
    if (existing && 'deleted' in existing) throw new Error('该草稿已删除，请新建草稿');
    if (existing && data.revision !== stored?.revision) throw new RevisionConflictError('草稿已在另一个窗口更新，请重新打开');
    if (!existing && data.revision !== undefined && data.revision !== null) throw new RevisionConflictError('草稿版本已变化，请新建草稿');
    const report = this.normalizeReport(record(data.report), settings);
    const generatedReport = this.normalizeGeneratedReport(data.generatedReport, report, settings);
    const createdAt = existing && !('deleted' in existing) ? existing.createdAt : Date.now();
    const draft: InternDraft = {
      version: 1, id, owner: context.userId, report,
      ...(generatedReport === undefined ? {} : { generatedReport }),
      ...(data.clientId === undefined ? {} : { clientId: text(data.clientId, 200) }),
      createdAt, updatedAt: Date.now(),
    };
    await context.assertCurrent();
    const applied = await this.host.storage.compareAndSet(key, stored?.revision ?? null, draft);
    if (!applied.applied) throw new RevisionConflictError('草稿已在另一个窗口更新，请重新打开');
    await this.register(context.userId, id);
    const selectionSaved = await this.remember(context.userId, id).catch(() => false);
    return {
      draft, revision: applied.revision, selectionSaved, items: await this.history(context.userId),
      ...(generatedReport === undefined
        ? { reportStale: false }
        : { generatedReport, reportStale: this.reportIsStale(draft, generatedReport) }),
    };
  }

  private async remove(context: OwnerContext, draft: DraftRow, data: Record<string, unknown>) {
    if (data.confirmed !== true) throw new Error('请确认删除此草稿');
    if (data.revision !== draft.revision) throw new RevisionConflictError('草稿已有更新，请刷新记录后再删除');
    const key = feedbackKey(context.userId, draft.draft.id);
    const analysis = await this.analysis.status(context.userId, false, draft.draft.id).catch(() => undefined);
    if (analysis && ['preparing', 'starting', 'running', 'blocked'].includes(analysis.state)) {
      throw new Error('分析仍在进行，请先停止等待再删除');
    }
    await context.assertCurrent();
    const applied = await this.host.storage.compareAndSet(key, draft.revision, { deleted: true });
    if (!applied.applied) throw new RevisionConflictError('草稿已有更新，请刷新记录后再删除');
    await this.remember(context.userId, null).catch(() => false);
    return { items: await this.history(context.userId) };
  }

  private normalizeReport(value: Record<string, unknown>, settings: InternSettings): Report {
    if (value.kind !== undefined && value.kind !== 'bug' && value.kind !== 'feat') throw new Error('反馈类型无效');
    if (Array.isArray(value.attachments) && value.attachments.length) {
      throw new Error('独立 CodeHub 反馈不保存截图；请手动遮盖敏感信息后再粘贴到新建页');
    }
    const kind = value.kind === 'bug' || value.kind === 'feat' ? value.kind : undefined;
    const title = sanitize(text(value.title ?? '', 200), [], [settings.issueCreateUrl])
      .replace(/[\r\n]/g, ' ').trim();
    const body = sanitize(text(value.body ?? '', 100_000), [], [settings.issueCreateUrl]);
    return {
      ...(kind ? { kind } : {}),
      title: kind ? feedbackTitle(kind, title, body) : title || feedbackTitle('bug', '', body),
      body,
      attachments: [],
    };
  }

  /** The generated report is a second, independent field. Its title and body go
   * through the same local sanitizer as the draft so no analysis text bypasses
   * the redaction guarantee, and it never replaces `draft.report`. */
  private normalizeGeneratedReport(
    value: unknown, report: Report, settings: InternSettings,
  ): GeneratedReport | undefined {
    if (value === undefined || value === null) return undefined;
    const input = record(value);
    const title = sanitize(text(input.title ?? '', 200), [], [settings.issueCreateUrl])
      .replace(/[\r\n]/g, ' ').trim();
    const body = sanitize(text(input.body ?? '', 100_000), [], [settings.issueCreateUrl]);
    if (!title && !body.trim()) return undefined;
    let basedOnDigest: string;
    if (input.basedOnDigest === undefined) {
      // The report was produced from the description the caller is saving now.
      basedOnDigest = digest(report);
    } else {
      basedOnDigest = text(input.basedOnDigest, 64);
      if (!/^[0-9a-f]{64}$/u.test(basedOnDigest)) throw new Error('生成报告的来源摘要无效');
    }
    return { title: title || report.title, body, basedOnDigest, updatedAt: Date.now() };
  }

  /** Stored report first; older drafts that predate the field derive it from the
   * ready analysis. An old build that replaced `report` with the analysis output
   * is adopted as-is and must not be reported as stale. */
  private generatedReportView(
    draft: InternDraft, analysis: AnalysisProjection | undefined,
  ): GeneratedReport | undefined {
    if (draft.generatedReport) return draft.generatedReport;
    if (analysis?.state !== 'ready' || typeof analysis.title !== 'string' || typeof analysis.body !== 'string') {
      return undefined;
    }
    const legacyAdopted = draft.report.title === analysis.title && draft.report.body === analysis.body;
    const journalDigest = typeof analysis.journalDigest === 'string' && /^[0-9a-f]{64}$/u.test(analysis.journalDigest)
      ? analysis.journalDigest : undefined;
    return {
      title: analysis.title,
      body: analysis.body,
      basedOnDigest: legacyAdopted || !journalDigest ? digest(draft.report) : journalDigest,
      updatedAt: typeof analysis.completedAt === 'number' ? analysis.completedAt : draft.updatedAt,
    };
  }

  private reportIsStale(draft: InternDraft, view: GeneratedReport | undefined): boolean {
    return view?.basedOnDigest !== undefined && digest(draft.report) !== view.basedOnDigest;
  }

  private async current(userId: string, value: unknown): Promise<DraftRow | undefined> {
    if (value === undefined) return undefined;
    const id = text(value, 80);
    if (!/^[\w-]{1,80}$/.test(id)) throw new Error('草稿 ID 无效');
    const row = await this.host.storage.get(feedbackKey(userId, id));
    const draft = row?.value as StoredDraft | undefined;
    if (!row || !draft || 'deleted' in draft) return undefined;
    return { draft, revision: row.revision };
  }

  private async rows(userId: string): Promise<DraftRow[]> {
    const ids = (await this.host.storage.get(indexKey(userId)))?.value as string[] | undefined;
    const rows = await Promise.all((Array.isArray(ids) ? ids : []).map(async id => {
      const row = await this.host.storage.get(feedbackKey(userId, id));
      const draft = row?.value as StoredDraft | undefined;
      return row && draft && !('deleted' in draft) ? { draft, revision: row.revision } : undefined;
    }));
    return rows.filter((row): row is DraftRow => row !== undefined);
  }

  private async history(userId: string) {
    const rows = await this.rows(userId);
    const items = await Promise.all(rows.map(async ({ draft, revision }) => {
      const analysis = await this.analysis.status(userId, false, draft.id).catch(() => undefined);
      const status = analysis?.state === 'ready' ? 'ready'
        : analysis && ['preparing', 'prepared', 'starting', 'running', 'blocked'].includes(analysis.state) ? 'analyzing'
        : 'draft';
      const generatedReport = this.generatedReportView(draft, analysis);
      return {
        // A record with a report lists the report title; its original description
        // stays untouched behind the detail view.
        id: draft.id, title: generatedReport?.title ?? draft.report.title, kind: draft.report.kind ?? 'bug',
        status, analyzed: analysis?.state === 'ready', threadUrl: analysis?.threadUrl,
        updatedAt: Math.max(draft.updatedAt, analysis?.startedAt ?? 0), revision,
      };
    }));
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async availableMember(catId: string) {
    const member = await this.host.members?.get(catId);
    if (!member?.available) throw new Error('所选分析成员目前不可用，可更换成员或直接手动填写');
  }

  private async register(userId: string, id: string) {
    const key = indexKey(userId);
    for (;;) {
      const current = await this.host.storage.get(key);
      const ids = Array.isArray(current?.value) ? current.value as string[] : [];
      if (ids.includes(id)) return;
      if ((await this.host.storage.compareAndSet(key, current?.revision ?? null, [...ids, id])).applied) return;
    }
  }

  private async remember(userId: string, id: string | null) {
    const key = selectionKey(userId);
    const current = await this.host.storage.get(key);
    return (await this.host.storage.compareAndSet(key, current?.revision ?? null, id)).applied;
  }
}

export type { Analysis, InternSettings };
