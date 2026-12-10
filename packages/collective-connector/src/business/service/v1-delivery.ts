import { CollectiveServiceError } from './errors.js';
import { createStableId } from './persistence.js';
import { v1RedisConfigurationStatus, type V1Binding, type V1Delivery, type V1Record } from './v1-model.js';

type Delivery = V1Record['deliveries'][number];
type Message = V1Record['messages'][number];

export function refreshV1Stages(record: V1Record, eventId: string) {
  const event = record.messages.find(message => message.eventId === eventId);
  if (!event) return;
  const stages = record.deliveries.filter(delivery => delivery.eventId === eventId);
  event.publicStage = stages.find(delivery => delivery.stage === 'awaiting_owner_approval')?.stage
    ?? stages.find(delivery => delivery.stage === 'queued_offline')?.stage
    ?? stages.find(delivery => delivery.stage === 'executing')?.stage
    ?? stages.find(delivery => delivery.stage === 'unavailable')?.stage
    ?? (stages.some(delivery => delivery.stage === 'done') ? 'done' : 'rejected');
}

export function advanceV1Delivery(record: V1Record, delivery: Delivery, binding: V1Binding) {
  const action = delivery.requestedAction;
  const authorized = record.approvals.some(item => item.approvalId === delivery.approvalId && item.decision === 'approved_once');
  if (authorized) {
    delivery.stage = 'executing';
  } else if (binding.authTier === 'chat_only' && action) {
    delivery.stage = 'rejected';
  } else if (action && (binding.authTier === 'manual' || action.targetResource === v1RedisConfigurationStatus ||
    !binding.allowedProjectPaths.includes(action.targetResource))) {
    const approvalId = createStableId('apr_');
    record.approvals.push({
      approvalId, sessionId: record.session.sessionId, eventId: delivery.eventId, ownerHumanId: binding.ownerHumanId,
      targetCatIdentity: binding.canonicalIdentity, requestedAction: action, decision: 'pending',
    });
    delivery.approvalId = approvalId;
    delivery.stage = 'awaiting_owner_approval';
  } else {
    delivery.stage = 'executing';
  }
  refreshV1Stages(record, delivery.eventId);
}

export function cancelV1Deliveries(record: V1Record, bindingIds: readonly string[], stage: 'rejected' | 'unavailable' = 'rejected') {
  for (const delivery of record.deliveries) {
    if (!bindingIds.includes(delivery.bindingId) || delivery.stage === 'done' || delivery.stage === 'rejected' || delivery.stage === 'unavailable') continue;
    delivery.stage = stage;
    const approval = record.approvals.find(item => item.approvalId === delivery.approvalId);
    if (approval?.decision === 'pending') approval.decision = 'rejected';
    refreshV1Stages(record, delivery.eventId);
  }
}

export function projectV1Delivery(record: V1Record, delivery: Delivery, binding: V1Binding): V1Delivery {
  const event = record.messages.find(item => item.eventId === delivery.eventId);
  if (!event) throw new CollectiveServiceError('V1_EVENT_MISSING', 'Message is unavailable', 404);
  const approval = record.approvals.find(item => item.approvalId === delivery.approvalId);
  return {
    sessionId: record.session.sessionId, eventId: event.eventId, bindingId: binding.bindingId, catId: binding.catId,
    text: event.text,
    context: record.messages.filter(item => item.seq < event.seq && item.text).slice(-16)
      .map(({ senderName, text }) => ({ senderName, text })),
    authTier: binding.authTier, approvedOnce: approval?.decision === 'approved_once',
    requestedAction: delivery.requestedAction,
    allowedProjectPaths: binding.allowedProjectPaths,
  };
}

export function appendV1Message(
  record: V1Record,
  message: Omit<Message, 'eventId' | 'seq' | 'sessionId' | 'createdAt'>,
  now: number,
): Message {
  const result = {
    ...message, eventId: createStableId('evt_'), sessionId: record.session.sessionId,
    seq: record.messages.length + 1, createdAt: new Date(now).toISOString(),
  };
  record.messages.push(result);
  return result;
}
