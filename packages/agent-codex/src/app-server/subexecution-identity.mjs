const asCodexAppServerRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
const THREAD_IDENTITY_HYDRATION_TIMEOUT_MS = 250;
export async function createCodexSubexecutionIdentity(input) {
  const activityId = exactCodexCoordinate(input.activity.id);
  const subexecutionId = exactCodexCoordinate(input.activity.agentThreadId);
  const agentPath = exactAgentPath(input.activity.agentPath);
  const parentTurnId = exactCodexCoordinate(input.params.turnId);
  if (!activityId || !subexecutionId || !agentPath || !parentTurnId)
    return null;
  if (subexecutionId === input.parent.subexecutionId)
    return null;
  const fallbackDepth = depthFromAgentPath(agentPath);
  if (!fallbackDepth)
    return null;
  const hydrated = await readHydratedIdentity(input.readThread, subexecutionId, input.parent, agentPath);
  return {
    activityId,
    subexecutionId,
    rootExecutionId: input.parent.rootExecutionId,
    parentExecutionId: input.parent.subexecutionId,
    rootTurnId: input.parent.rootTurnId,
    parentTurnId,
    agentPath,
    ...(hydrated?.nickname ? { nickname: hydrated.nickname } : {}),
    depth: hydrated?.depth ?? fallbackDepth,
    activeTurnId: null,
  };
}
export function createCodexSubexecutionEvent(identity, input) {
  return {
    type: 'app_server.subexecution',
    event_id: input.eventId,
    occurred_at: input.occurredAt,
    stage: input.stage,
    subexecution_id: identity.subexecutionId,
    root_execution_id: identity.rootExecutionId,
    parent_execution_id: identity.parentExecutionId,
    root_turn_id: identity.rootTurnId,
    parent_turn_id: identity.parentTurnId,
    ...(input.turnId ? { turn_id: input.turnId } : {}),
    agent_path: identity.agentPath,
    ...(identity.nickname ? { nickname: identity.nickname } : {}),
    depth: identity.depth,
    ...(input.content ? { content: input.content } : {}),
    ...(input.messagePhase ? { message_phase: input.messagePhase } : {}),
  };
}
export function projectCodexSubexecution(event, invocationId) {
  return {
    type: 'subexecution',
    event: {
      v: 1, id: event.event_id, kind: 'subexecution', occurredAt: event.occurred_at, invocationId,
      stage: event.stage, subexecutionId: event.subexecution_id, rootExecutionId: event.root_execution_id,
      parentExecutionId: event.parent_execution_id, rootTurnId: event.root_turn_id, parentTurnId: event.parent_turn_id,
      agentPath: event.agent_path, depth: event.depth,
      ...(event.turn_id ? { turnId: event.turn_id } : {}),
      ...(event.nickname ? { nickname: event.nickname } : {}),
      ...(event.content ? { content: event.content, messagePhase: event.message_phase } : {}),
      provenance: { provider: 'codex', carrier: 'app_server', nativeType: 'subAgentActivity' },
    },
  };
}
async function readHydratedIdentity(readThread, threadId, parent, agentPath) {
  const result = asCodexAppServerRecord(await readThreadBounded(readThread, threadId));
  const thread = asCodexAppServerRecord(result?.thread);
  if (thread?.id !== threadId)
    return null;
  const source = asCodexAppServerRecord(thread.source);
  const subAgent = asCodexAppServerRecord(source?.subAgent);
  const spawn = asCodexAppServerRecord(subAgent?.thread_spawn);
  if (!matchesHydratedParent(thread, spawn, parent.subexecutionId))
    return null;
  const hydratedPath = spawn?.agent_path == null ? agentPath : exactAgentPath(spawn.agent_path);
  if (hydratedPath !== agentPath)
    return null;
  const expectedDepth = depthFromAgentPath(agentPath);
  if (!expectedDepth || spawn?.depth !== expectedDepth)
    return null;
  const nickname = matchingNickname(spawn.agent_nickname, thread.agentNickname);
  return { ...(nickname ? { nickname } : {}), depth: expectedDepth };
}
function matchesHydratedParent(thread, spawn, parentId) {
  const sourceParent = exactCodexCoordinate(spawn?.parent_thread_id);
  const threadParent = exactCodexCoordinate(thread.parentThreadId);
  return ((sourceParent === null || sourceParent === parentId) &&
    (threadParent === null || threadParent === parentId) &&
    (sourceParent !== null || threadParent !== null));
}
async function readThreadBounded(readThread, threadId) {
  let timeout;
  const read = readThread(threadId).catch(() => null);
  const expired = new Promise((resolve) => {
    timeout = setTimeout(() => resolve(null), THREAD_IDENTITY_HYDRATION_TIMEOUT_MS);
  });
  const result = await Promise.race([read, expired]);
  if (timeout)
    clearTimeout(timeout);
  return result;
}
function matchingNickname(sourceValue, threadValue) {
  const source = exactDisplayName(sourceValue);
  const thread = exactDisplayName(threadValue);
  if (source && thread && source !== thread)
    return null;
  return source ?? thread;
}
export function exactCodexCoordinate(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && value.length <= 512 ? value : null;
}
function exactAgentPath(value) {
  const path = exactCodexCoordinate(value);
  return path?.startsWith('/root/') ? path : null;
}
function exactDisplayName(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && value.length <= 160 ? value : null;
}
function depthFromAgentPath(path) {
  const parts = path.split('/').filter(Boolean);
  return parts[0] === 'root' && parts.length > 1 && parts.length <= 33 ? parts.length - 1 : null;
}
