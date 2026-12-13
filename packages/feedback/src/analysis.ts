import { randomUUID } from 'node:crypto';
import type { PluginThreadMessage } from '@clowder-ai/plugin-sdk';
import { dirname, join } from 'node:path';
import { collectEvidence } from './collect-evidence.js';
import { analysisKey, digest, feedbackTitle, record, text } from './config.js';
import { diagnosticEnvironment } from './diagnostic-environment.js';
import { analysisElements, instructions, previewText, recipeVersion, summaryInstructions } from './recipe.js';
import { sanitize, sanitizeThreadText } from './sanitize.js';
import { diagnosisError, diagnosisErrorFor, inspectReport, type ReportMode } from './report.js';
import type { Host, OwnerContext } from './types.js';

export type Analysis = {
  id: string; owner: string; threadId: string; threadUrl: string; projectRef: string; hash: string; material: string;
  state: 'preparing' | 'prepared' | 'starting' | 'running' | 'blocked' | 'ready' | 'failed' | 'cancelled' | 'interrupted';
  activationId: string;
  catId?: string; messageId?: string; triggerMessageId?: string; deliveryExecutionId?: string; executionId?: string;
  candidate?: { title: string; body: string }; outcome?: string; error?: string;
  /** Fixed-label diagnosis gaps from the latest rejected reply; never raw text. */
  reportError?: string;
  startedAt?: number; progress?: string; receivedChars?: number; viewed?: boolean;
  journalDigest?: string;
  linkedThreadId?: string;
  summary?: {source:string};
  kind?: 'bug' | 'feat';
  mode?: ReportMode;
  recipe?: string;
  sourceCount?: number;
  completedAt?: number;
};

/** Feedback jobs use ordinary threads and Host deliveries. No model or Client
 * implementation is selected or launched by this package. */
export class FeedbackAnalysis {
  private readonly activationId = randomUUID();
  constructor(private readonly host: Host) {}

  private async update(key: string, change: (current: Analysis) => Analysis, expectedId?: string) {
    const stored = await this.host.storage.get(key);
    if (!stored) throw new Error('分析记录不存在，请重新准备材料');
    const current = stored.value as Analysis;
    if (expectedId !== undefined && current.id !== expectedId) throw new Error('该轮分析已失效，请检查当前准备记录');
    const next = change(current);
    if (next === current) return current;
    if (['starting', 'running', 'blocked'].includes(next.state) && next.messageId && next.triggerMessageId === next.messageId && next.outcome) {
      next.state = next.outcome === 'completed' && next.candidate ? 'ready' : 'failed';
      next.completedAt = Date.now();
      next.error = next.state === 'ready' ? undefined
        : next.outcome === 'completed' && next.mode === 'diagnosis' ? (next.reportError ?? diagnosisError)
        : '分析已结束，但没有有效报告；可重新分析或直接反馈。';
    }
    if (!(await this.host.storage.compareAndSet(key, stored.revision, next)).applied) throw new Error('分析状态已变化，请重新打开检查');
    return next;
  }

