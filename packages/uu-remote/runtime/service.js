import { decideHubApproval, listPendingDecisions, resolveUserMention, respondRuntimeInteraction } from './decisions.js';
import { createDisplayProbe } from './display-probe.js';
import { focusClowderWindow, maximizeClowderWindow } from './window-focus.js';
import { readPushConfig, readPushConfigFromValues } from './notifier.js';
import {
  confirmWeixinReminderTest,
  deliverWechatPersonalNotice,
  pollWeixinLogin,
  pollWeixinPairing,
  readPluginConfigValues,
  readWechatPersonalOverview,
  readWeixinReminderInspection,
  startWeixinLogin,
  startWeixinPairing,
  startWeixinReminderTest,
  UU_REMOTE_PLUGIN_ID,
  WECHAT_CONNECTOR_PLUGIN_ID,
} from './wechat-personal.js';
import { randomUUID } from 'node:crypto';

export const DEFAULT_REMOTE_PORT = 48125;
export const FORBIDDEN_PORTS = new Set([3001, 3002, 3003, 3004, 3011, 3012, 5102, 6379, 6397, 6398, 6399]);
export const DEFAULT_QUICK_PHRASES = ['继续推进', '按推荐方案执行', '跑测试并汇报', '汇总当前进度', '先暂停等我回电脑'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function inferCatFamily(cat) {
  const hay = `${cat.catId ?? ''} ${cat.breed ?? ''} ${cat.name ?? ''} ${cat.model ?? ''}`.toLowerCase();
  if (hay.includes('opus') || hay.includes('claude') || hay.includes('ragdoll') || hay.includes('布偶')) {
    return 'ragdoll';
  }
  if (hay.includes('codex') || hay.includes('gpt') || hay.includes('maine') || hay.includes('缅因')) {
    return 'mainecoon';
  }
  if (hay.includes('gemini') || hay.includes('siamese') || hay.includes('暹罗')) {
    return 'siamese';
  }
  return 'turkish-van';
}

function formatRoutingReason(reason) {
  if (!reason || typeof reason !== 'object') return '服务端路由预览';
  const kind = reason.kind === 'thread_policy' ? reason.baseKind : reason.kind;
  if (kind === 'explicit_mention') return '按你的 @提及 路由';
  if (kind === 'reply_target') return '延续你回复的猫猫';
  if (kind === 'recent_speaker' || kind === 'continuation') return '延续当前负责的猫猫';
  if (kind === 'preferred_cats') return '按会话偏好猫猫路由';
  return '服务端自动路由预览';
}

function splitCollapsibleContent(rawContent) {
  const text = String(rawContent ?? '').trim();
  const lines = text.split('\n');
  const hasCodeFence = text.includes('```');
  const isLong = lines.length > 10 || text.length > 420 || (hasCodeFence && lines.length > 6);
  if (!isLong) {
    return { preview: text, full: null, lineCount: lines.length, collapsed: false };
  }
  const previewLines = [];
  let inFence = false;
  for (const line of lines) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && line.trim()) previewLines.push(line.trim());
    if (previewLines.length >= 4) break;
  }
  const preview =
    previewLines.length > 0 ? previewLines.join('\n').slice(0, 260) : lines.slice(0, 4).join('\n').slice(0, 260);
  return {
    preview: `${preview}${preview.endsWith('…') ? '' : '…'}`,
    full: text,
    lineCount: lines.length,
    collapsed: true,
  };
}

export async function readValidatedConfig(configPort, listenPortOverride) {
  const rawPort = listenPortOverride ?? (await configPort.get('port').catch(() => undefined));
  let port = DEFAULT_REMOTE_PORT;
  if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
    port = Number(rawPort);
  }
  if (
    listenPortOverride !== 0 &&
    (!Number.isInteger(port) || port < 1024 || port > 65535 || FORBIDDEN_PORTS.has(port))
  ) {
    return {
      ok: false,
      error: `端口 ${String(rawPort)} 不可用：请填写 1024–65535 之间且避开 Clowder / Redis 保留端口（默认 ${DEFAULT_REMOTE_PORT}）`,
    };
  }
  const rawHold = await configPort.get('holdToApproveMs').catch(() => undefined);
  const holdNum = rawHold === undefined || rawHold === null || rawHold === '' ? 600 : Number(rawHold);
  const holdToApproveMs = Number.isFinite(holdNum) ? Math.max(0, Math.min(3000, Math.round(holdNum))) : 600;

  const rawPhrases = await configPort.get('quickPhrases').catch(() => undefined);
  const parsedPhrases =
    typeof rawPhrases === 'string' && rawPhrases.trim()
      ? rawPhrases
          .split(/[,，\n]/)
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 10)
      : DEFAULT_QUICK_PHRASES;

  return {
    ok: true,
    port,
    holdToApproveMs,
    quickPhrases: parsedPhrases.length > 0 ? parsedPhrases : DEFAULT_QUICK_PHRASES,
  };
}

