// Adapted from mindfn/Hostlet-plugins remote-access @ 923fee1 (MIT, see LICENSE).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HttpError, onPath } from './platform.js';

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export function hostname(value) {
  if (typeof value !== 'string') throw new HttpError(400, '请输入完整域名，不含协议、端口或路径');
  const host = value.trim().toLowerCase();
  if (host.length > 253 || !host.includes('.') || isIP(host) || !host.split('.').every((part) => label.test(part))) {
    throw new HttpError(400, '请输入完整域名，不含协议、端口或路径');
  }
  return host;
}

// A login through the plugin keeps one certificate per zone. Existing cloudflared installations continue to work.
export const certDir = (dir) => join(dir, 'certs');
function locations(dir) {
  return [join(dir, '.cloudflared'), join(homedir(), '.cloudflared')];
}
// cloudflared writes new tunnel credentials next to the origin certificate it was given.
export function credentials(dir, id) {
  if (!uuid.test(id)) throw new HttpError(400, '无效的隧道编号');
  return [certDir(dir), ...locations(dir)]
    .map((base) => join(base, id + '.json'))
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
}

export function certificate(path) {
  // cloudflared's credentials/origin_cert.go specifies the JSON in this PEM block.
  const body = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]+?)-----END ARGO TUNNEL TOKEN-----/.exec(
    readFileSync(path, 'utf8'),
  )?.[1];
  if (!body) return;
  try {
    const { zoneID, apiToken } = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
    if (typeof zoneID === 'string' && /^[a-f0-9]{32}$/i.test(zoneID) && typeof apiToken === 'string' && apiToken) {
      return { zoneID, apiToken };
    }
  } catch {
    /* A malformed certificate needs a new login. */
  }
}

function certificates(dir) {
  const own = existsSync(certDir(dir))
    ? readdirSync(certDir(dir))
        .filter((name) => name.endsWith('.pem'))
        .map((name) => join(certDir(dir), name))
    : [];
  return [...own, ...locations(dir).map((base) => join(base, 'cert.pem'))].filter((path) =>
    statSync(path, { throwIfNoEntry: false })?.isFile(),
  );
}

// Reads are free. The only write is deleting a tunnel's own DNS record on request. Never return a certificate or token to the UI.
export async function zones(dir) {
  if (!(await onPath('cloudflared'))) return { status: 'install' };
  const found = new Map();
  let unavailable = false;
  for (const cert of certificates(dir)) {
    const account = certificate(cert);
    if (!account || found.has(account.zoneID)) continue;
    const get = (path, method = 'GET') =>
      fetch('https://api.cloudflare.com/client/v4/zones/' + account.zoneID + path, {
        method,
        headers: { authorization: 'Bearer ' + account.apiToken },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    try {
      const res = await get('');
      if ([401, 403, 404].includes(res.status)) continue;
      if (!res.ok) {
        unavailable = true;
        continue;
      }
      const name = (await res.json()).result?.name?.toLowerCase();
      if (name) found.set(account.zoneID, { name, cert, get });
      else unavailable = true;
    } catch {
      unavailable = true;
    }
  }
  if (found.size) return { status: 'ready', zones: [...found.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  return { status: unavailable ? 'unavailable' : 'login' };
}

async function records(zone, query) {
  const res = await zone.get('/dns_records?' + query);
  if (!res.ok) throw new HttpError(502, '暂时无法读取 ' + zone.name + ' 的 DNS 记录');
  const result = (await res.json()).result;
  if (!Array.isArray(result)) throw new HttpError(502, '暂时无法读取 ' + zone.name + ' 的 DNS 记录');
  return result;
}
function tunnelOf(record) {
  const id =
    record.type === 'CNAME'
      ? /^([a-f0-9-]+)\.cfargotunnel\.com\.?$/i.exec(record.content)?.[1]?.toLowerCase()
      : undefined;
  return id && uuid.test(id) ? id : undefined;
}

/**
 * Hostnames in the authorized zones that route to a Cloudflare tunnel. Only a subdomain whose tunnel credentials are on
 * this computer can be connected; any of them can be removed.
 */
export async function tunnels(dir, list) {
  const all = await Promise.all(
    list.map(async (zone) =>
      (await records(zone, 'type=CNAME&per_page=500')).flatMap((record) => {
        const id = tunnelOf(record);
        const name = record.name.toLowerCase();
        if (!id) return [];
        // The zone apex is never connected: that would take over the domain's own site.
        return [{ hostname: name, id, zone: zone.name, usable: name !== zone.name && !!credentials(dir, id) }];
      }),
    ),
  );
  return all.flat().sort((a, b) => a.hostname.localeCompare(b.hostname));
}

async function ready(dir) {
  const found = await zones(dir);
  if (found.status !== 'ready') {
    if (found.status === 'unavailable') throw new HttpError(502, '暂时无法读取 Cloudflare，请稍后再试');
    throw new HttpError(
      409,
      found.status === 'install'
        ? '未找到 cloudflared，请先安装并加入 PATH'
        : '还没有授权任何 Cloudflare 域名，请先登录授权',
    );
  }
  return found.zones;
}
const zoneFor = (list, domain) => list.find((z) => domain === z.name || domain.endsWith('.' + z.name));

/**
 * Delete the DNS record routing a hostname to a tunnel. Reports whether a hostname in any authorized domain still
 * uses that tunnel, in which case the tunnel itself must stay.
 */
export async function unroute(dir, domain) {
  const list = await ready(dir);
  const zone = zoneFor(list, domain);
  if (!zone) throw new HttpError(409, domain + ' 不在已授权的域名下');
  const record = (await records(zone, 'type=CNAME&per_page=500')).find((r) => r.name.toLowerCase() === domain);
  const id = record && tunnelOf(record);
  if (!record || !id) throw new HttpError(404, domain + ' 没有指向隧道的记录');
  // Read every domain before writing, so a failed read cannot leave the tunnel deleted under another hostname.
  const others = (await Promise.all(list.map((z) => records(z, 'type=CNAME&per_page=500'))))
    .flat()
    .filter((r) => r.id !== record.id && tunnelOf(r) === id);
  const res = await zone.get('/dns_records/' + encodeURIComponent(record.id), 'DELETE');
  if (!res.ok) throw new HttpError(502, '删除 ' + domain + ' 的 DNS 记录失败，请检查授权后重试');
  return { id, cert: zone.cert, shared: others.length > 0 };
}

/** What it takes to serve a hostname: an existing tunnel, a DNS route to add, or a new tunnel. Never replaces DNS. */
export async function plan(dir, domain, savedId) {
  const zone = zoneFor(await ready(dir), domain);
  if (!zone) throw new HttpError(409, domain + ' 不在已授权的域名下，请先授权它所在的域名');
  if (zone.name === domain) throw new HttpError(400, '请使用子域名，例如 hostlet.' + domain + '，不要占用根域名');
  const record = (await records(zone, 'name=' + encodeURIComponent(domain))).find(
    (r) => r.name.toLowerCase() === domain && ['A', 'AAAA', 'CNAME'].includes(r.type),
  );
  const id = record ? tunnelOf(record) : savedId;
  if (record && !id) throw new HttpError(409, domain + ' 已被其他服务使用，请换一个子域名');
  if (id && !credentials(dir, id)) throw new HttpError(409, '本机缺少 ' + domain + ' 所用隧道的凭据，请换一个子域名');
  return { cert: zone.cert, id, needsDns: !record };
}
