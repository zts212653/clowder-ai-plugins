import {
  type EventCorrectionRecord,
  type MemoryEventCorrectionProposalPort,
  eventCorrectionDispatchSchema,
  eventCorrectionReadSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { eventMemoryRevision } from '../events/EventMemoryStore.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { readMemoryUsage } from '../people/MemoryReadUsageReader.js';

type Decision = Extract<ReturnType<typeof eventCorrectionDispatchSchema.parse>, { operation: 'event.correction.decide' }>['input'];
type CorrectionFailure = 'not_available' | 'stale_revision' | 'source_unavailable' | 'idempotency_conflict';

function proposalView({ eventId: _event, ownerUserId: _owner, approvedBy: _actor, publicationState: _publication, ...view }: EventCorrectionRecord) {
  return view;
}

function decisionFailure(error: CorrectionFailure) {
  return { status: error === 'not_available' ? 404 as const : 409 as const, error };
}

export function createEventCorrectionDispatcher(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'events' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  port?: MemoryEventCorrectionProposalPort,
) {
  const inFlight = new Map<string, Promise<unknown>>();

  async function find(owner: string, proposalId: string, native: MemoryEventCorrectionProposalPort) {
    const value = eventCorrectionReadSchema.parse(await native.readEventCorrection({ proposalId }));
    await source.assertCurrent();
    if (value.status === 'owned' && value.proposal.ownerUserId === owner && value.proposal.proposalId === proposalId)
      return value.proposal;
    return value.status === 'missing'
      ? { status: 404 as const, error: 'Proposal not found' }
      : { status: 403 as const, error: 'Proposal does not belong to the current user' };
  }

  async function apply(
    owner: string,
    claimed: EventCorrectionRecord,
    decidedAt: number,
    native: MemoryEventCorrectionProposalPort,
  ) {
    const { proposalId, eventId } = claimed;
    const requestId = 'event-correction-proposal:' + proposalId;
    const journal = await native.beginEventCorrectionAction({ proposalId });
    if (journal.status === 'idempotency_conflict') return { error: 'idempotency_conflict' as const };
    if (journal.status === 'applied') return { revision: journal.revision, replayed: true };

    const prior = readEffect();
    if (prior) return finish(prior);
    const current = storage.events.getEvent(eventId);
    if (!current || current.ownerUserId !== owner) return clear('not_available');
    if (eventMemoryRevision(current) !== claimed.expectedRevision) return clear('stale_revision');
    if (!(await native.correctionSourceAvailable({
      proposalId, eventId, threadId: current.threadId, messageId: current.messageId,
    }))) return clear('source_unavailable');

    const result = await storage.runWrite(async () => {
      await source.assertCurrent();
      const recovered = readEffect();
      if (recovered) return recovered;
      const mutation = storage.events.correctEvent({
        eventId, ownerUserId: owner, expectedRevision: claimed.expectedRevision,
        patch: claimed.suggestedPatch, requestId, updatedAt: decidedAt,
      });
      if (mutation.outcome === 'not_available' || mutation.outcome === 'stale_revision') return { error: mutation.outcome };
      if (mutation.outcome !== 'applied') throw new Error('Event correction returned an invalid store outcome');
      return { revision: eventMemoryRevision(mutation.event), eventStatus: mutation.event.status, replayed: false };
    });
    return 'error' in result ? clear(result.error) : finish(result);

    function readEffect() {
      const prior = storage.events.getOwnerActionEvidence(eventId, owner, requestId);
      return prior?.action === 'correct' && prior.revision && prior.status
        ? { revision: prior.revision, eventStatus: prior.status, replayed: true }
        : null;
    }

    async function clear(error: CorrectionFailure) {
      await source.assertCurrent();
      await native.finishEventCorrectionAction({ proposalId, status: 'clear' });
      return { error };
    }

    async function finish({ revision, eventStatus, replayed }: NonNullable<ReturnType<typeof readEffect>>) {
      await source.assertCurrent();
      if (!(await native.finishEventCorrectionAction({ proposalId, status: 'applied', revision, eventStatus })))
        throw new Error('Owner memory action receipt lost its pending fence');
      return { revision, replayed };
    }
  }

  async function decide(owner: string, input: Decision, native: MemoryEventCorrectionProposalPort) {
    const { proposalId, action } = input;
    const grant = await native.admitEventCorrectionDecision({ proposalId, action });
    if (!grant) return { status: 403 as const, error: 'invalid_action' };
    const proposal = await find(owner, proposalId, native);
    if ('error' in proposal) return proposal;

    if (action === 'approve') {
      if (proposal.status === 'approved') {
        return { proposalId, status: proposal.status, appliedRevision: proposal.appliedRevision };
      }
      if (proposal.status === 'rejected') {
        return { status: 409 as const, error: 'Proposal already rejected', proposalStatus: proposal.status };
      }
    }
    if (proposal.publicationState === 'staged' || proposal.publicationState === 'tombstoned') {
      return {
        status: 409 as const,
        error: 'Approval publication ' + proposalId + ' is ' + proposal.publicationState + '; retry publication before deciding',
        code: 'APPROVAL_PUBLICATION_NOT_ANCHORED' as const,
      };
    }
    if (action === 'reject') {
      const rejected = await native.transitionEventCorrection({
        proposalId, action: 'reject', rejectionReason: input.rejectionReason ?? 'No reason provided',
      });
      await source.assertCurrent();
      return rejected?.status === 'rejected'
        ? { proposalId, status: rejected.status }
        : { status: 409 as const, error: 'Proposal is not pending' };
    }

    const claimed = proposal.status === 'pending'
      ? await native.transitionEventCorrection({ proposalId, action: 'claim' })
      : proposal.approvedBy === owner ? proposal : null;
    if (claimed?.status !== 'approving' || claimed.ownerUserId !== owner || claimed.proposalId !== proposalId ||
      claimed.approvedBy !== owner) return { status: 409 as const, error: 'Proposal status changed concurrently' };
    const applied = await apply(owner, claimed, grant.decidedAt, native);
    if ('error' in applied) {
      await source.assertCurrent();
      await native.transitionEventCorrection({ proposalId, action: 'rollback' });
      return decisionFailure(applied.error);
    }
    const finalized = await native.transitionEventCorrection({ proposalId, action: 'finalize', appliedRevision: applied.revision });
    await source.assertCurrent();
    if (finalized?.status === 'approved') {
      return { proposalId, status: finalized.status, appliedRevision: finalized.appliedRevision, replayed: applied.replayed };
    }
    const recovered = await find(owner, proposalId, native);
    return !('error' in recovered) && recovered.status === 'approved'
      ? { proposalId, status: recovered.status, appliedRevision: recovered.appliedRevision, recovered: true as const }
      : { status: 409 as const, error: 'Proposal finalization lost its approval fence' };
  }

  return async (value: unknown) => {
    const request = eventCorrectionDispatchSchema.parse(value);
    const { userId: owner, viewer } = await source.caller();
    if (viewer.type !== 'user') {
      return { status: 403 as const, error: 'Owner required' };
    }
    await source.assertCurrent();

    if (request.operation === 'event.read_usage') {
      const { eventId, revision } = request.input;
      const event = storage.events.getEvent(eventId);
      if (!event || event.ownerUserId !== owner) return { status: 404 as const, error: 'not_available' };
      if (eventMemoryRevision(event) !== revision) return { status: 409 as const, error: 'Revision changed' };
      try {
        return readMemoryUsage(storage.db, { owner, family: 'event', anchor: 'event-memory:' + eventId, revision, cueRevision: revision });
      } catch {
        return { status: 503 as const, error: 'usage_unavailable' };
      }
    }
    if (!port) return { status: 503 as const, error: 'Event correction unavailable' };
    if (request.operation === 'event.correction.get') {
      const result = await find(owner, request.input.proposalId, port);
      return 'error' in result ? result : { proposal: proposalView(result) };
    }
    const key = JSON.stringify([owner, request.input.proposalId]);
    const next = (inFlight.get(key) ?? Promise.resolve()).catch(() => {}).then(() => decide(owner, request.input, port));
    inFlight.set(key, next);
    try {
      return await next;
    } finally {
      if (inFlight.get(key) === next) inFlight.delete(key);
    }
  };
}
