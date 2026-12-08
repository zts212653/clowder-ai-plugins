import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { buildPdlPanelHtml } from './html.js';
import { PushMonitor, sendTestPush } from './notifier.js';
import { LoopbackRemoteServer } from './server.js';
import { DEFAULT_REMOTE_PORT, RemoteWorkspaceService, readValidatedConfig } from './service.js';
import { SmartPinyinIme } from './smart-ime.js';
import { WindowsTouchKeyboardController } from './touch-keyboard.js';
import { UpstreamClient } from './upstream.js';
import { openPortraitCompanionWindow } from './window-launcher.js';

function jsonResponse(status, payload) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: Readable.from([JSON.stringify(payload ?? null)]),
  };
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function createUuRemotePlugin(options = {}) {
  return {
    create() {
      let activeServer = null;
      let pushMonitor = null;

      const testPushAction = async (host) => ({
        render: 'text',
        data: { text: await sendTestPush(host, options.fetchImpl) },
      });

      const checkConfig = async (host) => {
        const cfg = await readValidatedConfig(host.config, options.listenPort);
        if (!cfg.ok) return { ok: false, message: cfg.error };
        const current = activeServer?.status();
        const url = current?.url ?? `http://127.0.0.1:${cfg.port}/remote`;
        return {
          ok: true,
          message:
            current?.state === 'running'
              ? `运行正常：竖屏巡检页正在监听 ${url}（仅本机 127.0.0.1 回环，适配网易 UU 远程串流）。`
              : `配置有效：启用插件后将在 http://127.0.0.1:${cfg.port}/remote 启动竖屏工作台。`,
        };
      };

      const statusText = async (host) => {
        const cfg = await readValidatedConfig(host.config, options.listenPort);
        const current = activeServer?.status();
        if (current?.state === 'running' && current.url) {
          return {
            render: 'text',
            data: {
              text: `运行中：${current.url}\n手机打开「网易 UU 远程」连上本机后，切换至 430×932 竖屏伴侣窗并开启「触控模式」即可使用。`,
            },
          };
        }
        if (current?.state === 'error') {
          return { render: 'text', data: { text: `启动受阻：${current.error}` } };
        }
        const targetPort = cfg.ok ? cfg.port : DEFAULT_REMOTE_PORT;
        return {
          render: 'text',
          data: {
            text: `当前尚未启用监听；打开插件开关后将自动监听 http://127.0.0.1:${targetPort}/remote。`,
          },
        };
      };

      const launchWindowAction = async (host) => {
        const current = activeServer?.status();
        if (current?.state !== 'running' || !current.url) {
          throw new Error('请先打开插件启用开关，待本机 /remote 监听就绪后再弹出竖屏伴侣窗');
        }
        host.log('info', 'opening uu-remote portrait companion window', { url: current.url });
        const receipt = await openPortraitCompanionWindow(current.url, {
          spawnWindow: options.spawnWindow,
          platform: options.platform,
        });
        return { render: 'text', data: { text: receipt.message } };
      };

      return {
        settings(host) {
          return {
            actions: {
              'uu-remote.check': () => checkConfig(host),
              'uu-remote.status': () => statusText(host),
              'uu-remote.open-window': () => launchWindowAction(host),
              'uu-remote.test-push': () => testPushAction(host),
            },
          };
        },

        async start(host) {
          const [cssText, jsText] = await Promise.all([
            readFile(new URL('../ui/remote.css', import.meta.url), 'utf8'),
            readFile(new URL('../ui/remote.js', import.meta.url), 'utf8'),
          ]);
          const panelHtml = buildPdlPanelHtml({ cssText, jsText });
          const upstream = new UpstreamClient({
            baseUrl: options.upstreamBase,
            externalEndpoint: host.external?.endpoint,
          });
          const touchKeyboard =
            options.touchKeyboard ?? new WindowsTouchKeyboardController({ platform: options.platform });
          const smartIme = options.smartIme ?? new SmartPinyinIme({ dataPath: host.dataPath });

          let service = null;
          const server = new LoopbackRemoteServer({
            cssText,
            jsText,
            getService: () => service,
            log: host.log,
          });
          activeServer = server;

          service = new RemoteWorkspaceService({
            host,
            upstream,
            touchKeyboard,
            smartIme,
            listenPortOverride: options.listenPort,
            serverStatus: () => server.status(),
            openWindow: () =>
              openPortraitCompanionWindow(server.status().url, {
                spawnWindow: options.spawnWindow,
                platform: options.platform,
              }),
          });

          if (typeof smartIme.ready === 'function') {
            void smartIme.ready().catch((error) => {
              host.log('warn', 'uu-remote rime-ice dictionary failed to load', {
                error: String(error?.message ?? error),
              });
            });
          }

          const bootListener = async () => {
            const cfg = await readValidatedConfig(host.config, options.listenPort);
            if (!cfg.ok) {
              server.markError(cfg.error);
              throw new Error(cfg.error);
            }
            const started = await server.start(cfg.port);
            host.log('info', 'uu-remote loopback server listening', { url: started.url });
          };

          try {
            await bootListener();
            pushMonitor = new PushMonitor({
              host,
              service,
              fetchImpl: options.fetchImpl,
              pollIntervalMs: options.pollIntervalMs,
              now: options.now,
            });
            await pushMonitor.start();
          } catch (error) {
            pushMonitor?.stop();
            touchKeyboard.close?.();
            upstream.close();
            if (activeServer === server) activeServer = null;
            throw error;
          }

          return {
            actions: {
              'uu-remote.check': () => checkConfig(host),
              'uu-remote.status': () => statusText(host),
              'uu-remote.open-window': () => launchWindowAction(host),
              'uu-remote.test-push': () => testPushAction(host),
              'uu-remote.panel': async (input, _native, context) => {
                if (context?.kind !== 'owner-http-request' || context.pluginInstanceId !== host.pluginInstanceId) {
                  throw new Error('请从 Clowder 左侧栏「UU 远程竖屏」入口访问');
                }
                await context.assertCurrent();
                const req = asRecord(asRecord(input).request);
                if (req.method === 'GET' && req.path === 'activity') {
                  const act = await service.activity();
                  const badge =
                    act.decisionCount > 0
                      ? {
                          kind: 'unread',
                          label: `有 ${act.decisionCount} 项待你决定`,
                        }
                      : act.runningCount > 0
                        ? {
                            kind: 'busy',
                            label: `${act.runningCount} 只猫猫正在执行任务`,
                          }
                        : null;
                  return jsonResponse(200, { badge });
                }
                if (req.method === 'POST' && req.path === 'panel/rpc') {
                  const body = asRecord(req.body);
                  try {
                    const result = await service.dispatchRpc(body.op, asRecord(body.payload));
                    return jsonResponse(200, { ok: true, result: result ?? null });
                  } catch (err) {
                    return jsonResponse(200, {
                      error: String(err?.message ?? '远程面板操作失败').slice(0, 400),
                    });
                  }
                }
                if (req.method === 'GET' && req.path === 'panel') {
                  return {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
                    body: panelHtml,
                  };
                }
                throw new Error('不支持的远程面板路由');
              },
            },

            async configRefresh() {
              const cfg = await readValidatedConfig(host.config, options.listenPort);
              if (!cfg.ok) throw new Error(cfg.error);
              await pushMonitor?.reload().catch((error) => {
                host.log('warn', 'uu-remote push config reload failed', { error: String(error?.message ?? error) });
              });
              const current = server.status();
              if (current.state === 'running' && current.port === cfg.port) return;
              await server.start(cfg.port);
            },

            async stop() {
              pushMonitor?.stop();
              try {
                await server.stop();
              } finally {
                touchKeyboard.close?.();
                upstream.close();
                if (activeServer === server) activeServer = null;
              }
            },
          };
        },
      };
    },
  };
}

export default createUuRemotePlugin();
