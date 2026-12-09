import { createHash } from 'node:crypto';
import type { TurnEndedPayload } from '@clowder-ai/plugin-contract';
import {
  type CueNativeProfileOpeningReceipt,
  RECALL_OPPORTUNITY_CATALOG_VERSION,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { PROFILE_CAPSULE_FRAGMENT_ID } from './profile-opening-projection.js';

export function appendNativeProfileOpening(
  episodes: Pick<MemoryCueEpisodeStore, 'append'>,
  receipt: CueNativeProfileOpeningReceipt,
) {
  const { scope, consumerCatId, requestGenerationId, sourceRevision, observedAt } = receipt;
  const id = createHash('sha256')
    .update(JSON.stringify([scope, consumerCatId, requestGenerationId, sourceRevision]))
    .digest('hex');
  const eventId = 'native-profile-' + id;
  episodes.append({
    eventId,
    idempotencyKey: eventId,
    cueId: eventId,
    opportunityId: 'native-profile-' + requestGenerationId,
    scope,
    consumerCatId,
    resolverFamily: 'profile',
    sourceAnchor: 'profile:opening-capsule',
    sourceRevision,
    catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
    resolverVersion: 3,
    axis: 'consumption',
    consumptionOutcome: 'presented',
    occurredAt: observedAt,
  });
}

export async function recordObservedProfileOpenings(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  caller: PluginActionContext,
  observedSessionFragments: TurnEndedPayload['observedSessionFragments'],
) {
  const { userId: ownerUserId, threadId, invocationId, catId } = caller;
  const capsules = observedSessionFragments?.filter(
    ({ id, fingerprint }) => id === PROFILE_CAPSULE_FRAGMENT_ID && /^sha256:[a-f0-9]{64}$/u.test(fingerprint),
  );
  if (!capsules?.length) return;
  await storage.runWrite(async () => {
    await caller.assertCurrent();
    caller.signal?.throwIfAborted();
    const episodes = new MemoryCueEpisodeStore(storage.db);
    for (const { fingerprint, requestGenerationId, observedAt } of capsules) {
      appendNativeProfileOpening(episodes, {
        scope: { ownerUserId, threadId, invocationId },
        consumerCatId: catId,
        requestGenerationId,
        sourceRevision: fingerprint,
        observedAt,
      });
    }
  });
}
