import { restoreControlThread } from './control-thread.mjs';

const available = (fields) => ({ availability: 'available', ...fields });
const unavailable = (reason) => ({ availability: 'unavailable', reason });
const threadStatuses = new Set(['notLoaded', 'idle', 'systemError', 'active']);
const accountKinds = new Set(['apiKey', 'chatgpt', 'amazonBedrock']);

export async function nativeStatus({ sessionId, cwd }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.withControlConnection || !sessionId) throw new Error('native_status_session_unavailable');
  return nativeRuntime.withControlConnection(signal, async ({ request }) => {
    const values = await Promise.allSettled([
      request('thread/read', { threadId: sessionId, includeTurns: false }),
      request('modelProvider/capabilities/read', {}),
      request('permissionProfile/list', { cwd }),
      request('account/read', { refreshToken: false }),
      request('account/rateLimits/read', {}),
      request('thread/list', { limit: 100, useStateDbOnly: true }),
    ]);
    if (values[0].value?.thread?.id !== sessionId) throw new Error('native_status_session_unavailable');

    const project = (index, read) => {
      const result = values[index];
      if (result.status === 'rejected') return unavailable('provider_request_failed');
      const fields = read(result.value);
      return fields ? available(fields) : unavailable('invalid_response');
    };
    return {
      runtimeSessionId: sessionId,
      source: 'codex_app_server',
      observedAt: Date.now(),
      thread: project(0, ({ thread }) =>
        threadStatuses.has(thread.status?.type) &&
        (thread.canAcceptDirectInput === null || typeof thread.canAcceptDirectInput === 'boolean')
          ? { status: thread.status.type, canAcceptDirectInput: thread.canAcceptDirectInput } : undefined),
      capabilities: project(1, (response) => {
        const { imageGeneration, namespaceTools, webSearch } = response ?? {};
        if ([imageGeneration, namespaceTools, webSearch].every(value => typeof value === 'boolean'))
          return { imageGeneration, namespaceTools, webSearch };
      }),
      permissionProfiles: project(2, (response) => {
        const { data } = response ?? {};
        if (Array.isArray(data) && data.every(profile => typeof profile?.id === 'string' && typeof profile.allowed === 'boolean'))
          return { activeId: null, profiles: data.map(({ id, allowed }) => ({ id, allowed })) };
      }),
      account: project(3, (response) => {
        if (typeof response?.requiresOpenaiAuth !== 'boolean') return;
        const { account } = response;
        if (account == null) return { authenticated: false };
        if (accountKinds.has(account.type))
          return { authenticated: true, kind: account.type, plan: typeof account.planType === 'string' ? account.planType : undefined };
      }),
      rateLimits: project(4, (response) => {
        const { rateLimits } = response ?? {};
        if (!rateLimits || typeof rateLimits !== 'object' || Array.isArray(rateLimits)) return;
        const { primary, secondary, rateLimitReachedType } = rateLimits;
        const rateWindow = (row) =>
          row == null ? null : Number.isFinite(row.usedPercent) && (row.resetsAt == null || Number.isFinite(row.resetsAt))
            ? { usedPercent: row.usedPercent, resetsAt: row.resetsAt ?? null } : undefined;
        const first = rateWindow(primary);
        const second = rateWindow(secondary);
        if (first !== undefined && second !== undefined)
          return { primary: first, secondary: second, reachedType: typeof rateLimitReachedType === 'string' ? rateLimitReachedType : null };
      }),
      nativeThreadList: project(5, (response) => {
        const { data, nextCursor } = response ?? {};
        if (Array.isArray(data) && data.every(thread => typeof thread?.id === 'string'))
          return { count: data.length, boundThreadPresent: data.some(({ id }) => id === sessionId),
            hasMore: typeof nextCursor === 'string' && nextCursor.length > 0 };
      }),
    };
  });
}

export async function nativeFork({ sessionId }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.withControlConnection || !sessionId)
    throw new Error('authoritative_native_fork_scope_unavailable');
  return nativeRuntime.withControlConnection(signal, async (connection) => {
    await restoreControlThread(connection, sessionId);
    const response = await connection.request('thread/fork', {
      threadId: sessionId,
      excludeTurns: true,
      deferGoalContinuation: true,
    });
    const thread = response?.thread;
    if (typeof thread?.id !== 'string' || !thread.id || thread.forkedFromId !== sessionId)
      throw new Error('authoritative_native_fork_response_invalid');
    return {
      sourceRuntimeSessionId: sessionId,
      forkedRuntimeSessionId: thread.id,
      source: 'codex_app_server',
      observedAt: Date.now(),
    };
  });
}
