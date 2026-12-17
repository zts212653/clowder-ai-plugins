import { randomUUID } from 'node:crypto';

/**
 * UU Remote's interface to the WeChat Personal Connector's reminder capability.
 *
 * The connector owns login, private-chat identity, test credentials and
 * per-delivery authorization. UU stores only an opaque target reference, the
 * generation it belongs to and the user's confirmed preferences. There is no
 * thread-title discovery and no fallback to "latest" conversations.
 */

export const WECHAT_CONNECTOR_PLUGIN_ID = 'official.connector.weixin';
export const WECHAT_REMINDER_OPERATION = 'weixin_reminder';
export const UU_REMOTE_PLUGIN_ID = 'official.uu-remote';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function buildWechatReminderText(payload) {
  const explicit = text(payload?.wechatText);
  if (explicit) return explicit;
  return '【UU 远程】猫猫在等你，请回到 Clowder 查看。';
}

export function wechatPreferences(config = {}) {
  return {
    timing: config.timing === 'always' ? 'always' : 'leaving',
    confirmations: config.notifyConfirmations !== false,
    mentions: config.notifyMentions !== false,
    done: config.notifyDone !== false,
  };
}

async function readConnector(upstream) {
  try {
    const detail = await upstream.json('GET', `/api/plugin-manager/plugins/${WECHAT_CONNECTOR_PLUGIN_ID}`);
    const plugin = detail?.plugin;
    if (!plugin || typeof plugin !== 'object') {
      return {
        known: false,
        installed: false,
        enabled: false,
        running: false,
        configReady: false,
        installedVersion: null,
        availableVersion: null,
      };
    }
    return {
      known: true,
      installed: Boolean(text(plugin.installedVersion)),
      enabled: plugin.intent === 'enabled',
      running: plugin.live === 'running',
      configReady: plugin.config === 'ready',
      installedVersion: text(plugin.installedVersion) || null,
      availableVersion: text(plugin.availableVersion) || null,
    };
  } catch (error) {
    const missing =
      Number(error?.status ?? 0) === 404 ||
      /\b404\b/.test(String(error?.message ?? ''));
    return {
      // A 404 on the plugin detail is a definite "not installed"; a
      // transport failure is unknown and must not turn into a guided install.
      known: missing,
      installed: false,
      enabled: false,
      running: false,
      configReady: false,
      installedVersion: null,
      availableVersion: null,
    };
  }
}

async function invokeAction(upstream, operation, action, input = {}) {
  const response = await upstream.json(
    'POST',
    `/api/plugins/${WECHAT_CONNECTOR_PLUGIN_ID}/actions/${operation}/${action}`,
    { source: 'uu-remote', ...input },
  );
  return response;
}

/** Result payload for the connector's row actions (the Host wraps it in data). */
async function callNotification(upstream, action, input = {}) {
  const response = await invokeAction(upstream, WECHAT_REMINDER_OPERATION, action, input);
  const result = response?.data?.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('微信连接器返回了无法识别的结果');
  }
  return result;
}

function capabilityFailure(error) {
  const status = Number(error?.status ?? 0);
  const message = String(error?.message ?? '');
  if (status === 404 || /not declared|does not declare|not found/i.test(message)) return 'unsupported';
  return 'unavailable';
}

function friendlyInspectionError(kind, error) {
  if (kind === 'unsupported') return '微信连接器版本过旧，需要更新后才能确认接收微信。';
  void error;
  return '暂时无法检查微信连接，请稍后重新检查。';
}

function targetById(inspection, targetRef) {
  const targets = Array.isArray(inspection?.targets) ? inspection.targets : [];
  return targets.find((target) => text(target?.targetRef) === targetRef) || null;
}

function paused(reason, message, config) {
  return {
    state: 'paused',
    ready: false,
    reason,
    message,
    targetRef: text(config.targetRef),
    generation: text(config.generation),
    label: text(config.targetLabel),
  };
}

/**
 * Read one coherent reminder state. A failure to read the connector is never
 * treated as "not installed" or "ready": the selected binding stays paused.
 */
