/**
 * WeChat Personal Connector (iLink) notification bridge for official.uu-remote.
 *
 * UU does not call the connector's token or private state. It authors a normal
 * plugin message into the Clowder thread that the connector has bound to the
 * user's WeChat conversation; the connector's existing message subscription
 * relays that message back to WeChat.
 */

import { randomUUID } from 'node:crypto';

export const WECHAT_CONNECTOR_PLUGIN_ID = 'official.connector.weixin';
export const WECHAT_REMINDER_IDENTITY = 'uu-remote-reminder';

const WECHAT_THREAD_TITLE = /^wechat\s+/i;
const THREAD_LIST_LIMIT = 100;
const MAX_STATUS_THREADS = 8;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeThread(row) {
  if (!row || typeof row !== 'object') return null;
  const threadId = text(row.id ?? row.threadId);
  if (!threadId) return null;
  return {
    threadId,
    title: text(row.title) || '未命名会话',
    updatedAt: Number(row.updatedAt ?? row.createdAt ?? 0) || 0,
  };
}

/** The connector titles a newly bound thread `WeChat <externalConversationId>`. */
export function isWechatPersonalThread(thread) {
  return WECHAT_THREAD_TITLE.test(text(thread?.title));
}

async function readConnector(upstream) {
  try {
    const detail = await upstream.json(
      'GET',
      `/api/plugin-manager/plugins/${WECHAT_CONNECTOR_PLUGIN_ID}`,
    );
    const plugin = detail?.plugin;
    if (!plugin || typeof plugin !== 'object') {
      return {
        known: false,
        installed: false,
        enabled: false,
        running: false,
        configReady: false,
      };
    }
    return {
      known: true,
      installed: Boolean(text(plugin.installedVersion)),
      enabled: plugin.intent === 'enabled',
      running: plugin.live === 'running',
      configReady: plugin.config === 'ready',
    };
  } catch {
    return {
      known: false,
      installed: false,
      enabled: false,
      running: false,
      configReady: false,
    };
  }
}

async function readWechatThreads(upstream) {
  const result = await upstream.json('GET', `/api/threads?limit=${THREAD_LIST_LIMIT}`);
  const rows = Array.isArray(result?.threads) ? result.threads : [];
  return rows
    .map(normalizeThread)
    .filter(Boolean)
    .filter(isWechatPersonalThread)
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

/**
 * Public onboarding projection. Threads are discovered from the ordinary
 * owner-visible thread list; no connector private storage or token is read.
 */
export async function readWechatPersonalOverview(upstream, { configuredThreadId = '' } = {}) {
  const connector = await readConnector(upstream);
  let detected = [];
  let threadsKnown = true;
  try {
    detected = await readWechatThreads(upstream);
  } catch {
    threadsKnown = false;
  }

  const configured = text(configuredThreadId);
  const targets = detected.map(({ threadId, title }) => ({ threadId, title }));
  if (configured && !targets.some((thread) => thread.threadId === configured)) {
    targets.unshift({ threadId: configured, title: '已配置的微信通知会话' });
  }
  const selectedThreadId = configured || targets[0]?.threadId || '';
  const ready = Boolean(
    connector.installed &&
      connector.enabled &&
      connector.running &&
      selectedThreadId &&
      (configured || detected.length > 0),
  );

  return {
    known: connector.known,
    installed: connector.installed,
    enabled: connector.enabled,
    running: connector.running,
    configReady: connector.configReady,
    threadsKnown,
    threads: targets.slice(0, MAX_STATUS_THREADS),
    selectedThreadId,
    ready,
  };
}

async function resolveTarget(upstream, { threadId = '' } = {}) {
  const connector = await readConnector(upstream);
  if (!connector.known) {
    throw new Error('无法读取 WeChat Personal Connector 状态，请稍后重试');
  }
  if (!connector.installed) {
    throw new Error('请先安装并启用 WeChat Personal Connector');
  }
  if (!connector.enabled) {
    throw new Error('请先在插件设置中启用 WeChat Personal Connector');
  }
  if (!connector.running) {
    throw new Error('WeChat Personal Connector 尚未运行，请稍后重试');
  }

  let target = text(threadId);
  if (!target) {
    const threads = await readWechatThreads(upstream).catch(() => {
      throw new Error('无法读取微信通知会话，请稍后重试');
    });
    target = threads[0]?.threadId || '';
    if (!target) {
      throw new Error('请先在微信里给 WeChat Personal Connector 发一条消息，建立通知会话');
    }
  }
  return { threadId: target, connector };
}

/** Plain text for WeChat; external channels keep their existing Markdown payload. */
export function buildWechatReminderText(payload) {
  const explicit = text(payload?.wechatText);
  if (explicit) return explicit;
  const title = text(payload?.title) || '猫猫提醒';
  const summary = text(payload?.summary);
  return `【UU 远程】${title}${summary ? `\n${summary}` : ''}\n打开手机 UU 远程查看。`;
}

/**
 * Publish a plugin-authored message into the bound WeChat thread. No `wake` is
 * supplied: the message is relayed to WeChat, but does not invoke any cat.
 */
export async function deliverWechatPersonalNotice({
  host,
  upstream,
  payload,
  threadId = '',
}) {
  if (!host?.messaging || typeof host.messaging.send !== 'function') {
    throw new Error('当前 Clowder 版本不支持插件消息投递，请更新 Clowder 后重试');
  }
  const target = await resolveTarget(upstream, { threadId });
  const notice = buildWechatReminderText(payload);
  const receipt = await host.messaging.send({
    threadId: target.threadId,
    identity: WECHAT_REMINDER_IDENTITY,
    idempotencyKey: `uu-remote:${text(payload?.kind) || 'notice'}:${randomUUID()}`,
    payload: {
      provenance: {
        origin: { kind: 'plugin', instanceId: host.pluginInstanceId },
        epistemicStatus: 'observation',
      },
      elements: [{ elementId: 'notice', kind: 'text', payload: { text: notice } }],
    },
  });
  return {
    sent: true,
    threadId: target.threadId,
    messageId: receipt?.messageId ?? null,
  };
}
