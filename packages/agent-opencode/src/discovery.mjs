import { readPlannedOpenCodeHistory } from './history-process.mjs';
import { readOpenCodeDefaults } from './native-defaults.mjs';

export const discoveryActions = {
  async catalog(_input, { nativeRuntime, signal }) {
    if (!nativeRuntime?.readCatalog) return { status: 'unavailable', models: [], defaultModelStatus: 'unavailable' };
    const { models: rows } = await nativeRuntime.readCatalog(signal);
    const models = rows.map(({ id }) => ({ value: id, label: id }));
    const defaults = readOpenCodeDefaults();
    // A probed model list is concrete evidence: prefer the persisted model, then the catalog's first
    // real model, instead of reporting "not reported" while a selectable list exists.
    const preferred = defaults.model || models[0]?.value || '';
    const selected = models.find(({ value }) => value === preferred);
    return {
      status: models.length ? 'live' : 'unavailable',
      models,
      defaultModelStatus: preferred ? 'reported' : 'unavailable',
      ...(preferred && {
        defaultModel: preferred,
        defaultModelLabel: selected?.label ?? preferred,
        defaultModelSource: defaults.model ? 'tool_config' : 'catalog',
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
