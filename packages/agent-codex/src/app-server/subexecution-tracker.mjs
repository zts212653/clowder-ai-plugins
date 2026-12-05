const asCodexAppServerRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
import { createCodexSubexecutionEvent, createCodexSubexecutionIdentity, exactCodexCoordinate as exactCoordinate, } from './subexecution-identity.mjs';
/** Join root `subAgentActivity` items to child notifications on the same run. */
export function createCodexSubexecutionTracker(options) {
  const state = {
    children: new Map(),
    emittedEvents: new Set(),
    invalidChildren: new Set(),
    activityOwners: new Map(),
  };
  const now = options.now ?? Date.now;
  let binding = options.binding;
  const pending = new Set();
  return {
    observe: async (envelope) => {
      const result = await observeEnvelope(envelope, { ...options, binding }, state, now);
      if (result.event) {
        if (['completed', 'failed', 'interrupted'].includes(result.event.stage))
          pending.delete(result.event.subexecution_id);
        else
          pending.add(result.event.subexecution_id);
      }
      return result;
    },
    hasPendingChildren: () => pending.size > 0,
    advanceRootTurn(turnId) {
      if (!exactCoordinate(turnId))
        throw new Error('Invalid root turn');
      binding = { threadId: binding.threadId, turnId };
    },
  };
}
async function observeEnvelope(envelope, options, state, now) {
  const notification = parseNotification(envelope);
  if (!notification)
    return { scope: 'root' };
  if (!notification.threadId) {
    return { scope: isTurnScoped(notification.method) ? 'foreign' : 'root' };
  }
  const known = resolveKnownNotification(notification, options.binding, state);
  if (!known || !matchesKnownTurn(known, options.binding))
    return { scope: 'foreign' };
  return observeKnownNotification(known, options.readThread, state, now, options.emitChildTurnStarts === true);
}
function parseNotification(envelope) {
  const record = asCodexAppServerRecord(envelope);
  const params = asCodexAppServerRecord(record?.params);
  const method = record?.method;
  if (!record || !params || typeof method !== 'string')
    return null;
  return {
    record,
    params,
    method,
    threadId: exactCoordinate(params.threadId),
    turnId: notificationTurnId(params),
  };
}
function resolveKnownNotification(notification, binding, state) {
  if (notification.threadId === binding.threadId) {
    return { ...notification, scope: 'root', identity: rootIdentity(binding) };
  }
  const childId = notification.threadId;
  if (!childId || state.invalidChildren.has(childId))
    return null;
  const child = state.children.get(childId);
  return child ? { ...notification, scope: 'child', identity: child } : null;
}
function matchesKnownTurn(notification, binding) {
  if (!isTurnScoped(notification.method))
    return true;
  if (!notification.turnId)
    return false;
  if (notification.scope === 'root')
    return notification.turnId === binding.turnId;
  if (notification.method === 'turn/started' && !notification.identity.activeTurnId)
    return true;
  return notification.turnId === notification.identity.activeTurnId;
}
async function observeKnownNotification(notification, readThread, state, now, emitChildTurnStarts) {
  const activity = startedSubAgentActivity(notification);
  if (activity) {
    const event = await admitChild(activity, notification, readThread, state, now);
    return event ? { scope: notification.scope, event } : { scope: notification.scope };
  }
  if (notification.scope === 'root')
    return { scope: 'root' };
  const event = observeChildNotification(notification.record, notification.params, notification.identity, now, emitChildTurnStarts);
  return emitOnce(notification.scope, event, state.emittedEvents);
}
function startedSubAgentActivity(notification) {
  if (notification.method !== 'item/started' || notification.turnId !== notification.identity.activeTurnId)
    return null;
  const item = asCodexAppServerRecord(notification.params.item);
  return item?.type === 'subAgentActivity' && item.kind === 'started' ? item : null;
}
async function admitChild(activity, notification, readThread, state, now) {
  if (isExactActivityReplay(activity, notification, state.children))
    return null;
  const child = await createCodexSubexecutionIdentity({
    activity,
    parent: notification.identity,
    params: notification.params,
    readThread,
  });
  if (!child || state.invalidChildren.has(child.subexecutionId))
    return null;
  const activityOwner = state.activityOwners.get(child.activityId);
  const existing = state.children.get(child.subexecutionId);
  if ((activityOwner && activityOwner !== child.subexecutionId) || (existing && !sameIdentity(existing, child))) {
    invalidateIdentityCollision(child, activityOwner, state);
    return null;
  }
  if (existing)
    return null;
  state.children.set(child.subexecutionId, child);
  state.activityOwners.set(child.activityId, child.subexecutionId);
  const event = createCodexSubexecutionEvent(child, {
    eventId: subexecutionEventId('started', child.subexecutionId, child.activityId),
    occurredAt: emittedAt(notification.record, now),
    stage: 'started',
  });
  state.emittedEvents.add(event.event_id);
  return event;
}
function isExactActivityReplay(activity, notification, children) {
  const childId = exactCoordinate(activity.agentThreadId);
  const existing = childId ? children.get(childId) : undefined;
  return Boolean(existing &&
    exactCoordinate(activity.id) === existing.activityId &&
    activity.agentPath === existing.agentPath &&
    notification.identity.subexecutionId === existing.parentExecutionId &&
    notification.identity.rootExecutionId === existing.rootExecutionId &&
    notification.identity.rootTurnId === existing.rootTurnId &&
    exactCoordinate(notification.params.turnId) === existing.parentTurnId);
}
function invalidateIdentityCollision(child, activityOwner, state) {
  state.invalidChildren.add(child.subexecutionId);
  state.children.delete(child.subexecutionId);
  if (activityOwner) {
    state.invalidChildren.add(activityOwner);
    state.children.delete(activityOwner);
  }
}
function sameIdentity(left, right) {
  return (left.activityId === right.activityId &&
    left.parentExecutionId === right.parentExecutionId &&
    left.parentTurnId === right.parentTurnId &&
    left.agentPath === right.agentPath &&
    left.depth === right.depth &&
    left.nickname === right.nickname);
}
function emitOnce(scope, event, emittedEvents) {
  if (!event || emittedEvents.has(event.event_id))
    return { scope };
  emittedEvents.add(event.event_id);
  return { scope, event };
}
export function isExactCodexRootTurnCompletion(envelope, binding) {
  const record = asCodexAppServerRecord(envelope);
  if (record?.method !== 'turn/completed')
    return false;
  const params = asCodexAppServerRecord(record.params);
  const turn = asCodexAppServerRecord(params?.turn);
  return params?.threadId === binding.threadId && turn?.id === binding.turnId;
}
function rootIdentity(binding) {
  return {
    activityId: 'root',
    subexecutionId: binding.threadId,
    rootExecutionId: binding.threadId,
    parentExecutionId: binding.threadId,
    rootTurnId: binding.turnId,
    parentTurnId: binding.turnId,
    agentPath: '/root',
    depth: 0,
    activeTurnId: binding.turnId,
  };
}
function observeChildNotification(record, params, child, now, emitChildTurnStarts) {
  const method = record.method;
  if (method === 'turn/started') {
    const turnId = notificationTurnId(params);
    if (!turnId || (child.activeTurnId && child.activeTurnId !== turnId))
      return null;
    child.activeTurnId = turnId;
    return emitChildTurnStarts
      ? createCodexSubexecutionEvent(child, {
        eventId: subexecutionEventId('started', child.subexecutionId, turnId),
        occurredAt: emittedAt(record, now),
        stage: 'started',
        turnId,
      })
      : null;
  }
  const turnId = notificationTurnId(params);
  if (!turnId || turnId !== child.activeTurnId)
    return null;
  if (method === 'item/completed') {
    const item = asCodexAppServerRecord(params.item);
    const itemId = exactCoordinate(item?.id);
    const content = nonBlankText(item?.text);
    const result = asCodexAppServerRecord(item?.result);
    if (emitChildTurnStarts &&
      item?.type === 'mcpToolCall' &&
      itemId &&
      (item.status === 'failed' || item.error || result?.isError === true)) {
      const error = asCodexAppServerRecord(item.error);
      const contentRows = Array.isArray(result?.content) ? result.content.map(asCodexAppServerRecord) : [];
      const admissionDenied = error?.message === 'Native tool admission is unavailable for this exact turn' ||
        contentRows.some((row) => typeof row?.text === 'string' &&
          row.text.includes('Native tool admission is unavailable for this exact turn'));
      const tool = typeof item.tool === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(item.tool) ? item.tool : 'unknown';
      return createCodexSubexecutionEvent(child, {
        eventId: subexecutionEventId('tool-failed', child.subexecutionId, turnId, itemId),
        occurredAt: emittedAt(record, now),
        stage: 'message',
        turnId,
        messagePhase: 'unknown',
        content: `子执行工具拒绝/失败：${tool}；原因：${admissionDenied ? 'native_turn_admission_unavailable' : 'native_tool_failed_reason_unknown'}。不复制原错误正文或凭据。`,
      });
    }
    if (item?.type !== 'agentMessage' || !itemId || !content)
      return null;
    return createCodexSubexecutionEvent(child, {
      eventId: subexecutionEventId('message', child.subexecutionId, turnId, itemId),
      occurredAt: emittedAt(record, now),
      stage: 'message',
      turnId,
      content,
      messagePhase: messagePhase(item.phase),
    });
  }
  if (method !== 'turn/completed')
    return null;
  const turn = asCodexAppServerRecord(params.turn);
  const stage = terminalStage(turn?.status);
  if (!stage)
    return null;
  child.activeTurnId = null;
  return createCodexSubexecutionEvent(child, {
    eventId: subexecutionEventId('terminal', child.subexecutionId, turnId),
    occurredAt: emittedAt(record, now),
    stage,
    turnId,
  });
}
function subexecutionEventId(kind, ...coordinates) {
  return `subexecution:codex:${kind}:${coordinates.map((coordinate) => `${coordinate.length}:${coordinate}`).join('')}`;
}
function notificationTurnId(params) {
  const direct = exactCoordinate(params.turnId);
  if (direct)
    return direct;
  return exactCoordinate(asCodexAppServerRecord(params.turn)?.id);
}
function isTurnScoped(method) {
  return method.startsWith('item/') || method.startsWith('turn/');
}
function terminalStage(value) {
  if (value === 'completed')
    return 'completed';
  if (value === 'failed')
    return 'failed';
  if (value === 'interrupted')
    return 'interrupted';
  return null;
}
function messagePhase(value) {
  return value === 'commentary' || value === 'final_answer' ? value : 'unknown';
}
function emittedAt(record, now) {
  return typeof record.emittedAtMs === 'number' && Number.isFinite(record.emittedAtMs) ? record.emittedAtMs : now();
}
function nonBlankText(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}
