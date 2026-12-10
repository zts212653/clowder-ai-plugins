import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import primary from './adapter.mjs';
import carrier from './sdk/index.mjs';

export { createClaudeSdkAdapter } from './sdk/index.mjs';

async function readPlannedHistory(runtime, hostSessionId, planId, signal) {
  const child = await runtime.openProcess({ hostSessionId, planId }, signal);
  try {
    await child.endInput();
    const [records, exits] = await Promise.all([
      Array.fromAsync(readNdjson(child.stdout)), Array.fromAsync(child.exit),
    ]);
    if (records.length !== 1 || exits[0]?.code !== 0) throw new Error('Claude local history is unavailable');
    return records[0];
  } finally {
    await child.terminate();
  }
}

export default {
  create(manifest) {
    return {
      async start(host) {
        const secondary = await carrier.create(manifest).start(host);
        const first = primary.create(manifest).start(host);
        const localHistory = {
          listLocalSessions: ({ limit, sessionId }, { nativeRuntime, signal }) => nativeRuntime.openProcess
            ? readPlannedHistory(nativeRuntime, sessionId, 'history-list', signal)
            : nativeRuntime.localSessions.list(limit, signal),
          inspectLocalSession: ({ sessionId }, { nativeRuntime, signal }) => nativeRuntime.openProcess
            ? readPlannedHistory(nativeRuntime, sessionId, 'history-inspect', signal)
            : nativeRuntime.localSessions.inspect(sessionId, signal),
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
