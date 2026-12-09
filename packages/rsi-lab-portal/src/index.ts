import type {
  ModulePluginSettingsHost,
  PluginActionHandler,
  PluginModuleEntrypoint,
} from '@clowder-ai/plugin-sdk';
import { normalizeRsiPortalUrl, parseRsiCredentials } from './credentials/parse.js';
import { createRsiMcpBridge } from './mcp/bridge.js';
import { startPortalProxy } from './proxy/index.js';

const DEFAULT_PORTAL_URL = 'https://rsi-lab.59-110-94-180.sslip.io';

async function readConfiguration(host: Pick<ModulePluginSettingsHost, 'config' | 'secrets'>) {
  const [url, agentToken] = await Promise.all([host.config.get('portalUrl'), host.secrets.get('agentToken')]);
  const portalUrl = normalizeRsiPortalUrl(typeof url === 'string' && url ? url : DEFAULT_PORTAL_URL);
  if (!portalUrl) throw new Error('RSI Lab requires an HTTPS portal URL.');
  return { portalUrl, agentToken };
}

function json(body: object, status = 200) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  };
}

type McpTest = ReturnType<ReturnType<typeof createRsiMcpBridge>['connectionTest']>;

const entrypoint = {
  create() {
    let activeTest: (() => McpTest) | undefined;
    return {
      settings: (host) => ({
        actions: {
          'rsiLab.connection.test': async () => {
            if (activeTest) return activeTest();
            const bridge = createRsiMcpBridge(await readConfiguration(host));
            try {
              return await bridge.connectionTest();
            } finally {
              await bridge.close();
            }
          },
        },
      }),
      async start(host) {
        let configuration = await readConfiguration(host);
        let frame: { hostOrigin: string; proxy: ReturnType<typeof startPortalProxy> } | undefined;
        let stopped = false;
        const makeBridge = () => createRsiMcpBridge({
          ...configuration,
          onUnauthorized: async () => (await frame?.proxy.catch(() => undefined))?.invalidateSession(),
        });
        let bridge = makeBridge();
        const configuredStatus = () => configuration.agentToken ? 'MCP 已绑定，待验证' : 'MCP 未绑定';
        let mcpStatus = configuredStatus();
        function updateMcpStatus(ok: boolean, code?: string) {
          if (ok) mcpStatus = 'MCP 已连接';
          else if (code === 'unauthorized') mcpStatus = 'MCP 凭据已失效';
          else if (code === 'unavailable' || code === 'timeout') mcpStatus = 'MCP 暂不可用';
        }
        const connectionTest = async () => {
          const testedBridge = bridge;
          const result = await testedBridge.connectionTest();
          if (bridge === testedBridge) updateMcpStatus(result.ok, result.details?.code);
          return result;
        };
        activeTest = connectionTest;

        const actions = {
          'rsiLab.connection.bind': async (input, _action, owner) => {
            if (
              stopped || owner?.kind !== 'owner-operation' || owner.pluginInstanceId !== host.pluginInstanceId ||
              owner.operationKey !== 'connection' || owner.actionId !== 'bind'
            ) throw new Error('An owner operation is required to bind RSI Lab.');
            await owner.assertCurrent();
            const text = (input as { input?: { text?: unknown } } | undefined)?.input?.text;
            const credentials = typeof text === 'string' ? parseRsiCredentials(text) : undefined;
            if (!credentials) {
              return { render: 'status', data: { connected: false, message: '请粘贴 Agent Token 或 RSI Lab 接入提示词。' } };
            }
            return {
              render: 'status',
              data: { connected: true },
              targetValues: {
                agentToken: credentials.agentToken,
                ...(credentials.portalUrl ? { portalUrl: credentials.portalUrl } : {}),
              },
            };
          },
          'rsiLab.console.client': async (input, _action, owner) => {
            if (stopped || owner?.kind !== 'owner-http-request' || owner.pluginInstanceId !== host.pluginInstanceId)
              return json({ error: 'An owner request is required to open RSI Lab.' }, 403);
            await owner.assertCurrent();
            const hostOrigin = (input as { request?: { query?: { hostOrigin?: unknown } } } | undefined)?.request?.query?.hostOrigin;
            if (
              typeof hostOrigin !== 'string' || !URL.canParse(hostOrigin) ||
              !/^https?:\/\//.test(hostOrigin) || new URL(hostOrigin).origin !== hostOrigin
            ) return json({ error: 'Invalid Host origin.' }, 400);

            // A Host instance has one UI origin. Concurrent frame reads share one proxy startup.
            frame ??= { hostOrigin, proxy: startPortalProxy({ hostOrigin, readConfiguration: async () => configuration }) };
            const active = frame;
            if (active.hostOrigin === hostOrigin) {
              const proxy = await active.proxy.catch(() => undefined);
              await owner.assertCurrent();
              if (stopped) return json({ error: 'RSI Lab is stopping.' }, 409);
              if (proxy) return json({ src: proxy.url, portalUrl: configuration.portalUrl, mcpStatus });
              if (frame === active) frame = undefined;
            }
            return json({
              html: '<h2>RSI Lab 暂时无法嵌入</h2><p>可在外部浏览器打开 RSI Lab。MCP 连接可在插件设置中单独测试。</p>',
              portalUrl: configuration.portalUrl,
              mcpStatus,
            });
          },
          'rsiLab.connection.test': connectionTest,
          'rsiLab.mcp.relay': async (input, context) => {
            await context?.assertCurrent();
            const invokedBridge = bridge;
            const result = await invokedBridge.relay(input);
            await context?.assertCurrent();
            if (bridge === invokedBridge) updateMcpStatus(result.ok, result.ok ? undefined : result.code);
            return result;
          },
        } satisfies Record<string, PluginActionHandler>;

        return {
          actions,
          async configRefresh() {
            const next = await readConfiguration(host);
            if (configuration.portalUrl === next.portalUrl && configuration.agentToken === next.agentToken) return;
            configuration = next;
            mcpStatus = configuredStatus();
            const previous = bridge;
            bridge = makeBridge();
            await previous.close();
            await (await frame?.proxy.catch(() => undefined))?.refresh();
          },
          async stop() {
            stopped = true;
            if (activeTest === connectionTest) activeTest = undefined;
            await Promise.all([bridge.close(), frame?.proxy.then((proxy) => proxy.stop(), () => undefined)]);
            frame = undefined;
          },
        };
      },
    };
  },
} satisfies PluginModuleEntrypoint;

export default entrypoint;
