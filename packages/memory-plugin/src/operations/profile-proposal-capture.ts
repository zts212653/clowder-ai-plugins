import type { ProfileMemoryEntry } from '@clowder-ai/plugin-memory-contract/profile';
import {
  type MemoryProfileProposalCapturePort,
  type ProfileProposalCaptureInput,
  type ProfileProposalCaptureResult,
  profileProposalCaptureDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryHostPorts } from '../host-port.js';
import { renderUserCapsuleSection } from '../profile/profile-contract.js';
import { profileRevisionOf } from '../profile/profile-revision.js';

const TASTE_KEYWORDS = [
  '品味',
  '审美',
  '太客服',
  '不美',
  '活人感',
  '脚手架',
  '第一性原理',
  '数学之美',
  '这就是我要的',
  'aha',
  'ai slop',
];

export async function dispatchProfileProposalCapture(
  profile: { get(ownerUserId: string, memoryId: string): Pick<ProfileMemoryEntry, 'id' | 'content'> | null },
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  bindCapture: (input: ProfileProposalCaptureInput) => MemoryProfileProposalCapturePort,
  value: unknown,
): Promise<ProfileProposalCaptureResult> {
  const { input } = profileProposalCaptureDispatchSchema.parse(value);
  const { afterContent, rationale, signalKind, sourceMessageId, clientRequestId, targetLayer, expectedRevision } =
    input;
  const { userId, threadId, viewer } = await source.caller();
  if (viewer.type !== 'cat') return { statusCode: 403, error: 'invalid_action' };
  const { catId } = viewer;
  await source.assertCurrent();
  const native = bindCapture(input);

  const admission = await native.admitProfileCapture();
  if (admission.status === 'stale_ignored') return { status: 'stale_ignored' };
  if (admission.status === 'missing_origin') {
    return { statusCode: 400, error: 'Exact source message is required for an approval proposal' };
  }
  if (admission.status === 'origin_not_eligible') return { statusCode: 409, error: 'origin_not_eligible' };

  if (clientRequestId) {
    const cached = await native.lookupProfileCapture();
    if (cached) return recover(cached);
  }
  if (sourceMessageId && sourceMessageId !== admission.originMessageId) {
    return { statusCode: 400, error: 'sourceMessageId must match the authenticated invocation origin' };
  }
  if (targetLayer === 'capsule') {
    const invalid = {
      statusCode: 400 as const,
      error: 'invalid_content',
      detail: 'Capsule must contain 1–300 non-whitespace characters',
    };
    try {
      if (!renderUserCapsuleSection(afterContent)) return invalid;
    } catch {
      return invalid;
    }
  }

  let memoryId: string = targetLayer;
  if (targetLayer === 'primer') {
    const primer = await native.resolveProfileCapturePrimer();
    if (primer.status === 'invalid_persona') return { statusCode: 400, error: primer.error };
    memoryId = 'primer:' + primer.relationshipKey;
  }
  const unavailable = {
    statusCode: 503 as const,
    error: targetLayer + '_target_unavailable',
    detail: 'Profile repository is currently unavailable',
  };
  let entry: ReturnType<typeof profile.get>;
  try {
    entry = profile.get(userId, memoryId);
  } catch {
    return unavailable;
  }
  if (entry && entry.id !== memoryId) return unavailable;
  const beforeContent = entry?.content ?? '';
  if (expectedRevision !== undefined && expectedRevision !== profileRevisionOf(beforeContent)) {
    return { statusCode: 409, error: 'profile_revision_changed', recovery: 'read_profile_then_revise' };
  }

  await source.assertCurrent();
  const { proposalId, reserved } = await native.reserveProfileCapture();
  if (!reserved) return recover(proposalId);

  const reference = { proposalId };
  const release = async () => {
    if (clientRequestId) await native.releaseProfileCapture(reference).catch(() => {});
  };
  const created = await native.createProfileCapture({ ...reference, beforeContent }).catch(async (error: unknown) => {
    await release();
    throw error;
  });
  if (created.status === 'reservation_changed') {
    await release();
    return { statusCode: 409, error: 'profile_request_reservation_changed', recovery: 'retry_same_request' };
  }

  const publication = await native.publishProfileCapture(reference);
  if (publication.status !== 'visible') throw new Error('Fresh profile proposal card was not published');
  const corpus = (rationale + ' ' + afterContent).toLowerCase();
  const keyword = TASTE_KEYWORDS.find((entry) => corpus.includes(entry));
  return {
    proposalId: created.proposalId,
    status: created.proposalStatus,
    messageId: publication.messageId,
    diff: publication.diff,
    ...(keyword && {
      routing_advisory: {
        suggestedTool: 'cat_cafe_remember',
        suggestedTarget: 'taste',
        reason:
          'Content contains taste signal keyword "' +
          keyword +
          '". Consider cat_cafe_remember with target taste to capture this as a taste vignette instead of a profile update.',
      },
    }),
  };

  async function recover(proposalId: string): Promise<ProfileProposalCaptureResult> {
    const reference = { proposalId };
    const found = await native.readProfileCapture(reference);
    if (found.status === 'missing') {
      return {
        ...reference,
        statusCode: 503,
        retryAfter: 1,
        error: 'Profile update proposal reservation in-flight (card not visible yet); retry shortly',
        status: 'retryable',
        retryable: true,
      };
    }
    if (found.status === 'foreign') return { statusCode: 409, error: 'client_request_conflict' };
    const { proposal } = found;
    const provenance = proposal.signalProvenance;
    if (
      proposal.createdBy !== userId ||
      proposal.sourceCatId !== catId ||
      proposal.sourceThreadId !== threadId ||
      provenance.sourceThreadId !== threadId ||
      (sourceMessageId !== undefined && sourceMessageId !== provenance.sourceMessageId) ||
      proposal.targetLayer !== targetLayer ||
      proposal.afterContent !== afterContent ||
      proposal.rationale !== rationale ||
      provenance.kind !== signalKind ||
      (expectedRevision !== undefined && expectedRevision !== 'sha256:' + proposal.baseContentHash)
    ) {
      return { statusCode: 409, error: 'client_request_conflict' };
    }
    const recovery = await native.confirmProfileCaptureRecovery(reference);
    if (recovery === 'origin_not_eligible') return { statusCode: 409, error: 'origin_not_eligible' };
    if (recovery === 'reservation_changed') {
      return { statusCode: 503, error: 'profile_request_reservation_changed', recovery: 'retry_same_request' };
    }
    const publication = await native.publishProfileCapture(reference);
    if (publication.status === 'legacy_card_unavailable') {
      return {
        ...reference,
        statusCode: 503,
        retryAfter: 1,
        error: 'Legacy profile update card is not visible; retry shortly',
        status: 'retryable',
        retryable: true,
      };
    }
    return {
      proposalId: proposal.proposalId,
      status: proposal.status,
      messageId: publication.messageId,
      diff: publication.diff,
      deduped: true,
    };
  }
}