  async status(userId: string, resume = false, feedbackId?: string, readOnly?: Map<string, Promise<readonly PluginThreadMessage[] | undefined>>) {
    const key = analysisKey(userId,feedbackId);
    const stored = await this.host.storage.get(key);
    if (!stored) return undefined;
    let run = stored.value as Analysis;
    const reconcile = (change: (current: Analysis) => Analysis) =>
      readOnly ? Promise.resolve(change(run)) : this.update(key, change, run.id);
    // Ordinary response records are durable truth even if a live delivery was
    // missed, the panel was closed or this plugin was updated during analysis.
    if (run.messageId && this.host.threads?.readMessages &&
        (['starting', 'running', 'blocked', 'interrupted'].includes(run.state) || !readOnly && run.state === 'failed' && run.outcome === 'completed')) {
      const messages = readOnly?.get(run.threadId) ?? this.host.threads.readMessages(run.threadId, {limit: run.linkedThreadId ? 100 : 30}).catch(() => undefined);
      readOnly?.set(run.threadId,messages);
      const rows = await messages;
      // An unavailable observation is not a terminal execution. Keep accepting deliveries for this same message.
      if (!rows && !readOnly) run = {...run,progress:'暂时无法读取分析对话，正在重试。可停止等待并直接反馈。'};
      const replies = rows?.filter(row => row.sender.kind === 'cat' && row.sender.catId === run.catId && row.response?.inputMessageIds.includes(run.messageId!));
      const reply = replies?.reverse().find(row => !run.linkedThreadId || row.response?.inputMessageIds.length === 1);
      if (!reply && run.linkedThreadId && replies?.some(row => row.response?.status === 'completed')) {
        const error = '成员合并回复了多条请求，草稿已保留。请查看原会话，选用相关回复，或单独重新分析。';
        run = await reconcile(current => !['starting','running','blocked','interrupted'].includes(current.state) ? current
          : {...current,state:'failed',outcome:'completed',error});
      } else if (reply?.response) {
        const response = reply.response;
        if (response.status === 'completed') {
          const parsed = inspectReport(reply.content, run.mode, run.sourceCount);
          const report = parsed.report;
          const redact = (value: string) => run.linkedThreadId
            ? sanitizeThreadText(value, run.projectRef, run.linkedThreadId, run.threadUrl)
            : sanitize(value, [run.projectRef]);
          run = await reconcile(current => !(['starting','running','blocked','interrupted'].includes(current.state) || current.state === 'failed' && current.outcome === 'completed') ? current : ({...current,
            state: report ? 'ready' : 'failed', outcome: 'completed', executionId:response.executionId,
            completedAt:response.completedAt ?? current.completedAt,
            ...(report ? {candidate:{title:redact(current.kind ? feedbackTitle(current.kind,report.title) : report.title),
              body:current.summary ? [redact(report.body).slice(0,Math.max(0,99_998-current.summary.source.length)),current.summary.source].filter(Boolean).join('\n\n') : redact(report.body)}} : {}),
            error: report ? undefined : current.mode === 'diagnosis' ? diagnosisErrorFor(parsed.gaps) : '分析已完成，但回复不是有效报告；可打开分析对话检查或重新分析。',
            reportError: report ? undefined : current.reportError, progress: report ? '报告已整理' : undefined, receivedChars: reply.content.length,
          }));
        } else if (response.status !== 'processing') {
          run = await reconcile(current => ['starting','running','blocked','interrupted'].includes(current.state)
            ? {...current,state:'failed',error:'分析已停止或失败；草稿已保留，请打开分析对话查看。'} : current);
        } else {
          run = {...run, progress:reply.content.length ? '已收到 Agent 回复，正在等待本轮完成' : 'Agent 正在分析问题与诊断资料',receivedChars:reply.content.length};
        }
      }
    }
    if (run.state === 'prepared' && !run.mode) {
      run = await reconcile(current => current.state === 'prepared' && !current.mode
        ? {...current, state:'interrupted', error:'诊断配方已更新，请重新准备并确认材料。'} : current);
    }
    if (run.activationId !== this.activationId && ['preparing', 'starting', 'running', 'blocked'].includes(run.state)) {
      run = await reconcile(current => ({ ...current, state: 'interrupted', error: '插件曾停用或重启，无法核验上次分析是否完成；请打开原对话核对，或重新准备。' }));
    }
    if (resume && !readOnly && !run.linkedThreadId && ['starting', 'running', 'blocked'].includes(run.state)) {
      try { await this.host.messaging?.subscribe({ threadId: run.threadId, method: 'feedback.delivery', includeOwnMessages: false }); }
      catch {
        run = { ...run, progress: '暂时无法恢复订阅，将继续核对原分析对话。可停止等待并直接反馈。' };
      }
    }
    return { id: run.id, state: run.state, threadUrl: run.threadUrl, error: run.error, hash: run.hash, material: run.material,
      mode:run.mode, recipeVersion:run.recipe,
      catId:run.catId, messageId:run.messageId, executionId:run.executionId, completedAt:run.completedAt,
      progress:run.progress,receivedChars:run.receivedChars,startedAt:run.startedAt,journalDigest:run.journalDigest,clientId:run.catId,projectRef:run.projectRef,linkedThreadId:run.linkedThreadId,summary:run.summary ? true : undefined,
      ...(run.state === 'ready' ? { ...run.candidate, viewed:run.viewed } : {}) };
  }