export async function readWechatPersonalOverview(
  upstream,
  { config = {}, timingKnown = true } = {},
) {
  const connector = await readConnector(upstream);
  const inUse = config.channel === 'wechat-personal';
  let inspection = null;
  let capability = 'unknown';
  let inspectionError = '';
  if (connector.installed && connector.enabled && connector.running) {
    try {
      inspection = await callNotification(upstream, 'inspect', {
        ...(text(config.targetRef) ? { targetRef: text(config.targetRef) } : {}),
        ...(text(config.generation) ? { generation: text(config.generation) } : {}),
      });
      capability = 'supported';
    } catch (error) {
      capability = capabilityFailure(error);
      inspectionError = friendlyInspectionError(capability, error);
    }
  }
  const loggedIn = inspection?.loggedIn === true;
  const targets = loggedIn && Array.isArray(inspection?.targets)
    ? inspection.targets
        .filter((target) => target && typeof target.targetRef === 'string' && typeof target.label === 'string')
        .map((target) => ({
          targetRef: target.targetRef,
          label: target.label,
          shortId: typeof target.shortId === 'string' ? target.shortId : target.targetRef.slice(-4).toUpperCase(),
          available: target.available !== false,
          generation: text(inspection.generation),
        }))
    : [];
  const preferences = wechatPreferences(config);
  const legacyThreadConfigured = Boolean(text(config.legacyThread));

  let binding;
  if (!inUse) {
    binding = {
      state: 'off',
      ready: false,
      reason: null,
      message: '',
      targetRef: text(config.targetRef),
      generation: text(config.generation),
      label: text(config.targetLabel),
    };
  } else if (!connector.known || !connector.installed) {
    binding = paused('connector_missing', '还没有安装微信连接器。', config);
  } else if (!connector.enabled) {
    binding = paused('connector_disabled', '需要先启用微信连接器。', config);
  } else if (!connector.running) {
    binding = paused('connector_stopped', '微信连接器暂时没有运行。', config);
  } else if (capability === 'unsupported') {
    binding = paused('needs_update', inspectionError, config);
  } else if (capability === 'unavailable' || !inspection) {
    binding = paused('temporarily_unavailable', inspectionError || '暂时无法检查微信连接。', config);
  } else if (!text(config.targetRef) || !text(config.generation)) {
    binding = legacyThreadConfigured
      ? paused('legacy_unconfirmed', '旧版按会话转发的设置已停用，请确认接收微信。', config)
      : paused('needs_target', '请选择接收微信并发送测试。', config);
  } else if (!loggedIn) {
    binding = paused('needs_login', '微信登录已失效，请重新扫码。', config);
  } else {
    const state = inspection?.binding?.state;
    const current = targetById(inspection, text(config.targetRef));
    if (state === 'active' && current) {
      if (!current.available) {
        binding = paused('temporarily_unavailable', '暂时无法连接这个微信，请稍后再试。', config);
      } else if (!connector.configReady) {
        binding = paused('temporarily_unavailable', '微信连接器配置暂未就绪，请稍后重新检查。', config);
      } else {
        binding = {
          state: 'active',
          ready: true,
          reason: null,
          message: '',
          targetRef: text(config.targetRef),
          generation: text(config.generation),
          label: text(current.label),
        };
      }
    } else if (state === 'auth_changed') {
      binding = paused('auth_changed', '微信登录已变化，请重新选择接收微信并测试。', config);
    } else if (state === 'target_missing') {
      binding = paused('target_missing', '原来的接收微信已失效，请重新选择。', config);
    } else if (state === 'not_confirmed') {
      binding = paused('not_confirmed', '接收微信还没有通过测试确认。', config);
    } else if (state === 'needs_login') {
      binding = paused('needs_login', '微信登录已失效，请重新扫码。', config);
    } else {
      binding = paused('temporarily_unavailable', '暂时无法连接这个微信，请稍后再试。', config);
    }
  }

  return {
    known: connector.known,
    installed: connector.installed,
    enabled: connector.enabled,
    running: connector.running,
    configReady: connector.configReady,
    capable: capability === 'supported',
    capability,
    installedVersion: connector.installedVersion,
    availableVersion: connector.availableVersion,
    needsUpdate: capability === 'unsupported',
    inspectionAvailable: inspection !== null,
    inspectionError,
    loggedIn,
    targets,
    generation: text(inspection?.generation),
    binding,
    ready: inUse && binding.ready === true,
    inUse,
    preferences,
    timingKnown: preferences.timing === 'always' ? true : timingKnown,
    legacyThreadConfigured,
    otherChannel:
      !inUse && config.channel && config.channel !== 'off' ? config.channel : null,
  };
}

export async function startWeixinPairing(upstream) {
  const pairing = await callNotification(upstream, 'pair-start', {});
  if (typeof pairing.pairingId !== 'string' || !/^\d{6}$/.test(String(pairing.code))) {
    throw new Error('微信连接器没有返回可用的绑定口令');
  }
  return {
    pairingId: pairing.pairingId,
    code: pairing.code,
    expiresAt: Number(pairing.expiresAt) || Date.now() + 5 * 60_000,
  };
}