function isCatActive(cat) {
  if (!cat || typeof cat !== 'object') return false;
  if (cat.enabled === false || cat.disabled === true) return false;
  if (cat.roster && typeof cat.roster === 'object') {
    return cat.roster.available !== false;
  }
  return cat.available !== false;
}

function isSafeAvatarPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.includes('..') || rawPath.includes('\\')) {
    return false;
  }
  return (
    rawPath.startsWith('/api/') ||
    rawPath.startsWith('/uploads/') ||
    rawPath.startsWith('/avatars/') ||
    rawPath.startsWith('/assets/')
  );
}

export function isPushableExecution(execution) {
  if (!execution || typeof execution !== 'object') return false;
  if (execution.executionKind === 'watcher' || execution.executionKind === 'routing_guard') return false;
  if (execution.cancelability?.reason === 'foreign_principal') return false;
  return true;
}

export class RemoteWorkspaceService {
  #catsCache = { at: 0, list: [], names: new Map(), avatars: new Map(), avatarDataUrls: new Map() };
  #windowOp = Promise.resolve();
  lastWindowFocus = null;

  constructor(options) {
    this.host = options.host;
    this.upstream = options.upstream;
    this.serverStatus = options.serverStatus;
    this.touchKeyboard = options.touchKeyboard ?? null;
    this.smartIme = options.smartIme ?? null;
    this.displayProbe = options.displayProbe ?? createDisplayProbe();
    this.focusWindow = options.focusWindow ?? focusClowderWindow;
    this.maximizeWindow = options.maximizeWindow ?? maximizeClowderWindow;
    this.listenPortOverride = options.listenPortOverride;
  }

