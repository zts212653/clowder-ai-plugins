import type { MatterReadDetails, RecallScopeV1 } from '@clowder-ai/plugin-memory-contract/matter';
import type { MemoryCueDocumentWindowRequest } from '@clowder-ai/plugin-memory-contract/cue';
import type { MemoryCueDrillCoordinate } from './MemoryCueDrillHandleService.js';
import type { MemoryCueInvalidationReason } from './MemoryCueEpisodeStore.js';

export type ReadMatterDrill = (
  scope: RecallScopeV1,
  consumerCatId: string,
  details: MatterReadDetails,
) => ReturnType<MemoryCueSourceReader['read']>;

export interface MemoryCueSourceReader {
  read(input: {
    opportunityId?: string;
    family: MemoryCueDrillCoordinate['family'];
    anchor: string;
    expectedRevision: string;
    scope: RecallScopeV1;
    consumerCatId?: string;
    window?: MemoryCueDocumentWindowRequest;
  }): Promise<
    { status: 'ok'; payload: unknown } | { status: 'not_available'; invalidationReason?: MemoryCueInvalidationReason }
  >;
}
