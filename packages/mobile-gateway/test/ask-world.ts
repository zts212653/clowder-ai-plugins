// A conversation with two cats, behind a real gateway and a fake host: for the send and routing tests.
// All data is made up.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call } from './https-client.ts';

export const ASK = 'thread_demo_ask';

export async function bootAsk() {
  const upstream = await startFakeUpstream({
    cats: [
      { id: 'opus55', nickname: '宪宪', mentionPatterns: ['@示例宪宪'] },
      { id: 'codex61-sol', nickname: '小太阳', mentionPatterns: ['@示例小太阳'] },
    ],
    threads: [{ id: ASK, title: '示例：问问', lastActiveAt: Date.now(), participants: ['opus55'] }],
    messages: new Map(),
    executions: [],
    groups: [],
    cancel: () => ({ status: 200, body: {} }),
  });
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-send-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  return {
    upstream,
    port,
    key,
    send: (body: Record<string, unknown>) => call(port, 'POST', `/v1/conversations/${ASK}/messages`, { key, body }),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}