export async function pollWeixinPairing(upstream, pairingId) {
  const result = await callNotification(upstream, 'poll-pairing', { pairingId: text(pairingId) });
  if (result.state === 'paired' && typeof result.targetRef === 'string') {
    return { state: 'paired', targetRef: result.targetRef, label: text(result.label) };
  }
  return {
    state: result.state === 'waiting' ? 'waiting' : 'expired',
    ...(typeof result.attemptsRemaining === 'number'
      ? { attemptsRemaining: Math.max(0, Math.trunc(result.attemptsRemaining)) }
      : {}),
    ...(typeof result.reason === 'string' ? { reason: text(result.reason) } : {}),
  };
}

/** Start WeChat login through the connector's own declared QR operation. */
export async function startWeixinLogin(upstream) {
  const response = await invokeAction(upstream, 'weixin_qr_login', 'qr-generate', {});
  const url = text(response?.data?.url);
  if (!url.startsWith('data:image/')) throw new Error('微信连接器没有返回登录二维码');
  return { qrDataUrl: url };
}

export async function pollWeixinLogin(upstream) {
  const response = await invokeAction(upstream, 'weixin_qr_login', 'qr-status', {});
  const status = response?.data?.status;
  if (status === 'confirmed') return { state: 'confirmed' };
  if (status === 'waiting' || status === 'scanned') return { state: status };
  if (status === 'expired') return { state: 'expired' };
  return { state: 'failed', message: '暂时无法完成微信登录，请刷新二维码重试。' };
}

export async function startWeixinReminderTest(upstream, { targetRef, generation, requestId }) {
  const result = await callNotification(upstream, 'test', {
    targetRef: text(targetRef),
    generation: text(generation),
    requestId: text(requestId),
  });
  if (
    typeof result.testId !== 'string' ||
    typeof result.code !== 'string' ||
    typeof result.targetRef !== 'string' ||
    typeof result.generation !== 'string'
  ) {
    throw new Error('微信连接器没有返回可核对的测试结果');
  }
  return {
    testId: result.testId,
    code: result.code,
    targetRef: result.targetRef,
    generation: result.generation,
    state: result.state,
    expiresAt: Number(result.expiresAt) || 0,
    reason: text(result.reason),
  };
}

export async function confirmWeixinReminderTest(upstream, { testId, targetRef, generation }) {
  const result = await callNotification(upstream, 'confirm', {
    testId: text(testId),
    targetRef: text(targetRef),
    generation: text(generation),
  });
  return {
    state: result.state === 'active' ? 'active' : 'failed',
    targetRef: text(result.targetRef),
    label: text(result.label),
    generation: text(result.generation),
  };
}

/**
 * Auto reminders. The connector rechecks the target, login generation and
 * confirmation on every call, so this function never assumes a previous
 * inspection still authorizes a send.
 */
export async function deliverWechatPersonalNotice({
  upstream,
  config,
  payload,
  requestId = '',
}) {
  if (!config || config.channel !== 'wechat-personal') {
    throw new Error('当前没有开启微信提醒');
  }
  if (!text(config.targetRef) || !text(config.generation)) {
    throw new Error('请先在「带猫出门」确认接收微信');
  }
  const result = await callNotification(upstream, 'send', {
    targetRef: text(config.targetRef),
    generation: text(config.generation),
    requestId: text(requestId) || `uu:auto:${randomUUID()}`,
    text: buildWechatReminderText(payload),
  });
  return {
    sent: result.state === 'accepted',
    unknown: result.state === 'unknown',
    state: result.state === 'accepted' || result.state === 'unknown' ? result.state : 'failed',
  };
}

export async function readWeixinReminderInspection(upstream, { targetRef = '', generation = '', testId = '' } = {}) {
  return callNotification(upstream, 'inspect', {
    ...(text(targetRef) ? { targetRef: text(targetRef) } : {}),
    ...(text(generation) ? { generation: text(generation) } : {}),
    ...(text(testId) ? { testId: text(testId) } : {}),
  });
}

export function readPluginConfigValues(detail) {
  const fields = Array.isArray(detail?.plugin?.configFields) ? detail.plugin.configFields : [];
  const values = {};
  for (const field of fields) {
    if (field && typeof field.key === 'string') values[field.key] = field.currentValue;
  }
  return values;
}
