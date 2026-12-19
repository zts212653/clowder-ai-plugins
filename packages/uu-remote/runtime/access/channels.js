// Adapted from mindfn/Hostlet-plugins remote-access @ 923fee1 (MIT, see LICENSE).
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { HttpError, onPath, readJson, startChild, writeDocuments } from './platform.js';
import { credentials, hostname, plan, tunnels, uuid, zones } from './cloudflare-zone.js';
import * as ssh from './server.js';

/** IPv4 addresses of this computer that another device on the same network can reach. */
export function lanAddresses() {
  return Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? [])
      // Link-local addresses and the 198.18.0.0/15 range that proxy TUN adapters use are not reachable from a phone.
      .filter(
        (a) => a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address),
      )
      .map((a) => ({ name, address: a.address })),
  );
}

export function channels(home, dir, gateway, changed, providers = {}) {
  const server = providers.ssh ?? ssh;
  const interfaces = providers.lan ?? lanAddresses;
  const launchChild = providers.launch ?? startChild;
  const providerPlan = providers.plan ?? plan;
  const available = providers.onPath ?? onPath;
  const lifetime = new AbortController();
  let inspecting = false;
  const stateFile = join(dir, 'channel.json');
  const config = join(dir, 'ingress.yml');
  const empty = join(dir, 'empty.yml');
  const state = readJson(stateFile, { enabled: false });
  if (
    !state ||
    typeof state.enabled !== 'boolean' ||
    (state.port !== undefined && (!Number.isInteger(state.port) || state.port < 1024 || state.port > 65535)) ||
    (state.channel && !['named', 'lan', 'server'].includes(state.channel.kind))
  ) {
    throw new Error('通道数据格式错误');
  }
  const port = () => state.port ?? 48126;
  const persist = () => writeDocuments(home, [{ path: stateFile, value: state, mode: 0o600 }]);
  const args = (file) => ['tunnel', '--config', file, '--no-autoupdate'];
  let task;
  let running;
  let deploying;
  let deployAbort;
  let busy = false;
  let disposed = false;
  let lastError = { detail: '', diagnostic: '' };
  const setError = (detail, diagnostic = detail) => {
    lastError = { detail, diagnostic };
  };
  const clearError = () => {
    lastError = { detail: '', diagnostic: '' };
  };

  const diagnosticOf = (cause, fallback) =>
    server.diagnosticOf(cause) ?? (cause instanceof HttpError ? cause.message : fallback);

  function assertActive() {
    if (disposed) throw new HttpError(409, '网关正在关闭');
  }
  // Do not pass a shell command or expose the CLI output in the console: it can include credentials.
  async function command(action, cert, argv) {
    assertActive();
    let output = '';
    const child = (task = launchChild('cloudflared', [...args(empty), '--origincert', cert, ...argv], {
      cwd: dir,
      env: { TUNNEL_FORCE_PROVISIONING_DNS: undefined, TUNNEL_CRED_FILE: undefined },
      onLine(line) {
        if (output.length < 65536) output += line;
      },
    }));
    const timeout = setTimeout(() => child.kill(), 60_000);
    try {
      const result = await child.exited;
      assertActive();
      if (result.code !== 0) throw new HttpError(502, action + '失败，请检查 Cloudflare 登录、域名和隧道状态');
      return output;
    } finally {
      clearTimeout(timeout);
      task = undefined;
    }
  }

  async function overview() {
    const found = await zones(dir);
    if (found.status !== 'ready') return { status: found.status, zones: [], tunnels: [] };
    return { status: 'ready', zones: found.zones.map((z) => z.name), tunnels: await tunnels(dir, found.zones) };
  }

  async function select(input) {
    if (input.kind === 'lan') {
      if (!interfaces().some((a) => a.address === input.address))
        throw new HttpError(409, '这台电脑上没有这个局域网地址，请刷新后重选');
      return { kind: 'lan', address: input.address };
    }
    if (input.kind === 'server') {
      if (!state.server) throw new HttpError(409, '请先部署公网服务器');
      return state.server;
    }
    if (!(await available('cloudflared'))) throw new HttpError(409, '未找到 cloudflared，请先安装并加入 PATH');
    const domain = hostname(input.hostname);
    const saved = state.channel?.kind === 'named' ? state.channel : undefined;
    const result = await providerPlan(dir, domain, saved?.hostname === domain ? saved.id : undefined);
    assertActive();
    let id = result.id;
    if (!id) {
      const name =
        domain.length <= 63 ? domain : 'hostlet-' + createHash('sha256').update(domain).digest('hex').slice(0, 24);
      const created = await command('创建隧道', result.cert, ['create', '--output', 'json', name]);
      try {
        id = JSON.parse(created)?.id;
      } catch {
        /* A successful create may already have reserved the name. */
      }
      if (typeof id !== 'string' || !uuid.test(id))
        throw new HttpError(502, '未取得新隧道 UUID，请检查 Cloudflare 中的隧道');
    }
    const channel = { kind: 'named', id, hostname: domain, needsDns: result.needsDns };
    if (channel.needsDns) {
      // A failed DNS change can be retried without creating another tunnel.
      state.channel = channel;
      state.enabled = false;
      persist();
      await command('添加 DNS 路由', result.cert, ['route', 'dns', id, domain]);
      channel.needsDns = false;
    }
    return channel;
  }

  const bind = (channel) => (channel?.kind === 'lan' ? channel.address : '127.0.0.1');
  function exitedWith(child, reason) {
    void child.exited.then((result) => {
      if (child !== running) return;
      running = undefined;
      gateway.unlisten();
      setError(reason(result.code ?? result.signal));
      home.log?.('warn', `Channel exited: ${lastError.diagnostic}`);
      changed();
    });
  }
  function launch(channel, target) {
    assertActive();
    if (channel.kind === 'lan') {
      // Nothing to run: the gateway itself listens on the LAN address.
      const idle = { stop: async () => {}, exited: new Promise(() => {}) };
      running = idle;
      // The default port is not part of an origin; the gateway compares the exact origin a browser sends.
      gateway.publish(new URL('http://' + channel.address + ':' + port()).origin);
      return;
    }
    if (channel.kind === 'server') {
      const child = (running = server.forward(server.sshCommand(channel.command), dir, channel.remotePort, target));
      gateway.publish('https://' + channel.hostname);
      exitedWith(child, (code) => 'SSH 连接已断开（' + code + '），请检查网络或服务器后重新连接');
      return;
    }
    hostname(channel.hostname);
    const file = credentials(dir, channel.id);
    if (!file) throw new HttpError(409, '本机缺少该隧道的凭据文件');
    // JSON is valid YAML. Use a private config, independent of any existing cloudflared service.
    writeDocuments(home, [
      {
        path: config,
        mode: 0o600,
        value: {
          tunnel: channel.id,
          'credentials-file': file,
          ingress: [{ hostname: channel.hostname, service: target }, { service: 'http_status:404' }],
        },
      },
    ]);
    const child = (running = launchChild('cloudflared', [...args(config), 'run', channel.id], {
      cwd: dir,
      onLine: () => {},
      onStderrLine: () => true,
    }));
    gateway.publish('https://' + channel.hostname);
    exitedWith(child, (code) => 'cloudflared 已退出（' + code + '），请检查隧道凭据与网络后重新启动');
  }

  async function start(input) {
    if (busy || running) throw new HttpError(409, '请先停止当前通道');
    if (deployInProgress()) throw new HttpError(409, '公网服务器还在部署，请稍候');
    assertActive();
    busy = true;
    clearError();
    const saved = { channel: state.channel, enabled: state.enabled };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeDocuments(home, [{ path: empty, value: {}, mode: 0o600 }]);
      // Restore from the saved channel, and its local credentials, even when a provider API is unavailable.
      const channel = input ? await select(input) : state.channel;
      if (!input && channel?.kind === 'lan') await select(channel);
      if (channel?.kind === 'server') {
        if (
          !Number.isInteger(channel.remotePort) ||
          channel.remotePort < 1024 ||
          channel.remotePort > 65535 ||
          server.publicHost(channel.hostname, hostname) !== channel.hostname
        )
          throw new HttpError(409, '请重新配置服务器');
      }
      if (!channel) throw new HttpError(409, '没有可恢复的通道');
      assertActive();
      const target = await gateway.listen(port(), assertActive, bind(channel));
      assertActive();
      state.channel = channel;
      state.enabled = true;
      launch(channel, target);
      persist();
    } catch (cause) {
      const failed = running;
      running = undefined;
      // Never let a failed switch resurrect a previous enabled flag on a different target.
      if (state.channel?.kind !== 'named' || !state.channel.needsDns) Object.assign(state, saved);
      gateway.unlisten();
      await failed?.stop();
      setError(cause instanceof Error ? cause.message : '启动通道失败', diagnosticOf(cause, '启动通道失败'));
      home.log?.('warn', `Channel start failed: ${lastError.diagnostic}`);
      throw cause;
    } finally {
      busy = false;
      changed();
    }
  }

  async function configure(next) {
    if (busy) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (next === port()) return;
    const save = () => {
      assertActive();
      writeDocuments(home, [{ path: stateFile, value: { ...state, port: next }, mode: 0o600 }]);
      state.port = next;
    };
    if (!running || !state.channel) {
      save();
      changed();
      return;
    }
    busy = true;
    try {
      const target = await gateway.listen(next, save, bind(state.channel));
      const previous = running;
      running = undefined;
      await previous?.stop();
      assertActive();
      launch(state.channel, target);
      clearError();
    } catch (cause) {
      if (!running) gateway.unlisten();
      const message =
        cause instanceof Error && 'code' in cause && cause.code === 'EADDRINUSE'
          ? '该网关端口已被占用，请换一个端口'
          : '未能切换网关端口，请检查通道状态';
      setError(message);
      throw new HttpError(409, message);
    } finally {
      busy = false;
      changed();
    }
  }

  // Prepare a blank Linux server through the user's SSH command: Caddy with an sslip.io certificate in front of a
  // loopback port, which the reverse forward then connects to this gateway. Runs in the background with visible steps.
  function deploy(line) {
    const args = server.sshCommand(line);
    if (busy || (deploying && !deploying.error)) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && state.channel?.kind === 'server') throw new HttpError(409, '公网服务器正在使用，请先断开');
    assertActive();
    // ssh runs in the plugin's data directory, which a fresh install has not created yet.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    deploying = { step: 'probe', error: '', diagnostic: '' };
    deployAbort = new AbortController();
    changed();
    void prepare(line, args, deployAbort.signal);
  }
  const deployInProgress = () => !!deploying && !deploying.error;
  async function prepare(line, args, signal) {
    try {
      await server.probe(args, dir, signal);
      const ip = await server.publicAddress(args, dir, signal);
      const previous = state.server?.command === line.trim() ? state.server : undefined;
      const next = {
        kind: 'server',
        command: line.trim(),
        hostname: previous?.hostname ?? server.sslipName(ip),
        remotePort: previous?.remotePort ?? server.remotePort(),
        managed: true,
      };
      await server.deploy(
        args,
        dir,
        next.hostname,
        next.remotePort,
        (step) => {
          deploying = { step, error: '', diagnostic: '' };
          changed();
        },
        signal,
      );
      assertActive();
      state.server = next;
      persist();
      deploying = undefined;
    } catch (cause) {
      if (disposed || signal.aborted) return;
      const step = deploying?.step ?? 'probe';
      const detail = cause instanceof Error ? cause.message : '部署失败';
      const diagnostic = diagnosticOf(cause, '部署失败');
      deploying = { step, error: detail, diagnostic };
      home.log?.('warn', `Server deploy failed at ${step}: ${diagnostic}`);
    }
    changed();
  }
  // What the server's own proxy already serves: the first HTTPS site forwarding to a loopback port nobody listens on is
  // the one waiting for this gateway. A site answering any name uses the address the SSH configuration resolves to.
  async function suggest(args, signal) {
    const [found, ip] = await Promise.all([
      server.inspect(args, dir, signal),
      server.publicAddress(args, dir, signal).catch(() => ''),
    ]);
    const address = (site) => {
      const host = site.host || ip;
      try {
        return host ? server.publicHost(site.port === 443 ? host : host + ':' + site.port, hostname) : '';
      } catch {
        return '';
      }
    };
    const sites = found.sites
      .filter((site) => !found.listening.has(site.upstream))
      .map((site) => ({ hostname: address(site), remotePort: site.upstream }))
      .filter((site) => site.hostname);
    let spare = server.remotePort();
    for (let n = 0; n < 50 && found.listening.has(spare); n++) spare = server.remotePort();
    return { sites, ip, spare };
  }
  async function inspect(command) {
    const args = server.sshCommand(command);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertActive();
    if (inspecting || busy || deployInProgress()) throw new HttpError(409, '正在检查服务器，请稍候');
    inspecting = true;
    try {
      const signal = lifetime.signal;
      await server.probe(args, dir, signal);
      const { sites, ip, spare } = await suggest(args, signal);
      assertActive();
      const site = sites[0];
      return {
        hostname: site?.hostname ?? (ip ? server.publicHost(ip, hostname) : ''),
        remotePort: site?.remotePort ?? spare,
        detected: !!site,
        sites,
      };
    } finally {
      inspecting = false;
    }
  }
  // A server whose own reverse proxy already forwards a hostname (or public IP / custom HTTPS port) to a loopback port:
  // check login and that port, then remember it. Nothing on the server is changed. A blank address or port is filled
  // from the proxy configuration; with no matching site the port is a free one the proxy still has to forward to.
  async function attach(input) {
    const args = server.sshCommand(input.command);
    let host = input.hostname?.trim() ? server.publicHost(input.hostname, hostname) : '';
    let port = input.remotePort;
    if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
      throw new HttpError(400, '回环端口请填 1024–65535 之间的整数');
    }
    if (busy || deployInProgress()) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && state.channel?.kind === 'server') throw new HttpError(409, '公网服务器正在使用，请先断开');
    assertActive();
    busy = true;
    changed();
    // The same abort as a deployment: stopping the plugin ends the SSH check instead of waiting it out.
    deployAbort = new AbortController();
    const signal = deployAbort.signal;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      await server.probe(args, dir, signal);
      let detected = true;
      if (!host || port === undefined) {
        const { sites, ip, spare } = await suggest(args, signal);
        const site = sites.find((s) => (!host || s.hostname === host) && (port === undefined || s.remotePort === port));
        detected = !!site;
        host ||= site?.hostname ?? (ip ? server.publicHost(ip, hostname) : '');
        port ??= site?.remotePort ?? spare;
        if (!host) throw new HttpError(409, '没能从服务器读出对外地址，请手动填写反代使用的域名或公网 IP');
      }
      await server.portFree(args, dir, port, signal);
      assertActive();
      state.server = {
        kind: 'server',
        command: input.command.trim(),
        hostname: host,
        remotePort: port,
        managed: false,
      };
      persist();
      deploying = undefined;
      return { hostname: host, remotePort: port, detected };
    } finally {
      busy = false;
      if (!disposed) changed();
    }
  }
  async function undeploy() {
    const saved = state.server;
    if (!saved) return;
    if (busy || deployInProgress()) throw new HttpError(409, '正在更改通道，请稍后再试');
    if (running && state.channel?.kind === 'server') throw new HttpError(409, '公网服务器正在使用，请先断开');
    assertActive();
    busy = true;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (saved.managed !== false) await server.undeploy(server.sshCommand(saved.command), dir, lifetime.signal);
      assertActive();
      state.server = undefined;
      if (state.channel?.kind === 'server') {
        state.channel = undefined;
        state.enabled = false;
      }
      persist();
      deploying = undefined;
    } finally {
      busy = false;
      changed();
    }
  }

  async function stop(unload = false) {
    let persistenceFailure;
    if (!unload) {
      if (busy) throw new HttpError(409, '正在更改通道，请稍后再试');
      state.enabled = false;
      try {
        persist();
      } catch (error) {
        state.enabled = true;
        persistenceFailure = error;
      }
    } else {
      disposed = true;
      lifetime.abort();
      deployAbort?.abort();
    }
    busy = true;
    const process = running;
    running = undefined;
    if (unload) gateway.publish();
    else gateway.unlisten();
    try {
      await Promise.all([task?.stop(), process?.stop()]);
    } finally {
      busy = false;
      clearError();
      if (!unload) changed();
    }
    if (persistenceFailure)
      throw new HttpError(500, '当前连接已断开，但未保存停用状态。请检查数据目录后再次停止，避免重启时恢复。');
  }
  return {
    start,
    stop,
    overview,
    configure,
    deploy,
    attach,
    inspect,
    undeploy,
    lan: interfaces,
    restore: () => (state.enabled && !home.checkOnly ? start() : Promise.resolve()),
    status: () => ({
      channel: state.channel,
      active: !!running,
      busy,
      error: lastError.detail,
      port: port(),
      server: state.server && {
        command: state.server.command,
        hostname: state.server.hostname,
        remotePort: state.server.remotePort,
        managed: state.server.managed !== false,
      },
      deploying: deploying && { step: deploying.step, error: deploying.error },
    }),
    // Bounded diagnostic view for Hostlet members: never exposes SSH commands, tunnel IDs or raw process stderr.
    memberStatus: () => ({
      restoreEnabled: state.enabled,
      channel: state.channel
        ? {
            kind: state.channel.kind,
            ...(state.channel.kind === 'named' ? { hostname: state.channel.hostname } : {}),
            ...(state.channel.kind === 'lan' ? { address: state.channel.address } : {}),
            ...(state.channel.kind === 'server'
              ? {
                  hostname: state.channel.hostname,
                  remotePort: state.channel.remotePort,
                  managed: state.channel.managed !== false,
                }
              : {}),
          }
        : undefined,
      active: !!running,
      busy,
      error: lastError.diagnostic,
      port: port(),
      server: state.server && {
        hostname: state.server.hostname,
        remotePort: state.server.remotePort,
        managed: state.server.managed !== false,
      },
      deploying: deploying && { step: deploying.step, error: deploying.diagnostic },
    }),
  };
}
