import primary from './serve-adapter.mjs';
import carrier from './cli/adapter.mjs';

export default {
  create(manifest) {
    return {
      start(host) {
        const first = primary.create(manifest).start(host);
        const secondary = carrier.create(manifest).start(host);
        const actions = Object.fromEntries([
          ...Object.entries(first.actions).map(([name, action]) => ['codeagent.' + name, action]),
          ...Object.entries(secondary.actions).map(([name, action]) => ['codeagent-cli.' + name, action]),
        ]);
        return {
          actions,
          async stop() {
            await Promise.all([
              Promise.resolve().then(() => first.stop?.()),
              Promise.resolve().then(() => secondary.stop?.()),
            ]);
          },
        };
      },
    };
  },
};
