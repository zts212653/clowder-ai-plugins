import { randomUUID } from 'node:crypto';
import type { MemoryProfileProposalCapturePort } from '@clowder-ai/plugin-memory-contract/proposals';
import type { ModulePluginHostShape, PluginActionContext } from '@clowder-ai/plugin-sdk';
import { profileApprovalDraft, summarizeProfileProposalDiff } from '../profile/profile-approval-card.js';
import {
  PROFILE_CAPSULE_RELATIVE_PATH,
  PROFILE_CORPUS_RELATIVE_PATH,
  relationshipPrimerRelativePath,
} from '../profile/profile-contract.js';
import type { OwnedProfileProposal } from '../profile/profile-proposal-import.js';
import type { WorkerProfileProposalStore } from '../profile/profile-proposal-store.js';
import { profileRevisionOf } from '../profile/profile-revision.js';
import { dispatchProfileProposalCapture } from './profile-proposal-capture.js';

type ProfileRead = Parameters<typeof dispatchProfileProposalCapture>[0];
type Host = {
  members?: Pick<NonNullable<ModulePluginHostShape['members']>, 'get'>;
  messaging: Pick<ModulePluginHostShape['messaging'], 'get' | 'send' | 'findSent'>;
  threads: Pick<ModulePluginHostShape['threads'], 'get' | 'readMessages'>;
};

