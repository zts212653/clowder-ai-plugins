import { cloudLogin } from './cloud-login.js';
import { FORBIDDEN_PORTS } from '../service.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessKey } from './access-key.js';
import { channels } from './channels.js';
import { createGateway } from './gateway.js';
import { HttpError } from './platform.js';
import { workspaceEntry } from './workspace.js';

export function createAccess(host, service, css, js, providers) {
  const dir = join(host.dataPath, 'remote-access');
  const home = { dir, log: host.log };
  const login = cloudLogin(dir);
  const key = accessKey(home, join(dir, 'access-key.json'));
  const gateway = createGateway(home, fileURLToPath(new URL('.', import.meta.url)), workspaceEntry(service, css, js), {
    key,
    deviceFile: join(dir, 'devices.json'),
    changed() {},
  });
  const devices = gateway.devices;
  const driver = channels(home, dir, gateway, () => {}, providers);
  const flush = setInterval(() => {
    try {
      devices.flush();
    } catch {
      host.log('warn', 'Cannot save remote device activity');
    }
  }, 60000);
  flush.unref();
  let closed = false;
  const status = () => ({
    ...driver.memberStatus(),
    origin: gateway.origin(),
    protected: key.enabled(),
    login: login.status(),
    devices: devices.list(),
    pending: devices.pendingId(),
    remaining: devices.remaining(),
  });

  // Only called from an asserted owner-http-request for this plugin instance.
  async function request(op, input = {}) {
    if (closed) throw new HttpError(409, '远程接入已关闭');
    switch (op) {
      case 'access-status':
        return status();
      case 'access-lan':
        return driver.lan();
      case 'access-login':
        if (input.confirmed !== true) throw new HttpError(400, '请确认 Cloudflare 登录');
        login.start();
        break;
      case 'access-login-cancel':
        await login.cancel();
        break;
      case 'access-cloud':
        return driver.overview();
      case 'access-configure':
        if (
          !Number.isInteger(input.port) ||
          input.port < 1024 ||
          input.port > 65535 ||
          FORBIDDEN_PORTS.has(input.port) ||
          input.port === service.serverStatus?.().port
        )
          throw new HttpError(400, '请用 1024–65535 之间未被占用的端口，避开本机巡检和系统保留端口');
        await driver.configure(input.port);
        break;
      case 'access-key':
        if (typeof input.key !== 'string') throw new HttpError(400, '请输入口令');
        await key.update(input.key);
        devices.cancel();
        break;
      case 'access-clear-key':
        await key.update();
        devices.cancel();
        break;
      case 'access-start':
        if (!['lan', 'named', 'server'].includes(input.kind) || input.confirmed !== true)
          throw new HttpError(400, '请确认接入方式');
        await driver.start({ kind: input.kind, address: input.address, hostname: input.hostname });
        break;
      case 'access-stop':
        await driver.stop();
        break;
      case 'access-inspect':
        return driver.inspect(input.command);
      case 'access-attach':
        if (
          input.confirmed !== true ||
          typeof input.hostname !== 'string' ||
          !input.hostname.trim() ||
          !Number.isInteger(input.remotePort)
        )
          throw new HttpError(400, '请确认已有反代的域名及回环端口');
        await driver.attach(input);
        break;
      case 'access-deploy':
        if (input.confirmed !== true) throw new HttpError(400, '请先确认在空服务器上安装 Caddy');
        driver.deploy(input.command);
        break;
      case 'access-undeploy':
        if (input.confirmed !== true) throw new HttpError(400, '请确认解除服务器配置');
        await driver.undeploy();
        break;
      case 'access-pair':
        if (!gateway.origin()) throw new HttpError(409, '请先开启接入');
        return devices.start(gateway.origin());
      case 'access-cancel':
        if (devices.pendingId() === input.id) devices.cancel();
        break;
      case 'access-revoke':
        devices.revoke(input.id);
        break;
      default:
        throw new HttpError(400, '未知接入操作');
    }
    return status();
  }
  return {
    status,
    async request(op, input) {
      try {
        return await request(op, input);
      } catch (error) {
        if (error.code === 'EADDRINUSE') throw new Error('网关端口已占用，请换一个端口');
        if (error instanceof HttpError) throw error;
        throw new Error('接入操作未完成，请检查网络、工具和数据目录权限');
      }
    },
    async restore() {
      try {
        await driver.restore();
      } catch {
        host.log('warn', 'Remote access not restored, local controls remain available');
      }
    },
    async close() {
      closed = true;
      clearInterval(flush);
      try {
        await Promise.all([driver.stop(true), login.cancel()]);
      } finally {
        await gateway.close();
      }
    },
  };
}
