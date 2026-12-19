import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { createDisplayProbe, WindowsDisplayProbeWorker } from '../runtime/display-probe.js';
import { focusClowderWindow, isClowderBrowserWindow, WINDOWS_FOCUS_SCRIPT } from '../runtime/window-focus.js';
import { RemoteWorkspaceService } from '../runtime/service.js';

const display = {
  deviceName: '\\\\.\\DISPLAY1',
  adapterName: 'AMD Radeon(TM) Graphics',
  isGameViewer: false,
  attachedToDesktop: true,
  isPrimary: true,
  physicalBounds: { left: 0, top: 0, width: 2560, height: 1440 },
  dpiScale: 1.5,
  logicalBounds: { left: 0, top: 0, width: 1707, height: 960 },
  orientation: 'landscape',
};

const rawProbe = {
  supported: true,
  displays: [display],
  uuRuntime: { daemonRunning: true, muxProcessActive: false, visibleUuWindows: [] },
};

test('display-probe RPC delegates to the injected read-only probe', async () => {
  const expected = { ...rawProbe, timestamp: 1234 };
  const service = new RemoteWorkspaceService({
    host: {},
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    displayProbe: async () => expected,
  });

  assert.deepEqual(await service.dispatchRpc('display-probe'), {
    ...expected,
    autoRotateMode: 'phone-aspect',
    lastWindowFocus: null,
  });
});

test('focus-window RPC delegates only the narrow focus action', async () => {
  const expected = { supported: true, focused: true, foreground: true };
  const service = new RemoteWorkspaceService({
    host: {},
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    focusWindow: async () => expected,
  });
  assert.deepEqual(await service.dispatchRpc('focus-window'), expected);
});

test('maximize-window RPC delegates only the narrow maximize action', async () => {
  const expected = { supported: true, focused: true, maximized: true };
  const service = new RemoteWorkspaceService({
    host: {},
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    maximizeWindow: async () => expected,
  });
  assert.deepEqual(await service.dispatchRpc('maximize-window'), expected);
});

test('focus helper scopes window matching to browser processes and Clowder title', async () => {
  assert.equal(isClowderBrowserWindow('msedge', 'Clowder AI - 用户配置 1 - Microsoft Edge'), true);
  assert.equal(isClowderBrowserWindow('chrome', 'Clowder AI'), true);
  assert.equal(isClowderBrowserWindow('Clowder AI', 'Clowder AI'), true);
  assert.equal(isClowderBrowserWindow('Clowder AI', 'Other site'), false);
  assert.equal(isClowderBrowserWindow('notepad', 'Clowder AI'), false);
  assert.equal(isClowderBrowserWindow('msedge', 'GitHub - Clowder issue'), false);
  assert.equal(isClowderBrowserWindow('msedge', 'Other site'), false);
  assert.deepEqual(await focusClowderWindow({ platform: 'linux' }), {
    supported: false,
    focused: false,
    reason: 'unsupported_platform',
  });
});

test('display-probe RPC honors autoRotateMode=off without changing probe data', async () => {
  const service = new RemoteWorkspaceService({
    host: { config: { get: async () => 'off' } },
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    displayProbe: async () => ({ ...rawProbe, timestamp: 4321 }),
  });
  const result = await service.dispatchRpc('display-probe');
  assert.equal(result.autoRotateMode, 'off');
  assert.equal(result.timestamp, 4321);
  assert.deepEqual(result.displays, [display]);
});

test('display-probe RPC preserves phone-aspect mode', async () => {
  const service = new RemoteWorkspaceService({
    host: { config: { get: async () => 'phone-aspect' } },
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    displayProbe: async () => ({ ...rawProbe, timestamp: 9876 }),
  });
  const result = await service.dispatchRpc('display-probe');
  assert.equal(result.autoRotateMode, 'phone-aspect');
  assert.equal(result.timestamp, 9876);
});

test('window RPC forwards a bounded page title hint', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const service = new RemoteWorkspaceService({
    host: {},
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    focusWindow: async (options: Record<string, unknown>) => {
      seen.push(options);
      return { supported: true };
    },
    maximizeWindow: async (options: Record<string, unknown>) => {
      seen.push(options);
      return { supported: true };
    },
  });
  await service.dispatchRpc('maximize-window', { title: 'x'.repeat(400) });
  assert.equal((seen[0].title as string).length, 300);
  await service.dispatchRpc('focus-window', {});
  assert.deepEqual(seen[1], {});
});

test('window RPC serializes focus and maximize calls', async () => {
  let active = 0;
  let maxActive = 0;
  const work = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return { supported: true };
  };
  const service = new RemoteWorkspaceService({
    host: {},
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    focusWindow: work,
    maximizeWindow: work,
  });
  await Promise.all([
    service.dispatchRpc('focus-window'),
    service.dispatchRpc('maximize-window'),
    service.dispatchRpc('maximize-window'),
  ]);
  assert.equal(maxActive, 1);
});

