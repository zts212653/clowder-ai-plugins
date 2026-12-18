import QRCode from 'qrcode';
import { configuredPort, configuredPublicHost, lanAddresses, macHostname, type GatewayHost, type GatewayStatus } from './gateway.js';
import { DeviceRegistry, type DeviceRecord } from './pairing/devices.js';
import { ensureCertificate } from './tls/cert-store.js';

export const SETTINGS_METHODS = {
  pair: 'mobile.pair',
  devices: 'mobile.devices',
  revoke: 'mobile.revoke',
} as const;

const DEVICE_LIST_POLL_MS = 5 * 60_000;

export interface SettingsRuntime {
  /** The running gateway, when this settings call shares the started definition. */
  status(): GatewayStatus | null;
  deviceRevoked(deviceId: string): void;
}

interface SettingsCall {
  readonly signal?: AbortSignal;
  assertCurrent?(): void | Promise<void>;
}

async function current(call?: SettingsCall): Promise<void> {
  call?.signal?.throwIfAborted();
  await call?.assertCurrent?.();
}

/**
 * The QR payload. Behind a tunnel (`publicHost`) the phone reaches the gateway only by that name, so the link
 * carries it instead of the Mac's LAN name and address; the port and fingerprint stay for the LAN form's sake.
 */
export function pairUrl(
  input: { port: number; fingerprint: string; code: string } & ({ publicHost: string } | { hostname: string; ip: string }),
): string {
  const where: Record<string, string> =
    'publicHost' in input ? { pub: input.publicHost } : { h: `${input.hostname}.local`, ip: input.ip };
  const q = new URLSearchParams({ v: '1', ...where, p: String(input.port), fp: input.fingerprint, c: input.code });
  return `catcafe://pair?${q.toString()}`;
}

function when(at: number | null): string {
  if (!at) return '还没来过';
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `上次来过 ${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** One row of the Host-rendered `rows` result (contract OperationRow). */
export interface SettingsRow {
  readonly key: string;
  readonly label: string;
  readonly detail: string;
  readonly actions?: ReadonlyArray<{ readonly action: 'revoke'; readonly input: { readonly deviceId: string }; readonly confirm: string }>;
}

function gatewayRow(status: GatewayStatus | null, configuredError: string | null): SettingsRow {
  if (configuredError) return { key: 'gateway', label: '网关没启动', detail: configuredError };
  if (!status || status.state === 'stopped') return { key: 'gateway', label: '网关未启用', detail: '打开插件开关后，手机才能连上来。' };
  if (status.state === 'error') return { key: 'gateway', label: '网关没启动', detail: (status.message ?? '启动失败').slice(0, 500) };
  if (status.state === 'starting') return { key: 'gateway', label: '网关正在启动', detail: '' };
  if (status.publicHost) return { key: 'gateway', label: '网关在运行', detail: `https://${status.publicHost}（经隧道，只听这台 Mac 的 ${status.port} 端口）` };
  const ip = lanAddresses()[0];
  return { key: 'gateway', label: '网关在运行', detail: ip ? `https://${ip}:${status.port}` : `端口 ${status.port}（没找到局域网地址）` };
}

function revokeConfirm(d: DeviceRecord, devices: readonly DeviceRecord[]): string {
  const name = d.name.slice(0, 40);
  if (d.platform === 'watchos') return `作废「${name}」的钥匙？要在 iPhone 上重新给手表配一次才能再连。`;
  const watch = devices.some((w) => w.pairedBy === d.deviceId) ? '它配给手表的钥匙也一起作废。' : '';
  return `作废「${name}」的钥匙？这台设备要重新扫码才能再连。${watch}`;
}

export function deviceRows(
  devices: readonly DeviceRecord[],
  status: GatewayStatus | null,
  configuredError: string | null,
  now: number,
): { rows: SettingsRow[]; pollUntil: number } {
  return {
    rows: [
      gatewayRow(status, configuredError),
      ...devices.map((d) => ({
        key: d.deviceId,
        label: d.name.slice(0, 200),
        detail: `${d.platform === 'watchos' ? 'Apple Watch' : 'iPhone'} · ${when(d.lastSeenAt)}`,
        actions: [{ action: 'revoke' as const, input: { deviceId: d.deviceId }, confirm: revokeConfirm(d, devices) }],
      })),
    ],
    pollUntil: now + DEVICE_LIST_POLL_MS,
  };
}

export function createSettings(host: GatewayHost, runtime: SettingsRuntime, now: () => number = Date.now) {
  const devices = new DeviceRegistry(host.storage, { now });
  const rows = async () => {
    const port = await configuredPort(host.config);
    return { render: 'rows', data: deviceRows(await devices.list(), runtime.status(), 'error' in port ? port.error : null, now()) };
  };
  return {
    actions: {
      [SETTINGS_METHODS.pair]: async (_params: unknown, _action?: unknown, call?: SettingsCall) => {
        await current(call);
        const port = await configuredPort(host.config);
        // Shown as a readable line on the settings page (the Host renders by the returned `render`).
        if ('error' in port) return { render: 'text', data: port.error };
        const publicHost = await configuredPublicHost(host.config);
        if ('error' in publicHost) return { render: 'text', data: publicHost.error };
        const ip = lanAddresses()[0];
        if (!publicHost.host && !ip) return { render: 'text', data: '这台 Mac 现在没有局域网地址，连上 Wi‑Fi 再试。' };
        const where = publicHost.host ? { publicHost: publicHost.host } : { hostname: macHostname(), ip: ip ?? '' };
        const cert = await ensureCertificate(host.dataPath, { hostname: macHostname(), ipAddresses: lanAddresses() });
        const { code } = await devices.createPairCode();
        await current(call);
        const running = runtime.status();
        const url = await QRCode.toDataURL(pairUrl({ ...where, port: running?.port ?? port.port, fingerprint: cert.fingerprint, code }), {
          width: 384,
          margin: 2,
        });
        return {
          render: 'img',
          data: { url },
          label: running?.state === 'running' ? '用手机扫码，5 分钟内有效，只能用一次' : '二维码已生成，但网关还没在运行：先打开插件开关再扫',
        };
      },
      [SETTINGS_METHODS.devices]: async (_params: unknown, _action?: unknown, call?: SettingsCall) => {
        await current(call);
        return rows();
      },
      [SETTINGS_METHODS.revoke]: async (params: unknown, _action?: unknown, call?: SettingsCall) => {
        await current(call);
        const input = (params as { input?: { deviceId?: unknown } } | null)?.input;
        const deviceId = typeof input?.deviceId === 'string' ? input.deviceId : null;
        if (!deviceId) throw new Error('缺少设备');
        for (const id of await devices.revoke(deviceId)) runtime.deviceRevoked(id);
        return rows();
      },
    },
  };
}
