import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { buildOnboardingStatus, isPushConfigured, normalizeWechatSendKey, sendWechatTest } from '../runtime/onboarding.js';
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

test('WeChat SendKey validation accepts only a ServerChan Turbo key', () => {
  assert.equal(normalizeWechatSendKey('  SCTabcdef123456  '), 'SCTabcdef123456');
  assert.throws(() => normalizeWechatSendKey(''), /请先粘贴/);
  assert.throws(() => normalizeWechatSendKey('sctp12345tAbCd'), /Server酱³/);
  assert.throws(() => normalizeWechatSendKey('sctabcdef'), /大写 SCT/);
  assert.throws(() => normalizeWechatSendKey('SCTabc def123'), /空格或换行/);
  assert.throws(() => normalizeWechatSendKey('SCT'), /不完整/);
});

test('notification readiness requires the selected channel credentials', () => {
  assert.equal(isPushConfigured({ channel: 'off' }), false);
  assert.equal(isPushConfigured({ channel: 'serverchan', secret: 'SCTkey' }), true);
  assert.equal(isPushConfigured({ channel: 'serverchan', secret: '' }), false);
  assert.equal(isPushConfigured({ channel: 'ntfy', target: 'clowder' }), true);
  assert.equal(isPushConfigured({ channel: 'ntfy', target: '' }), false);
  assert.equal(isPushConfigured({ channel: 'wxpusher', target: 'UID_1', secret: 'AT_1' }), true);
  assert.equal(isPushConfigured({ channel: 'wxpusher', target: 'UID_1' }), false);
  assert.equal(isPushConfigured({ channel: 'wecom', secret: 'https://qyapi.weixin.qq.com/x' }), true);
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
    push: { channel: 'serverchan', target: '', secret: 'SCTsecret123' },
  });
  assert.equal(connectedOnWechat.currentStep, 3);
  assert.equal(connectedOnWechat.allComplete, true);
  assert.equal(connectedOnWechat.wechatConfigured, true);
  assert.equal(connectedOnWechat.pushChannelLabel, '微信通知（Server酱 Turbo）');
  assert.deepEqual(connectedOnWechat.steps, { computer: true, phone: true, wechat: true });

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

test('serverchan channel delivers WeChat test messages without saving a key', async () => {
  const spy = jsonResponseSpy({ code: 0 });
  const result = await sendWechatTest('SCTtest1234567890', { fetchImpl: spy.fetchImpl });
  assert.equal(result.sent, true);
  assert.match(result.message, /测试通知已发送/);
  assert.equal(spy.calls.length, 1);
  assert.equal(spy.calls[0]?.url, 'https://sctapi.ftqq.com/SCTtest1234567890.send');
  const body = JSON.parse(String(spy.calls[0]?.init?.body));
  assert.match(body.title, /微信通知 · 已连通/);
  assert.match(body.desp, /Server酱 Turbo/);
  assert.match(body.short, /微信/);

  const invalid = jsonResponseSpy({});
  await assert.rejects(() => sendWechatTest('sctp12345tAbCd', { fetchImpl: invalid.fetchImpl }), /Server酱³/);
  assert.equal(invalid.calls.length, 0);
});

test('WeChat test errors are readable and never repeat the SendKey', async () => {
  const key = 'SCTsupersecret123456';
  const authFailure = await sendWechatTest(key, {
    fetchImpl: jsonResponseSpy({ code: 40001, message: `bad key ${key}` }).fetchImpl,
  }).catch((error: Error) => error);
  assert.ok(authFailure instanceof Error);
  assert.match(authFailure.message, /测试发送失败/);
  assert.match(authFailure.message, /code 40001/);
  assert.equal(authFailure.message.includes(key), false);

  const offline = await sendWechatTest(key, {
    fetchImpl: async () => {
      throw new Error('fetch failed');
    },
  }).catch((error: Error) => error);
  assert.ok(offline instanceof Error);
  assert.match(offline.message, /无法连接 Server酱/);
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
  assert.ok(pushOptions.includes('serverchan'));
  assert.ok(pushOptions.includes('ntfy'));
  assert.ok(pushOptions.includes('serverchan3'));
});

test('console onboarding script parses and keeps the guide/rpc/config hooks', () => {
  const script = readFileSync(new URL('../console/components/03-onboarding.js', import.meta.url), 'utf8');
  assert.doesNotThrow(() => new Function(script));
  const hooks = [
    'plugin:official.uu-remote/uu-remote-guide',
    'onboarding-status',
    'onboarding-launch-uu',
    'onboarding-test-wechat',
    'onboarding-test-current',
    'contributions/configuration',
    'pushChannel',
    'pushSecret',
    'serverchan',
    'Server酱 Turbo',
    "'send-wechat-test'",
    "'confirm-wechat'",
    'clowder.uuRemote.setup.v1',
  ];
  for (const hook of hooks) assert.ok(script.includes(hook), `missing onboarding hook: ${hook}`);
  assert.doesNotMatch(script, /localStorage\.[A-Za-z]+\([^)]*wechatKey/i);
  assert.doesNotMatch(script, /console\.log\([^)]*wechatKey/i);
  const chatScript = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  assert.match(chatScript, /closest\('\.uu-setup-overlay'\)/);
});