export function createOwnedProfileProposalCapture(profile: ProfileRead, store: WorkerProfileProposalStore, host: Host) {
  const { messaging, threads, members } = host;
  return async (value: unknown, actor?: PluginActionContext) => {
    if (!actor || actor.catId === 'user') return { statusCode: 403, error: 'invalid_action' } as const;
    const { userId, threadId, catId, invocationId, originTriggerMessageId } = actor;
    const check = () => actor.assertCurrent();
    const eligibleOrigin = async (messageId: string | undefined, sourceThreadId: string) => {
      if (!messageId || sourceThreadId !== threadId) return false;
      const source = await messaging.get(messageId);
      await check();
      return source?.threadId === threadId && (source.userId === userId || source.from?.kind === 'system');
    };
    const owned = (proposalId: string) => {
      const proposal = store.get(proposalId);
      return proposal?.createdBy === userId && proposal.sourceThreadId === threadId ? proposal : null;
    };

    async function legacyCard(proposal: OwnedProfileProposal) {
      const isVisible = async (messageId: string) => {
        const message = await messaging.get(messageId);
        return message?.threadId === threadId && message.userId === userId;
      };
      if (proposal.cardMessageId)
        return (await isVisible(proposal.cardMessageId)) ? proposal.cardMessageId : undefined;

      // Old approval cards predate the plugin's idempotency namespace. Search their original thread only.
      const blockId = 'profile-update-' + proposal.proposalId;
      let before: { id: string; timestamp: number } | undefined;
      for (let scanned = 0; scanned < 10_000; scanned += 200) {
        await check();
        const page = await threads.readMessages(threadId, { limit: 200, before });
        for (const { id, sender } of page) {
          if (sender.kind !== 'cat' || sender.catId !== proposal.sourceCatId) continue;
          const message = await messaging.get(id);
          if (message?.threadId === threadId && message.userId === userId &&
            message.extra?.rich?.blocks.some((block) =>
              typeof block === 'object' && block !== null && 'id' in block && block.id === blockId))
            return id;
        }
        const oldest = page[0];
        if (page.length < 200 || !oldest || oldest.id === before?.id) return;
        before = { id: oldest.id, timestamp: oldest.timestamp };
      }
    }

    return dispatchProfileProposalCapture(profile, {
      async caller() {
        return { userId, threadId, invocationId, viewer: { type: 'cat', catId } };
      },
      assertCurrent: check,
    }, (input): MemoryProfileProposalCapturePort => {
      const { clientRequestId, targetLayer } = input;
      let targetPath: string = targetLayer === 'capsule' ? PROFILE_CAPSULE_RELATIVE_PATH : PROFILE_CORPUS_RELATIVE_PATH;
      return {
        async admitProfileCapture() {
          if (actor.invocationLatest !== true) return { status: 'stale_ignored' };
          if (!originTriggerMessageId) return { status: 'missing_origin' };
          if (!(await threads.get(threadId)) || !(await eligibleOrigin(originTriggerMessageId, threadId)))
            return { status: 'origin_not_eligible' };
          return { status: 'ready', originMessageId: originTriggerMessageId };
        },
        async lookupProfileCapture() {
          return clientRequestId ? store.findByRequest(userId, clientRequestId)?.proposalId ?? null : null;
        },
        async readProfileCapture({ proposalId }) {
          const proposal = store.get(proposalId);
          if (!proposal) return { status: 'missing' };
          if (proposal.createdBy !== userId) return { status: 'foreign' };
          return { status: 'owned', proposal };
        },
        async confirmProfileCaptureRecovery({ proposalId }) {
          const proposal = owned(proposalId);
          if (!proposal || !(await eligibleOrigin(
            proposal.signalProvenance.sourceMessageId, proposal.signalProvenance.sourceThreadId,
          ))) return 'origin_not_eligible';
          return clientRequestId && store.findByRequest(userId, clientRequestId)?.proposalId !== proposalId
            ? 'reservation_changed'
            : 'ready';
        },
        async resolveProfileCapturePrimer() {
          const relationshipKey = (await members?.get(catId))?.relationshipKey;
          if (!relationshipKey) {
            return { status: 'invalid_persona', error: 'No relationship key configured for catId "' + catId + '"' };
          }
          try {
            targetPath = relationshipPrimerRelativePath(relationshipKey);
          } catch (error) {
            return { status: 'invalid_persona', error: String(error) };
          }
          return { status: 'ready', relationshipKey };
        },
        async reserveProfileCapture() {
          const proposalId = 'proposal_' + randomUUID();
          return clientRequestId ? store.reserve(userId, clientRequestId, proposalId) : { proposalId, reserved: true };
        },
        async createProfileCapture({ proposalId, beforeContent }) {
          const createdAt = Date.now();
          const result = await store.createReserved({
            proposalId, clientRequestId, createdAt, createdBy: userId, sourceCatId: catId,
            sourceThreadId: threadId, sourceInvocationId: invocationId, targetLayer, targetPath,
            status: 'pending', beforeContent, baseContentHash: profileRevisionOf(beforeContent).slice(7),
            afterContent: input.afterContent, rationale: input.rationale,
            signalProvenance: { kind: input.signalKind, sourceThreadId: threadId, sourceMessageId: originTriggerMessageId },
            publication: { state: 'staged', stagedAt: createdAt },
          }, check);
          return result.status === 'created'
            ? { status: 'created', proposalId, proposalStatus: result.proposal.status }
            : { status: 'reservation_changed' };
        },
        async releaseProfileCapture({ proposalId }) {
          if (clientRequestId) await store.releaseReservation(userId, clientRequestId, proposalId);
        },
        async publishProfileCapture({ proposalId }) {
          const proposal = owned(proposalId);
          if (!proposal || proposal.publication?.state === 'tombstoned') throw new Error('Profile proposal unavailable');
          const diff = summarizeProfileProposalDiff(proposal);
          if (proposal.publication?.state === 'anchored')
            return { status: 'visible', messageId: proposal.publication.envelope.approvalCardRef.messageId, diff };
          if (proposal.publication?.state !== 'staged') {
            const messageId = await legacyCard(proposal);
            if (!messageId) return { status: 'legacy_card_unavailable' };
            if (!proposal.cardMessageId) await store.anchor(proposalId, userId, messageId, proposal.publication, check);
            return { status: 'visible', messageId, diff };
          }

          const source = proposal.signalProvenance.sourceMessageId;
          if (!source || !(await eligibleOrigin(source, threadId))) throw new Error('Profile proposal origin unavailable');
          const draft = profileApprovalDraft(proposal, diff, actor.ownerDisplayName ?? '主人');
          const delivery = await messaging.findSent?.({ threadId, idempotencyKey: draft.idempotencyKey! }) ??
            await messaging.send(draft);
          const card = await messaging.get(delivery.messageId);
          if (card?.userId !== userId || card.threadId !== threadId) throw new Error('Profile approval card unavailable');
          const saved = await store.anchor(proposalId, userId, delivery.messageId, {
            state: 'anchored',
            envelope: {
              sourceFeatureId: 'F231',
              canonicalProposalId: proposalId,
              ownerUserId: userId,
              requesterCatId: catId,
              originRef: { kind: 'message', threadId, messageId: source },
              approvalCardRef: { threadId, messageId: delivery.messageId },
              createdAt: proposal.createdAt,
            },
          }, check);
          if (saved?.publication?.state !== 'anchored') throw new Error('Profile approval card was not anchored');
          return { status: 'visible', messageId: saved.publication.envelope.approvalCardRef.messageId, diff };
        },
      };
    }, value);
  };
}
