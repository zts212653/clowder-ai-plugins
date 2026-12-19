import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { buildOnboardingStatus, isPushConfigured } from '../runtime/onboarding.js';
import { deliverPush, readPushConfigFromValues } from '../runtime/notifier.js';
import {
  detectUuDesktop,
  executableCandidatesFromEntry,
  launchUuDesktop,
  parseInstallProbeOutput,
} from '../runtime/uu-desktop.js';

function jsonResponseSpy(body: unknown, status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  return {
    calls,
    fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

function onboardingBase() {
  return {
    display: {
      supported: true,
      uuRuntime: { daemonRunning: true, muxProcessActive: false, visibleUuWindows: [] },
      presence: { uuSessionActive: false },
    },
    install: {
      supported: true,
      platform: 'win32',
      installed: true,
      executable: 'D:\\software\\GameViewer\\GameViewer.exe',
      version: '4.44.0.3919',
      queryError: false,
      source: 'registry',
    },
    push: { channel: 'off', target: '', secret: '' },
  };
}

test('notification readiness requires the selected channel credentials', () => {
  assert.equal(isPushConfigured({ channel: 'off' }), false);
  assert.equal(isPushConfigured({ channel: 'serverchan', secret: 'SCTkey' }), true);
  assert.equal(isPushConfigured({ channel: 'serverchan', secret: '' }), false);
  assert.equal(isPushConfigured({ channel: 'ntfy', target: 'clowder' }), true);
  assert.equal(isPushConfigured({ channel: 'ntfy', target: '' }), false);
  assert.equal(isPushConfigured({ channel: 'wxpusher', target: 'UID_1', secret: 'AT_1' }), true);
  assert.equal(isPushConfigured({ channel: 'wxpusher', target: 'UID_1' }), false);
  assert.equal(isPushConfigured({ channel: 'wecom', secret: 'https://qyapi.weixin.qq.com/x' }), true);
  assert.equal(
    isPushConfigured({ channel: 'wechat-personal' }, { wechatPersonal: { ready: true } }),
    true,
  );
  assert.equal(
    isPushConfigured({ channel: 'wechat-personal' }, { wechatPersonal: { ready: false } }),
    false,
  );
  assert.equal(isPushConfigured({ channel: 'wechat-personal' }), false);
});

test('onboarding status maps live UU and push state into three steps', () => {
  const base = onboardingBase();
  const waitingForPhone = buildOnboardingStatus(base);
  assert.equal(waitingForPhone.uuInstalled, true);
  assert.equal(waitingForPhone.uuRunning, true);
  assert.equal(waitingForPhone.uuSessionActive, false);
  assert.equal(waitingForPhone.currentStep, 2);
  assert.equal(waitingForPhone.allComplete, false);
  assert.deepEqual(waitingForPhone.steps, { computer: true, phone: false, wechat: false });

  const connectedOnWechat = buildOnboardingStatus({
    ...base,
    display: {
      ...base.display,
      displays: [{ isGameViewer: true, attachedToDesktop: true }],
      presence: { uuSessionActive: true },
    },
    push: { channel: 'wechat-personal', target: '', secret: '' },
    wechatPersonal: { known: true, installed: true, enabled: true, running: true, configReady: true, ready: true },
  });
  assert.equal(connectedOnWechat.currentStep, 3);
  assert.equal(connectedOnWechat.allComplete, true);
  assert.equal(connectedOnWechat.wechatConfigured, true);
  assert.equal(connectedOnWechat.pushChannelLabel, '微信个人连接器');
  assert.deepEqual(connectedOnWechat.steps, { computer: true, phone: true, wechat: true });

  const connectorNotReady = buildOnboardingStatus({
    ...base,
    display: {
      ...base.display,
      displays: [{ isGameViewer: true, attachedToDesktop: true }],
      presence: { uuSessionActive: true },
    },
    push: { channel: 'wechat-personal', target: '', secret: '' },
    wechatPersonal: { known: true, installed: true, enabled: true, running: true, ready: false },
  });
  assert.equal(connectorNotReady.pushConfigured, false);
  assert.equal(connectorNotReady.steps.wechat, false);
  assert.equal(connectorNotReady.allComplete, false);

  const installedNotRunning = buildOnboardingStatus({
    ...base,
    display: { supported: true, uuRuntime: { daemonRunning: false }, presence: { uuSessionActive: false } },
    push: { channel: 'ntfy', target: 'clowder' },
  });
  assert.equal(installedNotRunning.uuInstalled, true);
  assert.equal(installedNotRunning.uuRunning, false);
  assert.equal(installedNotRunning.currentStep, 1);
  assert.equal(installedNotRunning.pushConfigured, true);
  assert.equal(installedNotRunning.wechatConfigured, false);
  assert.equal(installedNotRunning.allComplete, false);

  const displayUnsupported = buildOnboardingStatus({
    ...base,
    display: { supported: false, error: 'display_probe_failed' },
    install: { ...base.install, installed: false, executable: null, queryError: true },
  });
  assert.equal(displayUnsupported.uuDisplaySupported, false);
  assert.equal(displayUnsupported.uuRunning, false);
  assert.equal(displayUnsupported.uuInstallKnown, false);
  assert.equal(displayUnsupported.canLaunchUu, false);
  assert.equal(displayUnsupported.currentStep, 1);

  const desktopWindowOnly = buildOnboardingStatus({
    ...base,
    display: {
      supported: true,
      displays: [],
      uuRuntime: { daemonRunning: true, muxProcessActive: false, visibleUuWindows: [{ processName: 'GameViewer' }] },
      presence: { uuSessionActive: true },
    },
  });
  assert.equal(desktopWindowOnly.uuPresenceActive, true);
  assert.equal(desktopWindowOnly.uuSessionActive, false, 'an open UU desktop window is not a phone connection');
  assert.equal(desktopWindowOnly.currentStep, 2);
  assert.equal(desktopWindowOnly.allComplete, false);
});

test('legacy and new WeChat channels share the ServerChan payload contract', async () => {
  const spy = jsonResponseSpy({ code: 0 });
  const config = readPushConfigFromValues({ pushChannel: 'serverchan' }, 'SCTabc12345');
  await deliverPush(
    config,
    {
      kind: 'test',
      title: '标题',
      summary: '摘要',
      markdown: '内容',
    },
    spy.fetchImpl,
  );
  assert.equal(spy.calls[0]?.url, 'https://sctapi.ftqq.com/SCTabc12345.send');
  const legacy = jsonResponseSpy({ code: 0 });
  await deliverPush(
    readPushConfigFromValues({ pushChannel: 'serverchan3' }, 'sctp12345tAbCd'),
    { kind: 'test', title: '标题', summary: '摘要', markdown: '内容' },
    legacy.fetchImpl,
  );
  assert.equal(legacy.calls[0]?.url, 'https://12345.push.ft07.com/send/sctp12345tAbCd.send');
});

test('UU desktop detection reads the uninstall registry and resolves GameViewer.exe', async () => {
  const executable = 'D:\\software\\GameViewer\\GameViewer.exe';
  const entry = {
    version: '4.44.0.3919',
    installLocation: '',
    uninstallString: '"D:\\software\\GameViewer\\Uninstall.exe"',
    displayIcon: '"D:\\software\\GameViewer\\GameViewer.exe"',
  };
  assert.ok(
    executableCandidatesFromEntry(entry).some(
      (candidate) => candidate.toLowerCase() === executable.toLowerCase(),
    ),
  );
  const found = await detectUuDesktop({
    platform: 'win32',
    env: {},
    fileExists: (candidate) => candidate.toLowerCase() === executable.toLowerCase(),
    queryRegistry: async () => [entry],
  });
  assert.equal(found.supported, true);
  assert.equal(found.installed, true);
  assert.equal(found.executable, executable);
  assert.equal(found.version, '4.44.0.3919');
  assert.equal(found.source, 'registry');
  assert.equal(found.queryError, false);

  const fallbackExecutable = 'C:\\Program Files\\GameViewer\\GameViewer.exe';
  const fallback = await detectUuDesktop({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    fileExists: (candidate) => candidate.toLowerCase() === fallbackExecutable.toLowerCase(),
    queryRegistry: async () => [],
  });
  assert.equal(fallback.installed, true);
  assert.equal(fallback.executable, fallbackExecutable);
  assert.equal(fallback.source, 'known-path');

  const failedQuery = await detectUuDesktop({
    platform: 'win32',
    env: {},
    fileExists: () => false,
    queryRegistry: async () => {
      throw new Error('registry unavailable');
    },
  });
  assert.equal(failedQuery.installed, false);
  assert.equal(failedQuery.queryError, true);

  const unsupported = await detectUuDesktop({ platform: 'linux', env: {}, queryRegistry: async () => [] });
  assert.equal(unsupported.supported, false);
});

test('install probe parser requires the marker and tolerates one or many entries', () => {
  assert.throws(() => parseInstallProbeOutput('noise'), /no result/);
  assert.equal(parseInstallProbeOutput('@@UU_INSTALL@@{"entries":[]}').length, 0);
  assert.equal(
    parseInstallProbeOutput('@@UU_INSTALL@@{"entries":{"version":"4.44.0.3919","uninstallString":"x"}}').length,
    1,
  );
});

test('UU launcher accepts only a resolved GameViewer executable and starts detached', async () => {
  const executable = 'C:\\Program Files\\GameViewer\\GameViewer.exe';
  await assert.rejects(
    () => launchUuDesktop('C:\\Windows\\System32\\calc.exe', { fileExists: () => true }),
    /未找到/,
  );
  await assert.rejects(
    () => launchUuDesktop(executable, { fileExists: () => false }),
    /未找到/,
  );

  let spawned: { command: string; args: string[]; options: Record<string, unknown> } | undefined;
  let unrefed = false;
  const child = new EventEmitter();
  (child as unknown as { unref: () => void }).unref = () => {
    unrefed = true;
  };
  const result = await launchUuDesktop(executable, {
    fileExists: () => true,
    spawnImpl: ((command: string, args: string[], options: Record<string, unknown>) => {
      spawned = { command, args, options };
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as never,
  });
  assert.deepEqual(result, { launched: true });
  assert.equal(unrefed, true);
  assert.equal(spawned?.command, executable);
  assert.deepEqual(spawned?.args, []);
  assert.equal(spawned?.options.detached, true);
  assert.equal(spawned?.options.stdio, 'ignore');
});

test('a ready WeChat reminder is complete without phone streaming, while other channels still need it', () => {
  const base = onboardingBase();
  const displayReady = {
    ...base.display,
    displays: [],
    uuRuntime: { daemonRunning: true, muxProcessActive: false, visibleUuWindows: [] },
    presence: { uuSessionActive: false },
  };
  const wechatWithoutPhone = buildOnboardingStatus({
    ...base,
    display: displayReady,
    push: { channel: 'wechat-personal', target: '', secret: '' },
    wechatPersonal: { known: true, installed: true, enabled: true, running: true, configReady: true, ready: true },
  });
  assert.equal(wechatWithoutPhone.currentStep, 3);
  assert.equal(wechatWithoutPhone.allComplete, true);
  assert.equal(wechatWithoutPhone.steps.phone, false);

  const ntfyWithoutPhone = buildOnboardingStatus({
    ...base,
    display: displayReady,
    push: { channel: 'ntfy', target: 'https://ntfy.sh/clowder-test', secret: '' },
  });
  assert.equal(ntfyWithoutPhone.currentStep, 2);
  assert.equal(ntfyWithoutPhone.allComplete, false);
});

test('the onboarding guide declares its rail entry and assets', () => {
  const pdl = parse(readFileSync(new URL('../console/pdl.yaml', import.meta.url), 'utf8'));
  const guide = pdl.inserts.find((insert: { id: string }) => insert.id === 'uu-remote-guide');
  assert.ok(guide);
  assert.equal(guide.node.title, '带猫出门');
  assert.equal(guide.node.icon, 'uu-remote-guide');
  assert.ok(pdl.icons['uu-remote-guide']);
  assert.ok(pdl.inserts.some((insert: { id: string }) => insert.id === 'uu-remote'));

  const manifest = parse(readFileSync(new URL('../plugin.yaml', import.meta.url), 'utf8'));
  const pushOptions = manifest.configuration
    .find((field: { key: string }) => field.key === 'pushChannel')
    .options.map((option: { value: string }) => option.value);
  assert.ok(pushOptions.includes('wechat-personal'));
  assert.ok(pushOptions.includes('serverchan'));
  assert.ok(pushOptions.includes('ntfy'));
  assert.ok(pushOptions.includes('serverchan3'));
  const wechatThread = manifest.configuration.find((field: { key: string }) => field.key === 'wechatThread');
  assert.equal(wechatThread?.kind, 'thread');
  assert.equal(wechatThread?.hidden, true, 'legacy thread routing must no longer be a live setting');
  const targetRef = manifest.configuration.find((field: { key: string }) => field.key === 'wechatTargetRef');
  const generation = manifest.configuration.find(
    (field: { key: string }) => field.key === 'wechatTargetGeneration',
  );
  const timing = manifest.configuration.find((field: { key: string }) => field.key === 'pushTiming');
  assert.equal(targetRef?.hidden, true);
  assert.equal(generation?.hidden, true);
  assert.deepEqual(timing?.options.map((option: { value: string }) => option.value), ['leaving', 'always']);
  for (const key of ['pushOnConfirmations', 'pushOnMentions', 'pushOnDone']) {
    const field = manifest.configuration.find((candidate: { key: string }) => candidate.key === key);
    assert.equal(field?.kind, 'boolean', key);
    assert.equal(field?.default, true, key);
  }
  const identity = manifest.contributions.find(
    (contribution: { type: string; id: string }) =>
      contribution.type === 'identity' && contribution.id === 'uu-remote-reminder',
  );
  assert.ok(identity, 'the Host requires a declared identity for plugin-authored notifications');
  assert.ok(
    manifest.features[0].contributions.some(
      (contribution: { type: string; id: string }) =>
        contribution.type === 'identity' && contribution.id === 'uu-remote-reminder',
    ),
  );
});

test('console onboarding script parses and keeps the guide/rpc/config hooks', () => {
  const script = readFileSync(new URL('../console/components/03-onboarding.js', import.meta.url), 'utf8');
  assert.doesNotThrow(() => new Function(script));
  const hooks = [
    'plugin:official.uu-remote/uu-remote-guide',
    'onboarding-status',
    'onboarding-launch-uu',
    'onboarding-wechat-inspect',
    'onboarding-wechat-login-start',
    'onboarding-wechat-login-poll',
    'onboarding-wechat-pair-start',
    'onboarding-wechat-pair-poll',
    'onboarding-wechat-test',
    'onboarding-wechat-test-status',
    'onboarding-wechat-confirm',
    'onboarding-wechat-save-preferences',
    'onboarding-wechat-disable',
    'onboarding-wechat-recheck-save',
    'pushChannel',
    'wechat-personal',
    'WeChat Personal Connector',
    "'wechat-send-test'",
    "'wechat-test-received'",
    "'wechat-check'",
    '已找到你的微信',
    '微信里收到这条消息了吗？',
    '微信提醒已暂停',
    '不会自动改发到其他微信',
    'clowder.uuRemote.setup.v1',
  ];
  for (const hook of hooks) assert.ok(script.includes(hook), `missing onboarding hook: ${hook}`);
  assert.doesNotMatch(script, /Server酱|serverchan|SCT/);
  assert.doesNotMatch(script, /localStorage\.[A-Za-z]+\([^)]*wechatThread/i);
  assert.doesNotMatch(script, /console\.log\([^)]*wechatThread/i);
  assert.doesNotMatch(script, /onboarding-test-wechat-personal|'send-wechat-test'|'confirm-wechat'/);
  assert.doesNotMatch(script, /\/api\/threads|wechatThread/);
  const chatScript = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  assert.match(chatScript, /closest\('\.uu-setup-overlay'\)/);
});

test('onboarding deep-links to connector details and exposes pairing feedback helpers', () => {
  const script = readFileSync(new URL('../console/components/03-onboarding.js', import.meta.url), 'utf8');
  for (const hook of [
    '/#extItem-official.connector.weixin',
    '不用准备第二个微信号',
    '微信ClawBot',
    'wechat-copy-pairing',
    'data-uu-setup-pair-clock',
    'attemptsRemaining',
    'too_many_attempts',
    'addEventListener(\'focus\'',
    'visibilitychange',
    'pcf-official-uu-remote-pushChannel',
    'lastChannel',
    'syncClosedPushChannel',
  ]) {
    assert.ok(script.includes(hook), `missing onboarding helper: ${hook}`);
  }
});
