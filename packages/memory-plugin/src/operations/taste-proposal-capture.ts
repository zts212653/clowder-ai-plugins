import { isDeepStrictEqual } from 'node:util';
import {
  type MemoryTasteProposalCapturePort,
  type TasteCaptureCreate,
  type TasteCaptureRecord,
  type TasteProposalCaptureInput,
  type TasteProposalCaptureResult,
  tasteProposalCaptureDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryHostPorts } from '../host-port.js';
import type { TasteMemoryReader } from '../taste/TasteMemoryReader.js';
import { sourcePathFromTasteAnchor } from '../taste/taste-memory-identity.js';

type CorrectionCapture = Extract<TasteCaptureCreate, { correctionTarget: unknown }>;
type ResolvedCapture = Omit<Exclude<TasteCaptureCreate, CorrectionCapture>, 'proposalId'> |
  Omit<CorrectionCapture, 'proposalId'>;

function retryMatches(
  proposal: TasteCaptureRecord,
  input: TasteProposalCaptureInput,
  caller: { userId: string; catId: string; threadId: string },
) {
  if (proposal.userId !== caller.userId || proposal.catId !== caller.catId || proposal.threadId !== caller.threadId)
    return false;
  if ('target' in input) return isDeepStrictEqual(proposal.correctionTarget, input.target);
  return !proposal.correctionTarget &&
    (input.sourceMessageId === undefined || input.sourceMessageId === proposal.sourceMessageId) &&
    proposal.scene === input.scene &&
    proposal.quote === input.quote &&
    proposal.takeaway === input.takeaway &&
    isDeepStrictEqual(proposal.tags, input.tags) &&
    proposal.dimension === input.dimension &&
    proposal.privacy === input.privacy;
}

export function createTasteProposalCaptureDispatcher(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryTasteProposalCapturePort,
  reader?: Pick<TasteMemoryReader, 'read'>,
) {
  async function resolve(
    input: TasteProposalCaptureInput,
    owner: string,
    originMessageId: string,
  ): Promise<ResolvedCapture | Extract<TasteProposalCaptureResult, { statusCode: number }>> {
    if (!('target' in input)) return { ...input, sourceMessageId: originMessageId };
    if (!reader) return { statusCode: 503, error: 'Taste source unavailable' };
    const sourcePath = sourcePathFromTasteAnchor(input.target.sourceAnchor);
    if (!sourcePath) return { statusCode: 400, error: 'Invalid Taste correction target' };
    const memory = await reader.read({ ownerUserId: owner, sourcePath, revision: input.target.expectedRevision });
    if (!memory) return { statusCode: 409, error: 'Taste source changed or is unavailable', code: 'stale_revision' };
    const patch = input.target.suggestedPatch;
    const dimension = patch.dimension ?? memory.payload.dimension;
    if (!dimension) return { statusCode: 409, error: 'Taste source has no reviewable dimension', code: 'not_available' };
    const quotes = patch.quotes ?? memory.payload.quotes;
    return {
      scene: patch.scene ?? memory.payload.scene,
      quote: quotes[0] ?? memory.payload.quotes[0] ?? '',
      resolvedQuotes: [...quotes],
      ...(patch.takeaway === null ? {} : { takeaway: patch.takeaway ?? memory.payload.takeaway }),
      tags: patch.tags ?? memory.payload.tags,
      dimension,
      privacy: memory.visibility === 'private' ? 'sensitive' : 'public',
      sourceMessageId: originMessageId,
      clientRequestId: input.clientRequestId,
      correctionTarget: input.target,
    };
  }

  return async (value: unknown): Promise<TasteProposalCaptureResult> => {
    const { input } = tasteProposalCaptureDispatchSchema.parse(value);
    const { userId, threadId, viewer } = await source.caller();
    if (viewer.type !== 'cat') return { statusCode: 403, error: 'invalid_action' };
    const caller = { userId, threadId, catId: viewer.catId };
    await source.assertCurrent();
    const admission = await native.admitTasteCapture(input);
    if (admission.status === 'stale_ignored') return { status: 'stale_ignored' };
    if (admission.status === 'missing_origin')
      return { statusCode: 400, error: 'Exact source message is required for an approval proposal' };
    if (admission.status === 'origin_not_eligible') return { statusCode: 409, error: 'origin_not_eligible' };
    await source.assertCurrent();

    const { originMessageId } = admission;
    const { clientRequestId } = input;
    const key = { clientRequestId };
    const cached = await native.lookupTasteCapture(key);
    if (cached) return recover(cached);

    if (!('target' in input) && input.sourceMessageId !== undefined && input.sourceMessageId !== originMessageId) {
      return { statusCode: 400, error: 'sourceMessageId must match the authenticated invocation origin' };
    }
    const resolved = await resolve(input, userId, originMessageId);
    if ('statusCode' in resolved) return resolved;
    await source.assertCurrent();
    const { proposalId, reserved } = await native.reserveTasteCapture(key);
    if (!reserved) return recover(proposalId, true);
    const reference = { ...key, proposalId };
    let proposal: TasteCaptureRecord;
    try {
      await source.assertCurrent();
      proposal = await native.createTasteCapture({ ...resolved, proposalId });
      if (proposal.id !== proposalId || proposal.sourceMessageId !== originMessageId || !retryMatches(proposal, input, caller)) {
        throw new Error('Taste proposal journal returned a different capture');
      }
    } catch (error) {
      // The native store only releases a reservation which has no persisted proposal.
      await native.releaseTasteCapture(reference).catch(() => {});
      throw error;
    }
    await source.assertCurrent();
    await native.publishTasteCapture(reference);
    await source.assertCurrent();
    return { proposalId: proposal.id, status: proposal.status };

    async function recover(proposalId: string, reservationLoser = false): Promise<TasteProposalCaptureResult> {
      const reference = { ...key, proposalId };
      await source.assertCurrent();
      const existing = await native.readTasteCapture(reference);
      if (!existing) {
        return {
          statusCode: 503, retryAfter: 1, status: 'retryable',
          error: 'Proposal reservation is in flight; retry the same request',
        };
      }
      if (existing.id !== proposalId) return { statusCode: 409, error: 'client_request_conflict' };
      if (existing.userId === userId && existing.catId === caller.catId && existing.threadId !== threadId &&
        existing.publicationState === 'staged') {
        return {
          statusCode: 409, error: 'Staged proposal recovery must run in its original thread',
          status: 'origin_thread_required', sourceThreadId: existing.threadId,
        };
      }
      if (!retryMatches(existing, input, caller)) return { statusCode: 409, error: 'client_request_conflict' };
      if (!(await native.isTasteCaptureOriginCurrent(reference))) return { statusCode: 409, error: 'origin_not_eligible' };
      await source.assertCurrent();
      if (reservationLoser && existing.publicationState !== 'anchored') {
        return {
          statusCode: 503, retryAfter: 1, status: 'retryable',
          error: 'Proposal publication is in flight; retry the same request',
        };
      }
      const recovered = existing.publicationState === 'staged';
      if (recovered || existing.publicationState === 'anchored') await native.publishTasteCapture(reference);
      await source.assertCurrent();
      return { proposalId: existing.id, status: existing.status, ...(recovered ? { recovered: true } : { deduped: true }) };
    }
  };
}
