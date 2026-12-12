import { readPlannedOpenCodeHistory } from './history-process.mjs';
import { readOpenCodeDefaults } from './native-defaults.mjs';

export const discoveryActions = {
  async catalog(_input, { nativeRuntime, signal }) {
    if (!nativeRuntime?.readCatalog) return { status: 'unavailable', models: [], defaultModelStatus: 'unavailable' };
    const { models: rows } = await nativeRuntime.readCatalog(signal);
    const models = rows.map(({ id }) => ({ value: id, label: id }));
    const defaults = readOpenCodeDefaults();
    const selected = models.find(({ value }) => value === defaults.model);
    return {
      status: models.length ? 'live' : 'unavailable',
      models,
      defaultModelStatus: defaults.model ? 'reported' : models.length ? 'unreported' : 'unavailable',
      ...(defaults.model && {
        defaultModel: defaults.model,
        defaultModelLabel: selected?.label ?? defaults.model,
        defaultModelSource: 'tool_config',
      }),
      ...(defaults.effort && {
        defaultEffort: defaults.effort,
        defaultEffortLabel: defaults.effort,
        defaultEffortSource: 'tool_config',
      }),
    };
  },
  listLocalSessions({ sessionId, limit }, { nativeRuntime, signal }) {
    if (nativeRuntime?.openProcess)
      return readPlannedOpenCodeHistory({ nativeRuntime, signal }, sessionId, 'local-history-list');
    if (!nativeRuntime?.localSessions?.list) throw new Error('OpenCode native history unavailable');
    return nativeRuntime.localSessions.list(limit, signal);
  },
  inspectLocalSession({ sessionId }, { nativeRuntime, signal }) {
    if (nativeRuntime?.openProcess)
      return readPlannedOpenCodeHistory({ nativeRuntime, signal }, sessionId, 'local-history-inspect');
    if (!nativeRuntime?.localSessions?.inspect) throw new Error('OpenCode native history unavailable');
    return nativeRuntime.localSessions.inspect(sessionId, signal);
  },
};
