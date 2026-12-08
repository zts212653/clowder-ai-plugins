import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createDisplayProbe } from '../runtime/display-probe.js';
import { focusClowderWindow, isClowderBrowserWindow } from '../runtime/window-focus.js';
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

  assert.deepEqual(await service.dispatchRpc('display-probe'), expected);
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

  await probe({ requestPermission: true });
  assert.equal(screenDetailRequests, 1);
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
  assert.equal(directTarget.active, true);
  assert.equal(directTarget.isGameViewer, false);
  assert.equal(directTarget.targetRot, 'ccw');
  assert.equal(directTarget.sessionKey, '\\\\.\\DISPLAY8:landscape:direct');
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
