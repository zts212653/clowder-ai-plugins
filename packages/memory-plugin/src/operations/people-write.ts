import {
  humanDispositionFeedbackInputSchema,
  memoryPeopleLegacyTransitionResultSchema,
  peopleProposalDecideInputSchema,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeopleLegacyWritePort,
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import { createPeopleDecisionStorage } from '../people/people-decision-storage.js';
import { approvePersonMemoryDrafts } from '../people/person-memory-approval.js';
import { rejectPersonMemoryCandidate } from '../people/person-memory-reject.js';
import { undoPersonMemoryDecision } from '../people/person-memory-undo.js';
import { storedPersonCandidateSchema } from '../people/stored-person-candidate.js';

const pendingStates = ['pending_approval', 'not_now'];

export async function dispatchPeopleProposalTransition(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  read: Pick<MemoryPeopleLegacyReadPort, 'get'>,
  write: MemoryPeopleLegacyWritePort,
  request: unknown,
  now = Date.now(),
) {
  const input = peopleProposalDecideInputSchema.parse(request);

  const { viewer, userId } = await host.caller();
  const missing = { error: 'not_available' as const };
  if (viewer.type !== 'user') return missing;
  await host.assertCurrent();

  const { proposalId, decisionId, action } = input;
  if (action === 'approve' || action === 'undo') {
    const { getDecisionValue, listDecisionValues, commitDecision } = write;
    if (!getDecisionValue || !listDecisionValues || !commitDecision) return { error: 'unsupported_decision_action' as const };
    const storage = createPeopleDecisionStorage(userId, { getDecisionValue, listDecisionValues, commitDecision });
    const context = { ownerUserId: userId, candidateId: proposalId, decisionId };
    const result = action === 'approve'
      ? await approvePersonMemoryDrafts(storage, { ...context, selectedDraftIds: input.selectedDraftIds, authorizedAt: now })
      : await undoPersonMemoryDecision(storage, { ...context, requestId: input.requestId, undoneAt: now });
    await host.assertCurrent();
    if (!('receipt' in result)) return result.outcome === 'conflict' ? { error: 'decision_conflict' as const } : missing;
    const { receipt } = result;
    return {
      proposalId, ...receipt, status: 'state' in receipt ? receipt.state : receipt.candidateState,
      ...(result.outcome === 'replayed' ? { deduped: true as const } : {}),
    };
  }
  if (action === 'reject') {
    const feedback = humanDispositionFeedbackInputSchema.optional().safeParse(input.feedback);
    if (!feedback.success) return { error: 'invalid_feedback' as const, reason: 'invalid_input' as const };
    if (feedback.data && !['not_important', 'wrong_lane', 'bad_evidence', 'wrong', 'other'].includes(feedback.data.reasonCode))
      return { error: 'invalid_feedback' as const, reason: 'reason_not_allowed' as const };
    const { checkDispositionCandidate, readDispositionBinding, readDispositionLocator, readDispositionSuppression, commitRejection } = write;
    if (!checkDispositionCandidate || !readDispositionBinding || !readDispositionLocator || !readDispositionSuppression || !commitRejection)
      return { error: 'unsupported_decision_action' as const };
    return rejectPersonMemoryCandidate(
      { checkDispositionCandidate, readDispositionBinding, readDispositionLocator, readDispositionSuppression, commitRejection },
      (id) => read.get({ family: 'candidate', id }), () => host.assertCurrent(),
      { userId, proposalId, decisionId, decidedAt: now, feedback: feedback.data },
    );
  }
  const getRaw = () => read.get({ family: 'candidate', id: proposalId });
  const expectedRaw = await getRaw();
  if (!expectedRaw) return missing;
  const rawCandidate = z.record(z.unknown()).parse(JSON.parse(expectedRaw));
  const candidate = storedPersonCandidateSchema.parse(rawCandidate);
  if (candidate.ownerUserId !== userId || candidate.candidateId !== proposalId) return missing;
  const conflict = { error: 'decision_conflict' as const };
  const replay = { proposalId, status: 'withdrawn' as const, deduped: true as const };
  if (action === 'withdraw' && candidate.state === 'withdrawn') return replay;
  if (!(pendingStates.includes(candidate.state) || (action === 'not_now' && candidate.state === 'partially_materialized')))
    return conflict;
  if (action === 'withdraw' && candidate.publication.state !== 'anchored') return conflict;

  let next: Record<string, unknown> & { state: 'not_now' | 'withdrawn' } = { ...rawCandidate, state: action === 'not_now' ? 'not_now' : 'withdrawn' };
  if (action === 'not_now') {
    next = { ...next, notNowAt: now };
  } else {
    const {
      personDraft: _personDraft, relationshipDraft: _relationshipDraft, interactionDraft: _interactionDraft,
      sourceBundle: _sourceBundle, deferredReceiptClaimId: _deferredReceiptClaimId,
      deferredReceiptProcessorInvocationId: _deferredReceiptProcessorInvocationId, ...closed
    } = next;
    next = { ...closed, closedAt: now, claimDrafts: [], remainingDraftIds: [] };
  }
  const nextRaw = JSON.stringify(next);
  await host.assertCurrent();
  const result = memoryPeopleLegacyTransitionResultSchema.parse(await write.transition({
    action, proposalId, decisionId, expectedRaw, nextRaw, now,
  }));
  await host.assertCurrent();
  if (result === 'applied') return { proposalId, status: next.state };
  if (result === 'not_available') return missing;
  if (action === 'withdraw') {
    const latest = await getRaw();
    await host.assertCurrent();
    if (!latest) return missing;
    const current = storedPersonCandidateSchema.parse(JSON.parse(latest));
    if (current.ownerUserId === userId && current.candidateId === proposalId && current.state === 'withdrawn') return replay;
  }
  return conflict;
}
