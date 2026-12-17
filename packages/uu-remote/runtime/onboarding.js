import { channelLabel, deliverPush, readPushConfigFromValues } from './notifier.js';

const MAX_SENDKEY_LENGTH = 256;
const WECHAT_SENDKEY_PREFIX = 'SCT';

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Validate the Server酱 Turbo SendKey used by the guided WeChat flow.
 * The key stays on the local Host and is never logged or persisted by the console.
 */
export function normalizeWechatSendKey(raw) {
  const key = String(raw ?? '').trim();
  if (!key) throw new Error('请先粘贴 Server酱 Turbo 的 SendKey');
  if (key.length > MAX_SENDKEY_LENGTH) throw new Error('SendKey 过长，请确认只复制了密钥本身');
  if (/\s/.test(key)) throw new Error('SendKey 中不应包含空格或换行，请重新复制');
  if (/^sctp\d+t/i.test(key)) {
    throw new Error('这是 Server酱³ 的密钥；微信通知请使用以 SCT 开头的 Server酱 Turbo SendKey');
  }
  if (!key.startsWith(WECHAT_SENDKEY_PREFIX)) {
    throw new Error('SendKey 应以大写 SCT 开头，请确认复制完整');
  }
  if (key.length < WECHAT_SENDKEY_PREFIX.length + 4) {
    throw new Error('SendKey 看起来不完整，请回到 Server酱后台重新复制');
  }
  return key;
}

/** True only when the selected channel has everything it needs to attempt delivery. */
export function isPushConfigured(config) {
  if (!config || config.channel === 'off') return false;
  switch (config.channel) {
    case 'serverchan':
    case 'serverchan3':
      return nonEmptyText(config.secret);
    case 'ntfy':
      return nonEmptyText(config.target);
    case 'wxpusher':
      return nonEmptyText(config.target) && nonEmptyText(config.secret);
    case 'wecom':
      return nonEmptyText(config.secret) || nonEmptyText(config.target);
    default:
      return false;
  }
}

function cleanVersion(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 40) : null;
}

/**
 * Project the live Host signals into the three steps the console wizard renders.
 * Keep this pure so the detection rules remain independently testable.
 */
export function buildOnboardingStatus({ display, install, push } = {}) {
  const displaySupported = display?.supported === true;
  const uuRunning = displaySupported && display?.uuRuntime?.daemonRunning === true;
  const uuPresenceActive = displaySupported && display?.presence?.uuSessionActive === true;
  // A visible UU desktop window is not proof that a phone connected. Require
  // a real GameViewer virtual display or the streaming mux before advancing.
  const hasGameViewerDisplay =
    displaySupported &&
    Array.isArray(display?.displays) &&
    display.displays.some(
      (item) => item && item.isGameViewer === true && item.attachedToDesktop !== false,
    );
  const uuSessionActive =
    hasGameViewerDisplay ||
    (displaySupported && display?.uuRuntime?.muxProcessActive === true);
  const installSupported = install?.supported === true;
  const uuInstalled = install?.installed === true || uuRunning;
  const pushConfigured = isPushConfigured(push);
  const channel = nonEmptyText(push?.channel) && push.channel !== 'off' ? push.channel : 'off';
  const computerReady = uuRunning;
  const phoneReady = uuSessionActive;
  const wechatReady = pushConfigured;
  let currentStep = 1;
  if (computerReady) currentStep = 2;
  if (computerReady && phoneReady) currentStep = 3;

  return {
    platform: typeof install?.platform === 'string' ? install.platform : null,
    uuInstallSupported: installSupported,
    uuInstallKnown: installSupported && install?.queryError !== true,
    uuInstalled,
    uuRunning,
    uuSessionActive,
    uuPresenceActive,
    uuVersion: cleanVersion(install?.version),
    uuDisplaySupported: displaySupported,
    canLaunchUu: Boolean(install?.executable),
    pushConfigured,
    wechatConfigured: channel === 'serverchan' && pushConfigured,
    pushChannel: channel,
    pushChannelLabel: channel === 'off' ? '' : channelLabel(channel),
    currentStep,
    allComplete: computerReady && phoneReady && wechatReady,
    steps: {
      computer: computerReady,
      phone: phoneReady,
      wechat: wechatReady,
    },
  };
}

/**
 * Send a one-off WeChat test without saving the candidate key. The owner confirms
 * receipt before the console writes it to the plugin's normal secret config.
 */
export async function sendWechatTest(rawKey, { fetchImpl = globalThis.fetch } = {}) {
  const key = normalizeWechatSendKey(rawKey);
  const config = readPushConfigFromValues(
    { pushChannel: 'serverchan', pushEvents: 'decisions_and_done' },
    key,
  );
  const payload = {
    kind: 'test',
    title: '✦ 微信通知 · 已连通',
    summary: '猫猫的微信提醒已经连上，点开查看。',
    markdown: [
      '### 微信通知 · 已连通',
      '- **通道**：Server酱 Turbo（微信）',
      '- **状态**：测试消息已发出',
      '',
      '> 收到这条消息，就说明猫猫找你时可以叫到微信了。',
    ].join('\n'),
  };
  try {
    await deliverPush(config, payload, fetchImpl);
  } catch (error) {
    const raw = String(error?.message ?? error ?? '');
    const safe = raw.split(key).join('***').replace(/\bSCT[A-Za-z0-9_-]{4,}\b/g, 'SCT***');
    if (/timeout|timed out|aborted|fetch failed|network|ENOTFOUND|ETIMEDOUT|ECONN/i.test(safe)) {
      throw new Error('测试发送失败：无法连接 Server酱，请检查电脑网络后重试');
    }
    throw new Error(`测试发送失败：${safe.slice(0, 220) || '未知错误'}`);
  }
  return {
    sent: true,
    message: '测试通知已发送。请在微信里确认是否收到「✦ 微信通知 · 已连通」，收到后再完成设置。',
  };
}
