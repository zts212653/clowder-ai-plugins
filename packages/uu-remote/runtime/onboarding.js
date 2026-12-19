import { channelLabel } from './notifier.js';

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** True only when the selected channel has everything it needs to attempt delivery. */
export function isPushConfigured(config, { wechatPersonal } = {}) {
  if (!config || config.channel === 'off') return false;
  switch (config.channel) {
    case 'wechat-personal':
      return wechatPersonal?.ready === true;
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
export function buildOnboardingStatus({ display, install, push, wechatPersonal } = {}) {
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
  const pushConfigured = isPushConfigured(push, { wechatPersonal });
  const channel = nonEmptyText(push?.channel) && push.channel !== 'off' ? push.channel : 'off';
  const computerReady = uuRunning;
  const phoneReady = uuSessionActive;
  const wechatReady = pushConfigured;
  const wechatReminderReady = channel === 'wechat-personal' && pushConfigured;
  let currentStep = 1;
  if (computerReady) currentStep = 2;
  if (computerReady && (phoneReady || wechatReminderReady)) currentStep = 3;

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
    wechatConfigured: channel === 'wechat-personal' && pushConfigured,
    pushChannel: channel,
    pushChannelLabel: channel === 'off' ? '' : channelLabel(channel),
    wechatPersonal: wechatPersonal || null,
    currentStep,
    // Phone streaming is an optional second step: a confirmed WeChat
    // reminder works independently and must not be held back by it.
    allComplete: computerReady && pushConfigured && (phoneReady || wechatReminderReady),
    steps: {
      computer: computerReady,
      phone: phoneReady,
      wechat: wechatReady,
    },
  };
}
