import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BridgeDeniedError,
  createGenOfficeDesktopBridge,
  installGenOfficeHostBridge,
  installNavigationDeny,
  installNetworkDeny,
  isEditorThemeMessage,
  type HostBridgeTransport,
} from './host-bridge.js';

test('loads and settles the owner revision while ignoring the renderer path', async () => {
  const calls: Array<{ operation: string; payload: unknown }> = [];
  const transport: HostBridgeTransport = {
    async request(operation, payload) {
      calls.push({ operation, payload });
      if (operation === 'content.load') {
        return {
          contentIdentity: 'opaque-doc-1',
          fileName: 'shared.docx',
          ownerRevision: 7,
          blobDigest: `sha256:${'a'.repeat(64)}`,
          bytes: new Uint8Array([80, 75, 3, 4]).buffer,
        };
      }
      return {
        receiptId: 'receipt-8',
        ownerRevision: 8,
        blobDigest: `sha256:${'b'.repeat(64)}`,
      };
    },
  };
  const desktop = createGenOfficeDesktopBridge(transport, {
    operationId: () => 'operation-8',
    language: 'zh',
    theme: 'system',
  });

  const opened = await desktop.consumePendingOpenDocx();
  assert.equal(opened.path, 'content://opaque-doc-1');
  assert.equal(opened.name, 'shared.docx');
  assert.equal(opened.hash, 'a'.repeat(64));

  const result = await desktop.saveDocx('/tmp/forged.docx', new Uint8Array([1, 2, 3]).buffer);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls, [
    { operation: 'content.load', payload: {} },
    {
      operation: 'content.settle',
      payload: {
        expectedOwnerRevision: 7,
        bytes: new Uint8Array([1, 2, 3]).buffer,
        operationId: 'operation-8',
      },
    },
  ]);
});

test('maps owner conflict honestly and never dispatches denied Electron powers', async () => {
  const calls: string[] = [];
  const transport: HostBridgeTransport = {
    async request(operation) {
      calls.push(operation);
      if (operation === 'content.load') {
        return {
          contentIdentity: 'opaque-doc-1',
          fileName: 'shared.docx',
          ownerRevision: 7,
          blobDigest: `sha256:${'a'.repeat(64)}`,
          bytes: new ArrayBuffer(0),
        };
      }
      throw Object.assign(new Error('stale owner revision'), { code: 'owner_revision_conflict' });
    },
  };
  const desktop = createGenOfficeDesktopBridge(transport, {
    operationId: () => 'operation-conflict',
    language: 'en',
    theme: 'light',
  });
  await desktop.consumePendingOpenDocx();
  assert.deepEqual(await desktop.saveDocx('ignored', new ArrayBuffer(0)), {
    ok: false,
    reason: 'external-modified',
  });

  await assert.rejects(desktop.openDocx(), BridgeDeniedError);
  await assert.rejects(desktop.aiGskLogin(), BridgeDeniedError);
  await assert.rejects(desktop.webSearch('escape'), BridgeDeniedError);
  assert.deepEqual(calls, ['content.load', 'content.settle']);
  assert.throws(() => (desktop as Record<string, unknown>).notDeclared, /unknown bridge method/i);
});

test('only exposes bounded presentation compatibility without a raw Host object', async () => {
  const desktop = createGenOfficeDesktopBridge(
    { request: async () => assert.fail('presentation compatibility must stay local') },
    { operationId: () => 'unused', language: 'ja', theme: 'dark' },
  );
  assert.equal(await desktop.getLanguage(), 'ja');
  assert.equal(await desktop.getTheme(), 'dark');
  assert.deepEqual(await desktop.getRecentFiles(), []);
  assert.deepEqual(await desktop.getAiSettings(), {
    provider: 'custom',
    providers: {},
    gskToolsEnabled: false,
  });
  assert.equal(await desktop.consumeNewBlankDoc(), false);
  assert.equal(await desktop.consumeAiDocContent(), null);
  assert.equal(desktop.onOpenDocx(() => undefined)(), undefined);
  assert.equal('host' in desktop, false);
  assert.equal('request' in desktop, false);
});