  async dispatch(data: Record<string, unknown>, context: OwnerContext, linkedThread?: import('@clowder-ai/plugin-sdk').PluginThreadSummary, summaryInput?: {material:string;source:string}) {
    const feedbackId = data.feedbackId === undefined ? undefined : text(data.feedbackId,80);
    const key = analysisKey(context.userId,feedbackId);
    if (data.op === 'analysis-status') return { analysis: await this.status(context.userId,false,feedbackId) };
    if (data.op === 'view-analysis') {
      const runId = text(data.runId,80);
      await context.assertCurrent();
      await this.update(key, current => current.id === runId && current.state === 'ready' && !current.viewed
        ? { ...current, viewed:true } : current);
      return {};
    }
    if (data.op === 'cancel-analysis') {
      const run = await this.update(key, current => ({ ...current, state: 'cancelled' }));
      if (run.threadId && !run.linkedThreadId) await this.host.messaging?.unsubscribe({ threadId: run.threadId }).catch(() => undefined); // Local cancellation already rejects later reports.
      return { analysis: await this.status(context.userId,false,feedbackId) };
    }
    const { threads, messaging, members, runtimeInfo } = this.host;
    if (!threads || !messaging || !members || !runtimeInfo) throw new Error('Host 缺少普通线程或运行信息能力，可直接提交或手动创建');
    if (linkedThread && !threads.readMessages) throw new Error('当前宿主无法从关联会话读取分析结果');
    if (data.op === 'prepare-analysis') {
      const previous = await this.host.storage.get(key);
      if (previous && (previous.value as Analysis).state === 'preparing') throw new Error('上次项目对话准备结果待核对；不会重复创建，请先检查或停止上次等待');
      if (previous && ['starting', 'running', 'blocked'].includes((previous.value as Analysis).state)) throw new Error('当前分析仍在进行，请先停止等待或回到报告');
      const report = record(data.report);
      if (summaryInput && linkedThread) {
        if (previous && (previous.value as Analysis).state==='ready') throw new Error('已有报告已就绪，请重新打开并直接复用');
        const hash = digest({ ...summaryInput, threadId:linkedThread.id });
        const run: Analysis = {id:randomUUID(),activationId:this.activationId,owner:context.userId,state:'prepared',
          threadId:linkedThread.id,threadUrl:linkedThread.deepLinkUrl,projectRef:linkedThread.projectRef ?? '',linkedThreadId:linkedThread.id,
          hash,mode:'summary',recipe:'feedback-summary/1',material:previewText(summaryInput.material),summary:{source:summaryInput.source},catId:text(data.clientId,200),journalDigest:text(data.journalDigest,64),
          kind:report.kind==='feat'?'feat':'bug'};
        await context.assertCurrent();
        if (!(await this.host.storage.compareAndSet(key,previous?.revision ?? null,run)).applied) throw new Error('草稿整理已在另一个窗口开始，请重新检查');
        return { hash, analysis: await this.status(context.userId,false,feedbackId) };
      }
      const environment = await runtimeInfo.get();
      const title = text(report.title, 200); const body = text(report.body, 100_000);
      if (!title.trim()) throw new Error('请先填写反馈内容');
      const parentThreadId = data.parentThreadId === undefined || data.parentThreadId === '' ? undefined : text(data.parentThreadId, 500);
      const projectRef = parentThreadId || data.projectRef === undefined || data.projectRef === '' ? undefined : text(data.projectRef, 4096);
      const pending: Analysis = { id: randomUUID(), mode:report.kind === 'feat' ? 'feature' : 'diagnosis', recipe:recipeVersion, activationId: this.activationId, owner: context.userId, threadId: '', threadUrl: '', projectRef: '', hash: '', material: '', state: 'preparing', linkedThreadId:linkedThread?.id, ...(data.clientId===undefined?{}:{catId:text(data.clientId,200)}), ...(report.kind === 'bug' || report.kind === 'feat' ? {kind:report.kind} : {}), ...(data.journalDigest === undefined ? {} : {journalDigest:text(data.journalDigest,64)}), error: '正在准备项目对话或结果待核对；不会自动重复创建。' };
      await context.assertCurrent();
      if (!(await this.host.storage.compareAndSet(key, previous?.revision ?? null, pending)).applied) throw new Error('分析准备已在另一个窗口变化，请重新检查');
      const firstSentence = title
        .replace(/^(?:(?:bug|feat)\s*[:：]\s*|问题反馈\s*[:：]\s*)+/i,'')
        .split(/[\r\n。！？]|[.!?](?=\s)/u,1)[0] ?? '';
      const description = sanitize(firstSentence,[projectRef ?? '',environment.projectRoot,environment.logDirectory]).trim() || '反馈分析';
      const characters = [...description];
      const shortTitle = characters.length > 64 ? `${characters.slice(0,64).join('').trimEnd()}…` : description;
      const thread = linkedThread ?? await threads.create({ title: `问题反馈：${shortTitle}`, ...(parentThreadId ? { parentThreadId } : {}), ...(projectRef ? { projectRef } : {}) });
      const project = thread.projectRef ?? environment.projectRoot;
      await this.update(key, current => ({ ...current, threadId: thread.id, threadUrl: thread.deepLinkUrl, projectRef: project }), pending.id);
      if (!linkedThread) await this.host.storage.compareAndSet(`analysis-thread:${thread.id}`, null, { key, id: pending.id });
      const diagnostics = await diagnosticEnvironment(environment, project);
      const now = Date.now();
      const evidence = report.kind !== 'feat' && data.logs === true ? await Promise.all([
        { name: '当前实例 API 日志', collection: collectEvidence(environment.logDirectory, now) },
        ...(diagnostics.desktopLogRoot ? [{
          name: '当前桌面启动日志（main.log / desktop.log）',
          collection: collectEvidence(diagnostics.desktopLogRoot, now, dirname(diagnostics.desktopLogRoot), ['main.log', 'desktop.log']),
        }] : []),
        { name: '所选项目 logs 目录（可选来源）', collection: collectEvidence(join(project, 'logs'), now, project) },
      ].map(async ({ name, collection }, index) => {
        const result = await collection.catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT'
          ? '此来源不存在；覆盖存在缺口。' : '无法读取此来源；覆盖存在缺口。');
        return `E${index + 3} ${name}\n${result}`;
      })) : [report.kind === 'feat' ? '功能建议未采集故障日志。' : '此次没有采集日志材料。'];
      const guide = report.kind === 'feat' ? '' : `随包排查指南（仅供推理）\n${await diagnostics.guide()}\n\n`;
      const registry = report.kind === 'feat' ? undefined : await members.list().catch(() => undefined);
      const availability = registry ? `\nHost 成员快照：共 ${registry.length}，可用 ${registry.filter(member=>member.available).length}。仅表示注册状态，不证明本次投递成功。` : '';
      // Reserve room for the full bounded evidence sources even for an unusually long draft.
      const descriptionExcerpt = pending.mode === 'diagnosis' && body.length > 24_000 ? body.slice(0,24_000) + '\n[用户原文已截断，完整内容保留在草稿]' : body;
      const material = previewText(sanitize(`E1 环境\n${diagnostics.facts}${availability}\n\n${guide}E2 用户现象\n${title}\n${descriptionExcerpt}\n\n${evidence.join('\n\n')}`,
        [project, environment.projectRoot, environment.logDirectory, diagnostics.desktopLogRoot ?? '', diagnostics.runtimeRoot ?? '', diagnostics.selectedRoot ?? '']));
      await context.assertCurrent();
      const run = await this.update(key, current => ({ ...current, hash: digest({ material, recipeVersion, threadId: thread.id }), material, sourceCount: 2 + (report.kind !== 'feat' && data.logs === true ? evidence.length : 0), state: 'prepared', error: undefined }), pending.id);
      return { material, hash: run.hash, recipeVersion, analysis: await this.status(context.userId,false,feedbackId) };
    }
    if (data.op !== 'analyze') throw new Error('不支持的分析操作');
    const stored = await this.host.storage.get(key);
    const run = stored?.value as Analysis | undefined;
    if (!run || run.state !== 'prepared' || run.hash !== data.hash || data.confirmed !== true) throw new Error('请先检查并确认当前脱敏材料');
    if (!run.mode || run.linkedThreadId !== linkedThread?.id || run.journalDigest !== data.journalDigest) throw new Error('关联会话或草稿已有变化，请重新准备分析材料');
    const catId = text(data.clientId, 200);
    if (run.catId !== undefined && run.catId !== catId) throw new Error('分析成员已变化，请重新准备分析材料');
    const member = await members.get(catId);
    if (!member?.available) throw new Error('所选成员目前不可用，可更换成员或直接反馈');
    if (linkedThread && !(await threads.getCats?.(linkedThread.id))?.routableNow.some(cat => cat.catId === catId)) {
      throw new Error('所选成员当前无法在原会话中接收分析请求，请返回选择原会话中的可用成员');
    }
    const threadContext = linkedThread ? '\n\n请结合本会话中已有的相关结论和历史反馈，标明适用范围。只在反馈报告里保留必要事实，不引用私聊、内部会话链接或会话 ID。' : '';
    const prompt = run.summary ? summaryInstructions : instructions + threadContext;
    const elements = analysisElements(run.id, `${prompt}\n\n${run.material}`);
    await this.update(key, current => {
      if (current.state !== 'prepared') throw new Error('分析准备已变化，请重新检查');
      return { ...current, activationId: this.activationId, state: 'starting', catId,startedAt:Date.now(),viewed:false,reportError:undefined,progress:'分析请求已发送，等待 Agent 开始' };
    }, run.id);
    if (!linkedThread) await messaging.subscribe({ threadId: run.threadId, method: 'feedback.delivery', includeOwnMessages: false });
    // The durable starting state makes an uncertain send visible, rather than
    // silently issuing a second invocation after a connection failure.
    const sent = await messaging.send({ threadId: run.threadId, idempotencyKey: `feedback-analysis:${run.id}`, wake: { catId, exact:true },
      payload: { provenance: { epistemicStatus: 'user_intent' }, elements } });
    await this.update(key, current => ({ ...current, messageId: sent.messageId, state: current.state === 'starting' ? 'running' : current.state }), run.id);
    return { analysis: await this.status(context.userId,false,feedbackId) };
  }

  async receiveDelivery(input: unknown) {
    const delivery = record(input);
    const receipt = { deliveryId: text(delivery.deliveryId, 500) };
    const threadId = text(delivery.threadId, 500);
    const mapping = (await this.host.storage.get(`analysis-thread:${threadId}`))?.value as { key: string; id: string } | undefined;
    if (!mapping) return receipt;
    await this.update(mapping.key, run => {
      if (run.id !== mapping.id || !['starting', 'running', 'blocked'].includes(run.state)) return run;
      if (delivery.kind === 'execution_status') {
        if (delivery.state === 'started' && typeof delivery.replyTo === 'string' && (!run.messageId || delivery.replyTo === run.messageId)) {
          return { ...run, deliveryExecutionId: text(delivery.executionId, 500), triggerMessageId: delivery.replyTo };
        }
        if (!run.deliveryExecutionId || delivery.executionId !== run.deliveryExecutionId) return run;
        if (delivery.state === 'blocked') return { ...run, state: 'blocked', error: sanitize(String(delivery.reason ?? 'Client 需要处理，请打开分析对话')) };
        if (delivery.state === 'resumed') return { ...run, state: 'running', error: undefined };
        if (delivery.state === 'settled' && delivery.chainDone === true) {
          // Subscription IDs identify the delivery chain. Only the saved reply identifies the producing execution.
          if (delivery.outcome === 'completed' && this.host.threads?.readMessages) return run;
          return { ...run, outcome: text(delivery.outcome, 30) };
        }
        return run;
      }
      if (this.host.threads?.readMessages || delivery.kind !== 'message' || !run.deliveryExecutionId || delivery.executionId !== run.deliveryExecutionId) return run;
      const envelope = record(delivery.envelope); const actor = record(envelope.actor);
      if (actor.kind !== 'cat' || actor.id !== run.catId) return run;
      const payload = record(envelope.payload);
      const content = (Array.isArray(payload.elements) ? payload.elements : []).map(record)
        .filter(element => element.kind === 'text').map(element => String(record(element.payload).text ?? '')).join('\n');
      const parsed = inspectReport(content, run.mode, run.sourceCount);
      if (!parsed.report) {
        // Keep the terminal lifecycle untouched; only the safe gap labels are
        // remembered for the later settled event.
        return parsed.gaps.length ? {...run, reportError: diagnosisErrorFor(parsed.gaps)} : run;
      }
      return { ...run, reportError: undefined, candidate: { title: sanitize(run.kind ? feedbackTitle(run.kind,parsed.report.title) : parsed.report.title, [run.projectRef]), body: sanitize(parsed.report.body, [run.projectRef]) } };
    });
    return receipt;
  }
}
