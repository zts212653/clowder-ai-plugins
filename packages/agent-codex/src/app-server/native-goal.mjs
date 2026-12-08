import { restoreControlThread } from './control-thread.mjs';

const goalStatuses = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);

export function projectNativeGoal(method, params, runtimeSessionId) {
  if (params.threadId !== runtimeSessionId) return;
  const evidence = { runtimeSessionId, source: 'codex_app_server' };
  if (method === 'thread/goal/cleared') return { type: 'native_goal_observed', observation: { state: 'cleared', ...evidence } };
  if (method !== 'thread/goal/updated') return;
  const { goal } = params;
  const objective = typeof goal?.objective === 'string' ? goal.objective.trim() : undefined;
  if (goal?.threadId !== runtimeSessionId || !objective || objective.length > 8192 ||
      !goalStatuses.has(goal.status) || !Number.isFinite(goal.updatedAt) || goal.updatedAt < 0) return;
  return { type: 'native_goal_observed', observation: {
    state: 'updated', ...evidence, objective, status: goal.status, providerUpdatedAt: goal.updatedAt,
    tokenBudget: Number.isFinite(goal.tokenBudget) ? goal.tokenBudget : null,
  } };
}

export async function nativeGoal({ sessionId, request }, { nativeRuntime, signal }) {
  const action = request?.action;
  if (!nativeRuntime?.withControlConnection || !sessionId || !['set', 'get', 'clear'].includes(action))
    throw new Error('authoritative_native_goal_scope_unavailable');
  return nativeRuntime.withControlConnection(signal, async (connection) => {
    await restoreControlThread(connection, sessionId);
    const params = action === 'set'
      ? { threadId: sessionId, objective: request.objective, status: request.status,
          ...(request.tokenBudget === undefined ? {} : { tokenBudget: request.tokenBudget }) }
      : { threadId: sessionId };
    const response = await connection.request(`thread/goal/${action}`, params);
    const result = { action, runtimeSessionId: sessionId, goal: null };
    if (action === 'clear') {
      if (response?.cleared === true) return result;
      throw new Error('authoritative_native_goal_response_invalid');
    }
    if (action === 'get' && response?.goal === null) return result;
    const goal = response?.goal;
    if (goal?.threadId !== sessionId || typeof goal.objective !== 'string' || goal.objective.length > 4000 ||
        !goalStatuses.has(goal.status) || !Number.isFinite(goal.createdAt) || !Number.isFinite(goal.updatedAt))
      throw new Error('authoritative_native_goal_response_invalid');
    return {
      ...result,
      goal: {
        objective: goal.objective,
        status: goal.status,
        tokenBudget: Number.isFinite(goal.tokenBudget) ? goal.tokenBudget : null,
        tokensUsed: Number.isFinite(goal.tokensUsed) ? goal.tokensUsed : 0,
        timeUsedSeconds: Number.isFinite(goal.timeUsedSeconds) ? goal.timeUsedSeconds : 0,
        createdAt: goal.createdAt,
        updatedAt: goal.updatedAt,
      },
    };
  });
}
