const threadId = 'campaign-thread';
const userId = 'local-owner';

export function fixture(ids = ['codeagent'], options = {}) {
  const storage = new Map();
  const warnings = [];
  const route = catId => ({ catId, aliases: [catId] });
  const members = ids.map(catId => ({ catId, displayName: catId, available: true }));
  let routableNow = (options.routableNow ?? ids).map(route);
  let routableNotJoined = (options.routableNotJoined ?? []).map(route);
  // The real Host returns a third array; older/partial snapshots may omit it.
  let notRoutable = options.notRoutable === null ? undefined : (options.notRoutable ?? []).map(route);
  let conflictCount = 0;
  let conflictNext = false;
  let sendFailures = 0;
  const sent = new Map();
  const message = { threadId, userId, from: { kind: 'user', userId }, content: ' /PaaS-clowder-ai ', timestamp: 1760000000000 };
  const sentKey = input => input.threadId + '\0' + input.idempotencyKey;
  return {
    threadId, userId, storage, members, message, sent,
    get participants() { return routableNow; },
    get conflicts() { return conflictCount; },
    setRoutableNow(next) { routableNow = next.map(route); },
    setRoutableNotJoined(next) { routableNotJoined = next.map(route); },
    setNotRoutable(next) { notRoutable = next === null ? undefined : next.map(route); },
    forceConflict() { conflictNext = true; },
    failSendOnce() { sendFailures++; },
    failSendAlways() { sendFailures = Number.POSITIVE_INFINITY; },
    caller: (catId = ids[0], originTriggerMessageId = 'trigger') =>
      ({ catId, threadId, userId, originTriggerMessageId, async assertCurrent() {} }),
    owner: operation => ({ kind: 'owner-http-request', pluginInstanceId: 'fixture', userId, operation, async assertCurrent() {} }),
    warnings,
    host: {
      log(level, message) { warnings.push({ level, message }); },
      pluginInstanceId: 'fixture',
      threads: {
        async get(id) { return id === threadId ? { id } : null; },
        async getCats() {
          return { routableNow, routableNotJoined, ...(notRoutable === undefined ? {} : { notRoutable }) };
        },
      },
      members: { async list() { return members; } },
      messaging: {
        async get() { return message; },
        async findSent(input) {
          const row = sent.get(sentKey(input));
          return row ? { messageId: row.messageId } : null;
        },
        async send(input) {
          if (sendFailures > 0) {
            sendFailures--;
            throw new Error('synthetic delivery failure at C:\\private\\voucher.html');
          }
          const key = sentKey(input);
          const existing = sent.get(key);
          if (existing) return { messageId: existing.messageId, threadId: existing.threadId };
          const receipt = { messageId: 'sent-' + (sent.size + 1), threadId: input.threadId };
          sent.set(key, { ...receipt, input });
          return receipt;
        },
      },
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