  #enqueueWindowOp(op, task) {
    const next = this.#windowOp
      .catch(() => {})
      .then(task)
      .then((result) => {
        this.lastWindowFocus = { op, at: Date.now(), result: result ?? null };
        return result;
      });
    this.#windowOp = next.catch(() => {});
    return next;
  }

  async #loadCats(force = false) {
    if (!force && Date.now() - this.#catsCache.at < 15_000 && this.#catsCache.list.length > 0) {
      return this.#catsCache;
    }
    const res = await this.upstream.json('GET', '/api/cats').catch(() => ({ cats: [] }));
    const rawCats = Array.isArray(res?.cats) ? res.cats : [];
    const names = new Map();
    const avatars = new Map();
    const avatarDataUrls = new Map(this.#catsCache.avatarDataUrls);
    const list = rawCats.map((cat) => {
      const catId = String(cat.catId ?? cat.id ?? '');
      const name = String(cat.nickname ?? cat.displayName ?? cat.name ?? catId);
      const avatarPath = typeof cat.avatar === 'string' && isSafeAvatarPath(cat.avatar) ? cat.avatar : null;
      names.set(catId, name);
      if (avatarPath) avatars.set(catId, avatarPath);
      return {
        catId,
        name,
        family: inferCatFamily(cat),
        available: isCatActive(cat),
        hasAvatar: Boolean(avatarPath),
      };
    });
    this.#catsCache = { at: Date.now(), list, names, avatars, avatarDataUrls };
    await Promise.all(
      list
        .filter((cat) => cat.available && cat.hasAvatar && !avatarDataUrls.has(cat.catId))
        .map(async (cat) => {
          const loaded = await this.#fetchAvatarBytes(avatars.get(cat.catId));
          if (loaded && loaded.bytes.length <= 256 * 1024) {
            avatarDataUrls.set(cat.catId, `data:${loaded.contentType};base64,${loaded.bytes.toString('base64')}`);
          }
        }),
    );
    return this.#catsCache;
  }

  async #fetchAvatarBytes(avatarPath) {
    if (!isSafeAvatarPath(avatarPath)) return null;
    const session = await this.upstream.session().catch(() => null);
    const headers = { accept: 'image/*', ...(session ? { cookie: session.cookie } : {}) };
    const apiBase = await this.upstream.resolveBaseUrl();
    const webBase = await this.upstream.resolveWebOrigin();
    const bases =
      avatarPath.startsWith('/avatars/') || avatarPath.startsWith('/assets/')
        ? webBase === apiBase
          ? [webBase]
          : [webBase, apiBase]
        : webBase === apiBase
          ? [apiBase]
          : [apiBase, webBase];

    for (const base of bases) {
      const res = await this.upstream.raw('GET', avatarPath, { base, headers, timeoutMs: 3500 }).catch(() => null);
      const type = String(res?.headers?.['content-type'] ?? '')
        .split(';')[0]
        .trim();
      if (res && res.status === 200 && type.startsWith('image/') && res.body.length <= 2 * 1024 * 1024) {
        return { contentType: type, bytes: res.body };
      }
    }
    return null;
  }

  async activity() {
    const cats = await this.#loadCats();
    const [decisions, execRes] = await Promise.all([
      listPendingDecisions(this.upstream, cats.names, new Map()).catch(() => []),
      this.upstream.json('GET', '/api/executions/active?scope=all').catch(() => ({ executions: [] })),
    ]);
    const executions = Array.isArray(execRes?.executions) ? execRes.executions : [];
    return {
      decisionCount: decisions.length,
      runningCount: executions.length,
    };
  }

  /** Small edge-trigger snapshot for the outbound notifier; never loads chat bodies. */
  async snapshotForPush() {
    const cats = await this.#loadCats();
    const threadsRes = await this.upstream.json('GET', '/api/threads?limit=40').catch(() => ({ threads: [] }));
    const rawThreads = Array.isArray(threadsRes?.threads) ? threadsRes.threads : [];
    const threadTitles = new Map();
    for (const thread of rawThreads) {
      if (thread?.id) threadTitles.set(thread.id, String(thread.title ?? '').trim() || '未命名对话');
    }
    const [decisions, execRes] = await Promise.all([
      listPendingDecisions(this.upstream, cats.names, threadTitles).catch(() => []),
      this.upstream.json('GET', '/api/executions/active?scope=all').catch(() => ({ executions: [] })),
    ]);
    const rawExecs = Array.isArray(execRes?.executions) ? execRes.executions : [];
    const primaryExecs = rawExecs.filter(isPushableExecution);
    return {
      decisions: decisions.map((decision) => ({
        id: decision.id,
        kind: decision.kind,
        catId: decision.catId ?? null,
        catName: decision.catName ?? decision.catId ?? '猫猫',
        threadId: decision.threadId ?? null,
        threadTitle: decision.threadTitle ?? (decision.threadId ? threadTitles.get(decision.threadId) : null) ?? null,
        summary: decision.summary ?? '需要你的确认',
      })),
      activeExecutions: primaryExecs.map((execution) => ({
        executionId: String(execution.executionId ?? execution.id ?? ''),
        threadId: String(execution.threadId ?? ''),
        threadTitle: threadTitles.get(execution.threadId) ?? '当前对话',
        catId: String(execution.catId ?? ''),
        catName: cats.names.get(execution.catId) ?? String(execution.catId ?? '猫猫'),
      })),
    };
  }

  async dashboard(input = {}) {
    const cfg = await readValidatedConfig(this.host.config, this.listenPortOverride);
    const cats = await this.#loadCats();
    const [threadsRes, execRes] = await Promise.all([
      this.upstream.json('GET', '/api/threads?limit=40').catch(() => ({ threads: [] })),
      this.upstream.json('GET', '/api/executions/active?scope=all').catch(() => ({ executions: [] })),
    ]);
    const rawThreads = Array.isArray(threadsRes?.threads) ? threadsRes.threads : [];
    const threadTitles = new Map();
    for (const t of rawThreads) {
      if (t?.id) threadTitles.set(t.id, String(t.title ?? '').trim() || '未命名对话');
    }
    const decisions = await listPendingDecisions(this.upstream, cats.names, threadTitles);
    const rawExecs = Array.isArray(execRes?.executions) ? execRes.executions : [];
    const now = Date.now();
    const activeExecutions = rawExecs.map((ex) => ({
      executionId: String(ex.executionId ?? ex.id ?? ''),
      invocationId: String(ex.invocationId ?? ex.executionId ?? ''),
      threadId: String(ex.threadId ?? ''),
      threadTitle: threadTitles.get(ex.threadId) ?? '当前对话',
      catId: String(ex.catId ?? ''),
      catName: cats.names.get(ex.catId) ?? String(ex.catId ?? '猫猫'),
      statusText: String(ex.phaseLabel ?? ex.currentTool ?? ex.status ?? '正在推进任务'),
      elapsedSec: ex.startedAt ? Math.max(1, Math.round((now - Number(ex.startedAt)) / 1000)) : null,
    }));

    const runningByThread = new Set(activeExecutions.map((e) => e.threadId));
    const decisionByThread = new Set(decisions.map((d) => d.threadId).filter(Boolean));
    const threads = rawThreads
      .map((t) => ({
        id: String(t.id),
        title: threadTitles.get(t.id) ?? '未命名对话',
        updatedAt: Number(t.updatedAt ?? t.createdAt ?? 0),
        pinned: Boolean(t.pinned),
        hasDecision: decisionByThread.has(t.id),
        isRunning: runningByThread.has(t.id),
      }))
      .sort((a, b) => {
        if (a.hasDecision !== b.hasDecision) return a.hasDecision ? -1 : 1;
        if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      });

    const requestedThreadId = typeof input?.threadId === 'string' ? input.threadId : null;
    const selectedThreadId =
      (requestedThreadId && threads.some((t) => t.id === requestedThreadId) ? requestedThreadId : null) ??
      decisions.find((d) => d.threadId && threads.some((t) => t.id === d.threadId))?.threadId ??
      activeExecutions.find((e) => threads.some((t) => t.id === e.threadId))?.threadId ??
      threads[0]?.id ??
      null;

    const activeThread = selectedThreadId ? await this.threadDetail({ threadId: selectedThreadId }) : null;
    const threadCatSet =
      activeThread?.activeCatIds && activeThread.activeCatIds.length > 0 ? new Set(activeThread.activeCatIds) : null;
    const webOrigin = await this.upstream.resolveWebOrigin().catch(() => 'http://127.0.0.1:3003');

    return {
      server: {
        ...this.serverStatus(),
        nativeConsoleUrl: `${webOrigin}/?uu_rot=cw`,
      },
      config: {
        holdToApproveMs: cfg.ok ? cfg.holdToApproveMs : 600,
        quickPhrases: cfg.ok ? cfg.quickPhrases : DEFAULT_QUICK_PHRASES,
      },
      counts: {
        decisions: decisions.length,
        running: activeExecutions.length,
      },
      decisions,
      activeExecutions,
      threads,
      cats: cats.list
        .filter((c) => c.available && (!threadCatSet || threadCatSet.has(c.catId)))
        .map((c) => ({
          ...c,
          avatarDataUrl: cats.avatarDataUrls.get(c.catId) ?? null,
        })),
      activeThread,
    };
  }

  async threadDetail(input = {}) {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    if (!threadId) throw new Error('请选择对话线程');
    const limit = Math.max(5, Math.min(40, Number(input?.limit ?? 20)));
    const before =
      typeof input?.before === 'string' && input.before ? `&before=${encodeURIComponent(input.before)}` : '';
    const cats = await this.#loadCats();
    const [threadInfo, msgRes] = await Promise.all([
      this.upstream.json('GET', `/api/threads/${encodeURIComponent(threadId)}`).catch(() => null),
      this.upstream.json('GET', `/api/messages?threadId=${encodeURIComponent(threadId)}&limit=${limit}${before}`),
    ]);
    const rawThreadCats = Array.isArray(threadInfo?.cats)
      ? threadInfo.cats
      : Array.isArray(threadInfo?.catIds)
        ? threadInfo.catIds
        : null;
    const activeCatIds = rawThreadCats
      ? rawThreadCats
          .map((item) =>
            typeof item === 'string'
              ? item
              : item && typeof item === 'object'
                ? String(item.catId ?? item.id ?? '')
                : '',
          )
          .filter(Boolean)
      : null;

    const catById = new Map(cats.list.map((c) => [c.catId, c]));
    const rawMessages = Array.isArray(msgRes?.messages) ? msgRes.messages : [];
    const messages = rawMessages
      .filter((m) => m && (m.lifecycle?.status !== 'processing' || String(m.content ?? '').trim()))
      .map((m) => {
        const senderId = String(m.catId ?? m.senderId ?? m.userId ?? '');
        const isUser = m.role === 'user' || (!m.catId && m.sender !== 'cat' && m.from?.kind !== 'agent');
        const cat = !isUser ? (catById.get(senderId) ?? catById.get(String(m.sender ?? ''))) : null;
        const resolvedCatId = cat?.catId ?? (isUser ? null : senderId || null);
        const shaped = splitCollapsibleContent(m.content ?? '');
        return {
          id: String(m.id ?? m.messageId ?? ''),
          role: isUser ? 'user' : 'cat',
          senderName: isUser ? '你' : (cat?.name ?? cats.names.get(senderId) ?? (senderId || '猫猫')),
          catId: resolvedCatId,
          family: cat?.family ?? 'ragdoll',
          hasAvatar: Boolean(cat?.hasAvatar),
          avatarDataUrl: resolvedCatId ? (cats.avatarDataUrls.get(resolvedCatId) ?? null) : null,
          timestamp: Number(m.timestamp ?? m.createdAt ?? 0),
          ...shaped,
        };
      });

    return {
      id: threadId,
      title: String(threadInfo?.title ?? '').trim() || '当前对话',
      hasMore: Boolean(msgRes?.hasMore),
      nextBefore: typeof msgRes?.historyPageCursor === 'string' ? msgRes.historyPageCursor : null,
      activeCatIds,
      messages,
    };
  }

  async routingPreview(input = {}) {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    const content = typeof input?.content === 'string' ? input.content : '';
    if (!threadId) return { targetCats: [], targetNames: [], reasonLabel: '请先选择对话' };
    const cats = await this.#loadCats();
    const res = await this.upstream
      .json('POST', '/api/routing/preview', { scope: 'thread', threadId, content })
      .catch(() => null);
    const targetCats = Array.isArray(res?.targetCats) ? res.targetCats.map(String) : [];
    return {
      targetCats,
      targetNames: targetCats.map((id) => cats.names.get(id) ?? id),
      reasonLabel: formatRoutingReason(res?.reason),
    };
  }

  async sendMessage(input = {}) {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    const content = typeof input?.content === 'string' ? input.content.trim() : '';
    const clientId = typeof input?.clientId === 'string' ? input.clientId.trim().toLowerCase() : '';
    if (!threadId) throw new Error('请先选择要推进的对话');
    if (!content) throw new Error('发送内容不能为空');
    if (!UUID_RE.test(clientId)) throw new Error('请求缺少幂等标识 clientId');
    const res = await this.upstream.request('POST', '/api/messages', {
      threadId,
      content,
      idempotencyKey: clientId,
    });
    if (res.status !== 200 && res.status !== 202) {
      const msg = res.body && typeof res.body === 'object' ? (res.body.error ?? res.body.message) : null;
      throw new Error(msg ? String(msg) : `发送未成功 (${res.status})`);
    }
    return {
      ok: true,
      clientId,
      messageId: res.body?.userMessageId ?? res.body?.messageId ?? null,
    };
  }

  async stopExecution(input = {}) {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    const executionId = typeof input?.executionId === 'string' ? input.executionId.trim() : '';
    const invocationId = typeof input?.invocationId === 'string' ? input.invocationId.trim() : '';
    const catId = typeof input?.catId === 'string' ? input.catId.trim() : '';
    if (!threadId || !executionId || !invocationId || !catId) {
      throw new Error('缺少中断运行所需的执行坐标');
    }
    await this.upstream.json(
      'POST',
      `/api/threads/${encodeURIComponent(threadId)}/executions/live/${encodeURIComponent(executionId)}/cancel`,
      { catId, expectedInvocationId: invocationId },
    );
    return { ok: true, executionId };
  }

  async readAvatar(catId) {
    const cats = await this.#loadCats();
    const avatarPath = cats.avatars.get(catId);
    if (!avatarPath) return null;
    return this.#fetchAvatarBytes(avatarPath);
  }

  /** Public connector state and the exact binding stored in our own config. */
  async wechatPersonalOverview(options = {}) {
    const { config, editFence } = await this.#readOwnConfig();
    let timingKnown = options.timingKnown;
    if (typeof timingKnown !== 'boolean') {
      if (config.timing === 'always') {
        timingKnown = true;
      } else {
        try {
          const probe = typeof this.displayProbe === 'function' ? await this.displayProbe() : null;
          timingKnown = typeof probe?.presence?.anyScreenUnlockedAndOpen === 'boolean';
        } catch {
          timingKnown = false;
        }
      }
    }
    const overview = await readWechatPersonalOverview(this.upstream, { config, timingKnown });
    return { ...overview, editFence };
  }

  /** Deliver one already-redacted reminder through the connector's exact target. */
  async deliverWechatNotice(payload, options = {}) {
    const config = await readPushConfig(this.host);
    if (!options.targetRef || !options.generation || config.channel !== 'wechat-personal' ||
        config.targetRef !== options.targetRef || config.generation !== options.generation) {
      return { sent: false, state: 'binding_changed' };
    }
    return deliverWechatPersonalNotice({
      upstream: this.upstream,
      config,
      payload,
      ...(typeof options.requestId === 'string' ? { requestId: options.requestId } : {}),
    });
  }

  async startWechatLogin() {
    return startWeixinLogin(this.upstream);
  }

  async pollWechatLogin() {
    return pollWeixinLogin(this.upstream);
  }

  async startWechatPairing() {
    return startWeixinPairing(this.upstream);
  }

  async pollWechatPairing(pairingId) {
    return pollWeixinPairing(this.upstream, pairingId);
  }

  async startWechatTest(input = {}) {
    const targetRef = typeof input.targetRef === 'string' ? input.targetRef.trim() : '';
    const generation = typeof input.generation === 'string' ? input.generation.trim() : '';
    if (!targetRef || !generation) throw new Error('请先选择要接收提醒的微信');
    const requestId =
      typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : randomUUID();
    return startWeixinReminderTest(this.upstream, { targetRef, generation, requestId });
  }

  async checkWechatTest(input = {}) {
    const targetRef = typeof input.targetRef === 'string' ? input.targetRef.trim() : '';
    const generation = typeof input.generation === 'string' ? input.generation.trim() : '';
    const testId = typeof input.testId === 'string' ? input.testId.trim() : '';
    if (!targetRef || !generation || !testId) return { test: null };
    const inspected = await readWeixinReminderInspection(this.upstream, { targetRef, generation, testId });
    return { test: inspected?.test ?? null };
  }

  #wechatPreferencesFromInput(input, current) {
    const read = (key, fallback) => (typeof input?.[key] === 'boolean' ? input[key] : fallback);
    return {
      timing: input?.timing === 'always' || input?.timing === 'leaving' ? input.timing : current.timing,
      confirmations: read('confirmations', current.confirmations !== false),
      mentions: read('mentions', current.mentions !== false),
      done: read('done', current.done !== false),
    };
  }

  #wechatPreferenceUpdates(preferences) {
    if (!preferences.confirmations && !preferences.mentions && !preferences.done) {
      throw new Error('至少选择一项提醒，或关闭微信提醒。');
    }
    return [
      { key: 'pushTiming', value: preferences.timing },
      { key: 'pushOnConfirmations', value: String(preferences.confirmations) },
      { key: 'pushOnMentions', value: String(preferences.mentions) },
      { key: 'pushOnDone', value: String(preferences.done) },
    ];
  }

  async #readOwnConfig() {
    const detail = await this.upstream.json('GET', `/api/plugin-manager/plugins/${UU_REMOTE_PLUGIN_ID}`);
    const plugin = detail?.plugin;
    const revision = plugin && Number.isInteger(plugin.lifecycleRevision) ? plugin.lifecycleRevision : null;
    if (!Number.isInteger(revision)) throw new Error('无法读取设置版本，请稍后重试');
    if (!Array.isArray(plugin.configFields)) throw new Error('无法读取设置，请稍后重试');
    const values = readPluginConfigValues(detail);
    const config = readPushConfigFromValues(values);
    const { channel, targetRef, generation } = config;
    return { revision, values, config, editFence: { revision, channel, targetRef, generation } };
  }

  async #readBackOwnConfig(updates, revision, attempts = 6) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        const detail = await this.#readOwnConfig();
        if (detail.revision !== revision) continue;
        const matches = (values) => updates.every(({ key, value }) => String(values[key]) === String(value));
        if (!matches(detail.values)) continue;
        // Never combine different fields from the persisted and live snapshots.
        const live = await Promise.all(updates.map(async ({ key }) => [key, await this.host.config.get(key)]));
        if (matches(Object.fromEntries(live)) && (await this.#readOwnConfig()).revision === revision) return true;
      } catch {
        // One unreadable snapshot cannot establish success.
      }
    }
    return false;
  }

  /**
   * Commit our own configuration with the Host's revision fence, then read it
   * back. A submitted write whose result cannot be verified is "pending", not
   * success and not a rollback.
   */
  async #commitWechatConfig(updates, editFence, { enable = false } = {}) {
    let detail;
    try {
      detail = await this.#readOwnConfig();
    } catch {
      return { state: 'failed', message: '保存前无法读取设置版本，请稍后重试。' };
    }
    if (!editFence || Object.entries(detail.editFence).some(([k, v]) => editFence[k] !== v) ||
        (!enable && detail.config.channel !== 'wechat-personal')) {
      return { state: 'conflict', message: '设置已在别处修改。请刷新当前设置后再操作。' };
    }
    try {
      await this.upstream.json(
        'POST',
        `/api/plugin-manager/plugins/${UU_REMOTE_PLUGIN_ID}/contributions/configuration`,
        { expectedRevision: editFence.revision, updates },
      );
    } catch (error) {
      const status = Number(error?.status ?? 0);
      if (status === 409) {
        return { state: 'conflict', message: '设置已在别处修改。请重新检查当前设置后再保存。' };
      }
      if (status >= 400 && status < 500) {
        return { state: 'failed', message: '没有保存成功，请检查设置后重试。' };
      }
      return { state: 'pending', message: '保存请求已发出，但还没有确认结果。正在重新读取设置…' };
    }
    const revision = editFence.revision + 1;
    const expected = readPushConfigFromValues({ ...detail.values, ...Object.fromEntries(updates.map(u => [u.key, u.value])) });
    const matched = await this.#readBackOwnConfig([
      ...updates,
      ...(!enable && expected.channel === 'wechat-personal' ? [
        { key: 'pushChannel', value: expected.channel },
        { key: 'wechatTargetRef', value: expected.targetRef },
        { key: 'wechatTargetGeneration', value: expected.generation },
      ] : []),
    ], revision);
    if (!matched) {
      return { state: 'pending', message: '保存请求已提交，但还没有读到新的设置。可以重新检查保存结果。' };
    }
    if (expected.channel === 'wechat-personal') {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300));
        const overview = await this.wechatPersonalOverview().catch(() => null);
        if (overview?.ready && overview.editFence.revision === revision &&
            overview.binding.targetRef === expected.targetRef && overview.binding.generation === expected.generation) {
          return { state: 'saved', binding: overview.binding, overview };
        }
      }
      return {
        state: 'pending',
        message: '设置已保存，正在等待微信连接器确认可用。可以重新检查保存结果。',
      };
    }
    return { state: 'saved' };
  }

  async saveWechatPreferences(input = {}) {
    const config = await readPushConfig(this.host);
    const preferences = this.#wechatPreferencesFromInput(input, {
      timing: config.timing,
      confirmations: config.notifyConfirmations,
      mentions: config.notifyMentions,
      done: config.notifyDone,
    });
    return this.#commitWechatConfig(this.#wechatPreferenceUpdates(preferences), input.editFence);
  }

  async confirmWechatReminder(input = {}) {
    const targetRef = typeof input.targetRef === 'string' ? input.targetRef.trim() : '';
    const generation = typeof input.generation === 'string' ? input.generation.trim() : '';
    const testId = typeof input.testId === 'string' ? input.testId.trim() : '';
    if (!targetRef || !generation || !testId) {
      return { state: 'failed', message: '请先发送一条测试提醒，收到后再确认。' };
    }
    // Check the edit fence before touching connector state. A stale window
    // must not revoke the currently active recipient only to discover that its
    // own UU configuration write can no longer succeed.
    let snap;
    try {
      snap = await this.#readOwnConfig();
    } catch {
      return { state: 'failed', message: '保存前无法读取设置版本，请稍后重试。' };
    }
    if (!input.editFence || Object.entries(snap.editFence).some(([key, value]) => input.editFence[key] !== value)) {
      return { state: 'conflict', message: '设置已在别处修改。请刷新当前设置后再操作。' };
    }
    let confirmed;
    try {
      confirmed = await confirmWeixinReminderTest(this.upstream, { testId, targetRef, generation });
    } catch (error) {
      return { state: 'failed', message: this.#friendlyWechatError(error) };
    }
    if (confirmed.state !== 'active' || confirmed.targetRef !== targetRef) {
      return { state: 'failed', message: '测试确认已失效，请重新发送测试提醒。' };
    }
    const nextGeneration = typeof confirmed.generation === 'string' ? confirmed.generation.trim() : '';
    if (!nextGeneration) {
      return { state: 'failed', message: '微信连接器没有返回新的授权版本，请重新发送测试提醒。' };
    }
    const config = await readPushConfig(this.host);
    let preferences;
    try {
      preferences = this.#wechatPreferencesFromInput(input.preferences, {
        timing: config.timing,
        confirmations: config.notifyConfirmations,
        mentions: config.notifyMentions,
        done: config.notifyDone,
      });
      const updates = [
        { key: 'pushChannel', value: 'wechat-personal' },
        { key: 'wechatTargetRef', value: targetRef },
        { key: 'wechatTargetGeneration', value: nextGeneration },
        { key: 'wechatTargetLabel', value: confirmed.label || '微信私聊' },
        ...this.#wechatPreferenceUpdates(preferences),
      ];
      const result = await this.#commitWechatConfig(updates, input.editFence, { enable: true });
      return { ...result, generation: nextGeneration };
    } catch (error) {
      return { state: 'failed', message: error instanceof Error ? error.message : '保存设置失败，请重试。' };
    }
  }

  async disableWechatReminder(input = {}) {
    return this.#commitWechatConfig([{ key: 'pushChannel', value: 'off' }], input.editFence);
  }

  async recheckWechatSave(input = {}) {
    const targetRef = typeof input.targetRef === 'string' ? input.targetRef.trim() : '';
    const expect = input.expect === 'off' ? 'off' : 'on';
    let overview;
    try {
      overview = await this.wechatPersonalOverview();
    } catch {
      return { state: 'pending', message: '暂时无法读取保存结果，请稍后重试。' };
    }
    const expected = input.expectedPreferences;
    const preferencesMatch = expected && typeof expected === 'object' &&
      (overview.preferences.timing === (expected.timing === 'always' ? 'always' : 'leaving') &&
        overview.preferences.confirmations === (expected.confirmations !== false) &&
        overview.preferences.mentions === (expected.mentions !== false) &&
        overview.preferences.done === (expected.done !== false));
    const fence = overview.editFence;
    const versionMatches = Number.isInteger(input.editFence?.revision) && fence?.revision === input.editFence.revision + 1;
    const matches = versionMatches && (expect === 'off'
      ? fence.channel === 'off' && fence.targetRef === input.editFence.targetRef && fence.generation === input.editFence.generation
      : overview.ready && overview.binding.state === 'active' && Boolean(targetRef) &&
        overview.binding.targetRef === targetRef && Boolean(overview.generation) &&
        overview.binding.generation === overview.generation && preferencesMatch);
    const stored = matches && await this.#readBackOwnConfig(expect === 'off'
      ? [{ key: 'pushChannel', value: 'off' }]
      : [
          { key: 'pushChannel', value: 'wechat-personal' },
          { key: 'wechatTargetRef', value: targetRef },
          { key: 'wechatTargetGeneration', value: overview.binding.generation },
          ...this.#wechatPreferenceUpdates(overview.preferences),
        ], fence.revision, 1);
    return {
      state: stored ? 'saved' : 'pending',
      binding: overview.binding,
      overview,
      message: stored ? '' : '还没有读到新的设置。可以继续检查，或回到上一步。',
    };
  }

  #friendlyWechatError(error) {
    const message = String(error?.message ?? '');
    if (/not confirmed|尚未通过测试/.test(message)) return '接收微信还没有通过测试确认，请重新发送测试提醒。';
    if (/test_invalid|test_expired|测试已失效|测试已过期/.test(message)) return '这条测试已失效，请重新发送测试提醒。';
    if (/needs_login|登录已失效/.test(message)) return '微信登录已失效，请重新扫码。';
    if (/auth_changed|登录已变化/.test(message)) return '微信登录已变化，请重新选择接收微信并测试。';
    if (/target_missing|接收微信已失效/.test(message)) return '接收微信已失效，请重新选择。';
    if (/temporarily_unavailable|暂时无法连接/.test(message)) return '暂时无法连接这个微信，请稍后再试。';
    if (/not declared|needs_update|版本过旧/.test(message)) return '微信连接器需要更新，请更新后再试。';
    return message ? message.split(/[\r\n]/, 1)[0].slice(0, 180) : '微信提醒操作没有完成，请稍后重试。';
  }

  dispose() {
    try {
      this.displayProbe?.dispose?.();
    } catch {
      /* probe shutdown is best effort */
    }
  }

  async dispatchRpc(op, payload = {}) {
    switch (op) {
      case 'dashboard':
        return this.dashboard(payload);
      case 'thread':
        return this.threadDetail(payload);
      case 'routing-preview':
        return this.routingPreview(payload);
      case 'send':
        return this.sendMessage(payload);
      case 'decide-approval':
        return decideHubApproval(this.upstream, payload);
      case 'respond-runtime':
        return respondRuntimeInteraction(this.upstream, payload);
      case 'resolve-mention':
        return resolveUserMention(this.upstream, payload);
      case 'stop-execution':
        return this.stopExecution(payload);
      case 'focus-window':
        return this.#enqueueWindowOp('focus-window', () => this.focusWindow(focusTitlePayload(payload)));
      case 'maximize-window':
        return this.#enqueueWindowOp('maximize-window', () => this.maximizeWindow(focusTitlePayload(payload)));
      case 'display-probe': {
        const result = await this.displayProbe();
        let autoRotateMode = 'phone-aspect';
        try {
          const configured = await this.host?.config?.get?.('autoRotateMode');
          if (configured === 'off' || configured === 'auto' || configured === 'phone-aspect') {
            autoRotateMode = configured;
          }
        } catch {
          /* configuration is optional; default to phone-aspect */
        }
        return { ...result, autoRotateMode, lastWindowFocus: this.lastWindowFocus };
      }
      case 'touch-keyboard': {
        if (!this.touchKeyboard) {
          return { ok: false, supported: false, visible: false, message: '触摸键盘控制器未启用' };
        }
        const action = typeof payload?.action === 'string' ? payload.action : 'status';
        return this.touchKeyboard.execute(action);
      }
      case 'ime-query': {
        if (!this.smartIme) return { displayPinyin: '', candidates: [] };
        const input = typeof payload?.input === 'string' ? payload.input : '';
        return this.smartIme.query(input);
      }
      case 'ime-pick': {
        if (!this.smartIme) return { ok: false };
        this.smartIme.recordPick(typeof payload?.text === 'string' ? payload.text : '');
        return { ok: true };
      }
      default:
        throw new Error(`未知的远程操作: ${String(op)}`);
    }
  }
}

function focusTitlePayload(payload) {
  const title = typeof payload?.title === 'string' ? payload.title.slice(0, 300) : '';
  return title ? { title } : {};
}
