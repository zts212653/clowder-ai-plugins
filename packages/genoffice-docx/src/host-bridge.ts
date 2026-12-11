import { createMessagePortTransport, parseRendererBootstrap } from './host-bridge-transport.js';

export type HostBridgeOperation =
  | 'content.load'
  | 'content.settle'
  | 'surface.fontMetric';

export interface HostBridgeTransport {
  request(operation: HostBridgeOperation, payload: unknown): Promise<unknown>;
}

export interface BridgePresentation {
  operationId(): string;
  language: 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'es' | 'th' | 'id' | 'ru' | 'ar';
  theme: 'light' | 'dark' | 'system';
  getTheme?: () => BridgePresentation['theme'];
  onThemeChanged?: (handler: (theme: BridgePresentation['theme']) => void) => () => void;
}

interface LoadedContent {
  contentIdentity: string;
  fileName: string;
  ownerRevision: number;
  blobDigest: `sha256:${string}`;
  bytes: ArrayBuffer;
}

interface SettlementReceipt {
  receiptId: string;
  ownerRevision: number;
  blobDigest: `sha256:${string}`;
}

interface RemoteBridgeError extends Error {
  code?: string;
}

export class BridgeDeniedError extends Error {
  readonly code = 'bridge_method_denied';

  constructor(method: string) {
    super(`GenOffice bridge method is denied by Host policy: ${method}`);
    this.name = 'BridgeDeniedError';
  }
}

export function installNetworkDeny(target: object): void {
  const blockedAsync = async (): Promise<never> => {
    throw new BridgeDeniedError('fetch');
  };
  class BlockedXmlHttpRequest {
    constructor() {
      throw new BridgeDeniedError('XMLHttpRequest');
    }
  }
  class BlockedWebSocket {
    constructor() {
      throw new BridgeDeniedError('WebSocket');
    }
  }
  class BlockedEventSource {
    constructor() {
      throw new BridgeDeniedError('EventSource');
    }
  }
  for (const [name, value] of Object.entries({
    fetch: blockedAsync,
    XMLHttpRequest: BlockedXmlHttpRequest,
    WebSocket: BlockedWebSocket,
    EventSource: BlockedEventSource,
  })) {
    Object.defineProperty(target, name, {
      value,
      configurable: false,
      enumerable: false,
      writable: false,
    });
  }
  const navigatorValue = Reflect.get(target, 'navigator');
  if (typeof navigatorValue === 'object' && navigatorValue !== null) {
    Object.defineProperty(navigatorValue, 'sendBeacon', {
      value: () => {
        throw new BridgeDeniedError('sendBeacon');
      },
      configurable: false,
      enumerable: false,
      writable: false,
    });
  }
}

export function installNavigationDeny(target: object): void {
  const navigation = Reflect.get(target, 'navigation');
  if (typeof navigation !== 'object' || navigation === null) {
    throw new BridgeDeniedError('Navigation API unavailable');
  }
  const addEventListener = Reflect.get(navigation, 'addEventListener');
  if (typeof addEventListener !== 'function') {
    throw new BridgeDeniedError('Navigation API unavailable');
  }
  const denyNavigation = (event: Event): void => event.preventDefault();
  Reflect.apply(addEventListener, navigation, ['navigate', denyNavigation]);
}

export interface GenOfficeDesktopBridge extends Record<string, unknown> {
  getLanguage(): Promise<BridgePresentation['language']>;
  getTheme(): Promise<BridgePresentation['theme']>;
  onLanguageChanged(handler: (language: BridgePresentation['language']) => void): () => void;
  onThemeChanged(handler: (theme: BridgePresentation['theme']) => void): () => void;
  onChromePressed(handler: () => void): () => void;
  consumePendingOpenDocx(): Promise<{
    path: string;
    name: string;
    data: ArrayBuffer;
    hash: string;
  }>;
  saveDocx(
    path: string,
    data: ArrayBuffer,
    auto?: boolean,
  ): Promise<{ ok: true } | { ok: false; reason: 'external-modified' }>;
  getRecentFiles(): Promise<string[]>;
  getAiSettings(): Promise<{
    provider: 'custom';
    providers: Record<string, never>;
    gskToolsEnabled: false;
  }>;
  consumeNewBlankDoc(): Promise<false>;
  consumeAiDocContent(): Promise<null>;
  docPasswordIntentRevision(): Promise<0>;
  fontMetrics(family: string): Promise<unknown>;
  onOpenDocx(handler: (value: unknown) => void): () => void;
  onRenamedDocx(handler: (value: unknown) => void): () => void;
  onTeardown(handler: () => void): () => void;
  onAiStream(handler: (value: unknown) => void): () => void;
  onMenuCommand(handler: (value: unknown) => void): () => void;
  onCloseCheck(handler: () => void): () => void;
  onCloseSaveRequest(handler: () => void): () => void;
  reportViewMenuState(value: unknown): void;
  reportCloseCheck(value: unknown): void;
  reportCloseSaveResult(value: unknown): void;
  openDocx(...args: unknown[]): Promise<never>;
  aiGskLogin(...args: unknown[]): Promise<never>;
  webSearch(...args: unknown[]): Promise<never>;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`invalid ${label} response`);
  }
  return value as Record<string, unknown>;
}

