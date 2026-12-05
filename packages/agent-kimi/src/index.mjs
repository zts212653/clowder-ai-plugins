import adapter from './adapter.mjs';

export default {
  create(manifest) {
    return {
      start(host) {
        const activation = adapter.create(manifest).start(host);
        return {
          ...activation,
          actions: Object.fromEntries(
            Object.entries(activation.actions).map(([name, action]) => ['kimi.' + name, action]),
          ),
        };
      },
    };
  },
};
