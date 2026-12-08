import { isDeepStrictEqual } from 'node:util';
import {
  type EventCorrectionCaptureResult,
  type MemoryEventCorrectionCapturePort,
  eventCorrectionCaptureDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { type EventMemoryStore, eventMemoryRevision } from '../events/EventMemoryStore.js';
import type { MemoryHostPorts } from '../host-port.js';

export async function dispatchEventCorrectionCapture(
  events: Pick<EventMemoryStore, 'getEvent'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryEventCorrectionCapturePort,
  value: unknown,
): Promise<EventCorrectionCaptureResult> {
  const { input } = eventCorrectionCaptureDispatchSchema.parse(value);
  const { userId, threadId, viewer } = await source.caller();
  if (viewer.type !== 'cat') return { statusCode: 403, error: 'invalid_action' };
  const { catId } = viewer;
  await source.assertCurrent();
  const existingId = await native.lookupEventCorrectionCapture();
  if (existingId) {
    const existing = await native.readEventCorrectionCapture({
      proposalId: existingId,
    });
    if (existing.status !== 'missing') return recover(existing);
  }
  if (!(await native.isEventCorrectionCaptureLatest())) return { status: 'stale_ignored' };

  const event = events.getEvent(input.eventId);
  if (!event || event.ownerUserId !== userId || event.status !== 'active') {
    return { statusCode: 404, error: 'Event not found' };
  }
  if (eventMemoryRevision(event) !== input.expectedRevision) {
    return {
      statusCode: 409,
      error: 'Revision changed',
      code: 'stale_revision',
    };
  }
  if (
    !(await native.checkEventCorrectionCaptureSource({
      threadId: event.threadId,
      messageId: event.messageId,
    }))
  ) {
    return {
      statusCode: 409,
      error: 'Event source unavailable',
      code: 'source_unavailable',
    };
  }

  await source.assertCurrent();
  const { proposalId, reserved } = await native.reserveEventCorrectionCapture();
  const reference = { proposalId };
  if (!reserved) {
    const existing = await native.readEventCorrectionCapture(reference);
    if (existing.status !== 'missing') return recover(existing);
    return {
      statusCode: 503,
      error: 'Proposal reservation in-flight',
      status: 'retryable',
      retryAfter: 1,
    };
  }
  try {
    const proposal = await native.createEventCorrectionCapture(reference);
    await native.publishEventCorrectionCapture(reference);
    return { proposalId: proposal.proposalId, status: proposal.status };
  } catch (error) {
    // The existing store releases only a reservation without a durable proposal row.
    await native.releaseEventCorrectionCapture(reference).catch(() => {});
    throw error;
  }

  async function recover(
    existing: Exclude<
      Awaited<ReturnType<MemoryEventCorrectionCapturePort['readEventCorrectionCapture']>>,
      { status: 'missing' }
    >,
  ): Promise<EventCorrectionCaptureResult> {
    if (existing.status === 'foreign' || existing.proposal.ownerUserId !== userId) {
      return { statusCode: 404, error: 'Proposal not found' };
    }
    const { proposal } = existing;
    if (proposal.publicationState === 'staged' && proposal.sourceThreadId !== threadId) {
      return {
        statusCode: 409,
        error: 'Staged proposal recovery must run in its original thread',
        status: 'origin_thread_required',
        sourceThreadId: proposal.sourceThreadId,
      };
    }
    if (
      proposal.sourceCatId !== catId ||
      proposal.sourceThreadId !== threadId ||
      proposal.eventId !== input.eventId ||
      proposal.expectedRevision !== input.expectedRevision ||
      proposal.reason !== input.reason ||
      !isDeepStrictEqual(proposal.suggestedPatch, input.suggestedPatch)
    ) {
      return { statusCode: 409, error: 'client_request_conflict' };
    }
    const reference = { proposalId: proposal.proposalId };
    if (!(await native.isEventCorrectionCaptureOriginCurrent(reference))) {
      return { statusCode: 409, error: 'origin_not_eligible' };
    }
    if (proposal.publicationState === 'staged') {
      await native.publishEventCorrectionCapture(reference);
      return { ...reference, status: proposal.status, recovered: true };
    }
    return { ...reference, status: proposal.status, deduped: true };
  }
}
