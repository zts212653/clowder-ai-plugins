import primary from './adapter.mjs';
import carrier from './run-json/index.mjs';
import { discoveryActions } from './discovery.mjs';

const defaultCarrier = 'acp';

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
      start(host) {
        const secondary = carrier.create(manifest).start(host);
        const first = primary.create(manifest).start(host);
        const carriers = new Map();
        const of = (input) => (input?.carrier === 'acp' || input?.carrier === 'cli')
          ? input.carrier
          : carriers.get(input?.sessionId) ?? defaultCarrier;
        const route = (name) => (input, context) =>
          (of(input) === 'cli' ? secondary : first).actions[name](input, context);
        const acpOnly = (name) => (input, context) => {
          if (of(input) !== 'acp')
            throw new Error('OpenCode ACP carrier is unavailable for this session');
          return first.actions[name](input, context);
        };
        const actions = {
          'opencode.describe': () => ({ title: 'OpenCode' }),
          'opencode.detect': first.actions.detect,
          'opencode.catalog': discoveryActions.catalog,
          'opencode.listLocalSessions': discoveryActions.listLocalSessions,
          'opencode.inspectLocalSession': discoveryActions.inspectLocalSession,
          'opencode.openSession': async (input, context) => {
            const detected = input?.carrier ?? await selectedCarrier(context?.nativeRuntime, input.sessionId, context?.signal);
            const selected = detected === 'cli' ? 'cli' : defaultCarrier;
            carriers.set(input.sessionId, selected);
            const result = await (selected === 'cli' ? secondary : first).actions.openSession(input, context);
            if (result?.ok !== true) carriers.delete(input.sessionId);
            return result;
          },
          'opencode.startTurn': route('startTurn'),
          'opencode.cancel': route('cancel'),
          'opencode.release': (input, context) => {
            const selected = of(input);
            carriers.delete(input?.sessionId);
            return (selected === 'cli' ? secondary : first).actions.release(input, context);
          },
          'opencode.fork': acpOnly('fork'),
          'opencode.compact': acpOnly('compact'),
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