test('installs runtime network denial before upstream code can reach browser transports', async () => {
  const target: Record<string, unknown> = {
    fetch: async () => 'escaped',
    XMLHttpRequest: class {},
    WebSocket: class {},
    EventSource: class {},
    navigator: { sendBeacon: () => true },
  };
  installNetworkDeny(target);
  await assert.rejects(
    (target.fetch as (url: string) => Promise<unknown>)('https://example.invalid'),
    BridgeDeniedError,
  );
  for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource']) {
    const Blocked = target[name] as new () => unknown;
    assert.throws(() => new Blocked(), BridgeDeniedError);
  }
  assert.throws(
    () => (target.navigator as { sendBeacon(): boolean }).sendBeacon(),
    BridgeDeniedError,
  );
});

test('requires Navigation API and prevents every renderer self-navigation before the request starts', () => {
  const listeners: Array<(event: { preventDefault(): void }) => void> = [];
  const target = {
    navigation: {
      addEventListener(type: string, listener: (event: { preventDefault(): void }) => void) {
        assert.equal(type, 'navigate');
        listeners.push(listener);
      },
    },
  };
  installNavigationDeny(target);
  let prevented = false;
  listeners[0]?.({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  assert.throws(() => installNavigationDeny({}), /Navigation API/i);
});

test('boots without storage authority and announces readiness only to the nonce-bound parent origin', () => {
  const posted: Array<{ message: unknown; targetOrigin: string }> = [];
  const parent = {
    postMessage(message: unknown, targetOrigin: string) {
      posted.push({ message, targetOrigin });
    },
  };
  const target = {
    parent,
    location: {
      origin: 'https://renderer.plugin.invalid',
      hash:
        '#cat-cafe-parent-origin=https%3A%2F%2Fcafe.invalid&cat-cafe-handshake=handshake_0123456789abcdef0123456789abcdef',
    },
    crypto: { randomUUID: () => 'operation-1' },
    fetch: async () => 'escaped',
    XMLHttpRequest: class {},
    WebSocket: class {},
    EventSource: class {},
    navigator: { sendBeacon: () => true },
    navigation: { addEventListener: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    get localStorage(): never {
      throw Object.assign(new Error('opaque storage is unavailable'), { name: 'SecurityError' });
    },
  };

  assert.doesNotThrow(() => installGenOfficeHostBridge(target as unknown as Window));
  assert.deepEqual(posted, [
    {
      message: {
        v: 1,
        kind: 'cat-cafe-content-editor-ready',
        bridgeVersion: '1.0.0',
        handshakeNonce: 'handshake_0123456789abcdef0123456789abcdef',
      },
      targetOrigin: 'https://cafe.invalid',
    },
  ]);
});


test('shows a localized, actionable save hint for a Windows sharing violation', async () => {
  const transport: HostBridgeTransport = {
    async request(operation) {
      if (operation === 'content.load') {
        return {
          contentIdentity: 'opaque-doc-1',
          fileName: 'shared.docx',
          ownerRevision: 7,
          blobDigest: `sha256:${'a'.repeat(64)}`,
          bytes: new ArrayBuffer(0),
        };
      }
      throw Object.assign(new Error('private-local-path'), { code: 'file_in_use' });
    },
  };
  for (const [language, message] of [['zh', /关闭.*重试/], ['en', /Close.*try again/]] as const) {
    const desktop = createGenOfficeDesktopBridge(transport, { operationId: () => 'save', language, theme: 'system' });
    await desktop.consumePendingOpenDocx();
    await assert.rejects(desktop.saveDocx('ignored', new ArrayBuffer(1)), (error: Error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /private-local-path/);
      return true;
    });
  }
});

test('editor host bridge receives live host themes, updates onThemeChanged, and preserves paper tokens', async () => {
  const properties = new Map<string, string>();
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const parent = { postMessage: () => undefined };
  const nonce = 'handshake_0123456789abcdef0123456789abcdef';
  const root = {
    dataset: {} as Record<string, string>,
    style: {
      colorScheme: '',
      setProperty(name: string, value: string) {
        properties.set(name, value);
      },
    },
  };
  const target: Record<string, unknown> = {
    parent,
    document: { documentElement: root },
    location: {
      origin: 'https://renderer.plugin.invalid',
      hash: `#cat-cafe-parent-origin=https%3A%2F%2Fcafe.invalid&cat-cafe-handshake=${nonce}`,
    },
    crypto: { randomUUID: () => 'op-theme' },
    fetch: async () => 'escaped',
    XMLHttpRequest: class {},
    WebSocket: class {},
    EventSource: class {},
    navigator: { sendBeacon: () => true },
    navigation: { addEventListener: () => undefined },
    addEventListener(type: string, handler: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    removeEventListener(type: string, handler: (event: unknown) => void) {
      listeners.set(type, (listeners.get(type) ?? []).filter((candidate) => candidate !== handler));
    },
  };
  installGenOfficeHostBridge(target as unknown as Window);
  const desktop = target.desktop as {
    getTheme(): Promise<string>;
    onThemeChanged(handler: (theme: string) => void): () => void;
  };
  const observed: string[] = [];
  const unsubscribe = desktop.onThemeChanged((theme) => observed.push(theme));
  assert.equal(await desktop.getTheme(), 'system');

  const dispatch = (data: unknown, origin = 'https://cafe.invalid', source: unknown = parent) => {
    for (const handler of listeners.get('message') ?? []) handler({ origin, source, data, ports: [] });
  };

  dispatch({
    v: 1,
    kind: 'cat-cafe-content-editor-theme',
    handshakeNonce: nonce,
    mode: 'light',
    tokens: {
      '--bg-page': '#f5f1ea',
      '--bg-group': '#fefaf3',
      '--accent': '#a9624a',
      '--accent-fg': '#924d35',
      '--font-text': '"Inter", "Microsoft YaHei", sans-serif',
    },
  });
  assert.equal(await desktop.getTheme(), 'light');
  assert.equal(root.dataset.theme, 'light');
  assert.equal(properties.get('--canvas'), '#f5f1ea');
  assert.equal(properties.get('--surface'), '#fefaf3');
  assert.equal(properties.get('--gs-font-sans'), '"Inter", sans-serif');
  assert.equal(properties.has('--docs-paper'), false);

  dispatch({
    v: 1,
    kind: 'cat-cafe-content-editor-theme',
    handshakeNonce: nonce,
    mode: 'light',
    tokens: { '--bg-page': '#ffffff', '--bg-group': '#ffffff', '--accent': '#0f1115', '--accent-fg': '#4176e6' },
  });
  assert.equal(properties.get('--canvas'), '#ffffff');
  assert.equal(properties.get('--color-btn-primary'), '#0f1115');
  assert.equal(properties.get('--accent'), '#4176e6');

  dispatch({
    v: 1,
    kind: 'cat-cafe-content-editor-theme',
    handshakeNonce: nonce,
    mode: 'dark',
    tokens: { '--bg-page': '#151517', '--bg-group': '#232324' },
  });
  assert.equal(await desktop.getTheme(), 'dark');
  assert.deepEqual(observed, ['light', 'dark']);

  // Spoofed origin/source/unsafe CSS is rejected
  dispatch({
    v: 1,
    kind: 'cat-cafe-content-editor-theme',
    handshakeNonce: nonce,
    mode: 'light',
    tokens: { '--bg-page': 'red; evil: 1' },
  });
  dispatch(
    { v: 1, kind: 'cat-cafe-content-editor-theme', handshakeNonce: nonce, mode: 'light', tokens: { '--bg-page': '#bad' } },
    'https://evil.invalid',
  );
  assert.equal(await desktop.getTheme(), 'dark');
  assert.equal(isEditorThemeMessage({ v: 1, kind: 'cat-cafe-content-editor-theme', handshakeNonce: nonce, mode: 'dark', tokens: { '--bg-page': 'url(x)' } }, nonce), false);
  unsubscribe();
});
