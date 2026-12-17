import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { buildTestPayload, PushMonitor, readPushConfig, sendTestPush } from './notifier.js';
import { buildOnboardingStatus } from './onboarding.js';
import { createSessionSettler } from './session-settler.js';
import { LoopbackRemoteServer } from './server.js';
import { DEFAULT_REMOTE_PORT, RemoteWorkspaceService, readValidatedConfig } from './service.js';
import { SmartPinyinIme } from './smart-ime.js';
import { WindowsTouchKeyboardController } from './touch-keyboard.js';
import { UpstreamClient } from './upstream.js';
import { detectUuDesktop, launchUuDesktop } from './uu-desktop.js';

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
      let activeService = null;
      let pushMonitor = null;
let sessionSettler = null;

      const wechatDeliver = (payload) => {
        if (!activeService) {
          throw new Error('UU 远程插件尚未启动，无法通过微信个人连接器发送提醒');
        }
        return activeService.deliverWechatNotice(payload);
      };

      const testPushAction = async (host) => ({
        render: 'text',
        data: { text: await sendTestPush(host, options.fetchImpl, { wechatDeliver }) },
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
              text: `运行中：${current.url}\n手机打开「网易 UU 远程」连上本机后，点「旋转屏幕」进入竖屏，并开启「触控模式」即可使用。`,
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

      return {
        settings(host) {
          return {
            actions: {
              'uu-remote.check': () => checkConfig(host),
              'uu-remote.status': () => statusText(host),
              'uu-remote.test-push': () => testPushAction(host),
            },
          };
        },

        async start(host) {
          const [cssText, jsText] = await Promise.all([
            readFile(new URL('../ui/remote.css', import.meta.url), 'utf8'),
            readFile(new URL('../ui/remote.js', import.meta.url), 'utf8'),
          ]);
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
            displayProbe: options.displayProbe,
            focusWindow: options.focusWindow,
            maximizeWindow: options.maximizeWindow,
            listenPortOverride: options.listenPort,
            serverStatus: () => server.status(),
          });
          activeService = service;

          const installCache = { at: 0, value: null };
          const readUuInstall = async (force = false) => {
            if (!force && installCache.value && Date.now() - installCache.at < 30_000) return installCache.value;
            try {
              installCache.value = await (options.detectUuDesktop ?? detectUuDesktop)();
            } catch {
              installCache.value = {
                supported: false,
                installed: false,
                executable: null,
                version: null,
                queryError: true,
              };
            }
            installCache.at = Date.now();
            return installCache.value;
          };

          const onboardingStatus = async (force = false) => {
            const [displayResult, install, push, wechatPersonal] = await Promise.all([
              Promise.resolve(service.displayProbe()).catch((error) => ({
                supported: false,
                error: String(error?.message ?? error ?? 'display_probe_failed'),
              })),
              readUuInstall(force),
              readPushConfig(host).catch(() => ({ channel: 'off' })),
              service.wechatPersonalOverview().catch(() => ({
                known: false,
                installed: false,
                enabled: false,
                running: false,
                configReady: false,
                threadsKnown: false,
                threads: [],
                selectedThreadId: '',
                ready: false,
              })),
            ]);
            return {
              ...buildOnboardingStatus({ display: displayResult, install, push, wechatPersonal }),
              displayError: displayResult?.supported === true ? null : String(displayResult?.error ?? 'unsupported'),
            };
          };

          const onboardingRpc = async (op, payload = {}) => {
            if (op === 'onboarding-status') return onboardingStatus(payload?.force === true);
            if (op === 'onboarding-launch-uu') {
              const display = await Promise.resolve(service.displayProbe()).catch(() => null);
              if (display?.uuRuntime?.daemonRunning === true) {
                return { launched: false, alreadyRunning: true, message: 'UU 远程已经在运行' };
              }
              const install = await readUuInstall(true);
              if (!install?.executable) {
                throw new Error('未找到 UU 远程安装位置，请手动打开 UU 远程或前往官网下载');
              }
              await (options.launchUuDesktop ?? launchUuDesktop)(install.executable);
              return { launched: true, message: '已启动 UU 远程，请稍候…' };
            }
            if (op === 'onboarding-test-wechat-personal') {
              const threadId = typeof payload?.threadId === 'string' ? payload.threadId.trim() : '';
              await service.deliverWechatNotice(
                buildTestPayload({ channel: 'wechat-personal' }),
                threadId ? { threadId } : {},
              );
              return {
                sent: true,
                message: '测试提醒已提交到微信个人连接器会话，请在微信里查看。收到后再开启提醒。',
              };
            }
            if (op === 'onboarding-test-current') {
              return { message: await sendTestPush(host, options.fetchImpl, { wechatDeliver }) };
            }
            throw new Error(`未知的首次设置操作: ${String(op)}`);
          };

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
              displayProbe: service.displayProbe,
              fetchImpl: options.fetchImpl,
              pollIntervalMs: options.pollIntervalMs,
              now: options.now,
            });
            await pushMonitor.start();
            if (options.sessionSettler !== false) {
              sessionSettler = createSessionSettler({
                displayProbe: service.displayProbe,
                maximizeWindow: service.maximizeWindow,
                focusWindow: service.focusWindow,
                log: host.log,
              });
              sessionSettler.start();
            }
          } catch (error) {
            pushMonitor?.stop();
            sessionSettler?.stop();
            sessionSettler = null;
            touchKeyboard.close?.();
            service?.dispose?.();
            upstream.close();
            if (activeServer === server) activeServer = null;
            if (activeService === service) activeService = null;
            throw error;
          }

          return {
            actions: {
              'uu-remote.check': () => checkConfig(host),
              'uu-remote.status': () => statusText(host),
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
                    if (typeof body.op === 'string' && body.op.startsWith('onboarding-')) {
                      const result = await onboardingRpc(body.op, asRecord(body.payload));
                      return jsonResponse(200, { ok: true, result: result ?? null });
                    }
                    const result = await service.dispatchRpc(body.op, asRecord(body.payload));
                    return jsonResponse(200, { ok: true, result: result ?? null });
                  } catch (err) {
                    return jsonResponse(200, {
                      error: String(err?.message ?? '远程面板操作失败').slice(0, 400),
                    });
                  }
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
              sessionSettler?.stop();
              sessionSettler = null;
              try {
                await server.stop();
              } finally {
                touchKeyboard.close?.();
                service?.dispose?.();
                upstream.close();
                if (activeServer === server) activeServer = null;
                if (activeService === service) activeService = null;
              }
            },
          };
        },
      };
    },
  };
}

export default createUuRemotePlugin();
