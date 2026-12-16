import * as lark from '@larksuiteoapi/node-sdk';

import {
  FeishuAdapter,
  type FeishuAdapterOptions,
  type FeishuCardAction,
  type FeishuInboundMessage,
} from './FeishuAdapter.js';
import { FeishuTokenManager } from './FeishuTokenManager.js';
import type { ConnectorLogger } from './types.js';

export interface FeishuRuntimeConfig {
  readonly appId: string;
  readonly appSecret: string;
  readonly connectionMode: 'webhook' | 'websocket';
  readonly verificationToken?: string;
  readonly groupBotMentionsJson?: string;
}

export interface FeishuWebhookInput { readonly body?: unknown }
export type FeishuWebhookResult =
  | Readonly<{ kind: 'challenge'; response: Readonly<{ challenge: string }> }>
  | Readonly<{ kind: 'processed'; messageId: string }>
  | Readonly<{ kind: 'skipped'; reason: string }>
  | Readonly<{ kind: 'error'; status: number; message: string }>;

export interface FeishuHostInboundMessage {
  readonly externalConversationId: string;
  readonly providerMessageId: string;
  /**
   * IM message ID when the Host source key is a distinct webhook delivery ID.
   * Private to the package: provider media resources are addressed by the IM
   * message ID, while delivery replay still deduplicates on providerMessageId.
   */
  readonly mediaSourceMessageId?: string;
  /** Provider sender identity for admission; independent of group reply attribution. */
  readonly externalSenderId?: string;
  readonly text: string;
  readonly attachments?: readonly Readonly<{
    type: 'image' | 'file' | 'audio';
    platformKey: string;
    fileName?: string;
    duration?: number;
  }>[];
  readonly sender?: Readonly<{ id: string; name?: string }>;
  readonly conversation: Readonly<{ type: 'direct' | 'group'; title?: string }>;
}

export interface FeishuRuntimeHost { deliver(message: FeishuHostInboundMessage): Promise<void> }

export interface FeishuRuntimeAdapter {
  readonly connectorId: string;
  isVerificationChallenge: FeishuAdapter['isVerificationChallenge'];
  verifyEventToken: FeishuAdapter['verifyEventToken'];
  parseEvent: FeishuAdapter['parseEvent'];
  parseCardAction: FeishuAdapter['parseCardAction'];
  resolveSenderName: FeishuAdapter['resolveSenderName'];
  resolveSenderNameFromChat: FeishuAdapter['resolveSenderNameFromChat'];
  resolveChatName: FeishuAdapter['resolveChatName'];
  resolveChatType: FeishuAdapter['resolveChatType'];
  setBotOpenId: FeishuAdapter['setBotOpenId'];
  sendFormattedReply: FeishuAdapter['sendFormattedReply'];
  sendMedia: FeishuAdapter['sendMedia'];
  sendReply: FeishuAdapter['sendReply'];
  _injectTokenManager?(manager: FeishuTokenManager): void;
}

interface FeishuWsClient {
  start(options: { eventDispatcher: lark.EventDispatcher }): Promise<void>;
  close(options?: { force?: boolean }): void;
}

/** SDK internals the teardown guard needs (verified against @larksuiteoapi/node-sdk 1.59.0). */
interface LarkWsInternals {
  start(options: { eventDispatcher: lark.EventDispatcher }): Promise<void>;
  close(options?: { force?: boolean }): void;
  pingLoop(): void;
  /**
   * Instance flag the SDK sets true while a connect attempt is in flight and
   * false once it settles (es/index.js reConnect finally, ~line 85412). With
   * `autoReconnect: false` a failed attempt logs 'connect failed' and returns
   * without touching the registered socket, so this flag is the observable
   * termination signal for fail-fast start.
   */
  isConnecting?: boolean;
  wsConfig: {
    getWSInstance(): unknown;
    setWSInstance(ws: unknown): void;
  };
}