test('display-probe exposes the last window operation result', async () => {
  const service = new RemoteWorkspaceService({
    host: { config: { get: async () => 'phone-aspect' } },
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    displayProbe: async () => ({ ...rawProbe }),
    maximizeWindow: async () => ({ supported: true, focused: true, maximized: false }),
  });
  await service.dispatchRpc('maximize-window', { title: 'x' });
  const result = await service.dispatchRpc('display-probe');
  assert.equal(result.lastWindowFocus.op, 'maximize-window');
  assert.equal(result.lastWindowFocus.result.maximized, false);
  assert.equal(typeof result.lastWindowFocus.at, 'number');
});

test('window-focus and display-probe share the virtual display haystack', () => {
  const focus = readFileSync(new URL('../runtime/window-focus.js', import.meta.url), 'utf8');
  const probe = readFileSync(new URL('../runtime/display-probe.js', import.meta.url), 'utf8');
  assert.match(focus, /device\.DeviceID/);
  assert.match(probe, /device\.DeviceID/);
  assert.match(probe, /adapterName \+ ' ' \+ deviceId \+ ' ' \+ deviceName/);
});

test('window focus script passes the title via env and never toggles topmost', () => {
  assert.match(WINDOWS_FOCUS_SCRIPT, /UU_FOCUS_TITLE/);
  assert.doesNotMatch(WINDOWS_FOCUS_SCRIPT, /-TitleHint/);
  assert.doesNotMatch(WINDOWS_FOCUS_SCRIPT, /HwndTopmost/);
  assert.match(WINDOWS_FOCUS_SCRIPT, /AttachThreadInput/);
  assert.match(WINDOWS_FOCUS_SCRIPT, /titleHint\.Length >= 8/);
  assert.match(WINDOWS_FOCUS_SCRIPT, /monitorPriority < 3/);
});

test('window focus spawn passes the title through env, not argv', () => {
  const source = readFileSync(new URL('../runtime/window-focus.js', import.meta.url), 'utf8');
  assert.ok(source.includes('UU_FOCUS_TITLE'));
  assert.ok(!source.includes('-TitleHint'));
});

test('display probe degrades gracefully on non-Windows platforms', async () => {
  const probe = createDisplayProbe({ platform: 'linux', now: () => 1000 });
  const result = await probe();
  assert.equal(result.supported, false);
  assert.equal(result.timestamp, 1000);
  assert.equal(result.error, 'unsupported_platform');
});

test('display probe normalizes the Windows response and caches it for 1000ms', async () => {
  let now = 1000;
  let calls = 0;
  const probe = createDisplayProbe({
    platform: 'win32',
    now: () => now,
    run: async () => {
      calls += 1;
      return rawProbe;
    },
  });

  const first = await probe();
  const second = await probe();
  assert.equal(calls, 1);
  assert.equal(first, second);
  assert.equal(first.supported, true);
  assert.equal(first.timestamp, 1000);
  assert.deepEqual(first.displays, [display]);
  assert.deepEqual(first.uuRuntime, rawProbe.uuRuntime);

  now = 2500;
  const third = await probe();
  assert.equal(calls, 2);
  assert.notEqual(third, first);
  assert.equal(third.timestamp, 2500);
});

test('display probe normalizes workstation presence fields', async () => {
  const probe = createDisplayProbe({
    platform: 'win32',
    now: () => 2000,
    run: async () => ({
      ...rawProbe,
      presence: {
        supported: true,
        workstationLocked: false,
        consoleDisplayState: 0,
        uuSessionActive: true,
        hasPhysicalDisplay: true,
        anyScreenUnlockedAndOpen: true,
      },
    }),
  });
  const result = await probe();
  assert.deepEqual(result.presence, {
    supported: true,
    workstationLocked: false,
    consoleDisplayState: 0,
    uuSessionActive: true,
    hasPhysicalDisplay: true,
    anyScreenUnlockedAndOpen: true,
  });
});

test('display probe carries the attached desktop flag through normalization', async () => {
  const withFlag = createDisplayProbe({
    platform: 'win32',
    now: () => 2000,
    run: async () => ({ ...rawProbe, hasAttachedDesktopDisplay: true }),
  });
  assert.equal((await withFlag()).hasAttachedDesktopDisplay, true);
  const withoutFlag = createDisplayProbe({
    platform: 'win32',
    now: () => 2000,
    run: async () => rawProbe,
  });
  assert.equal((await withoutFlag()).hasAttachedDesktopDisplay, false);
});

test('attached desktop flag is recorded before mode enumeration', () => {
  const source = readFileSync(new URL('../runtime/display-probe.js', import.meta.url), 'utf8');
  const methodStart = source.indexOf('public static object Probe()');
  const methodEnd = source.indexOf("\n'@", methodStart);
  assert.ok(methodStart > 0 && methodEnd > methodStart, 'Probe() body should be locatable');
  const body = source.slice(methodStart, methodEnd);
  const flagAt = body.indexOf('hasAttachedDesktopDisplay = true;');
  const callAt = body.indexOf('EnumDisplaySettingsExW(device.DeviceName');
  const gvAt = body.indexOf('if (isGameViewer) hasGameViewerDisplay = true;');
  const physicalAt = body.indexOf('else if (isPrimary) hasPhysicalDisplay = true;');
  assert.ok(flagAt > 0 && callAt > 0 && gvAt > 0 && physicalAt > 0);
  assert.ok(flagAt < callAt, 'the desktop-screen flag must be recorded before the mode continue');
  assert.ok(gvAt > callAt, 'hasGameViewerDisplay keeps its post-enumeration timing');
  assert.ok(physicalAt > callAt, 'existing presence flags keep their post-enumeration timing');
});

