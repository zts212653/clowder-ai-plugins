import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import primary from './adapter.mjs';
import carrier from './sdk/index.mjs';

export { createClaudeSdkAdapter } from './sdk/index.mjs';

const defaultCarrier = 'cli';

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

/** The Host admits one carrier per member; prepare() is the only neutral signal for it. */
async function selectedCarrier(runtime, hostSessionId, signal) {
  if (typeof runtime?.prepare !== 'function') return undefined;
  try {
    const prepared = await runtime.prepare({ hostSessionId, instructions: '' }, signal);
    return prepared?.carrier;
  } catch {
    signal?.throwIfAborted?.();
    return undefined;
  }
}

export default {
  create(manifest) {
    return {
      async start(host) {
        const secondary = await carrier.create(manifest).start(host);
        const first = primary.create(manifest).start(host);
        const carriers = new Map();
        const of = (input) => (input?.carrier === 'cli' || input?.carrier === 'sdk')
          ? input.carrier
          : carriers.get(input?.sessionId) ?? defaultCarrier;
        const localHistory = {
          listLocalSessions: ({ limit, sessionId }, { nativeRuntime, signal }) => nativeRuntime.openProcess
            ? readPlannedHistory(nativeRuntime, sessionId, 'history-list', signal)
            : nativeRuntime.localSessions.list(limit, signal),
          inspectLocalSession: ({ sessionId }, { nativeRuntime, signal }) => nativeRuntime.openProcess
            ? readPlannedHistory(nativeRuntime, sessionId, 'history-inspect', signal)
            : nativeRuntime.localSessions.inspect(sessionId, signal),
        };
        const route = (name) => (input, context) =>
          (of(input) === 'sdk' ? secondary : first).actions[name](input, context);
        const secondaryOnly = (name) => secondary.actions[name];
        const actions = {
          'claude-code.describe': (input) => ({
            ...first.actions.describe(),
            ...(input?.carrier === 'sdk' && { input: secondary.actions.describe(input).input }),
          }),
          'claude-code.detect': (input, context) => input?.planId || input?.carrier === 'sdk'
            ? secondary.actions.detect(input, context)
            : first.actions.detect(input, context),
          'claude-code.options': first.actions.options,
          'claude-code.catalog': secondary.actions.catalog,
          'claude-code.quota': first.actions.quota,
          ...Object.fromEntries(Object.entries(localHistory).map(([name, action]) => ['claude-code.' + name, action])),
          'claude-code.openSession': async (input, context) => {
            const detected = input?.carrier ?? await selectedCarrier(context?.nativeRuntime, input.sessionId, context?.signal);
            const selected = detected === 'sdk' ? 'sdk' : defaultCarrier;
            const result = await (selected === 'sdk' ? secondary : first).actions.openSession(input, context);
            if (result?.ok === true) carriers.set(input.sessionId, selected);
            return result;
          },
          'claude-code.startTurn': route('startTurn'),
          'claude-code.cancel': route('cancel'),
          'claude-code.release': (input, context) => {
            const selected = of(input);
            carriers.delete(input?.sessionId);
            return (selected === 'sdk' ? secondary : first).actions.release(input, context);
          },
          'claude-code.input': (input, context) => of(input) === 'sdk'
            ? secondary.actions.input(input, context)
            : { status: 'turn_ended' },
          'claude-code.inspectInput': (input, context) => of(input) === 'sdk'
            ? secondary.actions.inspectInput(input, context)
            : 'unknown',
          'claude-code.fork': secondaryOnly('fork'),
          'claude-code.compact': secondaryOnly('compact'),
          'claude-code.runIsolatedText': secondaryOnly('runIsolatedText'),
        };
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
