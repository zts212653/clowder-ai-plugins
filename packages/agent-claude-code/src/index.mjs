import primary from './adapter.mjs';
import carrier from './sdk/index.mjs';

export { createClaudeSdkAdapter } from './sdk/index.mjs';

export default {
  create(manifest) {
    return {
      async start(host) {
        const secondary = await carrier.create(manifest).start(host);
        const first = primary.create(manifest).start(host);
        const localHistory = {
          listLocalSessions: ({ limit }, { nativeRuntime, signal }) => nativeRuntime.localSessions.list(limit, signal),
          inspectLocalSession: ({ sessionId }, { nativeRuntime, signal }) => nativeRuntime.localSessions.inspect(sessionId, signal),
        };
        const actions = Object.fromEntries([
          ...Object.entries({ ...first.actions, ...localHistory, catalog: secondary.actions.catalog })
            .map(([name, action]) => ['claude-code.' + name, action]),
          ...Object.entries({ ...secondary.actions, ...localHistory, quota: first.actions.quota })
            .map(([name, action]) => ['claude-sdk.' + name, action]),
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