test('client display matcher handles negative coordinates and 150% DPI logical bounds', () => {
  const source = readFileSync(new URL('../console/components/00-display-match.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(source, context);
  const helper = context.__CLOWDER_UU_DISPLAY_MATCH__;
  assert.equal(typeof helper.matchDisplayForWindow, 'function');

  const displays = [
    display,
    {
      deviceName: '\\\\.\\DISPLAY2',
      adapterName: 'AMD Radeon(TM) Graphics',
      physicalBounds: { left: -2560, top: 0, width: 2560, height: 1440 },
      dpiScale: 1.5,
      logicalBounds: { left: -1138, top: 0, width: 1707, height: 960 },
    },
  ];

  const negativeDisplay = helper.matchDisplayForWindow(displays, {
    screenX: -1500,
    outerWidth: 800,
    screenY: 100,
    outerHeight: 600,
  });
  assert.equal(negativeDisplay.deviceName, '\\\\.\\DISPLAY2');
  assert.equal(negativeDisplay.matchedBy, 'logical');

  const primaryDisplay = helper.matchDisplayForWindow(displays, {
    screenX: 600,
    outerWidth: 700,
    screenY: 100,
    outerHeight: 600,
  });
  assert.equal(primaryDisplay.deviceName, '\\\\.\\DISPLAY1');
  assert.equal(primaryDisplay.matchedBy, 'logical');
});

test('client probe never requests getScreenDetails unless permission is granted or explicitly requested', async () => {
  const source = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function probeDisplay(');
  const end = source.indexOf('\n  function isPluginEnabled()', start);
  assert.ok(start > 0 && end > start);

  const helperSource = readFileSync(new URL('../console/components/00-display-match.js', import.meta.url), 'utf8');
  const helperContext = vm.createContext({});
  vm.runInContext(helperSource, helperContext);

  let permissionQueries = 0;
  let screenDetailRequests = 0;
  const navigatorMock = {
    permissions: {
      async query() {
        permissionQueries += 1;
        return { state: 'prompt' };
      },
    },
  };
  const windowMock = {
    innerWidth: 1200,
    innerHeight: 800,
    outerWidth: 1200,
    outerHeight: 800,
    screenX: 100,
    screenY: 100,
    devicePixelRatio: 1.5,
    async getScreenDetails() {
      screenDetailRequests += 1;
      return {
        currentScreen: { label: 'DISPLAY1', width: 1707, height: 960, availLeft: 0, availTop: 0 },
        screens: [],
      };
    },
  };
  const screenMock = {
    width: 1707,
    height: 960,
    availWidth: 1707,
    availHeight: 960,
    availLeft: 0,
    availTop: 0,
    isExtended: false,
    orientation: { type: 'landscape-primary' },
  };
  const hostDisplays = [
    {
      deviceName: '\\\\.\\DISPLAY1',
      logicalBounds: { left: 0, top: 0, width: 1707, height: 960 },
      physicalBounds: { left: 0, top: 0, width: 2560, height: 1440 },
      dpiScale: 1.5,
    },
  ];
  const factory = new Function(
    'screen',
    'window',
    'navigator',
    'globalThis',
    'smartImeRpc',
    `${source.slice(start, end)}\nreturn probeDisplay;`,
  );
  const probe = factory(
    screenMock,
    windowMock,
    navigatorMock,
    helperContext,
    async () => ({ supported: true, displays: hostDisplays, uuRuntime: { daemonRunning: true } }),
  );

  const result = await probe();
  assert.equal(permissionQueries, 1);
  assert.equal(screenDetailRequests, 0);
  assert.equal(result.screenDetails.permission, 'prompt');
  assert.equal(result.matchedDisplay?.deviceName, '\\\\.\\DISPLAY1');
  assert.equal(result.uuRuntime?.daemonRunning, true);
  assert.equal(result.hostSupported, true);
  assert.equal(result.autoRotateMode, 'phone-aspect');

  await probe({ requestPermission: true });
  assert.equal(screenDetailRequests, 1);
});

test('client probe preserves host off/error metadata', async () => {
  const source = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function probeDisplay(');
  const end = source.indexOf('\n  function isPluginEnabled()', start);
  const helperSource = readFileSync(new URL('../console/components/00-display-match.js', import.meta.url), 'utf8');
  const helperContext = vm.createContext({});
  vm.runInContext(helperSource, helperContext);
  const factory = new Function(
    'screen',
    'window',
    'navigator',
    'globalThis',
    'smartImeRpc',
    `${source.slice(start, end)}\nreturn probeDisplay;`,
  );
  const screenMock = {
    width: 1707,
    height: 960,
    availWidth: 1707,
    availHeight: 960,
    availLeft: 0,
    availTop: 0,
    isExtended: false,
    orientation: { type: 'landscape-primary' },
  };
  const windowMock = {
    innerWidth: 1200,
    innerHeight: 800,
    outerWidth: 1200,
    outerHeight: 800,
    screenX: 100,
    screenY: 100,
    devicePixelRatio: 1,
  };
  const navigatorMock = { permissions: { query: async () => ({ state: 'prompt' }) } };
  const build = (rpc) => factory(screenMock, windowMock, navigatorMock, helperContext, rpc);

  const off = await build(async () => ({
    supported: true,
    autoRotateMode: 'off',
    displays: [],
    uuRuntime: {},
  }))();
  assert.equal(off.autoRotateMode, 'off');
  assert.equal(off.hostSupported, true);

  const phoneAspect = await build(async () => ({
    supported: true,
    autoRotateMode: 'phone-aspect',
    displays: [],
    uuRuntime: {},
  }))();
  assert.equal(phoneAspect.autoRotateMode, 'phone-aspect');
  assert.equal(phoneAspect.hostSupported, true);

  const failed = await build(async () => {
    throw new Error('rpc down');
  })();
  assert.equal(failed.autoRotateMode, 'phone-aspect');
  assert.equal(failed.hostSupported, false);
  assert.equal(failed.probeError, 'rpc down');
});

test('auto snapshot off/probeError transitions stay idempotent', () => {
  const source = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function handleAutoSnapshot(snapshot) {');
  const end = source.indexOf('\n  async function autoProbeCycle()', start);
  assert.ok(start > 0 && end > start);
  const fnSource = source.slice(start, end);

  const build = ({
    phase = 'active',
    previousRot = 'off',
    rot = 'ccw',
    missCount = 0,
    target = null,
    suppressedSessionKey = '',
    restoreOnSessionEnd = false,
  }) => {
    const calls: string[] = [];
    const settleFlags: string[] = [];
    const autoState = {
      phase,
      previousRot,
      sessionKey: 'session-a',
      suppressedSessionKey,
      lastLandscapeRot: 'ccw',
      loadedActive: false,
      loadedSuppressed: false,
      pendingRestore: false,
      pendingRestoreAt: 0,
      missCount,
      restoreOnSessionEnd,
      focusRequested: false,
    };
    const state = { rot, imeOpen: false, imeBuffer: '' };
    const saveAutoState = () => {};
    const resetAutoState = () => {
      autoState.phase = 'idle';
      autoState.sessionKey = '';
      autoState.suppressedSessionKey = '';
      autoState.pendingRestore = false;
      autoState.pendingRestoreAt = 0;
      autoState.loadedActive = false;
      autoState.loadedSuppressed = false;
      autoState.missCount = 0;
      autoState.restoreOnSessionEnd = false;
    };
    const setRot = (next: string) => {
      calls.push(next);
      state.rot = next;
    };
    const requestAutoRestore = () => {
      if (autoState.phase !== 'active') {
        resetAutoState();
        return;
      }
      const previous = autoState.previousRot || 'off';
      resetAutoState();
      setRot(previous);
    };
    const finishAutoRestore = () => {
      const previous = autoState.previousRot || 'off';
      resetAutoState();
      setRot(previous);
    };
    const tryPendingRestore = () => false;
    const applyAutoTarget = (next: { active?: boolean; targetRot?: string } | null, options?: { settle?: boolean }) => {
      if (options?.settle) settleFlags.push('settle');
      if (next?.active && next.targetRot && state.rot !== next.targetRot) setRot(next.targetRot);
    };
    const globalMock = {
      __CLOWDER_UU_DISPLAY_MATCH__: {
        evaluateUuAutoTarget: () => target ?? { active: false, targetRot: null, sessionKey: null },
      },
    };
    const handle = new Function(
      'autoState',
      'state',
      'saveAutoState',
      'resetAutoState',
      'setRot',
      'requestAutoRestore',
      'finishAutoRestore',
      'tryPendingRestore',
      'applyAutoTarget',
      'requestAutoFocus',
      'globalThis',
      `${fnSource}\nreturn handleAutoSnapshot;`,
    )(
      autoState,
      state,
      saveAutoState,
      resetAutoState,
      setRot,
      requestAutoRestore,
      finishAutoRestore,
      tryPendingRestore,
      applyAutoTarget,
      () => {},
      globalMock,
    );
    return { handle, autoState, state, calls, settleFlags };
  };

  const offActive = build({ phase: 'active', rot: 'ccw' });
  assert.equal(offActive.handle({ autoRotateMode: 'off' }), true);
  assert.equal(offActive.autoState.phase, 'idle');
  assert.equal(offActive.state.rot, 'off');

  const offSuppressed = build({ phase: 'suppressed' });
  assert.equal(offSuppressed.handle({ autoRotateMode: 'off' }), true);
  assert.equal(offSuppressed.autoState.phase, 'idle');

  const networkJitter = build({ phase: 'active', rot: 'ccw', missCount: 1 });
  assert.equal(networkJitter.handle({ probeError: 'temporary network failure' }), true);
  assert.equal(networkJitter.autoState.phase, 'active');
  assert.equal(networkJitter.autoState.missCount, 1);
  assert.equal(networkJitter.state.rot, 'ccw');
  assert.deepEqual(networkJitter.calls, []);

  const recovered = build({
    phase: 'active',
    rot: 'ccw',
    target: { active: true, targetRot: 'ccw', sessionKey: 'session-b' },
  });
  assert.equal(recovered.handle({ autoRotateMode: 'off' }), true);
  assert.equal(recovered.autoState.phase, 'idle');
  assert.equal(recovered.handle({ autoRotateMode: 'auto', displays: [] }), true);
  assert.equal(recovered.autoState.phase, 'active');
  assert.equal(recovered.state.rot, 'ccw');
  assert.deepEqual(recovered.calls, ['off', 'ccw']);
  assert.deepEqual(recovered.settleFlags, ['settle']);

  const ongoing = build({
    phase: 'active',
    rot: 'ccw',
    target: { active: true, targetRot: 'cw', sessionKey: 'session-a' },
  });
  assert.equal(ongoing.handle({ autoRotateMode: 'auto', displays: [] }), true);
  assert.deepEqual(ongoing.calls, ['cw']);
  assert.deepEqual(ongoing.settleFlags, []);

  const suppressedSameDevice = build({
    phase: 'suppressed',
    suppressedSessionKey: 'GameViewer:landscape:vdisp',
    rot: 'off',
    target: { active: true, targetRot: 'upright', sessionKey: 'GameViewer:portrait:vdisp' },
  });
  assert.equal(suppressedSameDevice.handle({ autoRotateMode: 'phone-aspect', displays: [] }), true);
  assert.equal(suppressedSameDevice.autoState.phase, 'suppressed');
  assert.deepEqual(suppressedSameDevice.calls, []);
  assert.deepEqual(suppressedSameDevice.settleFlags, []);

  const suppressedNewDevice = build({
    phase: 'suppressed',
    suppressedSessionKey: 'GameViewer:landscape:vdisp',
    rot: 'off',
    target: { active: true, targetRot: 'ccw', sessionKey: 'SecondPhone:landscape:vdisp' },
  });
  assert.equal(suppressedNewDevice.handle({ autoRotateMode: 'phone-aspect', displays: [] }), true);
  assert.equal(suppressedNewDevice.autoState.phase, 'active');
  assert.deepEqual(suppressedNewDevice.settleFlags, ['settle']);

  const suppressedRotatedBack = build({
    phase: 'suppressed',
    suppressedSessionKey: 'session-a',
    rot: 'ccw',
    previousRot: 'off',
    restoreOnSessionEnd: true,
  });
  assert.equal(suppressedRotatedBack.handle({ autoRotateMode: 'phone-aspect', displays: [] }), true);
  assert.equal(suppressedRotatedBack.handle({ autoRotateMode: 'phone-aspect', displays: [] }), true);
  assert.equal(suppressedRotatedBack.state.rot, 'off');
  assert.equal(suppressedRotatedBack.autoState.phase, 'idle');
  assert.equal(suppressedRotatedBack.autoState.restoreOnSessionEnd, false);
  assert.deepEqual(suppressedRotatedBack.calls, ['off']);

  const suppressedExited = build({
    phase: 'suppressed',
    suppressedSessionKey: 'session-a',
    rot: 'off',
    previousRot: 'off',
  });
  assert.equal(suppressedExited.handle({ autoRotateMode: 'phone-aspect', displays: [] }), true);
  assert.equal(suppressedExited.handle({ autoRotateMode: 'phone-aspect', displays: [] }), true);
  assert.equal(suppressedExited.autoState.phase, 'idle');
  assert.deepEqual(suppressedExited.calls, []);
});

test('manual rotation re-enabled after desktop exit is restored when UU disconnects', () => {
  const source = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function setRot(');
  const end = source.indexOf('\n  function setAppNavOpen', start);
  assert.ok(start > 0 && end > start);
  const autoState = {
    phase: 'active',
    sessionKey: 'session-a',
    suppressedSessionKey: '',
    lastLandscapeRot: 'ccw',
    restoreOnSessionEnd: false,
  };
  const state = {
    rot: 'ccw',
    lastRot: 'ccw',
    manualOffOnPortrait: false,
    navOpen: false,
    panelOpen: false,
    manualKbdLift: false,
    imeOpen: false,
    imeBuffer: '',
  };
  let exits = 0;
  const setRot = new Function(
    'autoState',
    'state',
    'isValidRot',
    'saveAutoState',
    'savePrefs',
    'exitFullscreen',
    'setAppNavOpen',
    'syncAll',
    'window',
    'sessionStorage',
    'SESSION_ROT_KEY',
    `${source.slice(start, end)}\nreturn setRot;`,
  )(
    autoState,
    state,
    (value: string) => ['off', 'cw', 'ccw', 'upright'].includes(value),
    () => {},
    () => {},
    () => {
      exits += 1;
    },
    () => {},
    () => {},
    { innerWidth: 1600, innerHeight: 900 },
    { setItem() {} },
    'clowder.uuRemote.rot.v2',
  );

  setRot('off', { source: 'manual' });
  assert.equal(autoState.phase, 'suppressed');
  assert.equal(autoState.restoreOnSessionEnd, false);
  assert.equal(state.rot, 'off');
  assert.equal(exits, 1);

  setRot('ccw', { source: 'manual' });
  assert.equal(autoState.phase, 'suppressed', 'manual direction still wins during the UU session');
  assert.equal(autoState.restoreOnSessionEnd, true);
  assert.equal(state.rot, 'ccw');

  setRot('off', { source: 'manual' });
  assert.equal(autoState.restoreOnSessionEnd, false, 'exiting again cancels the pending restore');
  setRot('ccw', { source: 'manual' });
  assert.equal(autoState.restoreOnSessionEnd, true);
});

test('reset reload persists ccw before maximizing and skips fullscreen', async () => {
  const source = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function resetMobileView() {');
  const end = source.indexOf('\n  function renderBar()', start);
  assert.ok(start > 0 && end > start);

  let saved = 0;
  let maximized = 0;
  let fullscreened = 0;
  let reloaded = 0;
  let stored = null;
  const autoState = { lastLandscapeRot: 'cw', phase: 'active' };
  const state = { navOpen: true, panelOpen: true, phrasesOpen: true, manualKbdLift: true, imeOpen: true };
  const storage = {
    setItem(key: string, value: string) {
      if (key === 'clowder.uuRemote.rot.v2') stored = value;
    },
  };
  const windowMock = {
    visualViewport: { scale: 1.25 },
    scrollTo() {},
    innerHeight: 800,
    innerWidth: 1200,
  };
  const documentMock = { documentElement: { scrollTop: 9 }, body: { scrollTop: 9 } };
  const locationMock = { reload: () => { reloaded += 1; } };
  const reset = new Function(
    'autoState',
    'state',
    'saveAutoState',
    'sessionStorage',
    'SESSION_ROT_KEY',
    'smartImeRpc',
    'enterFullscreen',
    'syncAll',
    'window',
    'document',
    'location',
    'currentPageTitle',
    `${source.slice(start, end)}\nreturn resetMobileView;`,
  )(
    autoState,
    state,
    () => { saved += 1; },
    storage,
    'clowder.uuRemote.rot.v2',
    async () => { maximized += 1; },
    () => { fullscreened += 1; },
    () => {},
    windowMock,
    documentMock,
    locationMock,
    () => '',
  );

  await reset();
  assert.equal(autoState.lastLandscapeRot, 'ccw');
  assert.equal(saved, 1);
  assert.equal(stored, 'ccw');
  assert.equal(maximized, 1);
  assert.equal(fullscreened, 0);
  assert.equal(reloaded, 1);
});

test('auto activation settles the stage like reset without dropping input', () => {
  const source = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function settleMobileView(');
  const end = source.indexOf('\n  async function resetMobileView(', start);
  assert.ok(start > 0 && end > start);

  let maximized = 0;
  let fullscreened = 0;
  let scrolls = 0;
  let syncs = 0;
  let rotation: { rot: string; source?: string } | null = null;
  const rpcCalls: Array<{ op: string; payload?: { title?: string } }> = [];
  const timers: Array<() => void> = [];
  const autoState = { phase: 'active' };
  const state = {
    rot: 'off',
    navOpen: true,
    panelOpen: true,
    phrasesOpen: true,
    manualKbdLift: true,
    imeOpen: true,
    imeBuffer: 'ni',
    imeDisplayPy: 'ni',
    imeCandidates: ['你'],
  };
  const windowMock = {
    scrollTo() {
      scrolls += 1;
    },
  };
  const documentMock = { documentElement: { scrollTop: 12 }, body: { scrollTop: 12 } };
  const settle = new Function(
    'state',
    'autoState',
    'smartImeRpc',
    'enterFullscreen',
    'setRot',
    'syncAll',
    'window',
    'document',
    'setTimeout',
    'currentPageTitle',
    `${source.slice(start, end)}\nreturn settleMobileView;`,
  )(
    state,
    autoState,
    async (op: string, payload?: { title?: string }) => {
      rpcCalls.push({ op, payload });
      maximized += 1;
    },
    () => {
      fullscreened += 1;
    },
    (rot: string, options?: { source?: string }) => {
      rotation = { rot, source: options?.source };
      state.rot = rot;
    },
    () => {
      syncs += 1;
    },
    windowMock,
    documentMock,
    (fn: () => void) => {
      timers.push(fn);
    },
    () => 'thread-title',
  );

  settle('ccw', 'auto');
  assert.equal(maximized, 1);
  assert.equal(fullscreened, 1);
  assert.deepEqual(rotation, { rot: 'ccw', source: 'auto' });
  assert.equal(rpcCalls[0].op, 'maximize-window');
  assert.equal(rpcCalls[0].payload?.title, 'thread-title');
  assert.equal(state.navOpen, false);
  assert.equal(state.imeOpen, true);
  assert.equal(state.imeBuffer, 'ni');
  assert.equal(state.imeCandidates.length, 1);
  assert.equal(documentMock.documentElement.scrollTop, 0);
  assert.equal(documentMock.body.scrollTop, 0);
  assert.equal(scrolls, 1);
  assert.equal(syncs, 0);

  while (timers.length) timers.shift()!();
  assert.equal(syncs, 3);
  assert.equal(scrolls, 2);
  assert.equal(maximized, 2);

  autoState.phase = 'idle';
  const beforeIdle = maximized;
  settle('ccw', 'auto');
  while (timers.length) timers.shift()!();
  assert.equal(maximized, beforeIdle + 1);

  settle('ccw', 'manual');
  assert.equal(state.imeOpen, false);
  assert.equal(state.imeBuffer, '');
  assert.equal(state.imeCandidates.length, 0);
  while (timers.length) timers.shift()!();
});

test('client refreshes auto rotation when the page becomes visible', () => {
  const source = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  assert.match(
    source,
    /document\.addEventListener\('visibilitychange', function \(\) \{[\s\S]*?document\.visibilityState === 'visible'[\s\S]*?autoProbeCycle\(\)/,
  );
});

test('display probe disposes the persistent worker once', async () => {
  let disposed = 0;
  const worker = {
    probe: async () => rawProbe,
    dispose: () => {
      disposed += 1;
    },
  };
  const probe = createDisplayProbe({ platform: 'win32', worker });
  assert.equal(typeof probe.dispose, 'function');
  await probe();
  probe.dispose();
  assert.equal(disposed, 1);
});

test('persistent worker restarts after an unexpected exit', async () => {
  let spawns = 0;
  let lastChild: EventEmitter & { kill: () => void } = null;
  const spawnImpl = () => {
    spawns += 1;
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      kill: () => void;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {
      child.emit('exit');
    };
    lastChild = child;
    child.stdin.on('data', (chunk) => {
      if (!String(chunk).includes('probe')) return;
      setImmediate(() => {
        child.stdout.write(`@@UU_DISPLAY@@${JSON.stringify(rawProbe)}\n`);
      });
    });
    setImmediate(() => {
      child.stdout.write('@@UU_DISPLAY_READY@@{"ready":true}\n');
    });
    return child;
  };

  const worker = new WindowsDisplayProbeWorker({ platform: 'win32', spawnImpl });
  const first = await worker.probe();
  assert.equal(first.supported, true);
  assert.equal(spawns, 1);
  lastChild.emit('exit');
  const second = await worker.probe();
  assert.equal(second.supported, true);
  assert.equal(spawns, 2);
  worker.dispose();
});

test('service dispose releases the display probe worker', () => {
  let disposed = 0;
  const displayProbe = Object.assign(async () => rawProbe, {
    dispose: () => {
      disposed += 1;
    },
  });
  const service = new RemoteWorkspaceService({
    host: {},
    upstream: {},
    serverStatus: () => ({ state: 'idle' }),
    displayProbe,
  });
  service.dispose();
  assert.equal(disposed, 1);
});

test('auto rotate manifest exposes the phone-aspect default', () => {
  const manifest = readFileSync(new URL('../plugin.yaml', import.meta.url), 'utf8');
  assert.match(manifest, /default: phone-aspect/);
  assert.match(manifest, /- value: phone-aspect[\s\S]*?- value: auto[\s\S]*?- value: off/);
  assert.match(manifest, /长边\/短边 ≥ 1\.9/);
});

test('client auto target uses real A/B/C display fixtures', () => {
  const source = readFileSync(new URL('../console/components/00-display-match.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(source, context);
  const evaluate = context.__CLOWDER_UU_DISPLAY_MATCH__.evaluateUuAutoTarget;
  const fixture = (name: string) =>
    JSON.parse(readFileSync(new URL(`./fixtures/uu-display-${name}.json`, import.meta.url), 'utf8'));

  assert.deepEqual(JSON.parse(JSON.stringify(evaluate(fixture('A'), { lastLandscapeRot: 'cw' }))), {
    active: false,
    targetRot: null,
    sessionKey: null,
    isGameViewer: false,
    direct: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(evaluate(fixture('C'), { lastLandscapeRot: 'cw' }))), {
    active: false,
    targetRot: null,
    sessionKey: null,
    isGameViewer: false,
    direct: false,
  });

  const b = evaluate(fixture('B'), { lastLandscapeRot: 'ccw' });
  assert.equal(b.active, true);
  assert.equal(b.isGameViewer, true);
  assert.equal(b.targetRot, 'ccw');
  assert.equal(b.sessionKey, '\\\\.\\DISPLAY8:landscape:vdisp');

  const portrait = fixture('B');
  portrait.matchedDisplay.orientation = 'portrait';
  portrait.screen.width = 960;
  portrait.screen.height = 1707;
  assert.equal(evaluate(portrait, { lastLandscapeRot: 'ccw' }).targetRot, 'upright');

  const direct = fixture('B');
  direct.matchedDisplay.isGameViewer = false;
  direct.uuRuntime.muxProcessActive = true;
  const directTarget = evaluate(direct, { lastLandscapeRot: 'ccw' });
  assert.equal(directTarget.active, false);
  assert.equal(directTarget.isGameViewer, false);
  assert.equal(directTarget.targetRot, null);

  // Fixture B is the user's real shape: only the 16:9 UU virtual display is attached.
  // phone-aspect no longer blocks it because the PC desktop has no screen to protect.
  const virtualOnly = fixture('B');
  const virtualOnlyTarget = evaluate(virtualOnly, {
    lastLandscapeRot: 'ccw',
    autoRotateMode: 'phone-aspect',
  });
  assert.equal(virtualOnlyTarget.active, true);
  assert.equal(virtualOnlyTarget.targetRot, 'ccw');
  assert.equal(virtualOnlyTarget.aspectRatio, 1.778);

  // A physical display attached as a secondary screen still means the PC desktop is
  // in play, so the 1.9 gate must hold and a 16:9 virtual display stays untouched.
  const withSecondaryPhysical = fixture('B');
  withSecondaryPhysical.displays.push({
    deviceName: '\\\\.\\DISPLAY1',
    adapterName: 'NVIDIA GeForce',
    isGameViewer: false,
    attachedToDesktop: true,
    isPrimary: false,
    physicalBounds: { left: -1920, top: 0, width: 1920, height: 1080 },
    logicalBounds: { left: -1920, top: 0, width: 1920, height: 1080 },
    orientation: 'landscape',
  });
  assert.equal(
    evaluate(withSecondaryPhysical, { lastLandscapeRot: 'ccw', autoRotateMode: 'phone-aspect' }).active,
    false,
  );

  // No attached displays at all is not a mobile session.
  const noDisplays = fixture('B');
  noDisplays.displays = [];
  assert.equal(
    evaluate(noDisplays, { lastLandscapeRot: 'ccw', autoRotateMode: 'phone-aspect' }).active,
    false,
  );

  // The probe records an attached non-GameViewer screen before mode enumeration, so a
  // physical screen whose mode lookup fails cannot vanish from the exemption decision.
  const flaggedDesktop = fixture('B');
  flaggedDesktop.hasAttachedDesktopDisplay = true;
  assert.equal(
    evaluate(flaggedDesktop, { lastLandscapeRot: 'ccw', autoRotateMode: 'phone-aspect' }).active,
    false,
  );

  // Missing displays is treated as no screen evidence, not as a mobile session.
  const missingDisplays = fixture('B');
  delete missingDisplays.displays;
  assert.equal(
    evaluate(missingDisplays, { lastLandscapeRot: 'ccw', autoRotateMode: 'phone-aspect' }).active,
    false,
  );
  const nullDisplays = fixture('B');
  nullDisplays.displays = null;
  assert.equal(
    evaluate(nullDisplays, { lastLandscapeRot: 'ccw', autoRotateMode: 'phone-aspect' }).active,
    false,
  );

  // A display without an explicit isGameViewer flag is treated conservatively as desktop.
  const unknownDisplay = fixture('B');
  unknownDisplay.displays.push({
    deviceName: '\\\\.\\DISPLAY9',
    attachedToDesktop: true,
    physicalBounds: { left: -1920, top: 0, width: 1920, height: 1080 },
  });
  assert.equal(
    evaluate(unknownDisplay, { lastLandscapeRot: 'ccw', autoRotateMode: 'phone-aspect' }).active,
    false,
  );

  const phoneAspect = fixture('B');
  phoneAspect.matchedDisplay.physicalBounds = { left: 0, top: 0, width: 1080, height: 2400 };
  phoneAspect.matchedDisplay.logicalBounds = { left: 0, top: 0, width: 1080, height: 2400 };
  phoneAspect.matchedDisplay.orientation = 'portrait';
  phoneAspect.screen.width = 1080;
  phoneAspect.screen.height = 2400;
  const phoneTarget = evaluate(phoneAspect, {
    lastLandscapeRot: 'ccw',
    autoRotateMode: 'phone-aspect',
  });
  assert.equal(phoneTarget.active, true);
  assert.equal(phoneTarget.targetRot, 'upright');
  assert.equal(phoneTarget.aspectRatio, 2.222);
  assert.equal(phoneTarget.mode, 'phone-aspect');
});

test('console probe snapshot keeps the displays the auto target reads', () => {
  const consoleSource = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');
  const start = consoleSource.indexOf('async function probeDisplay');
  const end = consoleSource.indexOf('function isPluginEnabled', start);
  assert.ok(start > 0 && end > start, 'probeDisplay body should be locatable');
  const body = consoleSource.slice(start, end);
  assert.match(body, /displays,/);
  assert.match(body, /hasAttachedDesktopDisplay:/);
  const matcher = readFileSync(new URL('../console/components/00-display-match.js', import.meta.url), 'utf8');
  assert.match(matcher, /snapshot\.displays/);
  assert.match(matcher, /snapshot\.hasAttachedDesktopDisplay/);
});

test('client display matcher falls back to physical pixels when logical bounds are absent', () => {
  const source = readFileSync(new URL('../console/components/00-display-match.js', import.meta.url), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(source, context);
  const helper = context.__CLOWDER_UU_DISPLAY_MATCH__;

  const hit = helper.matchDisplayForWindow(
    [
      {
        deviceName: '\\\\.\\DISPLAY1',
        physicalBounds: { left: 0, top: 0, width: 2560, height: 1440 },
        dpiScale: 1.5,
      },
    ],
    { screenX: 0, outerWidth: 1600, screenY: 0, outerHeight: 900 },
  );
  assert.equal(hit.matchedBy, 'physical');
  assert.equal(hit.deviceName, '\\\\.\\DISPLAY1');

  assert.equal(
    helper.matchDisplayForWindow(
      [{ deviceName: '\\\\.\\DISPLAY1', physicalBounds: { left: 0, top: 0, width: 2560, height: 1440 } }],
      { screenX: 5000, outerWidth: 800, screenY: 0, outerHeight: 600 },
    ),
    null,
  );
});