const WS_START_TIMEOUT_MS = 30_000;
const WS_CONNECT_POLL_MS = 250;
/** WebSocket.OPEN — the lark SDK's own liveness truth (es/index.js isOpen). */
const WS_READY_STATE_OPEN = 1;

function terminateWsInstance(ws: unknown): void {
  if (ws === null || ws === undefined || typeof ws !== 'object') return;
  const socket = ws as { removeAllListeners?: () => void; terminate?: () => void };
  socket.removeAllListeners?.();
  socket.terminate?.();
}

export interface PausableLarkWsClientHooks {
  /**
   * Invoked when the open socket emits 'close' without a stop() in flight.
   * The lark SDK cannot be trusted to surface this itself: with
   * `autoReconnect: false` its close handler returns before clearing the
   * registered socket (es/index.js ~85422), leaving a dead socket in the
   * registry with no callback. Reconnect supervision therefore lives here.
   */
  readonly onClose?: () => void;
}

/**
 * F2/F3: the lark WSClient cannot cancel a connection that is still
 * handshaking — `close()` only touches the socket registered after 'open',
 * so a stop() landing pre-open would leave an authenticated socket that
 * starts pingLoop and self-reconnects forever (an orphan nobody can kill).
 *
 * This facade makes teardown deterministic:
 * - `close()` terminates the current socket AND installs a birth guard that
 *   terminates any socket the SDK opens afterwards, plus a pingLoop no-op so
 *   a late 'open' cannot restart the ping timer.
 * - `start()` does not settle until the SDK has registered an open socket
 *   (lark `WSClient.start()` resolves in the same tick it kicks off
 *   `reConnect(true)`, so without this the runtime would report `running`
 *   before anything is connected), or aborts on stop/timeout/SDK give-up.
 * - after `start()` settles, the open socket's 'close' event drives the
 *   optional `onClose` hook (suppressed when `close()` initiated it), so the
 *   runtime can drop out of 'running' and schedule a reconnect instead of
 *   reporting a dead connection as live.
 *
 * `autoReconnect: false` is deliberate: SDK-owned reconnection was the F2
 * revival mechanism. Reconnect supervision belongs to the Host lifecycle.
 */
export class PausableLarkWsClient implements FeishuWsClient {
  private readonly inner: LarkWsInternals;
  private readonly hooks: PausableLarkWsClientHooks;
  private stopped = false;

  constructor(
    appId: string,
    appSecret: string,
    inner?: LarkWsInternals,
    hooks: PausableLarkWsClientHooks = {},
  ) {
    this.inner = inner ?? new lark.WSClient({
      appId,
      appSecret,
      loggerLevel: lark.LoggerLevel.info,
      autoReconnect: false,
    }) as unknown as LarkWsInternals;
    this.hooks = hooks;
  }