function requireLoadedContent(value: unknown): LoadedContent {
  const record = requireObject(value, 'content.load');
  if (
    typeof record.contentIdentity !== 'string' ||
    typeof record.fileName !== 'string' ||
    !Number.isSafeInteger(record.ownerRevision) ||
    typeof record.blobDigest !== 'string' ||
    !record.blobDigest.startsWith('sha256:') ||
    !(record.bytes instanceof ArrayBuffer)
  ) {
    throw new Error('invalid content.load response');
  }
  return record as unknown as LoadedContent;
}

function requireReceipt(value: unknown): SettlementReceipt {
  const record = requireObject(value, 'content.settle');
  if (
    typeof record.receiptId !== 'string' ||
    !Number.isSafeInteger(record.ownerRevision) ||
    typeof record.blobDigest !== 'string' ||
    !record.blobDigest.startsWith('sha256:')
  ) {
    throw new Error('invalid content.settle response');
  }
  return record as unknown as SettlementReceipt;
}

const DENIED_ASYNC_METHODS = [
  'openDocx',
  'openDocxPath',
  'openDocxDecrypt',
  'setDocPassword',
  'discardDocPasswordIntents',
  'createDocument',
  'writeRecoveryCopy',
  'saveDocxAs',
  'saveDocxNew',
  'pickImage',
  'print',
  'exportPdf',
  'printPdfBuffer',
  'saveMergedPdf',
  'setAiSettings',
  'aiChat',
  'aiStream',
  'aiStreamCancel',
  'aiGskStatus',
  'aiGskLogin',
  'webSearch',
  'imageSearch',
  'fetchImage',
  'aiGenerateImage',
  'pickAttachments',
  'addAttachmentPaths',
  'addPastedImage',
  'copyImageToClipboard',
  'readAttachment',
  'readAttachmentImage',
  'openNewTab',
  'listDocsTabs',
  'focusDocsTab',
] as const;

const noopSubscription = (): (() => void) => () => undefined;

