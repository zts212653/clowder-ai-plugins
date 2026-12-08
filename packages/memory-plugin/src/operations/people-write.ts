import {
  memoryPeopleLegacyTransitionResultSchema,
  peopleProposalDecideInputSchema,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeopleLegacyWritePort,
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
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
  if (input.action !== 'not_now' && input.action !== 'withdraw') return { error: 'unsupported_decision_action' as const };
  const { viewer, userId } = await host.caller();
  const missing = { error: 'not_available' as const };
  if (viewer.type !== 'user') return missing;
  await host.assertCurrent();

  const { proposalId, decisionId, action } = input;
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
