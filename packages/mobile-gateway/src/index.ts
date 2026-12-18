import { configuredPort, configuredPublicHost, MobileGateway, type GatewayHost, type GatewayOptions } from './gateway.js';
import { createSettings } from './settings.js';

/**
 * Builtin module entry: `{ create(manifest) }` → `{ settings(host), start(host) }`.
 * It runs inside the API process's shared plugin worker, so nothing may throw out of start(),
 * stop() or a handler; failures are logged and shown on the settings page instead.
 */
export function createMobileGatewayPlugin(options: GatewayOptions = {}) {
  return {
    create() {
      let gateway: MobileGateway | null = null;
      return {
        settings(host: GatewayHost) {
          return createSettings(host, {
            status: () => gateway?.status() ?? null,
            deviceRevoked: (deviceId) => gateway?.deviceRevoked(deviceId),
          });
        },
        async start(host: GatewayHost) {
          const started = new MobileGateway(host, options);
          gateway = started;
          await started.start();
          return {
            actions: {},
            /** A changed port or public address takes effect without turning the plugin off and on. */
            async configRefresh() {
              try {
                const next = await configuredPort(host.config);
                const publicHost = await configuredPublicHost(host.config);
                const running = started.status();
                const same =
                  'port' in next && 'host' in publicHost && running.port === next.port && running.publicHost === publicHost.host;
                if (running.state === 'running' && same) return;
                await started.stop();
                await started.start();
              } catch (error) {
                host.log('warn', 'mobile gateway: config refresh failed', { error: String(error) });
              }
            },
            async stop() {
              try {
                await started.stop();
              } catch (error) {
                host.log('warn', 'mobile gateway: stop failed', { error: String(error) });
              } finally {
                if (gateway === started) gateway = null;
              }
            },
          };
        },
      };
    },
  };
}

export default createMobileGatewayPlugin();

export { buildQuietView } from './model/quiet-view.js';