export function createGenOfficeDesktopBridge(
  transport: HostBridgeTransport,
  presentation: BridgePresentation,
): GenOfficeDesktopBridge {
  let loaded: LoadedContent | null = null;
  const target: Record<string, unknown> = {
    getLanguage: async () => presentation.language,
    getTheme: async () => presentation.getTheme?.() ?? presentation.theme,
    onLanguageChanged: noopSubscription,
    onThemeChanged: presentation.onThemeChanged ?? noopSubscription,
    onChromePressed: noopSubscription,
    getRecentFiles: async () => [],
    getAiSettings: async () => ({
      provider: 'custom' as const,
      providers: {},
      gskToolsEnabled: false as const,
    }),
    consumeNewBlankDoc: async () => false as const,
    consumeAiDocContent: async () => null,
    docPasswordIntentRevision: async () => 0 as const,
    onOpenDocx: noopSubscription,
    onRenamedDocx: noopSubscription,
    onTeardown: noopSubscription,
    onAiStream: noopSubscription,
    onMenuCommand: noopSubscription,
    onCloseCheck: noopSubscription,
    onCloseSaveRequest: noopSubscription,
    reportViewMenuState: () => undefined,
    reportCloseCheck: () => undefined,
    reportCloseSaveResult: () => undefined,
    async consumePendingOpenDocx() {
      loaded = requireLoadedContent(await transport.request('content.load', {}));
      return {
        path: `content://${loaded.contentIdentity}`,
        name: loaded.fileName,
        data: loaded.bytes,
        hash: loaded.blobDigest.slice('sha256:'.length),
      };
    },
    async saveDocx(_path: string, data: ArrayBuffer) {
      if (loaded === null) throw new Error('content must be loaded before settlement');
      try {
        const receipt = requireReceipt(
          await transport.request('content.settle', {
            expectedOwnerRevision: loaded.ownerRevision,
            bytes: data,
            operationId: presentation.operationId(),
          }),
        );
        loaded = { ...loaded, ownerRevision: receipt.ownerRevision, blobDigest: receipt.blobDigest };
        return { ok: true as const };
      } catch (error) {
        const code = (error as RemoteBridgeError).code;
        if (code === 'owner_revision_conflict') {
          return { ok: false as const, reason: 'external-modified' as const };
        }
        if (code === 'file_in_use' || code === 'host_bridge_failed') {
          const message = presentation.language === 'zh'
            ? '保存失败。如果文件正在 Office 或其他程序中打开，请先关闭文件再重试。'
            : 'Save failed. Close the file in Office or any other app that might have it open, then try again.';
          throw new Error(message);
        }
        throw error;
      }
    },
    async fontMetrics(family: string) {
      if (family.length === 0 || family.length > 128) throw new Error('invalid font family');
      return transport.request('surface.fontMetric', { family });
    },
    getPathForFile: () => {
      throw new BridgeDeniedError('getPathForFile');
    },
  };
  for (const method of DENIED_ASYNC_METHODS) {
    if (!(method in target)) {
      target[method] = async () => {
        throw new BridgeDeniedError(method);
      };
    }
  }

  return new Proxy(target, {
    get(current, property, receiver) {
      if (typeof property === 'symbol') return Reflect.get(current, property, receiver);
      if (!(property in current)) throw new Error(`unknown bridge method: ${property}`);
      return Reflect.get(current, property, receiver);
    },
    has(current, property) {
      return property in current;
    },
    set() {
      return false;
    },
  }) as GenOfficeDesktopBridge;
}

