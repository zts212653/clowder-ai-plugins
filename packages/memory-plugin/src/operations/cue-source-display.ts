import { cueSourceDisplayDispatchSchema, type CueSourceDisplayResult } from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import type { EventMemoryStore } from '../events/EventMemoryStore.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { MatterMemoryService } from '../matters/MatterMemoryService.js';
import type { FileProfileRepository } from '../profile/FileProfileRepository.js';
import { type createEvidenceCueAvailability, readProfileCueAvailability } from './cue-evidence-profile-availability.js';
import { readEventCueAvailability, readEventCueMetadata } from './event-cue-display.js';
import { createMatterCueProjection } from './matter-cue-display.js';

const denied = { status: 'not_available', invalidationReason: 'scope_revoked' } as const;
const unavailable = { status: 'not_available' } as const;
const overviewPrefix = 'thread-overview:';

export function createCueSourceDisplayDispatch({
  episodes,
  events,
  evidence,
  profile,
  matter,
  overview,
  source,
  threads,
}: {
  episodes: Pick<MemoryCueEpisodeStore, 'listByInvocation'>;
  events: Pick<EventMemoryStore, 'getEvent'>;
  evidence?: ReturnType<typeof createEvidenceCueAvailability>;
  profile?: { ownerUserId: string; repository: Pick<FileProfileRepository, 'readCapsule' | 'readCorpus'> };
  matter?: Pick<MatterMemoryService, 'readReceipt'>;
  overview?: {
    ownerUserId: string;
    read(threadId: string, signal: AbortSignal): Promise<{ threadId: string; title: string; revision: string } | null>;
  };
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent' | 'canReadThread' | 'messageAvailability'>;
  threads: Required<Pick<PluginThreadHost, 'invocationBinding' | 'history'>>;
}) {
  const readMatterCue = matter && createMatterCueProjection(episodes, matter);
  return async (value: unknown, actor?: PluginActionContext): Promise<CueSourceDisplayResult> => {
    const { input } = cueSourceDisplayDispatchSchema.parse(value);
    if (!actor || actor.catId !== 'user' || (!actor.browserAuthority && actor.ownerAuthProvenance !== 'strict'))
      return denied;
    const caller = await source.caller();
    const { userId, threadId, invocationId } = actor;
    if (
      caller.viewer.type !== 'user' ||
      !caller.privateOwnerAccess ||
      caller.userId !== userId ||
      caller.threadId !== threadId ||
      caller.invocationId !== invocationId ||
      !(await source.canReadThread(threadId))
    )
      return denied;
    const binding = await threads.invocationBinding(invocationId);
    if (binding.kind === 'foreign' || (binding.kind === 'owned' && binding.threadId !== threadId)) return denied;
    // Omitted presentations can have exact historic prompt coordinates without a consumption row.
    if (input.kind === 'availability' && binding.kind !== 'owned') return unavailable;
    const { anchor, revision } = input;
    const coordinate = { ownerUserId: userId, threadId, anchor, revision };

    if (input.family === 'evidence') {
      const result = await evidence?.(coordinate);
      await source.assertCurrent();
      return result ?? unavailable;
    }
    if (input.family === 'profile') {
      if (!profile) return unavailable;
      if (profile.ownerUserId !== userId) return denied;
      const result = readProfileCueAvailability(profile.repository, userId, coordinate);
      await source.assertCurrent();
      return result;
    }
    if (input.family === 'matter') {
      if (!readMatterCue) return unavailable;
      if (input.kind === 'metadata' && !actor.browserAuthority) return denied;
      const result = await readMatterCue({
        scope: { ownerUserId: userId, threadId, invocationId },
        consumerCatId: input.consumerCatId,
        anchor,
        revision,
        ...(input.kind === 'metadata' ? { cueId: input.cueId } : {}),
        publicReply: caller.publicReply,
      });
      await source.assertCurrent();
      return input.kind === 'availability' && result.status === 'metadata' ? { status: 'available' } : result;
    }

    // Old shared-thread receipts can outlive invocation records. The private owner row still proves the coordinate.
    if (
      input.kind === 'metadata' &&
      !episodes
        .listByInvocation(userId, threadId, invocationId)
        .some(
          (event) =>
            event.resolverFamily === input.family &&
            event.cueId === input.cueId &&
            event.sourceAnchor === anchor &&
            event.sourceRevision === revision &&
            event.consumerCatId === input.consumerCatId,
        )
    )
      return unavailable;

    if (input.family === 'thread_overview') {
      if (!overview) return unavailable;
      if (overview.ownerUserId !== userId || !anchor.startsWith(overviewPrefix)) return denied;
      const referencedThread = anchor.slice(overviewPrefix.length);
      if (!referencedThread) return denied;
      const current = await overview.read(referencedThread, actor.signal ?? new AbortController().signal);
      await source.assertCurrent();
      if (current?.threadId !== referencedThread) return { ...unavailable, invalidationReason: 'source_forgotten' };
      if (current.revision !== revision) return { ...unavailable, invalidationReason: 'source_corrected' };
      return input.kind === 'availability'
        ? { status: 'available' }
        : {
            status: 'metadata',
            view: {
              kind: 'thread_overview',
              title: current.title.trim().slice(0, 240) || undefined,
              href: '/thread/' + encodeURIComponent(referencedThread),
            },
          };
    }

    if (input.kind === 'availability') {
      if (!source.messageAvailability) return unavailable;
      const result = await readEventCueAvailability(events, coordinate, {
        messageAvailability: source.messageAvailability,
      });
      await source.assertCurrent();
      return result;
    }
    const view = await readEventCueMetadata(events, coordinate, async ({ messageId }) => {
      const navigation = await threads.history(threadId, { kind: 'navigation', messageId });
      return navigation.kind === 'navigation' && navigation.target !== null;
    });
    await source.assertCurrent();
    return { status: 'metadata', view };
  };
}
