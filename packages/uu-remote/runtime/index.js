import { createAccess } from './access/index.js';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { PushMonitor, readPushConfig, sendTestPush } from './notifier.js';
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
      let activeAccess = null;
      function accessSummary() {
        const summary = activeAccess?.status();
        if (!summary) return '浏览器接入不可用，请检查插件数据目录。';
        if (summary.active) return '浏览器接入已启动，已配对设备 ' + summary.devices.length + ' 台。';
        return summary.error ? '浏览器接入暂停：' + summary.error : '浏览器接入未开启。';
      }
      let activeService = null;
      let pushMonitor = null;
      let sessionSettler = null;

      const testPushAction = async (host) => {
        const push = await readPushConfig(host);
        if (push.channel === 'wechat-personal') {
          if (!push.targetRef || !push.generation) {
            return {
              render: 'text',
              data: { text: '请先打开左侧「带猫出门」，确认接收微信后再发送测试。' },
            };
          }
          if (!activeService) {
            return { render: 'text', data: { text: 'UU 远程插件尚未启动，无法发送微信测试。' } };
          }
          const result = await activeService.startWechatTest({
            targetRef: push.targetRef,
            generation: push.generation,
          });
          return {
            render: 'text',
            data: {
              text:
                result.state === 'accepted'
                  ? '测试提醒已提交给微信。请打开「带猫出门」核对核对码并确认收到。'
                  : result.state === 'unknown'
                    ? '暂时无法确认测试是否送达。请打开「带猫出门」检查或重新发送。'
                    : '测试提醒没有发出。请打开「带猫出门」检查微信连接。',
            },
          };
        }
        return {
          render: 'text',
          data: { text: await sendTestPush(host, options.fetchImpl) },
        };
      };

      const checkConfig = async (host) => {
        const cfg = await readValidatedConfig(host.config, options.listenPort);
        if (!cfg.ok) return { ok: false, message: cfg.error };
        const current = activeServer?.status();
        const url = current?.url ?? `http://127.0.0.1:${cfg.port}/remote`;
        return {
          ok: true,
          message:
            current?.state === 'running'
              ? `本机巡检页运行中：${url}。${accessSummary()} 打开「带猫出门」管理接入方式。`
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
              text: `运行中：${current.url}\n${accessSummary()}\n打开「带猫出门」选择浏览器接入、网易 UU 或微信提醒。`,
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

          let access;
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
            const displayResult = await Promise.resolve(service.displayProbe()).catch((error) => ({
              supported: false,
              error: String(error?.message ?? error ?? 'display_probe_failed'),
            }));
            const timingKnown = typeof displayResult?.presence?.anyScreenUnlockedAndOpen === 'boolean';
            const [install, push, wechatPersonal] = await Promise.all([
              readUuInstall(force),
              readPushConfig(host).catch(() => ({ channel: 'off' })),
              service.wechatPersonalOverview({ timingKnown }).catch(() => ({
                known: false,
                installed: false,
                enabled: false,
                running: false,
                configReady: false,
                capable: false,
                capability: 'unknown',
                loggedIn: false,
                inspectionAvailable: false,
                targets: [],
                generation: '',
                binding: { state: 'paused', ready: false, reason: 'temporarily_unavailable' },
                timingKnown,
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
            if (op === 'onboarding-wechat-inspect') return service.wechatPersonalOverview();
            if (op === 'onboarding-wechat-login-start') return service.startWechatLogin();
            if (op === 'onboarding-wechat-login-poll') return service.pollWechatLogin();
            if (op === 'onboarding-wechat-pair-start') return service.startWechatPairing();
            if (op === 'onboarding-wechat-pair-poll') {
              return service.pollWechatPairing(typeof payload?.pairingId === 'string' ? payload.pairingId : '');
            }
            if (op === 'onboarding-wechat-test') return service.startWechatTest(payload);
            if (op === 'onboarding-wechat-test-status') return service.checkWechatTest(payload);
            if (op === 'onboarding-wechat-confirm') return service.confirmWechatReminder(payload);
            if (op === 'onboarding-wechat-save-preferences') return service.saveWechatPreferences(payload);
            if (op === 'onboarding-wechat-disable') return service.disableWechatReminder(payload);
            if (op === 'onboarding-wechat-recheck-save') return service.recheckWechatSave(payload);
            if (op === 'onboarding-test-current') {
              return { message: await sendTestPush(host, options.fetchImpl) };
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
            try {
              access = createAccess(host, service, cssText, jsText, options.accessProviders);
              await access.restore();
              activeAccess = access;
            } catch {
              host.log('warn', '远程接入数据不可用，保留本机 UU 功能');
            }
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
            if (activeAccess === access) activeAccess = null;
            await Promise.allSettled([access?.close(), server.stop()]);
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
                  throw new Error('请从 Clowder 左侧栏「带猫出门」入口访问');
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
                    if (typeof body.op === 'string' && body.op.startsWith('access-')) {
                      if (!access) throw new Error('接入数据不可用，请检查插件数据目录');
                      const result = await access.request(body.op, asRecord(body.payload));
                      return jsonResponse(200, { ok: true, result: result ?? null });
                    }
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
                if (activeAccess === access) activeAccess = null;
                await Promise.all([server.stop(), access?.close()]);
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
