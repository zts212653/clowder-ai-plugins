import primary from './adapter.mjs';
import carrier from './sdk/index.mjs';

export { createClaudeSdkAdapter } from './sdk/index.mjs';

export default {
  create(manifest) {
    return {
      async start(host) {
        const secondary = await carrier.create(manifest).start(host);
        const first = primary.create(manifest).start(host);
        const actions = Object.fromEntries([
          ...Object.entries(first.actions).map(([name, action]) => ['claude-code.' + name, action]),
          ...Object.entries(secondary.actions).map(([name, action]) => ['claude-sdk.' + name, action]),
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
