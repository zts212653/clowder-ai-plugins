import { createHash } from 'node:crypto';

/**
 * Outbound-only mobile notifications for official.uu-remote.
 *
 * The notifier never opens a listener and never forwards the Host API. WeChat
 * reminders call the connector's owner-local, exact-target operation; other
 * channels keep their explicit external HTTPS/API configuration.
 */

const CHANNELS = new Set([
  'off',
  'wechat-personal',
  'wxpusher',
  'ntfy',
  'serverchan',
  'serverchan3',
  'wecom',
]);
const DEFAULT_DEEP_LINK = 'uuremote://';
const MAX_SEEN_DECISIONS = 500;
const MAX_SUMMARY_CHARS = 120;
const MIN_DONE_BUSY_MS = 10_000;
const DONE_QUIESCENCE_MS = 16_000;
const DONE_COOLDOWN_MS = 300_000;

const BLOCKED_HOSTS = new Set(['localhost', '0.0.0.0', '::', '::1', '[::1]', '169.254.169.254']);

function isBlockedIpv4(host) {
  return (
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host)
  );
}

/** Reject loopback, link-local and private destinations before any fetch. */
export function assertSafeExternalHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error('推送目标地址不是合法 URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('推送目标地址必须使用 https:// 协议');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.local') ||
    isBlockedIpv4(host) ||
    host.startsWith('127.') ||
    host.startsWith('169.254.')
  ) {
    throw new Error(`安全策略拒绝向内网或本机地址发送推送: ${host}`);
  }
  return parsed.href;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function oneLine(value, max = MAX_SUMMARY_CHARS) {
  const line = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function channelLabel(channel) {
  return (
    {
      wxpusher: 'WxPusher',
      ntfy: 'ntfy',
      'wechat-personal': '微信个人连接器',
      serverchan: '微信通知（Server酱 Turbo）',
      serverchan3: 'Server酱³',
      wecom: '企业微信',
    }[channel] ?? channel
  );
}

export function readPushConfigFromValues(values, secret) {
  const rawChannel = text(values?.pushChannel) || 'off';
  const channel = CHANNELS.has(rawChannel) ? rawChannel : 'off';
  const pushEvents = text(values?.pushEvents) || 'decisions_and_done';
  const legacyAllowsDone = pushEvents !== 'decisions_only';
  const readBoolean = (key, fallback) => {
    const value = values?.[key];
    if (value === 'true' || value === 'false') return value === 'true';
    return typeof value === 'boolean' ? value : fallback;
  };
  return {
    channel,
    target: text(values?.pushTarget),
    secret: text(secret),
    pushEvents:
      pushEvents === 'decisions_only' || pushEvents === 'decisions_and_single_done'
        ? pushEvents
        : 'decisions_and_done',
    targetRef: text(values?.wechatTargetRef),
    generation: text(values?.wechatTargetGeneration),
    targetLabel: text(values?.wechatTargetLabel),
    legacyThread: text(values?.wechatThread),
    timing: text(values?.pushTiming) === 'always' ? 'always' : 'leaving',
    notifyConfirmations: readBoolean('pushOnConfirmations', true),
    notifyMentions: readBoolean('pushOnMentions', true),
    notifyDone: readBoolean('pushOnDone', legacyAllowsDone),
    uuDeepLink: text(values?.uuDeepLink) || DEFAULT_DEEP_LINK,
  };
}

export async function readPushConfig(host) {
  const keys = [
    'pushChannel',
    'pushTarget',
    'pushEvents',
    'uuDeepLink',
    'pushTiming',
    'pushOnConfirmations',
    'pushOnMentions',
    'pushOnDone',
    'wechatTargetRef',
    'wechatTargetGeneration',
    'wechatTargetLabel',
    'wechatThread',
  ];
  const values = {};
  for (const key of keys) {
    values[key] = await host.config.get(key).catch(() => undefined);
  }
  const secret = await host.secrets.get('pushSecret').catch(() => undefined);
  return readPushConfigFromValues(values, secret);
}

function requireValue(value, label) {
  if (!value) throw new Error(`请先填写${label}`);
  return value;
}

async function postJson(fetchImpl, url, body, extraHeaders = {}) {
  const safeUrl = assertSafeExternalHttpsUrl(url);
  const res = await fetchImpl(safeUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  const raw = await res.text();
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    /* non-JSON error bodies are reported by status below */
  }
  return { res, parsed, raw };
}

function parseNtfyTarget(target) {
  const raw = requireValue(target, 'ntfy 频道名或完整服务地址');
  if (/^https:\/\//i.test(raw)) {
    const parsed = new URL(assertSafeExternalHttpsUrl(raw));
    const topic = parsed.pathname.split('/').filter(Boolean)[0];
    if (!topic) throw new Error('ntfy 服务地址必须包含频道名，例如 https://ntfy.sh/my-topic');
    return { origin: parsed.origin, topic };
  }
  if (raw.includes('://')) throw new Error('ntfy 地址必须使用 https://');
  return { origin: 'https://ntfy.sh', topic: raw };
}

function serverChanUrl(secret) {
  const key = requireValue(secret, 'Server酱 SendKey');
  const turbo = /^sctp(\d+)t[a-zA-Z0-9]+$/.exec(key);
  if (turbo) return `https://${turbo[1]}.push.ft07.com/send/${encodeURIComponent(key)}.send`;
  return `https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`;
}

function resolveWecomUrl(config) {
  const secret = text(config.secret);
  const fallback = text(config.target);
  const raw = secret.startsWith('https://') ? secret : fallback;
  const url = requireValue(raw, '企业微信机器人 Webhook URL');
  const parsed = new URL(assertSafeExternalHttpsUrl(url));
  if (parsed.hostname.toLowerCase() !== 'qyapi.weixin.qq.com') {
    throw new Error('企业微信推送只允许 qyapi.weixin.qq.com 域名');
  }
  return parsed.href;
}

async function sendWxPusher(config, payload, fetchImpl) {
  const appToken = requireValue(config.secret, 'WxPusher AppToken');
  const uids = requireValue(config.target, 'WxPusher UID')
    .split(',')
    .map((uid) => uid.trim())
    .filter(Boolean);
  if (uids.length === 0) throw new Error('请先填写 WxPusher UID');
  const result = await postJson(fetchImpl, 'https://wxpusher.zjiecode.com/api/send/message', {
    appToken,
    summary: payload.title,
    content: payload.markdown,
    contentType: 3,
    uids,
  });
  if (result.res.status !== 200 || result.parsed?.code !== 1000) {
    throw new Error(`WxPusher 推送失败（HTTP ${result.res.status}）`);
  }
}

/** Public Clowder app icon used when no cat-specific icon is available. */
export const CLOWDER_PUSH_ICON =
  'https://raw.githubusercontent.com/zts212653/clowder-ai/main/desktop/assets/icon.png';

const PUSH_ICON_BASE =
  'https://raw.githubusercontent.com/EdgarR1170/clowder-ai-plugins/feat/uu-remote/packages/uu-remote/assets/push-icons/';

/** Low-res avatar strips committed with the plugin; keys are sorted cat ids. */
const KNOWN_PUSH_ICON_KEYS = new Set([
  'dsh-desktop',
  'kimi',
  'workbuddy',
  'dsh-desktop+kimi',
  'dsh-desktop+workbuddy',
  'kimi+workbuddy',
  'dsh-desktop+kimi+workbuddy',
]);

export function pushIconFor(catIds) {
  const ids = [...new Set((Array.isArray(catIds) ? catIds : []).map((id) => String(id ?? '').trim()).filter(Boolean))].sort();
  if (ids.length === 0) return CLOWDER_PUSH_ICON;
  const key = ids.join('+');
  return KNOWN_PUSH_ICON_KEYS.has(key) ? `${PUSH_ICON_BASE}${key}.jpg` : CLOWDER_PUSH_ICON;
}

async function sendNtfy(config, payload, fetchImpl) {
  const { origin, topic } = parseNtfyTarget(config.target);
  const body = {
    topic,
    title: payload.title,
    message: payload.summary,
    priority: payload.kind === 'done' ? 3 : 4,
    icon: payload.icon || CLOWDER_PUSH_ICON,
  };
  if (config.uuDeepLink) {
    body.click = config.uuDeepLink;
    body.actions = [{ action: 'view', label: '打开 UU 远程', url: config.uuDeepLink, clear: true }];
  }
  const headers = config.secret ? { authorization: `Bearer ${config.secret}` } : {};
  const result = await postJson(fetchImpl, `${origin}/`, body, headers);
  if (result.res.status < 200 || result.res.status >= 300) {
    throw new Error(`ntfy 推送失败（HTTP ${result.res.status}）`);
  }
}

async function sendServerChan(config, payload, fetchImpl) {
  const result = await postJson(fetchImpl, serverChanUrl(config.secret), {
    title: payload.title,
    desp: payload.markdown,
    short: payload.summary,
  });
  if (result.res.status !== 200 || result.parsed?.code !== 0) {
    const code = result.parsed && result.parsed.code !== undefined ? ` / code ${result.parsed.code}` : '';
    const detail =
      result.parsed && typeof result.parsed === 'object'
        ? String(result.parsed.message ?? result.parsed.msg ?? '').slice(0, 160)
        : '';
    throw new Error(`Server酱推送失败（HTTP ${result.res.status}${code}）${detail ? `：${detail}` : ''}`);
  }
}

async function sendWecom(config, payload, fetchImpl) {
  const result = await postJson(fetchImpl, resolveWecomUrl(config), {
    msgtype: 'markdown',
    markdown: { content: `**${payload.title}**\n${payload.markdown}` },
  });
  if (result.res.status !== 200 || result.parsed?.errcode !== 0) {
    throw new Error(`企业微信推送失败（HTTP ${result.res.status}）`);
  }
}

/** Deliver one already-redacted payload through the selected channel. */
export async function deliverPush(config, payload, fetchImpl = globalThis.fetch) {
  if (config.channel === 'off') throw new Error('手机推送通道未开启');
  if (config.channel === 'wechat-personal') {
    throw new Error('微信个人连接器通道需要通过宿主插件消息发送，不能走外部 HTTP 推送');
  }
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch');
  if (config.channel === 'wxpusher') return sendWxPusher(config, payload, fetchImpl);
  if (config.channel === 'ntfy') return sendNtfy(config, payload, fetchImpl);
  if (config.channel === 'serverchan') return sendServerChan(config, payload, fetchImpl);
  if (config.channel === 'serverchan3') return sendServerChan(config, payload, fetchImpl);
  if (config.channel === 'wecom') return sendWecom(config, payload, fetchImpl);
  throw new Error(`不支持的推送通道: ${config.channel}`);
}

export function buildDecisionPayload(decisions) {
  const items = decisions.slice(0, 3);
  const hasConfirmation = items.some((item) => !item.kind || item.kind === 'approval' || item.kind === 'question');
  const hasMention = items.some((item) => item.kind === 'mention');
  // Every channel gets only the category and a generic return instruction.
  // Task names, summaries and approval credentials stay in Clowder.
  const categoryText =
    hasConfirmation && hasMention
      ? '【UU 远程】猫猫需要你确认，并在一条消息里 @ 了你。请回到 Clowder 查看。'
      : hasMention
        ? '【UU 远程】猫猫 @ 了你，请回到 Clowder 查看。'
        : '【UU 远程】猫猫需要你确认，请回到 Clowder 查看。';
  const title =
    hasConfirmation && hasMention
      ? '猫猫需要你确认，并 @ 了你'
      : hasMention
        ? '猫猫 @ 了你'
        : '猫猫需要你确认';
  const summary = '请回到 Clowder 查看。';
  return {
    kind: 'decision',
    title,
    summary,
    markdown: `### ${title}\n${summary}`,
    wechatText: categoryText,
    icon: pushIconFor(items.map((item) => item.catId).filter(Boolean)),
  };
}

export function buildDonePayload(meta) {
  const title = '猫猫完成了长任务';
  const summary = '请回到 Clowder 查看结果。';
  return {
    kind: 'done',
    title,
    summary,
    markdown: `### ${title}\n${summary}`,
    wechatText: '【UU 远程】猫猫完成了长任务，请回到 Clowder 查看结果。',
    icon: pushIconFor(meta.catIds),
  };
}

export function buildTestPayload(config) {
  const label = channelLabel(config.channel);
  return {
    kind: 'test',
    title: '✦ 推送测试 · 已连通',
    summary: '手机推送通道已连通，点开 UU 远程继续。',
    wechatText: '【UU 远程】这是一条测试提醒。请回到 Clowder 确认是否收到。',
    markdown: [
      '### 推送测试 · 已连通',
      `- **通道**：${label}`,
      '- **状态**：配置已生效',
      '',
      '> 打开手机「网易 UU 远程」即可继续。',
    ].join('\n'),
  };
}

function trimSeen(seen) {
  while (seen.size > MAX_SEEN_DECISIONS) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

/**
 * Edge-triggered monitor. The first snapshot is always a silent baseline, so a
 * restart or a config edit never replays the whole pending inbox.
 */
export class PushMonitor {
  constructor({
    host,
    service,
    displayProbe = null,
    fetchImpl = globalThis.fetch,
    pollIntervalMs = 8_000,
    now = Date.now,
  }) {
    this.host = host;
    this.service = service;
    this.displayProbe =
      typeof displayProbe === 'function'
        ? displayProbe
        : typeof service?.displayProbe === 'function'
          ? service.displayProbe
          : null;
    this.fetchImpl = fetchImpl;
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 8_000);
    this.now = now;
    this.config = null;
    this.timer = null;
    this.running = false;
    this.initialized = false;
    this.seenDecisionIds = new Set();
    this.busyRunStartedAt = null;
    this.idleSince = null;
    this.busyMeta = this.#emptyBusyMeta();
    this.runs = new Map();
    this.lastDonePushAt = new Map();
  }

  #emptyBusyMeta() {
    return {
      catNames: new Set(),
      catIds: new Set(),
      threadId: null,
      threadTitle: null,
      threadKey: null,
      threadKeys: new Set(),
    };
  }

  async start() {
    this.config = await readPushConfig(this.host);
    this.runs.clear();
    await this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  async reload() {
    this.config = await readPushConfig(this.host);
    this.initialized = false;
    this.busyRunStartedAt = null;
    this.idleSince = null;
    this.busyMeta = this.#emptyBusyMeta();
    this.runs.clear();
    await this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    this.runs.clear();
  }

  async #snapshot() {
    if (typeof this.service.snapshotForPush !== 'function') return { decisions: [], activeExecutions: [] };
    return this.service.snapshotForPush();
  }

  async #notify(payload, requestId, origin) {
    if (!origin || origin !== this.config || origin.channel === 'off') return false;
    try {
      if (this.config.channel === 'wechat-personal') {
        if (typeof this.service?.deliverWechatNotice !== 'function') {
          throw new Error('微信个人连接器发送器不可用');
        }
        const delivery = await this.service.deliverWechatNotice(payload, {
          requestId, targetRef: origin.targetRef, generation: origin.generation,
        });
        return delivery?.sent === true;
      }
      await deliverPush(this.config, payload, this.fetchImpl);
      return true;
    } catch (error) {
      this.host.log?.('warn', 'uu-remote push failed', {
        channel: this.config.channel,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async #autoTiming() {
    if (this.config?.timing === 'always') return { suppressed: false, known: true };
    if (typeof this.displayProbe !== 'function') return { suppressed: false, known: false };
    try {
      const probe = await this.displayProbe();
      const unlockedAndOpen = probe?.presence?.anyScreenUnlockedAndOpen;
      if (typeof unlockedAndOpen !== 'boolean') return { suppressed: false, known: false };
      return { suppressed: unlockedAndOpen, known: true };
    } catch {
      // An unavailable screen probe must not silently make the user think
      // notifications are suppressed. Send, and expose the unknown state.
      return { suppressed: false, known: false };
    }
  }

  #wantsDecision(decision) {
    if (decision?.kind === 'mention') return this.config?.notifyMentions !== false;
    return this.config?.notifyConfirmations !== false;
  }

  #requestId(kind, values) {
    const digest = createHash('sha256').update(values.join('\0'), 'utf8').digest('hex').slice(0, 32);
    return `uu-${kind}-${digest}`;
  }

  #resetBusy() {
    this.busyRunStartedAt = null;
    this.idleSince = null;
    this.busyMeta = this.#emptyBusyMeta();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const origin = this.config;
      const snapshot = await this.#snapshot();
      if (origin !== this.config) return;
      const decisions = Array.isArray(snapshot?.decisions) ? snapshot.decisions : [];
      const active = Array.isArray(snapshot?.activeExecutions) ? snapshot.activeExecutions : [];
      const now = this.now();

      if (!this.initialized) {
        for (const decision of decisions) {
          if (decision?.id) this.seenDecisionIds.add(String(decision.id));
        }
        trimSeen(this.seenDecisionIds);
        if (active.length > 0) this.#markBusy(active, now);
        this.#trackRuns(active, now);
        this.initialized = true;
        return;
      }

      const fresh = decisions.filter((decision) => decision?.id && !this.seenDecisionIds.has(String(decision.id)));
      for (const decision of fresh) this.seenDecisionIds.add(String(decision.id));
      trimSeen(this.seenDecisionIds);
      const wanted = fresh.filter((decision) => this.#wantsDecision(decision));

      if (wanted.length > 0 && this.config?.channel !== 'off') {
        const timing = await this.#autoTiming();
        if (timing.suppressed) {
          this.#resetBusy();
        } else {
          await this.#notify(
            buildDecisionPayload(wanted),
            this.#requestId('decision', wanted.map((decision) => String(decision.id)).sort()),
            origin,
          );
        }
      }

      if (origin !== this.config) return;
      if (this.config?.notifyDone !== false && this.config?.pushEvents === 'decisions_and_single_done') {
        await this.#flushFinishedRuns(active, now, origin);
        if (origin !== this.config) return;
      }
      this.#trackRuns(active, now);

      if (active.length > 0) {
        this.#markBusy(active, now);
        this.idleSince = null;
        return;
      }

      if (decisions.length > 0) {
        this.idleSince = null;
        return;
      }

      if (this.busyRunStartedAt === null) {
        this.idleSince = null;
        return;
      }

      if (this.idleSince === null) this.idleSince = now;
      if (now - this.idleSince < DONE_QUIESCENCE_MS) return;

      const shouldNotifyDone =
        this.config?.notifyDone !== false && this.config?.pushEvents !== 'decisions_and_single_done';
      const busyMs = now - this.busyRunStartedAt;
      const threadKeys = this.busyMeta.threadKeys.size > 0 ? [...this.busyMeta.threadKeys] : ['unknown'];
      const coolingDown = threadKeys.some((key) => {
        const lastDoneAt = this.lastDonePushAt.get(key);
        return typeof lastDoneAt === 'number' && now - lastDoneAt < DONE_COOLDOWN_MS;
      });

      if (shouldNotifyDone && busyMs >= MIN_DONE_BUSY_MS && !coolingDown) {
        const timing = await this.#autoTiming();
        if (!timing.suppressed) {
          const delivered = await this.#notify(
            buildDonePayload({
              catNames: [...this.busyMeta.catNames],
              catIds: [...this.busyMeta.catIds],
              threadTitle: this.busyMeta.threadTitle,
            }),
            this.#requestId('done', [String(this.busyRunStartedAt), ...threadKeys].sort()),
            origin,
          );
          if (delivered) {
            for (const key of threadKeys) this.lastDonePushAt.set(key, now);
          }
        }
      }
      this.#resetBusy();
    } catch (error) {
      this.host.log?.('warn', 'uu-remote push monitor failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.running = false;
    }
  }

  #runKey(execution) {
    const executionId = execution?.executionId ? String(execution.executionId) : '';
    if (executionId) return executionId;
    const catId = execution?.catId ? String(execution.catId) : '';
    const threadId = execution?.threadId ? String(execution.threadId) : '';
    return catId && threadId ? `${catId}:${threadId}` : '';
  }

  #trackRuns(active, now) {
    for (const execution of active) {
      const key = this.#runKey(execution);
      if (!key) continue;
      const tracked = this.runs.get(key);
      if (tracked) {
        if (execution.catName) tracked.catNames.add(oneLine(execution.catName, 40));
        if (execution.catId) tracked.catIds.add(String(execution.catId));
        if (!tracked.threadTitle && execution.threadTitle) {
          tracked.threadTitle = oneLine(execution.threadTitle, 80);
        }
        continue;
      }
      this.runs.set(key, {
        startedAt: now,
        catNames: new Set(execution.catName ? [oneLine(execution.catName, 40)] : []),
        catIds: new Set(execution.catId ? [String(execution.catId)] : []),
        threadTitle: execution.threadTitle ? oneLine(execution.threadTitle, 80) : null,
        threadKey:
          (execution.threadId && `id:${oneLine(execution.threadId, 100)}`) ||
          (execution.threadTitle && `title:${oneLine(execution.threadTitle, 80)}`) ||
          null,
      });
    }
  }

  async #flushFinishedRuns(active, now, origin) {
    if (this.config?.notifyDone === false) return;
    const current = new Set(active.map((execution) => this.#runKey(execution)).filter(Boolean));
    for (const [key, tracked] of [...this.runs]) {
      if (origin !== this.config) return;
      if (current.has(key)) continue;
      this.runs.delete(key);
      if (now - tracked.startedAt < MIN_DONE_BUSY_MS) continue;
      const threadKey = tracked.threadKey || `run:${key}`;
      const lastDoneAt = this.lastDonePushAt.get(threadKey);
      if (typeof lastDoneAt === 'number' && now - lastDoneAt < DONE_COOLDOWN_MS) continue;
      const timing = await this.#autoTiming();
      if (timing.suppressed) continue;
      const delivered = await this.#notify(
        buildDonePayload({
          catNames: [...tracked.catNames],
          catIds: [...tracked.catIds],
          threadTitle: tracked.threadTitle,
        }),
        this.#requestId('done', [key, String(tracked.startedAt)]),
        origin,
      );
      if (delivered) this.lastDonePushAt.set(threadKey, now);
    }
  }

  #markBusy(active, now) {
    if (this.busyRunStartedAt === null) this.busyRunStartedAt = now;
    for (const execution of active) {
      if (execution?.catName) this.busyMeta.catNames.add(oneLine(execution.catName, 40));
      if (execution?.catId) this.busyMeta.catIds.add(String(execution.catId));
      if (!this.busyMeta.threadId && execution?.threadId) {
        this.busyMeta.threadId = oneLine(execution.threadId, 100);
      }
      if (!this.busyMeta.threadTitle && execution?.threadTitle) {
        this.busyMeta.threadTitle = oneLine(execution.threadTitle, 80);
      }
      const threadKey =
        (execution?.threadId && `id:${oneLine(execution.threadId, 100)}`) ||
        (execution?.threadTitle && `title:${oneLine(execution.threadTitle, 80)}`) ||
        null;
      if (threadKey) this.busyMeta.threadKeys.add(threadKey);
    }
    this.busyMeta.threadKey =
      this.busyMeta.threadKeys.size > 0 ? this.busyMeta.threadKeys.values().next().value : null;
  }
}

export async function sendTestPush(host, fetchImpl = globalThis.fetch) {
  const config = await readPushConfig(host);
  const payload = buildTestPayload(config);
  if (config.channel === 'wechat-personal') {
    // WeChat tests carry a one-time code and must be confirmed in the
    // connector flow. There is no unconfirmed test shortcut here.
    throw new Error('请打开左侧「带猫出门」发送微信测试提醒，并在收到后确认。');
  }
  await deliverPush(config, payload, fetchImpl);
  return `✅ 测试推送已发送至 ${channelLabel(config.channel)}，请查看手机通知栏！`;
}

export { channelLabel };
