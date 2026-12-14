import primary from './adapter.mjs';
import carrier from './app-server/index.mjs';
import { stageGatewayProfile } from './app-server/gateway-profile.mjs';
import { projectControlProcess } from './app-server/control-process.mjs';
import { inspectCodexImportSession, inspectCodexRolloutSnapshot, listCodexImportSessions } from './local-history.mjs';

const defaultCarrier = 'cli';

/** The Host admits one carrier per member; prepare() is the only neutral signal for it. */
async function selectedCarrier(runtime, hostSessionId, signal) {
  if (typeof runtime?.prepare !== 'function') return undefined;
  try {
    const prepared = await runtime.prepare({
      hostSessionId,
      instructions: '',
    }, signal);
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
        const of = (input) => (input?.carrier === 'cli' || input?.carrier === 'app_server')
          ? input.carrier
          : carriers.get(input?.sessionId) ?? defaultCarrier;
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
        const route = (name) => (input, context) =>
          (of(input) === 'app_server' ? secondary : first).actions[name](input, context);
        const appServerOnly = (name) => (input, context) => {
          if (of(input) !== 'app_server') {
            if (name === 'inspectSessionContinuity')
              return { evidence: { kind: 'unavailable', reason: 'carrier_unsupported' } };
            if (name === 'input') return { status: 'turn_ended' };
            if (name === 'inspectInput') return 'unknown';
            throw new Error('Codex App Server carrier is unavailable for this session');
          }
          return secondary.actions[name](input, context);
        };
        const actions = {
          'codex.describe': (input) => ({
            ...first.actions.describe(),
            ...(input?.carrier === 'app_server' && { input: secondary.actions.describe().input }),
          }),
          'codex.detect': (input, context) => input?.planId === 'codex-app-server-detect' || input?.carrier === 'app_server'
            ? secondary.actions.detect(input, context)
            : first.actions.detect(input, context),
          'codex.options': first.actions.options,
          'codex.login': login,
          'codex.catalog': catalog,
          'codex.quota': quota,
          ...Object.fromEntries(Object.entries(localHistory).map(([name, action]) => ['codex.' + name, action])),
          'codex.openSession': async (input, context) => {
            const detected = input?.carrier ?? await selectedCarrier(context?.nativeRuntime, input.sessionId, context?.signal);
            const selected = detected === 'app_server' ? 'app_server' : defaultCarrier;
            const result = selected === 'app_server'
              ? await secondary.actions.openSession({
                  ...input,
                  processPlanId: input.processPlanId ?? 'codex-app-server',
                }, context)
              : await first.actions.openSession(input, context);
            if (result?.ok === true) carriers.set(input.sessionId, selected);
            return result;
          },
          'codex.startTurn': route('startTurn'),
          'codex.cancel': route('cancel'),
          'codex.release': (input, context) => {
            const selected = of(input);
            carriers.delete(input?.sessionId);
            return (selected === 'app_server' ? secondary : first).actions.release(input, context);
          },
          'codex.input': appServerOnly('input'),
          'codex.inspectInput': appServerOnly('inspectInput'),
          'codex.inspectSessionContinuity': appServerOnly('inspectSessionContinuity'),
          'codex.status': appServerOnly('status'),
          'codex.compact': appServerOnly('compact'),
          'codex.fork': appServerOnly('fork'),
          'codex.review': appServerOnly('review'),
          'codex.goal': appServerOnly('goal'),
          'codex.capabilitySource': appServerOnly('capabilitySource'),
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
