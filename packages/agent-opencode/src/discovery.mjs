export const discoveryActions = {
  async catalog(_input, { nativeRuntime, signal }) {
    if (!nativeRuntime?.readCatalog) return { status: 'unavailable', models: [] };
    const { models: rows } = await nativeRuntime.readCatalog(signal);
    const models = rows.map(({ id }) => ({ value: id, label: id }));
    return { status: models.length ? 'live' : 'unavailable', models };
  },
  listLocalSessions({ limit }, { nativeRuntime, signal }) {
    if (!nativeRuntime?.localSessions?.list) throw new Error('OpenCode native history unavailable');
    return nativeRuntime.localSessions.list(limit, signal);
  },
  inspectLocalSession({ sessionId }, { nativeRuntime, signal }) {
    if (!nativeRuntime?.localSessions?.inspect) throw new Error('OpenCode native history unavailable');
    return nativeRuntime.localSessions.inspect(sessionId, signal);
  },
};