  async start(options: { eventDispatcher: lark.EventDispatcher }): Promise<void> {
    await this.inner.start(options);
    const deadline = Date.now() + WS_START_TIMEOUT_MS;
    for (;;) {
      if (this.stopped) throw new Error('Feishu WSClient stopped during connect');
      const socket = this.inner.wsConfig.getWSInstance();
      if (socket !== null) {
        // H1: registration is not liveness. The lark SDK's own isOpen checks
        // use readyState === OPEN (es/index.js ~85475); with autoReconnect off
        // a closed socket stays registered (the close handler returns before
        // setWSInstance(null)), so a bare `!== null` accepts a corpse and
        // reports 'running' over a dead socket with no recovery. Refusing here
        // routes the failure into the runtime's supervised reconnect instead.
        if ((socket as { readyState?: number }).readyState === WS_READY_STATE_OPEN) {
          this.watchSocketClose(socket);
          return;
        }
        throw new Error(
          `Feishu WSClient registered a socket that is not OPEN (readyState=${String((socket as { readyState?: number }).readyState)}); refusing to treat a dead socket as connected`,
        );
      }
      // Fail fast when the SDK has already given up: with autoReconnect off a
      // failed handshake logs 'connect failed' and returns in about a second,
      // clearing isConnecting long before the 30s deadline. Without this the
      // start loop would spin the full timeout on every bad-credential boot.
      if (this.inner.isConnecting === false) {
        throw new Error('Feishu WSClient aborted the connection attempt before a socket opened');
      }
      if (Date.now() >= deadline) {
        throw new Error(`Feishu WSClient start timed out after ${WS_START_TIMEOUT_MS}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, WS_CONNECT_POLL_MS));
    }
  }

  private watchSocketClose(socket: unknown): void {
    // The socket was readyState === OPEN when accepted in start()'s poll loop
    // (same tick, no I/O in between), so only the asynchronous 'close' path
    // matters here; a synchronous CLOSING/CLOSED check at attach time can no
    // longer trigger and would fire while the runtime is still 'starting',
    // where the hook's signal gets dropped (H1).
    const emitter = socket as { on?: (event: string, listener: () => void) => void };
    if (typeof emitter !== 'object' || emitter === null || typeof emitter.on !== 'function') return;
    emitter.on('close', () => {
      if (this.stopped) return; // close() terminates the socket itself
      this.hooks.onClose?.();
    });
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    const wsConfig = this.inner.wsConfig;
    const originalSet = wsConfig.setWSInstance.bind(wsConfig);
    wsConfig.setWSInstance = (ws: unknown): void => {
      if (ws === null || ws === undefined) {
        originalSet(ws);
        return;
      }
      // Socket born after stop: kill before the SDK registers/uses it.
      terminateWsInstance(ws);
    };
    // A late 'open' would otherwise start the ping timer again.
    this.inner.pingLoop = () => undefined;
    terminateWsInstance(wsConfig.getWSInstance());
    this.inner.close({ force: true });
  }
}

export interface FeishuConnectorRuntime<Adapter extends FeishuRuntimeAdapter = FeishuAdapter> {
  readonly outbound: Adapter;
  start(): Promise<void>;
  stop(): Promise<void>;
  handleWebhook(input: FeishuWebhookInput): Promise<FeishuWebhookResult>;
  /** Rebuild the provider connection in-process with new credentials and start ingress. */
  connect(config: Readonly<{ appId: string; appSecret: string; connectionMode: 'webhook' | 'websocket' }>): Promise<void>;
  /** Close the in-process ingress (WebSocket/reconnect timers); configuration values untouched. */
  disconnect(): Promise<void>;
  /** True when the provider ingress is live (webhook mode armed counts as connected once started). */
  isConnected(): boolean;
  /**
   * Live connection facts for the `feishu.test` operation. The activation-time
   * config/secrets snapshot goes stale once `connect()` adopts QR credentials
   * in-process, so readiness must be derived from runtime state only.
   */
  status(): { connectionMode: 'webhook' | 'websocket'; hasVerificationToken: boolean; connected: boolean };
}

export interface FeishuConnectorRuntimeOptions<Adapter extends FeishuRuntimeAdapter = FeishuAdapter> {
  readonly config: FeishuRuntimeConfig;
  readonly host: FeishuRuntimeHost;
  readonly logger: ConnectorLogger;
  readonly fetchFn?: typeof fetch;
  readonly createAdapter?: (
    appId: string,
    appSecret: string,
    logger: ConnectorLogger,
    options: FeishuAdapterOptions,
  ) => Adapter;
  readonly createWsClient?: (config: Readonly<{
    appId: string;
    appSecret: string;
    /** Unexpected-close notification; see PausableLarkWsClientHooks. */
    onClose?: () => void;
  }>) => FeishuWsClient;
  /** Base delay of the reconnect backoff (default 5s); doubles per attempt. */
  readonly reconnectDelayMs?: number;
  /** Cap of the reconnect backoff (default 60s). */
  readonly reconnectMaxDelayMs?: number;
}

function trimValue(value: string): string {
  return value.trim();
}

interface FeishuProviderState {
  appId: string;
  appSecret: string;
  connectionMode: 'webhook' | 'websocket';
  verificationToken?: string;
  groupBotMentionsJson?: string;
}

function hasCredentials(config: FeishuProviderState): boolean {
  return config.appId.length > 0 && config.appSecret.length > 0;
}

function parseMentions(value: string | undefined): FeishuAdapterOptions['groupBotMentions'] {
  if (value === undefined || value.trim() === '') return undefined;
  let candidate: unknown;
  try { candidate = JSON.parse(value); } catch { throw new TypeError('groupBotMentionsJson must be valid JSON'); }
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('groupBotMentionsJson must be an object');
  }
  const result: NonNullable<FeishuAdapterOptions['groupBotMentions']> = {};
  for (const [rawAlias, rawTarget] of Object.entries(candidate)) {
    const alias = rawAlias.trim();
    if (alias.length === 0 || rawTarget === null || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) {
      throw new TypeError('groupBotMentionsJson entries must contain an alias and target object');
    }
    const target = rawTarget as Record<string, unknown>;
    if (typeof target.openId !== 'string' || target.openId.trim() === '') {
      throw new TypeError(`groupBotMentionsJson.${alias}.openId must be non-empty`);
    }
    result[alias] = {
      openId: target.openId.trim(),
      ...(typeof target.displayName === 'string' && target.displayName.trim() !== ''
        ? { displayName: target.displayName.trim() } : {}),
    };
  }
  return result;
}

export function requireFeishuWebhookInput(candidate: unknown): FeishuWebhookInput {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('feishu webhook input must be an object');
  }
  return { body: (candidate as Record<string, unknown>).body };
}

async function providerMessage(adapter: FeishuRuntimeAdapter, message: FeishuInboundMessage): Promise<FeishuHostInboundMessage> {
  let senderName = message.senderName;
  let chatName = message.chatName;
  if (message.chatType === 'group') {
    senderName ??= await adapter.resolveSenderName(message.senderId).catch(() => undefined);
    senderName ??= await adapter.resolveSenderNameFromChat(message.senderId, message.chatId).catch(() => undefined);
    chatName ??= await adapter.resolveChatName(message.chatId).catch(() => undefined);
  }
  const attachments = message.attachments?.map(attachment => ({
    type: attachment.type,
    platformKey: attachment.feishuKey,
    ...(attachment.fileName === undefined ? {} : { fileName: attachment.fileName }),
    ...(attachment.duration === undefined ? {} : { duration: attachment.duration }),
  }));
  const sender = message.chatType === 'group' && message.senderId !== 'unknown'
    ? { id: message.senderId, ...(senderName === undefined ? {} : { name: senderName }) }
    : undefined;
  return {
    externalConversationId: message.chatId,
    providerMessageId: message.messageId,
    ...(message.senderId === 'unknown' || message.senderId.trim() === '' ? {} : { externalSenderId: message.senderId }),
    text: message.text,
    ...(attachments === undefined ? {} : { attachments }),
    ...(sender === undefined ? {} : { sender }),
    conversation: {
      type: message.chatType === 'group' ? 'group' : 'direct',
      ...(chatName === undefined ? {} : { title: chatName }),
    },
  };
}

async function cardMessage(adapter: FeishuRuntimeAdapter, action: FeishuCardAction): Promise<FeishuHostInboundMessage | null> {
  const value = action.actionValue as { cmd?: string; args?: string };
  const command = typeof value.cmd === 'string' && value.cmd.startsWith('/')
    ? `${value.cmd}${typeof value.args === 'string' && value.args ? ` ${value.args}` : ''}`
    : action.option?.startsWith('/') ? action.option : undefined;
  const chatType = action.chatType ?? await adapter.resolveChatType(action.chatId);
  if (chatType === undefined) return null;
  return {
    externalConversationId: action.chatId,
    providerMessageId: action.eventId,
    ...(action.senderId === 'unknown' || action.senderId.trim() === '' ? {} : { externalSenderId: action.senderId }),
    text: command ?? JSON.stringify(action.actionValue),
    ...(command === undefined || action.senderId === '' ? {} : { sender: { id: action.senderId } }),
    conversation: { type: chatType === 'group' ? 'group' : 'direct' },
  };
}

export function createFeishuConnectorRuntime<Adapter extends FeishuRuntimeAdapter = FeishuAdapter>(
  options: FeishuConnectorRuntimeOptions<Adapter>,
): FeishuConnectorRuntime<Adapter> {
  // Credentials may arrive only later via the feishu_qr_login operation — empty
  // values mean the runtime starts healthy and idle (no ingress) until connect().
  let current: FeishuProviderState = {
    appId: trimValue(options.config.appId),
    appSecret: trimValue(options.config.appSecret),
    connectionMode: options.config.connectionMode,
    ...(options.config.verificationToken === undefined ? {} : { verificationToken: options.config.verificationToken }),
    ...(options.config.groupBotMentionsJson === undefined ? {} : { groupBotMentionsJson: options.config.groupBotMentionsJson }),
  };
  const createAdapter = options.createAdapter ?? ((id, secret, logger, value) => (
    new FeishuAdapter(id, secret, logger, value) as unknown as Adapter
  ));
  const buildAdapterOptions = (): FeishuAdapterOptions => {
    const groupBotMentions = parseMentions(current.groupBotMentionsJson);
    return {
      ...(current.verificationToken === undefined ? {} : { verificationToken: current.verificationToken }),
      ...(groupBotMentions === undefined ? {} : { groupBotMentions }),
    };
  };
  let outbound: Adapter | undefined = hasCredentials(current)
    ? createAdapter(current.appId, current.appSecret, options.logger, buildAdapterOptions())
    : undefined;
  let tokenManager: FeishuTokenManager | undefined;
  const buildTokenManager = (): FeishuTokenManager => (
    new FeishuTokenManager({ appId: current.appId, appSecret: current.appSecret, ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }) })
  );
  if (outbound !== undefined) {
    tokenManager = buildTokenManager();
    outbound._injectTokenManager?.(tokenManager);
  }
  const requireOutbound = (): Adapter => {
    if (outbound === undefined) {
      throw new Error('Feishu connector is not configured — complete QR authorization (feishu_qr_login) first');
    }
    return outbound;
  };
  let state: 'idle' | 'starting' | 'running' | 'stopped' = 'idle';
  let ingressEpoch = 0;
  const isCurrent = (epoch: number): boolean => epoch === ingressEpoch && state !== 'stopped';
  let armed = false;
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let wsClient: FeishuWsClient | undefined;
  let identityAbort: AbortController | undefined;
  const identityTasks = new Set<Promise<void>>();
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const reconnectBaseDelayMs = options.reconnectDelayMs ?? 5_000;
  const reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 60_000;
  // Backoff, not a fixed interval: each consecutive failed supervise attempt
  // doubles the delay (capped), so a persistently dead endpoint is retried
  // ~70x/hour instead of ~700x, and each retry no longer hammers a fresh
  // tenant_access_token at a constant cadence. Reset on every transition into
  // 'running'.
  let reconnectAttempts = 0;
  const nextBackoffMs = (): number => {
    const exponential = Math.min(reconnectBaseDelayMs * 2 ** reconnectAttempts, reconnectMaxDelayMs);
    reconnectAttempts += 1;
    // ±20% jitter keeps simultaneous connectors from lock-stepping the Host.
    return Math.round(exponential * (0.8 + Math.random() * 0.4));
  };

  // Both return the real delivery outcome so callers can derive their
  // reported state from it instead of asserting success independently (G3):
  // a message dropped by the state recheck must never be reported 'processed'.
  const routeEvent = async (message: FeishuInboundMessage, webhookEventId?: string): Promise<boolean> => {
    if (state !== 'running') return false;
    const hostMessage = await providerMessage(requireOutbound(), message);
    // Group chats await name-resolution round-trips above; stop() landing in
    // that window must not still deliver (TOCTOU recheck after the await).
    if (state !== 'running') return false;
    // The webhook transport has a provider delivery ID distinct from the IM
    // message ID. Replays of that delivery must carry the same Host source key.
    await options.host.deliver(webhookEventId === undefined
      ? hostMessage
      : { ...hostMessage, providerMessageId: webhookEventId, mediaSourceMessageId: message.messageId });
    return true;
  };
  const routeCard = async (action: FeishuCardAction): Promise<'delivered' | 'not_running' | 'chat_type_unknown'> => {
    if (state !== 'running') return 'not_running';
    const message = await cardMessage(requireOutbound(), action);
    if (message === null) return 'chat_type_unknown';
    if (state !== 'running') return 'not_running';
    await options.host.deliver(message);
    return 'delivered';
  };

  const startIngress = async (): Promise<void> => {
    const adapter = requireOutbound();
    const manager = tokenManager ?? buildTokenManager();
    tokenManager = manager;
    // Identity discovery is optional, but its I/O still belongs to this
    // ingress generation. Retiring it must not access a revoked Host logger
    // or publish an old identity into an adapter after disconnect/reconfigure.
    identityAbort?.abort();
    const cancellation = new AbortController();
    identityAbort = cancellation;
    const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(30_000)]);
    const identityTask = manager.getTenantAccessToken(signal).then(async token => {
      signal.throwIfAborted();
      const response = await (options.fetchFn ?? globalThis.fetch)('https://open.feishu.cn/open-apis/bot/v3/info', {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      signal.throwIfAborted();
      if (!response.ok) return;
      const data = await response.json() as { bot?: { open_id?: string } };
      signal.throwIfAborted();
      if (data.bot?.open_id) adapter.setBotOpenId(data.bot.open_id);
    }).catch(error => {
      if (!cancellation.signal.aborted) {
        options.logger.warn({ error }, '[FeishuRuntime] Bot identity resolution failed');
      }
    }).finally(() => { identityTasks.delete(identityTask); });
    identityTasks.add(identityTask);
    if (current.connectionMode !== 'websocket') return;
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: Record<string, unknown>) => {
        const parsed = adapter.parseEvent({ header: { event_type: 'im.message.receive_v1' }, event: data });
        if (parsed !== null) await routeEvent(parsed);
      },
      'card.action.trigger': async (data: Record<string, unknown>) => {
        const parsed = adapter.parseCardAction({
          header: { event_type: 'card.action.trigger', event_id: data.event_id }, event: data,
        });
        if (parsed !== null) await routeCard(parsed);
      },
    });
    const createWs = options.createWsClient ?? ((value: Readonly<{ appId: string; appSecret: string; onClose?: () => void }>) => (
      new PausableLarkWsClient(value.appId, value.appSecret, undefined, { onClose: value.onClose })
    ));
    const client = createWs({ appId: current.appId, appSecret: current.appSecret, onClose: () => handleUnexpectedClose(client) });
    wsClient = client;
    // PausableLarkWsClient.start() settles only once the socket is really
    // open (or stop/timeout/SDK give-up aborts it), so no outer timer needed.
    // On rejection the client must be torn down here: an un-closed client
    // keeps its registered socket, ping loop and close hook alive — the F2
    // orphan the facade exists to prevent, now on the routine failure path
    // (H1 made start() throw for dead sockets instead of accepting them).
    try {
      await client.start({ eventDispatcher: dispatcher });
    } catch (error) {
      client.close({ force: true });
      if (wsClient === client) wsClient = undefined;
      throw error;
    }
  };

  // G1: the only trustworthy signal of a dead ingress is the socket's own
  // 'close' event (the lark SDK leaves a dead socket registered when
  // autoReconnect is off, so polling its registry would report 'alive').
  // B3: the callback carries its originating client and only the CURRENT
  // client may tear the connection down — a leaked/orphaned client's late
  // close must not kill a healthy successor.
  const handleUnexpectedClose = (caller: FeishuWsClient): void => {
    if (wsClient !== caller) return; // orphan close: not our connection
    // PausableLarkWsClient suppresses the callback for stop-initiated closes
    // via its stopped guard, so reaching here means an unexpected drop.
    if (state !== 'running') return;
    identityAbort?.abort();
    const dead = wsClient;
    wsClient = undefined;
    state = 'idle'; // no live inbound during reconnect; webhooks derive skipped
    startPromise = undefined;
    dead?.close({ force: true });
    scheduleReconnect('ingress socket closed unexpectedly');
  };

  const scheduleReconnect = (reason: string): void => {
    if (state === 'stopped' || reconnectTimer !== undefined) return;
    const delayMs = nextBackoffMs();
    options.logger.error(`[FeishuRuntime] ${reason}; reconnecting in ${delayMs}ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (state !== 'idle') return; // stop() or a fresh start() superseded it
      state = 'starting';
      const epoch = ingressEpoch;
      startPromise = startIngress()
        .then(() => {
          if (isCurrent(epoch)) {
            reconnectAttempts = 0;
            state = 'running';
            options.logger.info('[FeishuRuntime] Provider ingress started');
          }
        })
        .catch((error: unknown) => {
          // Timer-context rejection: never rethrow (unhandled rejection);
          // log and reschedule the backoff instead.
          if (!isCurrent(epoch)) return;
          state = 'idle';
          startPromise = undefined;
          options.logger.error({ error }, '[FeishuRuntime] Reconnect attempt failed');
          scheduleReconnect('reconnect attempt failed');
        });
    }, delayMs);
  };

  const stopIngress = (): Promise<void> => {
    ingressEpoch += 1;
    identityAbort?.abort();
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    wsClient?.close({ force: true });
    wsClient = undefined;
    // Join even providers that settle cancellation asynchronously. The Host
    // may revoke the context as soon as stop() resolves.
    return Promise.all([...identityTasks]).then(() => undefined);
  };

  return {
    get outbound() {
      return requireOutbound();
    },
    start() {
      if (state === 'stopped') return Promise.reject(new Error('Feishu connector runtime has been stopped'));
      if (startPromise !== undefined) return startPromise;
      armed = true;
      if (outbound === undefined) {
        // Armed but idle: no ingress until connect() supplies credentials.
        startPromise = Promise.resolve();
        return startPromise;
      }
      state = 'starting';
      const epoch = ingressEpoch;
      startPromise = startIngress()
        .then(() => {
          if (isCurrent(epoch)) {
            reconnectAttempts = 0;
            state = 'running';
            options.logger.info('[FeishuRuntime] Provider ingress started');
          }
        })
        .catch((error: unknown) => {
          // stop() aborts the in-flight start on purpose — that is not a start
          // failure and must not surface as an unhandled rejection.
          if (!isCurrent(epoch)) return;
          state = 'idle';
          startPromise = undefined;
          throw error;
        });
      return startPromise;
    },
    async connect(next) {
      const appId = trimValue(next.appId);
      const appSecret = trimValue(next.appSecret);
      if (appId.length === 0 || appSecret.length === 0) {
        throw new TypeError('appId and appSecret must be non-empty values');
      }
      if (state === 'stopped') throw new Error('Feishu connector runtime has been stopped');
      // Tear down the previous ingress before rebuilding: a live socket or a
      // pending reconnect timer from the old credentials must not survive.
      state = 'idle';
      const draining = stopIngress();
      const epoch = ingressEpoch;
      await draining;
      if (!isCurrent(epoch)) return;
      current = { ...current, appId, appSecret, connectionMode: next.connectionMode };
      outbound = createAdapter(appId, appSecret, options.logger, buildAdapterOptions());
      tokenManager = buildTokenManager();
      outbound._injectTokenManager?.(tokenManager);
      state = 'idle';
      startPromise = undefined;
      if (!armed) return;
      state = 'starting';
      startPromise = startIngress()
        .then(() => {
          if (isCurrent(epoch)) {
            reconnectAttempts = 0;
            state = 'running';
            options.logger.info('[FeishuRuntime] Provider ingress started');
          }
        })
        .catch((error: unknown) => {
          if (!isCurrent(epoch)) return;
          state = 'idle';
          startPromise = undefined;
          throw error;
        });
      return startPromise;
    },
    async disconnect() {
      if (state === 'stopped') return;
      // Close the in-process ingress AND drop the configured adapter/token
      // manager: the operation targetValues clear appId/appSecret, so any
      // retained outbound would keep sending with credentials the owner just
      // disconnected (the Host write-back does not restart the plugin).
      state = 'idle';
      const draining = stopIngress();
      const epoch = ingressEpoch;
      await draining;
      if (!isCurrent(epoch)) return;
      outbound = undefined;
      tokenManager = undefined;
      state = 'idle';
      startPromise = undefined;
    },
    isConnected() {
      return state === 'running';
    },
    status() {
      const verificationToken = current.verificationToken;
      return {
        connectionMode: current.connectionMode,
        hasVerificationToken: typeof verificationToken === 'string' && verificationToken.trim() !== '',
        connected: state === 'running',
      };
    },
    stop() {
      if (stopPromise !== undefined) return stopPromise;
      armed = false;
      state = 'stopped';
      stopPromise = stopIngress();
      return stopPromise;
    },
    async handleWebhook(candidate) {
      if (state === 'stopped') throw new Error('Feishu connector runtime has been stopped');
      if (current.connectionMode === 'websocket') return { kind: 'skipped', reason: 'websocket_mode' };
      if (outbound === undefined) return { kind: 'error', status: 503, message: 'feishu connector is not configured' };
      const adapter = outbound;
      const { body } = requireFeishuWebhookInput(candidate);
      const challenge = adapter.isVerificationChallenge(body);
      if (challenge !== null) return { kind: 'challenge', response: challenge };
      if (!adapter.verifyEventToken(body)) return { kind: 'error', status: 403, message: 'Invalid verification token' };
      // Events arriving before start() completed (state idle/starting) are not
      // delivered; report them honestly instead of dropping silently and
      // claiming they were processed.
      if (state !== 'running') return { kind: 'skipped', reason: 'not_running' };
      const action = adapter.parseCardAction(body);
      if (action !== null) {
        const routed = await routeCard(action);
        if (routed === 'delivered') return { kind: 'processed', messageId: 'card-action' };
        // 'not_running' covers the guard killing the route mid-flight; only a
        // completed route with an unresolvable chat type is chat_type_unknown.
        return { kind: 'skipped', reason: routed === 'not_running' ? 'not_running' : 'chat_type_unknown' };
      }
      const parsed = adapter.parseEvent(body);
      if (parsed === null) return { kind: 'skipped', reason: 'unsupported_event' };
      const header = body !== null && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>).header : undefined;
      const eventId = header !== null && typeof header === 'object' && !Array.isArray(header)
        ? (header as Record<string, unknown>).event_id : undefined;
      const stableEventId = typeof eventId === 'string' && eventId.length > 0 ? eventId : undefined;
      return await routeEvent(parsed, stableEventId)
        ? { kind: 'processed', messageId: stableEventId ?? parsed.messageId }
        : { kind: 'skipped', reason: 'not_running' };
    },
  };
}
