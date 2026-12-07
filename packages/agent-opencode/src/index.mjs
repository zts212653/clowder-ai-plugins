import primary from './adapter.mjs';
import carrier from './run-json/index.mjs';
import { discoveryActions } from './discovery.mjs';

export default {
  create(manifest) {
    return {
      start(host) {
        const secondary = carrier.create(manifest).start(host);
        const first = primary.create(manifest).start(host);
        const actions = Object.fromEntries([
          ...Object.entries(first.actions).map(([name, action]) => ['opencode.' + name, action]),
          ...Object.entries({ ...secondary.actions, ...discoveryActions })
            .map(([name, action]) => ['opencode-run-json.' + name, action]),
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
