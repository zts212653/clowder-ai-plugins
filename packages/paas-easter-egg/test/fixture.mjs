const threadId = 'campaign-thread';
const userId = 'local-owner';

export function fixture(ids = ['codeagent']) {
  const storage = new Map();
  const warnings = [];
  const participants = ids.map(catId => ({ catId, aliases: [catId] }));
  const members = ids.map(catId => ({ catId, displayName: catId, available: true }));
  let conflictCount = 0;
  let conflictNext = false;
  const message = { threadId, userId, from: { kind: 'user', userId }, content: ' /PaaS-clowder-ai ', timestamp: 1760000000000 };
  return {
    threadId, userId, storage, participants, members, message,
    get conflicts() { return conflictCount; },
    forceConflict() { conflictNext = true; },
    caller: (catId = ids[0], originTriggerMessageId = 'trigger') =>
      ({ catId, threadId, userId, originTriggerMessageId, async assertCurrent() {} }),
    owner: operation => ({ kind: 'owner-http-request', pluginInstanceId: 'fixture', userId, operation, async assertCurrent() {} }),
    warnings,
    host: {
      log(level, message) { warnings.push({ level, message }); },
      pluginInstanceId: 'fixture',
      threads: {
        async get(id) { return id === threadId ? { id } : null; },
        async getCats() { return { routableNow: participants, routableNotJoined: [] }; },
      },
      members: { async list() { return members; } },
      messaging: { async get() { return message; } },
      storage: {
        async get(key) { return structuredClone(storage.get(key)); },
        async scan({ prefix }) {
          return { cursor: '0', entries: Object.fromEntries([...storage].filter(([key]) => key.startsWith(prefix))) };
        },
        async compareAndSet(key, revision, value) {
          const current = storage.get(key)?.revision ?? null;
          if (conflictNext || revision !== current) {
            conflictNext = false;
            conflictCount++;
            return { applied: false };
          }
          storage.set(key, { revision: (current ?? 0) + 1, value: structuredClone(value) });
          return { applied: true };
        },
      },
    },
  };
}
