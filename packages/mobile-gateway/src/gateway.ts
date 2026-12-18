import { createServer, type Server } from 'node:https';
import type { Socket } from 'node:net';
import { hostname, networkInterfaces, userInfo } from 'node:os';
import { DEFAULT_PORT, FORBIDDEN_PORTS, UPSTREAM_API_BASE, UPSTREAM_WEB_BASE } from './constants.js';
import { sipsThumbnail, type AvatarResizer } from './http/avatars.js';
import { createRoutes } from './http/routes.js';
import { DeviceRegistry, type KeyValueStorage } from './pairing/devices.js';
import { SseHub } from './sse/hub.js';
import { LabelKeeper } from './state/label-keeper.js';
import { guard, type Logger } from './state/schedule.js';
import { nextRun } from './state/run-counter.js';
import { GatewayStore } from './state/store.js';
import { Sync } from './state/sync.js';
import { ensureCertificate } from './tls/cert-store.js';
import { UpstreamClient } from './upstream/http.js';
import { UpstreamSocket } from './upstream/socket.js';

/** The part of the Host's module surface the gateway uses (start host and settings host both have it). */
export interface GatewayHost {
  readonly dataPath: string;
  readonly storage: KeyValueStorage;
  readonly config: { get(key: string): Promise<unknown> };
  readonly log: Logger;
}

export interface GatewayOptions {
  readonly upstreamBase?: string;
  readonly webBase?: string;
  /** Tests bind loopback on a random port; production binds per `listenHost` on the configured port. */
  readonly bindHost?: string;
  readonly listenPort?: number;
  readonly now?: () => number;
  /** Avatar thumbnails; macOS `sips` by default (the gateway runs on the owner's Mac; tests pass a fake). */
  readonly resizeAvatar?: AvatarResizer;
}

export type GatewayState = 'starting' | 'running' | 'error' | 'stopped';

export interface GatewayStatus {
  readonly state: GatewayState;
  readonly port: number | null;
  readonly message: string | null;
  readonly fingerprint: string | null;
  /** The tunnel's hostname from settings; when set the gateway listens on this Mac only. */
  readonly publicHost: string | null;
}

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

export function macHostname(): string {
  return hostname().replace(/\.local$/i, '');
}

/** Port from settings: a whole number in 1024–65535 that is not one of the Cat Café or Redis ports. */
export async function configuredPort(config: GatewayHost['config']): Promise<{ port: number } | { error: string }> {
  const raw = await config.get('port').catch(() => undefined);
  const port = raw === undefined || raw === null || raw === '' ? DEFAULT_PORT : Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return { error: `端口 ${String(raw)} 不能用：要在 1024–65535 之间` };
  if (FORBIDDEN_PORTS.has(port)) return { error: `端口 ${port} 留给猫咖自己或 Redis，换一个（默认 ${DEFAULT_PORT}）` };
  return { port };
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The tunnel's hostname from settings (`publicAddress`), or null when the phone reaches the gateway on the LAN.
 * A pasted `https://name/` is read as `name`; anything else that is not a plain DNS name is refused.
 */
export async function configuredPublicHost(config: GatewayHost['config']): Promise<{ host: string | null } | { error: string }> {
  // A settings read that fails is not "left empty": reading it as empty would widen where the gateway listens.
  let raw: unknown;
  try {
    raw = await config.get('publicAddress');
  } catch {
    return { error: '读不到「外网地址」这项设置，网关先不启动；稍后在设置页重开插件再试。' };
  }
  if (raw === undefined || raw === null) return { host: null };
  const text = String(raw)
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/+$/, '');
  if (!text) return { host: null };
  if (!HOSTNAME.test(text)) return { error: `外网地址「${String(raw).slice(0, 80)}」不能用：填隧道给网关的域名，例如 mobile.example.com` };
  return { host: text };
}

/** Where the gateway listens: this Mac only behind a tunnel, every IPv4 interface on the LAN. */
export function listenHost(publicHost: string | null): string {
  return publicHost ? '127.0.0.1' : '0.0.0.0';
}

export class MobileGateway {
  readonly devices: DeviceRegistry;
  #status: GatewayStatus = { state: 'stopped', port: null, message: null, fingerprint: null, publicHost: null };
  #server: Server | null = null;
  readonly #sockets = new Set<Socket>();
  #hub: SseHub | null = null;
  #sync: Sync | null = null;
  #socket: UpstreamSocket | null = null;
  #upstream: UpstreamClient | null = null;
  /** deviceId → the conversation that device has open. */
  #focus: Map<string, string | null> | null = null;
  /** iPhone deviceId → the conversation that phone has open in the foreground. */
  #phoneFocus: Map<string, string | null> | null = null;

  constructor(
    private readonly host: GatewayHost,
    private readonly options: GatewayOptions = {},
  ) {
    this.devices = new DeviceRegistry(host.storage, options.now ? { now: options.now } : {});
  }

  status(): GatewayStatus {
    return this.#status;
  }

  /** Never throws: a failure is logged and shown on the settings page. */
  async start(): Promise<void> {
    this.#status = { state: 'starting', port: null, message: null, fingerprint: null, publicHost: null };
    try {
      await this.#start();
    } catch (error) {
      this.host.log('error', 'mobile gateway: start failed', { error: String(error) });
      this.#status = { ...this.#status, state: 'error', message: String((error as Error)?.message ?? error) };
      await this.#teardown();
    }
  }

