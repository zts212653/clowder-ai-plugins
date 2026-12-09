import type { CueRecallSourceView } from '@clowder-ai/plugin-memory-contract/cue';
import type { RecallScopeV1 } from '@clowder-ai/plugin-memory-contract/matter';
import type { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import { projectInvocationCues } from '../cue/project-invocation-cues.js';
import type { MatterMemoryService } from '../matters/MatterMemoryService.js';

export function createMatterCueProjection(
  episodes: Pick<MemoryCueEpisodeStore, 'listByInvocation'>,
  matter: Pick<MatterMemoryService, 'readReceipt'>,
) {
  return async (input: {
    scope: RecallScopeV1;
    consumerCatId: string;
    anchor: string;
    revision: string;
    cueId?: string;
    /** The generic carrier already limits original messages to publicly quotable sources. */
    publicReply?: boolean;
  }) => {
    const { scope, consumerCatId, anchor, revision, cueId, publicReply } = input;
    const missing = { status: 'not_available' } as const;
    if (publicReply !== true) return { ...missing, invalidationReason: 'scope_revoked' } as const;
    const witness = projectInvocationCues(
      episodes.listByInvocation(scope.ownerUserId, scope.threadId, scope.invocationId),
    ).find(
      (cue) =>
        cue.resolverFamily === 'matter' &&
        cue.consumerCatId === consumerCatId &&
        cue.sourceAnchor === anchor &&
        cue.sourceRevision === revision &&
        (!cueId || cue.cueId === cueId),
    );
    if (!witness?.readDetails) return missing;
    const receipt = await matter.readReceipt(scope.ownerUserId, consumerCatId, witness.readDetails, true);
    if (receipt.status !== 'current')
      return {
        ...missing,
        invalidationReason: receipt.status === 'changed' ? ('source_corrected' as const) : ('scope_revoked' as const),
      };
    const { title, matterId } = receipt.page.matter;
    const view: CueRecallSourceView = {
      kind: 'matter',
      title: title.trim().slice(0, 240) || undefined,
      href: '/memory?matter=' + encodeURIComponent(matterId),
    };
    return { status: 'metadata', view } as const;
  };
}