const SAFE_TOKEN_NAME = /^--[a-z0-9-]+$/;
const UNSAFE_CSS_VALUE = /[;{}\r\n]|url\s*\(/i;
const YAHEI_FONT = /^["']?(?:Microsoft YaHei|微软雅黑)["']?$/i;

function sanitizeFontList(value: string): string {
  return value
    .split(',')
    .map((font) => font.trim())
    .filter((font) => font.length > 0 && !YAHEI_FONT.test(font))
    .join(', ');
}

export function isEditorThemeMessage(
  value: unknown,
  handshakeNonce: string,
): value is {
  readonly v: 1;
  readonly kind: 'cat-cafe-content-editor-theme';
  readonly handshakeNonce: string;
  readonly mode: 'light' | 'dark';
  readonly tokens: Readonly<Record<string, string>>;
} {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record.v !== 1 ||
    record.kind !== 'cat-cafe-content-editor-theme' ||
    record.handshakeNonce !== handshakeNonce ||
    (record.mode !== 'light' && record.mode !== 'dark') ||
    typeof record.tokens !== 'object' ||
    record.tokens === null ||
    Array.isArray(record.tokens)
  ) {
    return false;
  }
  const entries = Object.entries(record.tokens as Record<string, unknown>);
  if (entries.length > 64) return false;
  for (const [key, val] of entries) {
    if (!SAFE_TOKEN_NAME.test(key)) return false;
    if (typeof val !== 'string' || val.length > 256 || UNSAFE_CSS_VALUE.test(val)) return false;
  }
  return true;
}

export function applyEditorThemeTokens(
  target: Window,
  mode: 'light' | 'dark',
  tokens: Readonly<Record<string, string>>,
): void {
  const root = target.document?.documentElement;
  if (!root) return;
  root.dataset.theme = mode;
  root.style.colorScheme = mode;
  const pick = (...names: string[]) => {
    for (const name of names) {
      const value = tokens[name];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };
  const surface = pick('--bg-group', '--bg-raised', '--bg-page');
  const subtle = pick('--bg-nav', '--bg-field', '--bg-page');
  const canvas = pick('--bg-page');
  const border = pick('--line');
  const borderStrong = pick('--line-strong', '--line');
  const textPrimary = pick('--fg-strong', '--fg');
  const textSecondary = pick('--fg-muted');
  const textTertiary = pick('--fg-faint', '--fg-muted');
  const hover = pick('--bg-hover');
  const pressed = pick('--bg-selected', '--bg-hover');
  const accentFg = pick('--accent-fg', '--accent');
  const accentHover = pick('--accent-hover', '--accent-fg', '--accent');
  const accentSoft = pick('--accent-soft');
  const accent = pick('--accent');
  const onAccent = pick('--fg-on-accent');
  const danger = pick('--danger');
  const dangerBg = pick('--danger-soft');
  const success = pick('--ok');
  const fontText = sanitizeFontList(pick('--font-text'));

  const mapped: Array<[string, string]> = [
    ['--surface', surface],
    ['--chrome-bg', surface],
    ['--color-bg-page', surface],
    ['--surface-subtle', subtle],
    ['--bg-content', subtle],
    ['--color-bg-subtle', subtle],
    ['--docs-statusbar-bg', subtle],
    ['--docs-ruler-bg', subtle],
    ['--canvas', canvas],
    ['--docs-pv-canvas', canvas],
    ['--border', border],
    ['--border-subtle', border],
    ['--color-border-default', border],
    ['--docs-statusbar-border', border],
    ['--docs-ruler-border', border],
    ['--border-strong', borderStrong],
    ['--border-hover', borderStrong],
    ['--color-border-strong', borderStrong],
    ['--text', textPrimary],
    ['--text-primary', textPrimary],
    ['--color-text-primary', textPrimary],
    ['--text-secondary', textSecondary],
    ['--text-dim', textSecondary],
    ['--color-text-secondary', textSecondary],
    ['--docs-ruler-ink', textSecondary],
    ['--text-tertiary', textTertiary],
    ['--text-muted', textTertiary],
    ['--color-text-tertiary', textTertiary],
    ['--hover', hover],
    ['--bg-hover', hover],
    ['--bg-hover-subtle', hover],
    ['--docs-statusbar-hover', hover],
    ['--pressed', pressed],
    ['--active-bg', pressed],
    ['--bg-hover-strong', pressed],
    ['--bg-hover-accent', pressed],
    ['--accent', accentFg],
    ['--word-blue', accentFg],
    ['--docs-input-focus', accentFg],
    ['--color-border-brand', accentFg],
    ['--accent-dark', accentHover],
    ['--word-blue-dark', accentHover],
    ['--accent-soft', accentSoft],
    ['--docs-on-accent', onAccent],
    ['--color-btn-primary', accent],
    ['--color-btn-primary-hover', accentHover],
    ['--color-btn-primary-text', onAccent],
    ['--danger', danger],
    ['--color-error', danger],
    ['--danger-bg', dangerBg],
    ['--success', success],
    ['--gs-font-sans', fontText],
  ];
  for (const [cssVar, value] of mapped) {
    if (value) root.style.setProperty(cssVar, value);
  }
}

export function installGenOfficeHostBridge(target: Window): void {
  const bootstrap = parseRendererBootstrap(target);
  installNavigationDeny(target);
  installNetworkDeny(target);
  const transport = createMessagePortTransport(target, bootstrap);
  const cryptoSource = target.crypto;
  let currentTheme: BridgePresentation['theme'] = 'system';
  const themeListeners = new Set<(theme: BridgePresentation['theme']) => void>();

  target.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.source !== target.parent || event.origin !== bootstrap.parentOrigin) return;
    if (!isEditorThemeMessage(event.data, bootstrap.handshakeNonce)) return;
    applyEditorThemeTokens(target, event.data.mode, event.data.tokens);
    if (currentTheme !== event.data.mode) {
      currentTheme = event.data.mode;
      for (const listener of themeListeners) listener(currentTheme);
    }
  });

  const desktop = createGenOfficeDesktopBridge(transport, {
    operationId: () => cryptoSource.randomUUID(),
    language: 'zh',
    theme: currentTheme,
    getTheme: () => currentTheme,
    onThemeChanged: (handler) => {
      themeListeners.add(handler);
      return () => {
        themeListeners.delete(handler);
      };
    },
  });
  Object.defineProperty(target, 'desktop', {
    value: desktop,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  Object.defineProperty(target, 'projectApi', {
    value: undefined,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  target.parent.postMessage(
    {
      v: 1,
      kind: 'cat-cafe-content-editor-ready',
      bridgeVersion: '1.0.0',
      handshakeNonce: bootstrap.handshakeNonce,
    },
    bootstrap.parentOrigin,
  );
}

if (typeof window !== 'undefined') installGenOfficeHostBridge(window);
