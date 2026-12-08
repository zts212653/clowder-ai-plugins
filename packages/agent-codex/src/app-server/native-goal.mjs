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

export async function nativeGoal({ sessionId, action }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.executeControl || typeof sessionId !== 'string' || !sessionId ||
      !['set', 'get', 'clear'].includes(action)) throw new Error('authoritative_native_goal_scope_unavailable');
  const response = await nativeRuntime.executeControl(signal);
  const result = { action, runtimeSessionId: sessionId, goal: null };
  if (action === 'clear') {
    if (response?.cleared === true) return result;
    throw new Error('authoritative_native_goal_response_invalid');
  }
  if (action === 'get' && response?.goal === null) return result;
  const goal = response?.goal;
  if (goal?.threadId !== sessionId || typeof goal.objective !== 'string' || !goalStatuses.has(goal.status) ||
      !Number.isFinite(goal.createdAt) || !Number.isFinite(goal.updatedAt))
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
}
