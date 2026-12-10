import primary from './adapter.mjs';
import carrier from './app-server/index.mjs';
import { stageGatewayProfile } from './app-server/gateway-profile.mjs';
import { projectControlProcess } from './app-server/control-process.mjs';
import { inspectCodexImportSession, inspectCodexRolloutSnapshot, listCodexImportSessions } from './local-history.mjs';

export default {
  create(manifest) {
    return {
      start(host) {
        const secondary = carrier.create(manifest).start(host);
        const first = primary.create(manifest).start(host);
        const { login, catalog, quota } = first.actions;
        const localHistory = {
          listLocalSessions: ({ limit }, context) => {
            const { nativeRuntime, signal } = projectControlProcess(context);
            return nativeRuntime.withControlConnection(signal, (client) => listCodexImportSessions(client, limit));
          },
          inspectLocalSession: async ({ sessionId, historySnapshot }, context) => {
            if (typeof sessionId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId))
              throw new Error('Invalid Codex session ID');
            if (historySnapshot) {
              const metadata = inspectCodexRolloutSnapshot(sessionId, historySnapshot);
              if (historySnapshot.profile) await stageGatewayProfile(historySnapshot.profile, context);
              return metadata;
            }
            const { nativeRuntime, signal } = projectControlProcess(context);
            return nativeRuntime.withControlConnection(signal, (client) => inspectCodexImportSession(client, sessionId));
          },
        };
        const actions = Object.fromEntries([
          ...Object.entries({ ...first.actions, ...localHistory }).map(([name, action]) => ['codex.' + name, action]),
          ...Object.entries({ ...secondary.actions, ...localHistory, login, catalog, quota })
            .map(([name, action]) => ['codex-app-server.' + name, action]),
        ]);
        return {
          actions,
          async stop() {
            await Promise.all([Promise.resolve().then(() => first.stop?.()), Promise.resolve().then(() => secondary.stop?.())]);
          },
        };
      },
    };
  },
};