  async #start(): Promise<void> {
    const now = this.options.now ?? Date.now;
    let port = this.options.listenPort;
    if (port === undefined) {
      const resolved = await configuredPort(this.host.config);
      if ('error' in resolved) {
        this.#status = { state: 'error', port: null, message: resolved.error, fingerprint: null, publicHost: null };
        this.host.log('warn', 'mobile gateway: refused port', { message: resolved.error });
        return;
      }
      port = resolved.port;
    }
    const publicHost = await configuredPublicHost(this.host.config);
    if ('error' in publicHost) {
      this.#status = { state: 'error', port: null, message: publicHost.error, fingerprint: null, publicHost: null };
      this.host.log('warn', 'mobile gateway: refused public address', { message: publicHost.error });
      return;
    }
    const cert = await ensureCertificate(this.host.dataPath, { hostname: macHostname(), ipAddresses: lanAddresses() });
    const focus = new Map<string, string | null>();
    const phoneFocus = new Map<string, string | null>();
    this.#focus = focus;
    this.#phoneFocus = phoneFocus;
    const store = new GatewayStore(now, await nextRun(this.host.dataPath));
    const hub = new SseHub({
      focusOf: (deviceId) => focus.get(deviceId) ?? null,
      onLastStreamClosed: (deviceId) => {
        const hadFocus = focus.delete(deviceId);
        const hadPhoneFocus = phoneFocus.delete(deviceId);
        if (hadFocus || hadPhoneFocus) this.#sync?.focusChanged();
      },
    });
    this.#hub = hub;
    let socket: UpstreamSocket | null = null;
    const upstream = new UpstreamClient({ baseUrl: this.options.upstreamBase ?? UPSTREAM_API_BASE });
    this.#upstream = upstream;
    const labels = new LabelKeeper({ upstream, store, log: this.host.log });
    const sync = new Sync({
      upstream,
      store,
      hub,
      labels,
      focused: () => new Set([...focus.values()].filter((v): v is string => typeof v === 'string')),
      phoneFocused: () => new Set([...phoneFocus.values()].filter((v): v is string => typeof v === 'string')),
      setRooms: (rooms) => socket?.setRooms(rooms),
      log: this.host.log,
      now,
    });
    this.#sync = sync;
    const handle = createRoutes({
      sync,
      store,
      upstream,
      hub,
      labels,
      devices: this.devices,
      focus,
      phoneFocus,
      ownerName: async () => {
        const configured = await this.host.config.get('ownerName').catch(() => undefined);
        if (typeof configured === 'string' && configured.trim()) return configured.trim();
        try {
          return userInfo().username;
        } catch {
          return '主人';
        }
      },
      webBase: this.options.webBase ?? UPSTREAM_WEB_BASE,
      resizeAvatar: this.options.resizeAvatar ?? sipsThumbnail,
      log: this.host.log,
      now,
    });
    const server = createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
      guard(this.host.log, 'request', () => handle(req, res));
    });
    server.on('connection', (s: Socket) => {
      this.#sockets.add(s);
      s.on('close', () => this.#sockets.delete(s));
      s.on('error', () => {});
    });
    server.on('tlsClientError', () => {});
    server.on('clientError', (_err, s) => s.destroy());
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(port, this.options.bindHost ?? listenHost(publicHost.host), () => {
        server.off('error', onError);
        server.on('error', (error) => this.host.log('warn', 'mobile gateway: server error', { error: String(error) }));
        resolve();
      });
    });
    const address = server.address();
    const boundPort = typeof address === 'object' && address ? address.port : port;
    this.#status = { state: 'running', port: boundPort, message: null, fingerprint: cert.fingerprint, publicHost: publicHost.host };
    this.host.log('info', 'mobile gateway: listening', { port: boundPort, publicHost: publicHost.host });

    socket = new UpstreamSocket({
      baseUrl: this.options.upstreamBase ?? UPSTREAM_API_BASE,
      cookie: async (fresh) => (await upstream.session(fresh)).cookie,
      onEvent: (name, payload) => sync.onUpstreamEvent(name, payload),
      onConnected: (reconnect) => sync.onUpstreamConnected(reconnect),
      onDisconnected: (reason, frozenMs) => {
        upstream.markStale();
        this.host.log('info', 'mobile gateway: upstream socket closed', { reason, ...(frozenMs !== undefined && { frozenMs }) });
      },
      log: this.host.log,
    });
    this.#socket = socket;
    guard(this.host.log, 'sync', async () => {
      await sync.start();
      if (this.#socket === socket) socket?.start();
    });
  }

  /**
   * A device was removed in settings: refuse its key from now on, drop what it had open (releasing
   * that conversation's room unless something else needs it) and close its event streams.
   */
  deviceRevoked(deviceId: string): void {
    this.devices.forget(deviceId);
    const hadFocus = this.#focus?.delete(deviceId) ?? false;
    this.#phoneFocus?.delete(deviceId);
    this.#hub?.closeDevice(deviceId);
    if (hadFocus) this.#sync?.focusChanged();
  }

  async stop(): Promise<void> {
    await this.#teardown();
    this.#status = { state: 'stopped', port: null, message: null, fingerprint: null, publicHost: null };
  }

  async #teardown(): Promise<void> {
    this.#socket?.stop();
    this.#socket = null;
    this.#sync?.stop();
    this.#sync = null;
    this.#hub?.close();
    this.#hub = null;
    const server = this.#server;
    this.#server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of this.#sockets) s.destroy();
      });
    }
    this.#sockets.clear();
    this.#focus = null;
    this.#phoneFocus = null;
    this.#upstream?.close();
    this.#upstream = null;
  }
}
